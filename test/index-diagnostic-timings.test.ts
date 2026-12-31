import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { indexRepository } from "../src/core/indexing/index-pipeline.service.js";

test("index phase timings are opt-in and report the bounded pipeline phases", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase-timings-"));

  try {
    await writeFile(path.join(repoPath, "source.ts"), "export function source() { return true; }\n");

    const ordinary = await indexRepository(repoPath, { skipGit: true });
    assert.equal(ordinary.kind, "published");
    assert.equal("phaseTimingsMs" in ordinary, false);

    await rm(path.join(repoPath, ".codeatlas"), { recursive: true, force: true });
    const measured = await indexRepository(repoPath, { skipGit: true, diagnosticTimings: true });
    assert.equal(measured.kind, "published");
    if (measured.kind !== "published") return;

    assert.deepEqual(Object.keys(measured.phaseTimingsMs ?? {}).sort(), [
      "frameworkDetection",
      "frameworkMaterialization",
      "frameworkPersistence",
      "generationPublish",
      "metadataFileStates",
      "transactionCommit",
      "graphAssembly",
      "graphPersistence",
      "hash",
      "lexicalBuild",
      "lexicalPersistence",
      "parseFacts",
      "publishFinalize",
      "resolutionPreparation",
      "resolveIndexedUnits",
      "scan",
      "total",
      "unattributed",
    ].sort());
    for (const elapsedMs of Object.values(measured.phaseTimingsMs ?? {})) {
      assert.equal(Number.isFinite(elapsedMs) && elapsedMs >= 0, true);
    }
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("indexing rejects unknown options and extra paths before touching the repository", async () => {
  const { spawnSync } = await import("node:child_process");
  const { existsSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const root = await mkdtemp(path.join(tmpdir(), "atlas-index-args-"));
  const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", loader, path.resolve("src/cli.ts"), ...args], { cwd: root, encoding: "utf8", timeout: 15_000 });
  try {
    await writeFile(path.join(root, "a.ts"), "export function a() { return 1; }\n");
    for (const args of [["index", "--diagnostic-timing"], ["sync", "--unrecognized"], ["reindex", ".", "."]]) {
      const result = run(...args, "--json");
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(JSON.parse(result.stdout).error, /Unknown option|one repository path/);
      if (args.includes("--diagnostic-timing")) assert.match(JSON.parse(result.stdout).error, /--diagnostic-timings\b/);
      assert.equal(existsSync(path.join(root, ".codeatlas")), false);
    }
    const valid = run("index", ".", "--json", "--diagnostic-timings");
    assert.equal(valid.status, 0, valid.stdout + valid.stderr);
    assert.equal(JSON.parse(valid.stdout).kind, "published");
    assert.match(valid.stderr, /CODEATLAS_PHASE_TIMINGS_MS=/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
