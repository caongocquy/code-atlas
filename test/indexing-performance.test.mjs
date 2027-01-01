import assert from "node:assert/strict";
import test from "node:test";
import { createFixture, parseIndexSample, parseSemanticSetup, summarize, verifyTransition } from "../eval/indexing/run.mjs";

const resource = { maxRSS: 4096, userCPUTime: 6000, systemCPUTime: 2000 };
const timings = { scan: 2, hash: 3, unattributed: 5, total: 10 };
const counters = { filesParsed: 0, semanticUnitsEmbedded: 0, storageTransactions: 0 };
const result = { kind: "published", operation: "sync", generationId: "old", generationReused: true,
  graph: { files: 3 }, lexical: { files: 3 },
  changes: { addedFiles: [], changedFiles: [], deletedFiles: [] }, phaseTimingsMs: timings };
const stderr = [
  "CODEATLAS_PHASE_TIMINGS_MS=" + JSON.stringify(timings),
  "CODEATLAS_WORK_COUNTERS=" + JSON.stringify(counters),
  "CODEATLAS_BENCH_RESOURCES=" + JSON.stringify(resource),
].join("\n");

test("benchmark keeps phase, counter, CPU and peak memory evidence tied to one successful child", () => {
  const sample = parseIndexSample(JSON.stringify(result), stderr, 30);
  assert.deepEqual(sample.phaseTimingsMs, timings);
  assert.deepEqual(sample.counters, counters);
  assert.equal(sample.wallMs, 30);
  assert.equal(sample.cpuMs, 8);
  assert.equal(sample.peakRssKiB, 4096);
  assert.equal(sample.result.generationId, "old");
  assert.throws(() => parseIndexSample(JSON.stringify(result), stderr.replace("CODEATLAS_WORK_COUNTERS=", "OTHER="), 30), /COUNTERS/);
  assert.throws(() => parseIndexSample(JSON.stringify({ ...result, phaseTimingsMs: { total: 13 } }), stderr, 30), /timing/);
});

test("performance evidence rejects false no-op or incorrect edit", () => {
  const sample = parseIndexSample(JSON.stringify(result), stderr, 30);
  verifyTransition("noop", sample, "old", "src/view0.tsx", 3, false);
  assert.throws(() => verifyTransition("noop", { ...sample, counters: { ...counters, filesParsed: 1 } }, "old", "src/view0.tsx", 3, false), /no-op/);
  const edit = { ...sample, result: { ...result, generationId: "new", generationReused: false,
    changes: { addedFiles: [], changedFiles: ["src/view0.tsx"], deletedFiles: [] } },
    counters: { ...counters, filesParsed: 1 } };
  verifyTransition("edit", edit, "old", "src/view0.tsx", 3, false);
  assert.throws(() => verifyTransition("edit", edit, "old", "src/view1.tsx", 3, false), /one-file/);
  assert.throws(() => verifyTransition("edit", edit, "new", "src/view0.tsx", 3, false), /one-file/);
});

test("summary uses nearest-rank p50/p95 without dropping outliers", () => {
  const samples = Array.from({ length: 20 }, (_, index) => ({
    wallMs: index + 1, cpuMs: index + 2, peakRssKiB: 100 + index, diskBytes: index + 10,
    phaseTimingsMs: { total: index + 1, ...(index === 0 ? { rare: 50 } : {}) },
  })).reverse();
  const metrics = summarize(samples);
  assert.deepEqual(metrics.wallMs, { p50: 10, p95: 19, max: 20 });
  assert.deepEqual(metrics.peakRssKiB, { p50: 109, p95: 118, max: 119 });
  assert.deepEqual(metrics.phaseTimingsMs.rare, { count: 1, p50: 50, p95: 50, max: 50 });
  assert.deepEqual(metrics.diskBytes, { p50: 19, p95: 28, max: 29 });
});

test("fixture hashes represent identical source bytes and a single fixed edit", () => {
  const fixture = createFixture(3);
  const same = createFixture(3);
  assert.equal(fixture.sha256, same.sha256);
  assert.notEqual(fixture.sha256, createFixture(4).sha256);
  assert.equal(fixture.sourceFiles, 7);
  assert.equal(fixture.files.size, 8);
  assert.equal(fixture.editPath, "src/view0.tsx");
  assert.notEqual(fixture.editSource, fixture.files.get(fixture.editPath));
  assert.equal(fixture.editSource.length, fixture.files.get(fixture.editPath).length);
  const edits = Array.from({ length: 100 }, (_, i) => fixture.editSourceFor(i));
  assert.equal(new Set(edits).size, 100);
  assert(edits.every(source => source.length === fixture.editSource.length && source !== fixture.files.get(fixture.editPath)));
});


test("requested semantic precision is proven by the actual setup response", () => {
  const provider = { type: "builtin-local", model: "test-model", revision: "test-revision", dimensions: 384 };
  const payload = value => JSON.stringify({ action: "setup", result: { status: "configured", provider: value, probe: { dimensions: value.dimensions } } });
  assert.equal(parseSemanticSetup(payload(provider), "fp32").provider.model, "test-model");
  assert.equal(parseSemanticSetup(payload({ ...provider, precision: "q8" }), "q8").provider.precision, "q8");
  assert.throws(() => parseSemanticSetup(payload(provider), "q8"), /precision/);
  assert.throws(() => parseSemanticSetup(payload({ ...provider, precision: "q8" }), "fp32"), /precision/);
});
