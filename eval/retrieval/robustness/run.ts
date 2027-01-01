import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { installOfflineGuard } from "../../context/offline-guard.js";
import { initializeRetrievalFixtureGit } from "../initialize-fixture-git.js";
import { indexRepository } from "../../../src/core/indexing/index-pipeline.service.js";
import type { PublishedIndexRun } from "../../../src/core/indexing/indexing.types.js";
import { loadIndexedGraphReadOnly } from "../../../src/core/graph/indexed-graph.service.js";
import { resolveGraphEntity } from "../../../src/core/graph/query/graph-query-entity-resolver.js";
import type { GraphNode } from "../../../src/core/graph/types.js";
import { getRepositoryStatusReadOnly } from "../../../src/core/repository/repository-status.service.js";
import { inspectRetrieval } from "../../../src/core/retrieval/retrieval-inspector.service.js";
import { createDefaultProviders } from "../../../src/infrastructure/provider-defaults.js";
import { closeConfiguredProviders } from "../../../src/infrastructure/semantic/repository-providers.js";
import { createTransformersLocalEmbeddingProvider, DEFAULT_LOCAL_EMBEDDING_MODEL, PINNED_Q8_REVISION } from "../../../src/infrastructure/semantic/transformers-local-embedding-provider.js";
import { candidateIdentity, createJudgments, scoreRanking, stripBenchmarkComments, type JudgmentRoles } from "./metrics.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const variants = ["identifier", "paraphrase", "identifierFree"] as const;
const stages = ["graphLookup", "lexical", "semantic", "hybrid", "hybridGraph"] as const;
const precisions = ["fp32", "q8"] as const;
type Precision = typeof precisions[number];
type Variant = typeof variants[number];
type Stage = typeof stages[number];
type RobustnessCase = JudgmentRoles & { id: string; queries: Record<Variant, string> };
type Metric = ReturnType<typeof scoreRanking>;
type Sample = {
  precision: Precision;
  source: "original" | "comment-free";
  caseId: string;
  variant: Variant;
  repeat: number;
  stage: Stage;
  ranked: string[];
  metrics: Metric;
  latencyMs: number;
};
const repeats = 3;
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const graphIdentity = (node: GraphNode): string => node.type === "file" ? node.file : `${node.file}:${node.name}`;

function cliOption(name: string): string | undefined {
  return process.argv.slice(2).find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function readCorpus() {
  const manifestBytes = await readFile(path.join(here, "manifest.json"));
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as { files: Record<string, string>; universe: string[] };
  const sources: { relative: string; original: string; stripped: string; removedComments: number }[] = [];
  for (const [relative, digest] of Object.entries(manifest.files)) {
    if (relative !== "cases.json" && !/^fixtures\/[a-z]+\/[a-z]+\.js$/.test(relative)) throw new Error("Unexpected frozen fixture path");
    const bytes = await readFile(path.join(here, relative));
    if (sha256(bytes) !== digest) throw new Error(`Frozen corpus changed: ${relative}`);
    if (relative !== "cases.json") {
      const original = bytes.toString("utf8");
      const { source: stripped, count: removedComments } = stripBenchmarkComments(original);
      sources.push({ relative: relative.slice("fixtures/".length), original, stripped, removedComments });
    }
  }
  const dataset = JSON.parse(await readFile(path.join(here, "cases.json"), "utf8")) as { version: string; cases: RobustnessCase[] };
  if (dataset.version !== "retrieval-robustness-v1" || new Set(dataset.cases.map((item) => item.id)).size !== dataset.cases.length) {
    throw new Error("Invalid robustness dataset identity");
  }
  const names = manifest.universe.filter((key) => key.includes(":")).map((key) => key.split(":")[1]!.toLowerCase());
  const judgments = dataset.cases.map((item) => {
    const idFree = item.queries.identifierFree.toLowerCase();
    if (variants.some((variant) => !item.queries[variant]?.trim()) || new Set(Object.values(item.queries)).size !== variants.length
      || names.some((name) => idFree.includes(name))) throw new Error(`Invalid query variants: ${item.id}`);
    return { item, grades: createJudgments(manifest.universe, item) };
  });
  return { dataset, manifest, manifestHash: sha256(manifestBytes), sources, judgments };
}

// Exact assets are verified even for fp32, whose normal setup accepts other model revisions.
async function verifyAssets(runtimeDirectory: string, precision: Precision) {
  const modelKey = sha256(`${DEFAULT_LOCAL_EMBEDDING_MODEL}\n${PINNED_Q8_REVISION}`).slice(0, 24);
  const root = path.join(runtimeDirectory, "models", modelKey, DEFAULT_LOCAL_EMBEDDING_MODEL, PINNED_Q8_REVISION);
  const pins = {
    "config.json": "7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7",
    "tokenizer.json": "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0",
    "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
    ...(precision === "q8" ? { "onnx/model_quantized.onnx": "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1" }
      : { "onnx/model.onnx": "759c3cd2b7fe7e93933ad23c4c9181b7396442a2ed746ec7c1d46192c469c46e" }),
  };
  for (const [file, pin] of Object.entries(pins)) {
    if (sha256(await readFile(path.join(root, file))) !== pin) throw new Error(`Pinned ${precision} model asset changed: ${file}`);
  }
  return pins;
}

function summarize(samples: Sample[]) {
  const groups = new Map<string, Sample[]>();
  for (const sample of samples) {
    const key = [sample.precision, sample.source, sample.variant, sample.stage].join("/");
    groups.set(key, [...(groups.get(key) ?? []), sample]);
  }
  return Object.fromEntries([...groups.entries()].map(([key, rows]) => {
    // Quality is averaged over distinct intents, not multiplied by the timing repetitions.
    const unique = rows.filter((row) => row.repeat === 0);
    const latencies = rows.map((row) => row.latencyMs).sort((a, b) => a - b);
    const mean = (field: keyof Metric) => unique.some((row) => row.metrics[field] === null)
      ? null : unique.reduce((sum, row) => sum + row.metrics[field]!, 0) / unique.length;
    return [key, {
      intents: unique.length,
      samples: rows.length,
      ndcgAt10: mean("ndcgAt10"),
      hitAt5: mean("hitAt5"),
      recallAt10: mean("recallAt10"),
      exactRecallAt10: mean("exactRecallAt10"),
      mrrAt10: mean("mrrAt10"),
      p95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1],
      unjudgedAt10: unique.reduce((sum, row) => sum + row.metrics.unjudgedAt10, 0),
    }];
  }));
}

async function main(): Promise<void> {
  const runtimeDirectory = cliOption("runtime-dir");
  const output = cliOption("output");
  const precision = cliOption("precision") ?? "both";
  if (!runtimeDirectory || !output || !["fp32", "q8", "both"].includes(precision)) {
    throw new Error("Supply --runtime-dir=<isolated prepared cache> --output=<new JSON file> [--precision=fp32|q8|both]");
  }
  const reportSource = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const trackedDiff = execFileSync("git", ["diff", "HEAD", "--", "src", "package.json", "pnpm-lock.yaml"], { encoding: "utf8" });
  if (trackedDiff) throw new Error("Production source or dependencies differ from the recorded revision");
  const corpus = await readCorpus();
  const samples: Sample[] = [];
  const indexes: Array<{ precision: Precision; source: Sample["source"]; providerVersion: string; vectors: number; graphFingerprint: string; counters: PublishedIndexRun["counters"]; phaseTimingsMs: PublishedIndexRun["phaseTimingsMs"] }> = [];
  const assets = [];
  const temp = await mkdtemp(path.join(os.tmpdir(), "atlas-robustness-"));
  const restore = installOfflineGuard();
  try {
    for (const mode of precisions.filter((mode) => precision === "both" || mode === precision)) {
      assets.push({ precision: mode, hashes: await verifyAssets(runtimeDirectory, mode) });
      const embeddingProvider = createTransformersLocalEmbeddingProvider({
        type: "builtin-local", model: DEFAULT_LOCAL_EMBEDDING_MODEL, revision: PINNED_Q8_REVISION, dimensions: 384,
        ...(mode === "q8" ? { precision: "q8" } : {}),
      }, { runtimeDirectory, allowRemoteModels: false });
      if (!await embeddingProvider.isAvailable()) throw new Error(`The prepared ${mode} provider is unavailable`);
      const probe = await embeddingProvider.embedBatch(["probe"]);
      if (probe.length !== 1 || probe[0]?.length !== 384) throw new Error("Actual embedding probe failed");

      for (const source of ["original", "comment-free"] as const) {
        const repo = path.join(temp, mode, source);
        for (const file of corpus.sources) {
          const target = path.join(repo, file.relative);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, source === "original" ? file.original : file.stripped, "utf8");
        }
        await initializeRetrievalFixtureGit(repo);
        const { vectorStore } = createDefaultProviders(repo);
        const providers = { embeddingProvider, vectorStore };
        try {
          const index = await indexRepository(repo, {
            skipGit: true, includeSemantic: true, semanticProviders: providers, diagnosticTimings: true,
            scipIndexer: { discover: async () => ({ status: "unavailable" }), index: async () => [] },
          });
          if (!index.published) throw new Error(index.failure.message);
          const status = await getRepositoryStatusReadOnly(repo, providers);
          if (status.capabilities.semantic.state !== "ready" || status.capabilities.lexical.state !== "ready") {
            throw new Error(`Index is not ready: ${JSON.stringify(status.capabilities)}`);
          }
          const loaded = await loadIndexedGraphReadOnly(repo);
          const universe = loaded.graph.nodes.map(graphIdentity).sort();
          if (loaded.capabilityState !== "ready" || JSON.stringify(universe) !== JSON.stringify(corpus.manifest.universe)) {
            throw new Error(`Indexed graph differs from pre-reviewed universe: ${JSON.stringify(universe)}`);
          }
          const count = await vectorStore.count(loaded.repoId);
          if (count <= 0) throw new Error("No real semantic vectors indexed");
          const byNode = new Map(loaded.graph.nodes.map((node) => [node.id, graphIdentity(node)]));
          const graphFingerprint = sha256(JSON.stringify({
            nodes: loaded.graph.nodes.map((node) => [graphIdentity(node), node.startLine ?? null, node.endLine ?? null]).sort(),
            edges: loaded.graph.edges.map((edge) => [byNode.get(edge.from), byNode.get(edge.to), edge.type]).sort(),
          }));
          const prior = indexes[0];
          if (prior && prior.graphFingerprint !== graphFingerprint) throw new Error("Comment-free or precision variant changed the graph");
          indexes.push({ precision: mode, source, providerVersion: embeddingProvider.version, vectors: count, graphFingerprint, counters: index.counters, phaseTimingsMs: index.phaseTimingsMs });
          const options = { repoPath: repo, topK: 20, rerankTopK: 5, graphEnabled: true, graphDepth: 2, graphMaxNodes: 8, tokenBudget: 4000, providers: { ...providers, semanticState: "ready" as const } };
          await inspectRetrieval("warm-up probe", options);
          for (let repeat = 0; repeat < repeats; repeat += 1) {
            for (const { item, grades } of corpus.judgments) {
              for (const variant of variants) {
                const query = item.queries[variant];
                const graphStart = performance.now();
                const graph = resolveGraphEntity(loaded.graph, query).candidates.map(({ entity }) => graphIdentity(entity));
                const graphMs = performance.now() - graphStart;
                const start = performance.now();
                const inspection = await inspectRetrieval(query, options);
                const wallMs = performance.now() - start;
                if (inspection.capabilities.semantic !== "ready" || !inspection.vectorResults.length) {
                  throw new Error(`Real semantic retrieval unavailable for ${item.id}/${variant}`);
                }
                const results: Record<Stage, { ranked: string[]; latencyMs: number }> = {
                  graphLookup: { ranked: graph, latencyMs: graphMs },
                  lexical: { ranked: inspection.lexicalResults.map(candidateIdentity), latencyMs: inspection.metrics.lexicalMs },
                  semantic: { ranked: inspection.vectorResults.map(candidateIdentity), latencyMs: inspection.metrics.vectorMs },
                  hybrid: { ranked: inspection.fusedResults.map(candidateIdentity), latencyMs: inspection.metrics.searchMs },
                  hybridGraph: { ranked: inspection.withGraph.chunks.map(candidateIdentity), latencyMs: wallMs },
                };
                for (const stage of stages) {
                  const { ranked, latencyMs } = results[stage];
                  samples.push({ precision: mode, source, caseId: item.id, variant, repeat, stage, ranked, latencyMs, metrics: scoreRanking(ranked, grades) });
                }
              }
            }
          }
        } finally {
          await closeConfiguredProviders({ vectorStore });
        }
      }
    }
    const deterministic = samples.every((row) => {
      const first = samples.find((candidate) => candidate.repeat === 0 && candidate.precision === row.precision && candidate.source === row.source
        && candidate.caseId === row.caseId && candidate.variant === row.variant && candidate.stage === row.stage);
      return JSON.stringify(first?.ranked) === JSON.stringify(row.ranked);
    });
    const report = {
      datasetVersion: corpus.dataset.version,
      datasetManifestSha256: corpus.manifestHash,
      sourceRevision: reportSource,
      sourceTree: execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim(),
      evaluatorSha256: Object.fromEntries(await Promise.all(["run.ts", "metrics.ts"].map(async (file) => [file, sha256(await readFile(path.join(here, file)))]))),
      options: { repeats, topK: 20, rerankTopK: 5, graphDepth: 2, graphMaxNodes: 8, tokenBudget: 4000 },
      runtime: { node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model, maxRssKiB: process.resourceUsage().maxRSS },
      model: { id: DEFAULT_LOCAL_EMBEDDING_MODEL, revision: PINNED_Q8_REVISION, dimensions: 384, assets },
      corpus: { files: corpus.sources.length, universe: corpus.manifest.universe, intents: corpus.dataset.cases.length, removedComments: corpus.sources.reduce((sum, file) => sum + file.removedComments, 0) },
      indexes, deterministic, summaries: summarize(samples), samples,
    };
    if ((await readCorpus()).manifestHash !== corpus.manifestHash) throw new Error("Frozen corpus changed during evaluation");
    await writeFile(path.resolve(output), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    const hasUnjudged = samples.some((sample) => sample.metrics.unjudgedAt10);
    process.stdout.write(`Robustness: ${samples.length} samples, determinism=${deterministic}, complete judgments=${!hasUnjudged}\n`);
    if (!deterministic || hasUnjudged) process.exitCode = 1;
  } finally {
    restore();
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => { process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`); process.exitCode = 1; });
