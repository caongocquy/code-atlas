import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { indexRepository } from "../src/core/indexing/index-pipeline.service.js";

const expected = ["repository_status", "search_code", "get_symbol", "compile_task_context", "impact", "inspect_change"].sort();
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;
const cliPath = path.resolve("src/cli.ts");

async function connect(repoPath: string, advanced = false) {
  const client = new Client({ name: "compact-surface-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", loader, cliPath, "mcp"],
    cwd: repoPath,
    env: advanced ? { CODE_ATLAS_MCP_MODE: "advanced" } : {},
    stderr: "pipe",
  });
  await client.connect(transport);
  return client;
}

test("default stdio serves six usable everyday tools; advanced opts into the unchanged 41-tool contract", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "atlas-compact-mcp-"));
  let compact: Client | undefined;
  let advanced: Client | undefined;
  try {
    const source = path.join(repoPath, "source.ts");
    await writeFile(source, "export function target() { return 1; }\nexport function caller() { return target(); }\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repoPath });
    git("init", "-q");
    git("add", "source.ts");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    await indexRepository(repoPath, { skipGit: true });
    compact = await connect(repoPath);
    advanced = await connect(repoPath, true);
    assert.equal(compact.getServerVersion()?.name, "code-atlas");
    const compactList = await compact.listTools();
    const advancedList = await advanced.listTools();
    assert.deepEqual(compactList.tools.map(tool => tool.name).sort(), expected);
    assert.equal(advancedList.tools.length, 41);
    const compactBytes = Buffer.byteLength(JSON.stringify(compactList));
    const advancedBytes = Buffer.byteLength(JSON.stringify(advancedList));
    assert.ok(compactBytes <= advancedBytes * 0.25, `Compact tools/list: ${compactBytes} vs advanced: ${advancedBytes}`);
    for (const tool of compactList.tools) {
      const original = advancedList.tools.find(item => item.name === tool.name);
      assert.deepEqual(tool.inputSchema, original?.inputSchema, tool.name);
      assert.deepEqual(tool.annotations, original?.annotations, tool.name);
    }
    const call = async (client: Client, name: string, args: Record<string, unknown>, matcher: RegExp) => {
      const result = await client.callTool({ name, arguments: { repoPath, ...args } });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.match(JSON.stringify(result.structuredContent), matcher, name);
      return result.structuredContent;
    };
    await call(compact, "repository_status", {}, /ready/);
    await call(compact, "search_code", { query: "target" }, /target/);
    await call(compact, "get_symbol", { query: "target" }, /target/);
    await call(compact, "compile_task_context", { task: "Understand target", anchors: [{ kind: "symbol", name: "target" }] }, /source\.ts/);
    await call(compact, "impact", { query: "target" }, /caller/);
    await writeFile(source, "export function target() { return 2; }\nexport function caller() { return target(); }\n");
    await call(compact, "inspect_change", { mode: "working" }, /source\.ts/);
    // Advanced-only behavior remains available but cannot be called in compact mode.
    const hidden = await compact.callTool({ name: "index_repository", arguments: { repoPath, skipGit: true } });
    assert.equal(hidden.isError, true);
    await call(advanced, "find_callers", { query: "target" }, /caller/);
    await call(advanced, "affected_tests", { mode: "working" }, /mayBeIncomplete/);
  } finally {
    await compact?.close();
    await advanced?.close();
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("repository status bounds skipped large files and keeps complete counts and full detail", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "atlas-compact-scan-"));
  let compact: Client | undefined;
  let advanced: Client | undefined;
  try {
    await writeFile(path.join(repoPath, "codeatlas.config.json"), JSON.stringify({ version: 1, maxSourceFileBytes: 64 }));
    await writeFile(path.join(repoPath, "keep.ts"), "export const a = 1;");
    for (let i = 0; i < 25; i++) {
      await writeFile(path.join(repoPath, `large-${String(i).padStart(2, "0")}.ts`), "x".repeat(65));
    }
    compact = await connect(repoPath);
    advanced = await connect(repoPath, true);
    const scan = async (client: Client, detail?: "full") => {
      const response = await client.callTool({ name: "repository_status", arguments: { repoPath, ...(detail ? { detail } : {}) } });
      assert.notEqual(response.isError, true, JSON.stringify(response));
      return (response.structuredContent as { scan: { maxSourceFileBytes: number; skippedLargeFileCount: number; skippedLargeFiles: { path: string; bytes: number }[]; omitted?: Record<string, number>; truncated?: boolean; detailsAvailable?: boolean } }).scan;
    };
    const full = await scan(advanced, "full");
    assert.equal(full.skippedLargeFileCount, 25);
    assert.equal(full.skippedLargeFiles.length, 25);
    const bounded = await scan(compact);
    assert.equal(bounded.maxSourceFileBytes, 64);
    assert.equal(bounded.skippedLargeFileCount, 25);
    assert.deepEqual(bounded.skippedLargeFiles, full.skippedLargeFiles.slice(0, 20));
    assert.equal(bounded.truncated, true);
    assert.deepEqual(bounded.omitted, { skippedLargeFiles: 5 });
    assert.equal(bounded.detailsAvailable, true);
    assert.deepEqual(await scan(compact, "full"), full);
    assert.deepEqual(await scan(advanced), bounded);
  } finally {
    await compact?.close();
    await advanced?.close();
    await rm(repoPath, { recursive: true, force: true });
  }
});
