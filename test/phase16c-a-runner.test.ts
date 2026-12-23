import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runRetrievalEval } from "../eval/retrieval/run.js";
import { promoteReviewedBaseline } from "../eval/retrieval/promote-baseline.js";

const repoRoot = process.cwd();

test("retrieval evaluation is deterministic and measures all required stages and profiles", async () => {
  const outputDirectory = await mkdtemp(path.join(os.tmpdir(), "code-atlas-retrieval-eval-"));
  const repeatedOutputDirectory = await mkdtemp(path.join(os.tmpdir(), "code-atlas-retrieval-eval-repeat-"));
  const immutablePaths = [
    "eval/retrieval/dataset.json",
    "artifacts/retrieval-eval-baseline.json",
    "artifacts/retrieval-eval-baseline.md",
  ];
  const immutableHashes = async (): Promise<string[]> => Promise.all(immutablePaths.map(async (file) =>
    createHash("sha256").update(await readFile(path.join(repoRoot, file))).digest("hex")));
  const immutableBefore = await immutableHashes();
  try {
    const result = await runRetrievalEval({ repoRoot, outputDirectory });
    const repeated = await runRetrievalEval({ repoRoot, outputDirectory: repeatedOutputDirectory, performance: true });
    const performanceName = "retrieval-eval-performance.json";
    await assert.rejects(readFile(path.join(outputDirectory, performanceName)), { code: "ENOENT" });
    const performance = JSON.parse(await readFile(path.join(repeatedOutputDirectory, performanceName), "utf8"));
    assert.equal(performance.schemaVersion, 1);
    assert.equal(performance.samples.length, 40 * 3 * 2);
    assert.equal(performance.repeats, 3);
    assert.ok(performance.processMaxRssKiB > 0);
    assert.deepEqual(performance.source, repeated.report.source);
    assert.deepEqual(performance.hashes, repeated.report.hashes);
    for (const item of result.report.cases) {
      const samples = performance.samples.filter((sample: { caseId: string }) => sample.caseId === item.id);
      assert.equal(samples.length, 6);
      assert.equal(samples.filter((sample: { graphEnabled: boolean }) => sample.graphEnabled).length, 3);
      for (const sample of samples) {
        assert.equal(sample.split, item.split);
        assert.ok(Object.values(sample.metrics).every(value => typeof value === "number" && Number.isFinite(value) && value >= 0));
        assert.ok(sample.wallMs >= 0 && sample.contextBytes >= 0 && sample.contextTokens >= 0);
        if (!sample.graphEnabled) assert.equal(sample.graphNodesAdded, 0);
      }
    }
    const heldOut = performance.summaries.filter((summary: { split: string }) => summary.split === "held-out");
    assert.equal(heldOut.length, 2);
    assert.ok(heldOut.every((summary: { count: number; wallMs: { p50: number; p95: number } }) => summary.count === 78 && summary.wallMs.p95 >= summary.wallMs.p50));
    assert.equal(JSON.stringify(repeated.report.cases), JSON.stringify(result.report.cases));
    const frozenBaseline = JSON.parse(await readFile(path.join(repoRoot, "artifacts/retrieval-eval-baseline.json"), "utf8")) as { hashes: { evaluator: string } };
    const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    assert.equal(digest(repeated.report.cases), digest(result.report.cases), "fresh temporary fixture roots should produce identical measured cases");
    assert.notEqual(result.report.hashes.evaluator, frozenBaseline.hashes.evaluator, "candidate must identify the corrected evaluator separately from historical baseline semantics");
    assert.equal(result.report.determinism.passed, true);
    assert.equal(result.report.cases.length, 40);
    assert.ok(result.report.cases.every((item) => item.graphLookup && item.stages.lexical && item.taskContext.subjects));
    assert.ok(result.report.cases.every((item) => item.profiles.enabled && item.profiles.disabled && item.profiles.unavailable));
    const dispatchCaller = result.report.cases.find((item) => item.id === "dispatch-caller")!;
    const anonymousFunctions = [...new Set(dispatchCaller.profiles.enabled.lexical.candidates.flatMap((candidate) => candidate.identity.kind === "symbol" && candidate.identity.name.startsWith("arrow_function@") ? [candidate.identity.name] : []))].sort();
    assert.deepEqual(anonymousFunctions, ["arrow_function@154", "arrow_function@180"]);
    const tiedSemanticCandidates = result.report.cases.find((item) => item.id === "dispatch-semantic-paraphrase")!.profiles.enabled.vector.candidates;
    assert.deepEqual(tiedSemanticCandidates.slice(1).map((candidate) => candidate.identity.kind === "symbol" ? candidate.identity.name : candidate.identity.path), ["routeSearch", "searchStore"]);
    assert.equal(result.report.semanticFallbacks.deterministic, true);
    assert.ok(result.report.scipPairs.length >= 3);
    assert.ok(result.report.aggregates.bySplit.development);
    assert.ok(result.report.aggregates.bySplit["held-out"]);
    assert.ok(result.report.cases.every((item) => item.taskContext.admittedRelevantItems >= 0 && item.taskContext.admittedSupportingItems >= 0));
    assert.ok(result.report.cases.some((item) => item.ambiguity?.expectation === "no-promotion"));
    assert.ok(result.report.semanticStyles["direct-synonym"]);
    assert.ok(result.report.semanticStyles["weak-lexical-overlap"]);
    assert.ok(result.report.semanticStyles.mixed);
    assert.ok(result.report.semanticStyles["no-added-value"]);
    assert.deepEqual(result.report.scipPairs[0]?.conditions.map((condition) => condition.id), ["parser-only", "scip-enriched"]);
    assert.ok(result.report.sourceContribution.byStage.hybridGraphExpansion?.graph > 0);
    assert.ok(result.report.cases.every((item) => typeof item.taskContext.budgetEfficiency === "number" && typeof item.taskContext.coverage.relevant === "number" && typeof item.taskContext.coverage.supporting === "number"));
    assert.ok(result.report.cases.every((item) => Number.isInteger(item.taskContext.missedRelevantItems) && Number.isInteger(item.taskContext.missedSupportingItems)));
    assert.deepEqual(result.report.cases.filter((item) => item.ambiguity).map((item) => [item.id, item.ambiguity?.outcome]), [
      ["catalog-ambiguous-load", "no-promotion-observed"],
      ["catalog-context-disambiguation", "unique-target-promoted"],
      ["pricing-ambiguous", "top-tie"],
      ["pricing-path-disambiguation", "unique-target-promoted"],
      ["workflow-ambiguous-run-task", "unique-target-promoted"],
    ]);
    const catalogContextDisambiguation = result.report.cases.find((item) => item.id === "catalog-context-disambiguation");
    assert.equal(catalogContextDisambiguation?.ambiguity?.topIdentity, JSON.stringify(["symbol", "catalog-cache.ts", "method", "load"]));
    assert.ok(result.report.judgmentQueue.items.every((item) => item.caseId && item.candidate && item.priority));
    assert.ok(result.report.judgmentQueue.items.every((item) => item.priority !== "top5" || item.sources.some((source) => ["hybrid", "semantic-vector", "semantic-lexical"].includes(source.source) && source.rank <= 5)));
    assert.ok(result.report.judgmentQueue.remainingTop5 >= 0 && result.report.judgmentQueue.remainingTop10 >= result.report.judgmentQueue.remainingTop5);
    const machineReport = await readFile(result.jsonPath, "utf8");
    assert.equal(result.report.schemaVersion, 5);
    assert.match(machineReport, /retrieval-eval-v2/);
    assert.match(machineReport, /"rrfK": 60/);
    assert.match(await readFile(result.markdownPath, "utf8"), /RRF k 60/);
    assert.match(await readFile(result.markdownPath, "utf8"), /Judged coverage @5/);
    assert.match(await readFile(result.markdownPath, "utf8"), /Development vs held-out/);
    const markdown = await readFile(result.markdownPath, "utf8");
    assert.match(markdown, /\| held-out \| hybridGraphExpansion \|/);
    assert.match(markdown, /\| graph-dependent \| hybridGraphExpansion \|/);
    assert.doesNotMatch(markdown, /hybrid::hybridGraphExpansion/);
    assert.match(markdown, /## Paired graph contribution/);
    assert.match(markdown, /\| split \| held-out \| 26 \| 1 \| 24 \| 0 \| 1 \| 0\.020 \| -0\.155 \| -0\.010 \|/);
    assert.match(markdown, /\| query class \| graph-dependent \|/);
    assert.match(markdown, /\| fixture family \| workflow \|/);
    assert.match(await readFile(result.markdownPath, "utf8"), /TaskContext admitted relevant/);
    assert.match(await readFile(result.markdownPath, "utf8"), /TaskContext missed relevant items/);
    assert.match(await readFile(result.markdownPath, "utf8"), /Unjudged @5/);
    assert.match(await readFile(result.markdownPath, "utf8"), /Unresolved judgment queue/);
    assert.match(await readFile(result.markdownPath, "utf8"), /catalog-context-disambiguation/);
    assert.match(await readFile(result.markdownPath, "utf8"), /Determinism: PASS/);
    assert.deepEqual(await immutableHashes(), immutableBefore, "retrieval evaluation must not modify qrels or frozen baseline artifacts");
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
    await rm(repeatedOutputDirectory, { recursive: true, force: true });
  }
});

test("reviewed baseline promotion requires explicit confirmation and refuses overwrite", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "code-atlas-retrieval-baseline-"));
  try {
    const candidateJsonPath = path.join(directory, "candidate.json");
    const candidateMarkdownPath = path.join(directory, "candidate.md");
    const baselineJsonPath = path.join(directory, "baseline.json");
    const baselineMarkdownPath = path.join(directory, "baseline.md");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(candidateJsonPath, JSON.stringify({ schemaVersion: 1, datasetVersion: "retrieval-eval-v1" }));
    await writeFile(candidateMarkdownPath, "# Candidate\n");
    await assert.rejects(promoteReviewedBaseline({ candidateJsonPath, candidateMarkdownPath, baselineJsonPath, baselineMarkdownPath }), /explicit review confirmation/);
    await promoteReviewedBaseline({ candidateJsonPath, candidateMarkdownPath, baselineJsonPath, baselineMarkdownPath, confirmReviewed: true });
    assert.equal(await readFile(baselineMarkdownPath, "utf8"), "# Candidate\n");
    await assert.rejects(promoteReviewedBaseline({ candidateJsonPath, candidateMarkdownPath, baselineJsonPath, baselineMarkdownPath, confirmReviewed: true }), /already exists/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
