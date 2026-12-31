import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { parseCodeAtlasRepositoryConfig } from "../src/core/config/codeatlas-config.js";
import { scanRepo } from "../src/core/repository/repository-files.js";
import { scanModuleConfigFiles } from "../src/core/indexing/filesystem-change-detector.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { getRepositoryStatus } from "../src/core/repository/repository-status.service.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";

const limit = 512 * 1024;
async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "atlas-scan-policy-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}
async function put(root: string, file: string, source: string) {
  const absolute = path.join(root, file);
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, source);
}
async function files(root: string) {
  return (await scanRepo(root)).map(file => path.relative(root, file).split(path.sep).join("/"));
}

test("source cap is byte-exact; status reports skipped files before indexing", async () => fixture(async root => {
  await put(root, "exact.md", "é".repeat(limit / 2));
  await put(root, "over.md", "é".repeat(limit / 2) + "a");
  await put(root, "keep.ts", "export const a = 1;");
  assert.deepEqual(await files(root), ["exact.md", "keep.ts"]);
  const status = await getRepositoryStatus(root);
  assert.equal(status.indexState, "not_indexed");
  assert.equal(status.repository.sourceFiles, 2);
  assert.deepEqual(status.scan, { maxSourceFileBytes: limit, skippedLargeFileCount: 1, skippedLargeFiles: [{ path: "over.md", bytes: limit + 1 }] });
}));

test("source cap override is a positive safe integer and applies on next scan", async () => fixture(async root => {
  for (const value of [0, -1, 0.5, "524288", null, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseCodeAtlasRepositoryConfig({ version: 1, maxSourceFileBytes: value }), /maxSourceFileBytes.*positive integer/);
  }
  await put(root, "big.ts", " ".repeat(limit + 1));
  await put(root, "codeatlas.config.json", JSON.stringify({version: 1, maxSourceFileBytes: 2 * 1024 * 1024}));
  assert.deepEqual(await files(root), ["big.ts"]);
}));

test("nested gitignore rules are relative, precede ancestors, preserve escapes, and never revive pruned parents", async () => fixture(async root => {
  await put(root, ".gitignore", "ignored/\n*.gen.ts\nwork/reopen/\n");
  await put(root, "work/.gitignore", "!keep.gen.ts\n!reopen/\n/root.ts\ncache/\n\\#literal.ts\n\\!literal.ts\n");
  await put(root, "work/sub/.gitignore", "!root.ts\nlocal.ts\n");
  await put(root, "ignored/.gitignore", "!reveal.ts\n");
  for (const file of ["root.ts", "keep.gen.ts", "work/keep.gen.ts", "work/root.ts", "work/sub/root.ts", "work/sub/local.ts", "work/cache/secret.ts", "work/reopen/keep.ts", "work/#literal.ts", "work/!literal.ts", "ignored/reveal.ts", "other/cache/keep.ts", "work/cache/package.json", "work/package.json"]) await put(root, file, "x");
  await put(root, "weird[dir]/.gitignore", "local.ts\n");
  await put(root, "weird[dir]/local.ts", "x");
  await put(root, "weirdd/local.ts", "x");
  assert.deepEqual(await files(root), ["other/cache/keep.ts", "root.ts", "weirdd/local.ts", "work/keep.gen.ts", "work/reopen/keep.ts", "work/sub/root.ts"]);
  assert.deepEqual((await scanModuleConfigFiles(root)).sort(), [".gitignore", "weird[dir]/.gitignore", "work/.gitignore", "work/package.json", "work/sub/.gitignore"]);
  // Git is the oracle for ignore rules only; Atlas applies the same patterns even to tracked sources.
  execFileSync("git", ["init", "-q", root]);
  for (const file of ["work/keep.gen.ts", "work/reopen/keep.ts", "work/sub/root.ts"]) {
    assert.throws(() => execFileSync("git", ["-C", root, "check-ignore", "-q", file]), { status: 1 });
  }
}));

test("nested generated-store exception is not applied; root exception remains intact", async () => fixture(async root => {
  await put(root, ".gitignore", "*\n!.gitignore\n");
  await put(root, "nested/.gitignore", "*\n!.gitignore\n");
  await put(root, "nested/hidden.ts", "x");
  await put(root, "root.ts", "x");
  assert.deepEqual(await files(root), ["root.ts"]);
}));

test("nested ignore symlink is not followed", async () => fixture(async root => {
  await put(root, "base.ignore", "*.ts\n");
  await put(root, "nested/keep.ts", "x");
  try { await symlink(path.join(root,"base.ignore"), path.join(root,"nested/.gitignore")); }
  catch (error) { if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return; throw error; }
  assert.deepEqual(await files(root), ["nested/keep.ts"]);
}));

test("size cap and nested ignore changes remove and restore indexed source with fresh graph and lexical membership", async () => fixture(async root => {
  const body = "export const largeSymbol = 1;\n";
  await put(root, "src/big.ts", body.padEnd(limit + 1, " "));
  await put(root, "src/small.ts", "export const smallSymbol = 1;");
  await put(root, "codeatlas.config.json", JSON.stringify({version: 1, maxSourceFileBytes: limit * 2}));
  const before = await indexRepository(root, {skipGit: true});
  assert.equal(before.kind, "published");
  assert.equal((await getRepositoryStatus(root)).indexState, "current");
  async function assertMembership(expected: boolean) {
    const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"), { readOnly: true });
    try {
      const repoId = getRepositoryIdentity(root).id;
      assert.equal(store.getGenerationManifest(repoId)?.files.some(file => file.relativePath === "src/big.ts"), expected);
      assert.equal(store.getFileCapabilityStates(repoId, "lexical").has("src/big.ts"), expected);
    } finally { store.close(); }
  }
  await assertMembership(true);
  await put(root, "codeatlas.config.json", JSON.stringify({version: 1}));
  assert.equal((await getRepositoryStatus(root)).indexState, "stale");
  const removed = await syncRepository(root, {skipGit: true});
  assert.equal(removed.kind, "published");
  if (removed.kind === "published") assert.deepEqual(removed.scan.skippedLargeFiles, [{ path: "src/big.ts", bytes: limit + 1 }]);
  await assertMembership(false);
  assert.equal((await getRepositoryStatus(root)).indexState, "current");
  const noop = await syncRepository(root, {skipGit: true});
  assert.equal(noop.kind, "published");
  if (removed.kind === "published" && noop.kind === "published") {
    assert.equal(noop.generationId, removed.generationId);
    assert.deepEqual(noop.scan, removed.scan);
  }
  await put(root, "codeatlas.config.json", JSON.stringify({version: 1, maxSourceFileBytes: limit * 2}));
  assert.equal((await getRepositoryStatus(root)).indexState, "stale");
  assert.equal((await syncRepository(root, {skipGit: true})).kind, "published");
  await assertMembership(true);
  await put(root, "src/.gitignore", "big.ts\n");
  assert.equal((await getRepositoryStatus(root)).indexState, "stale");
  assert.equal((await syncRepository(root, {skipGit: true})).kind, "published");
  await assertMembership(false);
  await put(root, "src/.gitignore", "!big.ts\n");
  assert.equal((await syncRepository(root, {skipGit: true})).kind, "published");
  await assertMembership(true);
  assert.equal((await getRepositoryStatus(root)).indexState, "current");
}));

test("source/config overlap retains config facts but never keeps stale source membership", async () => fixture(async root => {
  await put(root, "package.json", '{"devDependencies":{"next":"^14.1.0"}}');
  await put(root, "website/next.config.js", "module.exports = {};\n" + " ".repeat(100));
  await put(root, "website/app/page.tsx", "export default function Page(){return <div/>;}");
  const config = {version: 1, framework: {next: {applicationRoots: [{path: "website", packageJson: "package.json"}]}}};
  await put(root, "codeatlas.config.json", JSON.stringify(config));
  assert.equal((await indexRepository(root, {skipGit: true})).kind, "published");
  await put(root, "codeatlas.config.json", JSON.stringify({...config, maxSourceFileBytes: 64}));
  assert.equal((await getRepositoryStatus(root)).indexState, "stale");
  const synced = await syncRepository(root, {skipGit: true});
  assert.equal(synced.kind, "published", synced.kind === "failed" ? synced.failure.message : "");
  const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"), {readOnly: true});
  try {
    const repoId = getRepositoryIdentity(root).id;
    assert.ok(!store.getGenerationManifest(repoId)?.files.some(file => file.relativePath === "website/next.config.js"));
    assert.equal(store.getFileCapabilityStates(repoId, "lexical").has("website/next.config.js"), false);
    assert.equal(store.getFileCapabilityStates(repoId, "graph").has("website/next.config.js"), true);
  } finally { store.close(); }
  assert.equal((await getRepositoryStatus(root)).indexState, "current");
}));
