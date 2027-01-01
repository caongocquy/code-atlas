import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { indexRepository, reindexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import type { ProgressRunner } from "../src/core/progress/progress.types.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";

const count = 12;
const originalReadFile = fs.readFile;

async function fixture(body: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "atlas-bounded-source-read-"));
  try {
    for (let i = 0; i < count; i++) {
      await fs.writeFile(path.join(root, `f${String(i).padStart(2, "0")}.ts`), `export function f${i}() { return ${i}; }\n`);
    }
    await body(await fs.realpath(root));
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function snapshot(root: string) {
  const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"), { readOnly: true });
  try {
    const id = getRepositoryIdentity(root).id;
    const graph = store.loadGraph(id);
    const sortJson = <T>(values: T[]) => [...values].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return {
      active: store.getActiveGenerationId(id),
      graph: { nodes: sortJson(graph.nodes), edges: sortJson(graph.edges) },
      graphStates: [...store.getFileCapabilityStates(id, "graph")].map(([file, state]) => ({ file, hash: state.fileHash, count: state.itemCount })).sort((a, b) => a.file.localeCompare(b.file)),
      lexicalStates: [...store.getFileCapabilityStates(id, "lexical")].map(([file, state]) => ({ file, hash: state.fileHash, count: state.itemCount })).sort((a, b) => a.file.localeCompare(b.file)),
    };
  } finally {
    store.close();
  }
}

async function observeReads<T>(root: string, run: (progress: ProgressRunner) => Promise<T>, onRead?: (file: string) => void | Promise<void>) {
  const started: string[] = [];
  const updates: number[] = [];
  let reading = false;
  let active = 0;
  let peak = 0;
  const progress: ProgressRunner = {
    update(message) {
      const match = /^Reading source files — (\d+)\/(\d+)$/.exec(message);
      reading = match !== null && match[1] !== match[2];
      if (match) updates.push(Number(match[1]));
    },
    async run(_title, work) { return await work({ update() {}, setProgress() {} }); },
    async runAll(tasks) { for (const task of tasks) await task.work({ update() {}, setProgress() {} }); },
  };
  fs.readFile = (async (input: string, ...args: unknown[]) => {
    if (!reading || typeof input !== "string" || path.relative(root, path.dirname(input)) !== "" || !/^f\d\d\.ts$/.test(path.basename(input))) {
      return (originalReadFile as (...args: unknown[]) => Promise<unknown>)(input, ...args);
    }
    const file = path.basename(input);
    started.push(file);
    active++;
    peak = Math.max(active, peak);
    try {
      await delay(file === "f00.ts" ? 25 : 3);
      await onRead?.(file);
      return (originalReadFile as (...args: unknown[]) => Promise<unknown>)(input, ...args);
    } finally {
      active--;
    }
  }) as typeof fs.readFile;
  try {
    const outcome = await run(progress);
    assert.equal(active, 0, "Every started source read must settle before return");
    return { outcome, peak, started, updates };
  } finally {
    fs.readFile = originalReadFile;
  }
}

async function edit(root: string) {
  await fs.writeFile(path.join(root, "f11.ts"), "export function f11() { return 99; }\n");
}

test("only changed sync overlaps bounded source reads and preserves deterministic progress and clean rebuild", async () => fixture(async root => {
  const cold = await observeReads(root, progress => indexRepository(root, { skipGit: true, progress }));
  assert.equal(cold.outcome.kind, "published");
  assert.equal(cold.peak, 1, "Cold index does not use new concurrency");
  const noOp = await observeReads(root, progress => syncRepository(root, { skipGit: true, progress }));
  assert.equal(noOp.outcome.kind, "published");
  assert.equal(noOp.peak, 0);
  await edit(root);
  const incremental = await observeReads(root, progress => syncRepository(root, { skipGit: true, progress }));
  assert.equal(incremental.outcome.kind, "published");
  assert(incremental.peak > 1 && incremental.peak <= 8, `Bounded overlap was ${incremental.peak}`);
  assert.deepEqual(incremental.started, Array.from({ length: count }, (_, i) => `f${String(i).padStart(2, "0")}.ts`));
  assert.deepEqual(incremental.updates, Array.from({ length: count + 1 }, (_, i) => i));
  const after = snapshot(root);
  const rebuilt = await observeReads(root, progress => reindexRepository(root, { skipGit: true, progress }));
  assert.equal(rebuilt.outcome.kind, "published");
  assert.equal(rebuilt.peak, 1, "Explicit reindex keeps sequential reads");
  const clean = snapshot(root);
  assert.notEqual(clean.active, after.active);
  assert.deepEqual(clean.graph, after.graph);
  assert.deepEqual(clean.graphStates, after.graphStates);
  assert.deepEqual(clean.lexicalStates, after.lexicalStates);
}));

test("incremental source read errors drain the bounded batch in input order without publishing", async () => fixture(async root => {
  assert.equal((await indexRepository(root, { skipGit: true })).kind, "published");
  const before = snapshot(root);
  await edit(root);
  const measured = await observeReads(root, progress => syncRepository(root, { skipGit: true, progress }), file => {
    if (file === "f00.ts" || file === "f01.ts") throw new Error(`read-failed-${file}`);
  });
  assert(measured.outcome.kind === "failed");
  assert.equal(measured.outcome.failure.kind, "infrastructure_failure");
  assert.match(measured.outcome.failure.message, /read-failed-f00\.ts/);
  assert.equal(measured.started.length, 8, "Exactly one bounded batch started");
  assert.deepEqual(snapshot(root), before);
  assert.equal((await syncRepository(root, { skipGit: true })).kind, "published");
}));

test("incremental cancellation drains current source reads, preserves last-good generation and retries", async () => fixture(async root => {
  assert.equal((await indexRepository(root, { skipGit: true })).kind, "published");
  const before = snapshot(root);
  await edit(root);
  const controller = new AbortController();
  const measured = await observeReads(root, progress => syncRepository(root, { skipGit: true, signal: controller.signal, progress }), () => {
    controller.abort();
  });
  assert(measured.outcome.kind === "failed");
  assert.equal(measured.outcome.failure.kind, "cancelled");
  assert.equal(measured.started.length, 8, "Exactly one bounded batch started");
  assert.deepEqual(snapshot(root), before);
  assert.equal((await syncRepository(root, { skipGit: true })).kind, "published");
}));

test("a cached source changed after hashing is rejected during incremental materialization", async () => fixture(async root => {
  assert.equal((await indexRepository(root, { skipGit: true })).kind, "published");
  const before = snapshot(root);
  await edit(root);
  const measured = await observeReads(root, progress => syncRepository(root, { skipGit: true, progress }), async file => {
    if (file === "f00.ts") await fs.writeFile(path.join(root, file), "export function f0() { return 100; }\n");
  });
  assert(measured.outcome.kind === "failed");
  assert.equal(measured.outcome.failure.kind, "source_race");
  assert.match(measured.outcome.failure.message, /f00\.ts/);
  assert.deepEqual(snapshot(root), before);
  assert.equal((await syncRepository(root, { skipGit: true })).kind, "published");
  assert.notEqual(snapshot(root).active, before.active);
}));
