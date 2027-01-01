import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const profiles = ["graph", "fp32", "q8"];
const resourcePrefix = "CODEATLAS_BENCH_RESOURCES=";
const preload = "data:text/javascript," + encodeURIComponent(
  'import process from "node:process";process.on("exit",()=>process.stderr.write('
  + JSON.stringify(resourcePrefix) + '+JSON.stringify(process.resourceUsage())+"\\n"));',
);
const editPath = "src/view0.tsx";

export function createFixture(modules) {
  if (!Number.isSafeInteger(modules) || modules < 1 || modules > 500) throw new Error("modules must be 1–500");
  const files = new Map([["package.json", '{"name":"atlas-index-benchmark","private":true,"type":"module","dependencies":{"react":"19.0.0"}}\n']]);
  for (let i = 0; i < modules; i++) {
    files.set(`src/service${i}.ts`, `export type Record${i} = { id: number; label: string };\nexport function loadRecord${i}(id: number): Record${i} { return { id, label: "Record ${i}" }; }\nexport function formatRecord${i}(record: Record${i}) { return record.label + record.id; }\n`);
    files.set(`src/view${i}.tsx`, `import { loadRecord${i}, formatRecord${i} } from "./service${i}.js";\nexport function View${i}({ id }: { id: number }) { return <section>{formatRecord${i}(loadRecord${i}(id))} - value000</section>; }\n`);
  }
  files.set("src/index.ts", Array.from({ length: modules }, (_, i) => `export { View${i} } from "./view${i}.js";\n`).join(""));
  const sha256 = createHash("sha256").update(JSON.stringify([...files])).digest("hex");
  const editSourceFor = repetition => files.get(editPath).replace("value000", `value${String(repetition + 1).padStart(3, "0")}`);
  return { files, sha256, sourceFiles: 2 * modules + 1, editPath, editSource: editSourceFor(0), editSourceFor };
}

function diagnostic(stderr, prefix) {
  const lines = stderr.split(/\r?\n/).filter(line => line.startsWith(prefix));
  assert.equal(lines.length, 1, `Expected exactly one ${prefix} record`);
  return JSON.parse(lines[0].slice(prefix.length));
}

function nonnegative(values, label) {
  assert(values && Object.keys(values).length > 0, `Missing ${label}`);
  for (const value of Object.values(values)) assert(Number.isFinite(value) && value >= 0, `Invalid ${label}`);
}

export function parseIndexSample(stdout, stderr, wallMs) {
  const result = JSON.parse(stdout);
  assert.equal(result.kind, "published", stdout);
  assert(typeof result.generationId === "string" && result.generationId.length > 0, "Missing generation");
  const phaseTimingsMs = diagnostic(stderr, "CODEATLAS_PHASE_TIMINGS_MS=");
  const counters = diagnostic(stderr, "CODEATLAS_WORK_COUNTERS=");
  const resources = diagnostic(stderr, resourcePrefix);
  nonnegative(phaseTimingsMs, "phase timings");
  nonnegative(counters, "work counters");
  nonnegative(resources, "resource usage");
  nonnegative({ wallMs }, "wall time");
  assert(resources.maxRSS > 0 && Number.isFinite(resources.userCPUTime) && Number.isFinite(resources.systemCPUTime), "Missing child CPU/RSS");
  assert(isDeepStrictEqual(result.phaseTimingsMs, phaseTimingsMs), "Conflicting phase timing records");
  return { result, phaseTimingsMs, counters, wallMs, resources, cpuMs: (resources.userCPUTime + resources.systemCPUTime) / 1000, peakRssKiB: resources.maxRSS };
}

export function verifyTransition(workload, sample, previousGeneration, changedPath, expectedFiles, semanticEnabled) {
  const { result, counters } = sample;
  assert.equal(result.graph.files, expectedFiles, "Unexpected graph file count");
  assert(result.lexical.files >= expectedFiles, "Unexpected lexical file count");
  const { addedFiles, changedFiles, deletedFiles } = result.changes;
  if (workload === "cold") {
    assert(result.operation === "index" && !result.generationReused && addedFiles.length >= expectedFiles && !changedFiles.length && !deletedFiles.length && counters.filesParsed === expectedFiles, "Invalid cold index");
  } else if (workload === "noop") {
    assert(result.operation === "sync" && result.generationReused === true && result.generationId === previousGeneration
      && !addedFiles.length && !changedFiles.length && !deletedFiles.length
      && counters.filesParsed === 0 && counters.semanticUnitsEmbedded === 0 && counters.storageTransactions === 0, "Invalid no-op sync");
  } else {
    assert(workload === "edit" && result.operation === "sync" && result.generationId !== previousGeneration
      && !result.generationReused && !addedFiles.length && !deletedFiles.length && isDeepStrictEqual(changedFiles, [changedPath])
      && counters.filesParsed >= 1, "Invalid one-file sync");
  }
  if (semanticEnabled) {
    if (workload === "noop") assert(result.semantic?.status === "nothing-to-index" && counters.semanticUnitsEmbedded === 0, "Semantic no-op rebuilt vectors");
    else assert(result.semantic?.status === "indexed" && counters.semanticUnitsEmbedded > 0, "Semantic inference not performed");
  } else {
    assert(counters.semanticUnitsEmbedded === 0 && (counters.semanticVectorsWritten ?? 0) === 0, "Unexpected semantic work in graph-only profile");
  }
}

export function parseSemanticSetup(stdout, profile) {
  const { action, result } = JSON.parse(stdout);
  assert(action === "setup" && result.status === "configured", "Semantic setup did not configure a provider");
  const { provider, probe } = result;
  assert(provider.type === "builtin-local" && typeof provider.model === "string" && typeof provider.revision === "string"
    && provider.model && provider.revision && Number.isSafeInteger(provider.dimensions) && provider.dimensions > 0
    && probe.dimensions === provider.dimensions, "Missing semantic setup model identity");
  assert.equal(provider.precision ?? "fp32", profile, "Semantic precision differs from requested profile");
  return result;
}

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = q => sorted[Math.ceil(q * sorted.length) - 1];
  return { p50: percentile(.5), p95: percentile(.95), max: sorted.at(-1) };
}

export function summarize(samples) {
  assert(samples.length > 0, "No samples");
  const result = Object.fromEntries(["wallMs", "cpuMs", "peakRssKiB", "diskBytes"].map(metric => [metric, percentiles(samples.map(sample => sample[metric]))]));
  const keys = new Set(samples.flatMap(sample => Object.keys(sample.phaseTimingsMs)));
  result.phaseTimingsMs = Object.fromEntries([...keys].sort().map(phase => {
    const values = samples.filter(sample => phase in sample.phaseTimingsMs).map(sample => sample.phaseTimingsMs[phase]);
    return [phase, { count: values.length, ...percentiles(values) }];
  }));
  return result;
}

function runCli(cli, args, cwd, env, timeoutMs) {
  const start = performance.now();
  const child = spawnSync(process.execPath, ["--import", preload, cli, ...args], {
    cwd, env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  const wallMs = performance.now() - start;
  if (child.error || child.status !== 0) throw new Error(`CLI ${args.join(" ")} failed: ${child.error?.message ?? child.status}\n${child.stdout}\n${child.stderr}`);
  return { ...child, wallMs };
}

function logicalBytes(root) {
  return readdirSync(root, { withFileTypes: true }).reduce((sum, entry) => {
    const target = path.join(root, entry.name);
    return sum + (entry.isDirectory() ? logicalBytes(target) : entry.isFile() ? statSync(target).size : 0);
  }, 0);
}

function environment(root) {
  const home = path.join(root, "home");
  const temp = path.join(root, "tmp");
  mkdirSync(home);
  mkdirSync(temp);
  const overrides = { HOME: home, USERPROFILE: home, TMP: temp, TEMP: temp, TMPDIR: temp, PATH: path.dirname(process.execPath), NO_COLOR: "1" };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CODE_?ATLAS_|CODE_RAG_|NODE_OPTIONS$|FORCE_COLOR$|HF_|HUGGING_?FACE_|TRANSFORMERS_)/i.test(key)
    && !Object.keys(overrides).some(name => name.toUpperCase() === key.toUpperCase())));
  return { ...env, ...overrides };
}

function writeFixture(root, fixture) {
  mkdirSync(root);
  for (const [relativePath, value] of fixture.files) {
    const file = path.join(root, relativePath);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, value);
  }
}

export function runBenchmark({ cli, modules, cold, sync, requestedProfiles, timeoutMs }) {
  const fixture = createFixture(modules);
  assert(requestedProfiles.length && new Set(requestedProfiles).size === requestedProfiles.length && requestedProfiles.every(profile => profiles.includes(profile)), "Invalid profiles");
  const root = mkdtempSync(path.join(os.tmpdir(), "atlas-index-benchmark-"));
  const env = environment(root);
  const samples = [];
  const setups = [];
  try {
    const version = runCli(cli, ["-v"], root, env, timeoutMs).stdout.trim();
    for (let iteration = 0; iteration < cold; iteration++) {
      for (const profile of [...requestedProfiles.slice(iteration % requestedProfiles.length), ...requestedProfiles.slice(0, iteration % requestedProfiles.length)]) {
        const repo = path.join(root, `${profile}-${iteration}`);
        writeFixture(repo, fixture);
        if (profile !== "graph") {
          const setup = runCli(cli, ["semantic", "setup", "--provider", "builtin-local", ...(profile === "q8" ? ["--precision", "q8"] : []), "--json"], repo, env, timeoutMs);
          const result = parseSemanticSetup(setup.stdout, profile);
          const previousProvider = setups[0]?.result.provider;
          if (previousProvider) assert(["model", "revision", "dimensions"].every(key => previousProvider[key] === result.provider[key]), "Semantic profiles did not use an identical model identity");
          setups.push({ profile, iteration, wallMs: setup.wallMs, result });
        }
        let previous;
        const measure = (workload, repetition) => {
          const output = runCli(cli, [workload === "cold" ? "index" : "sync", "--json", "--skip-git", "--diagnostic-timings"], repo, env, timeoutMs);
          const sample = parseIndexSample(output.stdout, output.stderr, output.wallMs);
          verifyTransition(workload, sample, previous, fixture.editPath, fixture.sourceFiles, profile !== "graph");
          previous = sample.result.generationId;
          samples.push({ profile, iteration, workload, repetition, ...sample, diskBytes: logicalBytes(path.join(repo, ".codeatlas")) });
          process.stderr.write(`${profile} ${iteration + 1}/${cold} ${workload} ${repetition + 1}: ${sample.wallMs.toFixed(1)}ms\n`);
        };
        measure("cold", 0);
        // Distribute the requested sync samples over fresh generations (not a model/setup rebuild).
        const repeats = Math.floor(sync / cold) + (iteration < sync % cold ? 1 : 0);
        for (let repetition = 0; repetition < repeats; repetition++) {
          measure("noop", repetition);
          writeFileSync(path.join(repo, fixture.editPath), fixture.editSourceFor(repetition));
          measure("edit", repetition);
        }
      }
    }
    const summary = Object.fromEntries(requestedProfiles.map(profile => [profile, Object.fromEntries(["cold", "noop", "edit"].map(workload => [
      workload, summarize(samples.filter(sample => sample.profile === profile && sample.workload === workload)),
    ]))]));
    return {
      schemaVersion: 1, version, cliSha256: createHash("sha256").update(readFileSync(cli)).digest("hex"),
      runtime: { node: process.version, platform: process.platform, arch: process.arch, osRelease: os.release(), cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length, totalMemoryBytes: os.totalmem() },
      fixture: { modules, sourceFiles: fixture.sourceFiles, sha256: fixture.sha256, editPath: fixture.editPath, editPattern: "same-size monotonically increasing body literal",
        editSha256: createHash("sha256").update(fixture.editSource).digest("hex") },
      settings: { coldSamples: cold, syncSamplesPerWorkload: sync, profiles: requestedProfiles, skipGit: true, externalToolPath: "Node directory only", semanticBackend: "Node builtin-local" },
      setups, samples, summary,
    };
  } finally {
    // Only the unique directory created by this invocation is removed.
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function integer(value, minimum, maximum, label) {
  const parsed = Number(value);
  assert(Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum, `${label} must be ${minimum}–${maximum}`);
  return parsed;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: {
    cli: { type: "string" }, output: { type: "string" }, modules: { type: "string", default: "64" },
    cold: { type: "string", default: "3" }, sync: { type: "string", default: "20" },
    profiles: { type: "string", default: "graph" }, "timeout-ms": { type: "string", default: "600000" },
  } });
  assert(values.cli && values.output, "Usage: node eval/indexing/run.mjs --cli <dist/cli.js> --output <report.json> [--modules 64 --cold 3 --sync 20 --profiles graph,fp32,q8]");
  const cold = integer(values.cold, 1, 10, "cold");
  const sync = integer(values.sync, cold, 100, "sync");
  const report = runBenchmark({ cli: path.resolve(values.cli), modules: integer(values.modules, 1, 500, "modules"), cold, sync,
    requestedProfiles: values.profiles.split(","), timeoutMs: integer(values["timeout-ms"], 1000, 1800000, "timeout-ms") });
  writeFileSync(path.resolve(values.output), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
}
