import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = path.resolve("src/cli.ts");
const execute = promisify(execFile);

test("CLI creates opt-in cache and MCP hybrid retrieval remains exact with cache and fallback", async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "atlas-sidecar-mcp-"));
  const endpoint = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const value = JSON.parse(raw);
    const inputs = Array.isArray(value.input) ? value.input : [value.input];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: inputs.map((_input: unknown, index: number) => ({ index, embedding: [1, 0] })) }));
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  const address = endpoint.address();
  assert.ok(address && typeof address !== "string");
  const env = Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined));
  const on = { ...env, CODEATLAS_VECTOR_SIDECAR: "1" };
  const off = { ...env, CODEATLAS_VECTOR_SIDECAR: "0" };
  async function search(enabled: boolean, query = "targetSymbol") {
    const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx/esm", cli, "mcp"], cwd: path.resolve("."), env: enabled ? on : off, stderr: "pipe" });
    const client = new Client({ name: "sidecar-test", version: "1" });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: "search_code", arguments: { repoPath: root, query, mode: "hybrid", limit: 5 } });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      assert.ok(result.structuredContent, JSON.stringify(result));
      return result.structuredContent;
    } finally { await client.close(); }
  }
  try {
    await fs.writeFile(path.join(root, "entry.ts"), "export function targetSymbol() { return 'value'; }\nexport function otherSymbol() { return 'other'; }\n");
    await fs.writeFile(path.join(root, "codeatlas.config.json"), JSON.stringify({ version: 1, semantic: { enabled: true, provider: { type: "openai-compatible", baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "fixture", dimensions: 2 } } }));
    const indexed = await execute(process.execPath, ["--import", "tsx/esm", cli, "index", root, "--skip-git", "--json"], { env: on });
    const publication = JSON.parse(indexed.stdout);
    assert.equal(publication.kind, "published", indexed.stdout);
    const state = path.join(root, ".codeatlas");
    assert.ok(!(await fs.readdir(state)).some(name => /-wal$|-shm$/.test(name)), "CLI closed WAL before immutable reader");
    const sql = new DatabaseSync(`${pathToFileURL(path.join(state, "atlas.db")).href}?immutable=1`, { readOnly: true });
    try { assert.ok(sql.prepare("SELECT token FROM semantic_vector_sidecars").get()); } finally { sql.close(); }
    const artifact = (await fs.readdir(state)).find(f => f.endsWith(".vectors"));
    assert.ok(artifact);
    async function snapshot() {
      const entries = (await fs.readdir(state)).sort();
      return Promise.all(entries.map(async name => ({ name, digest: (await fs.stat(path.join(state,name))).isFile() ? createHash("sha256").update(await fs.readFile(path.join(state,name))).digest("hex") : null })));
    }
    const before = await snapshot();
    assert.ok(!before.some(item => /-wal$|-shm$/.test(item.name)));
    // Punctuation-only query bypasses pre-existing lexical ensureRepository writes,
    // exercising the real MCP vector provider on a fresh immutable database.
    const vectorOnly = await search(false, "!");
    assert.match(JSON.stringify(vectorOnly), /targetSymbol/);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await search(true, "!"), vectorOnly);
    assert.deepEqual(await snapshot(), before);
    // Existing lexical work writes repository metadata irrespective of cache mode.
    const expected = await search(false);
    assert.match(JSON.stringify(expected), /targetSymbol/);
    assert.deepEqual(await search(true), expected);
    assert.deepEqual((await snapshot()).filter(item => item.name !== "atlas.db"), before.filter(item => item.name !== "atlas.db"));
    await fs.writeFile(path.join(state, artifact), "bad cache");
    assert.deepEqual(await search(true), expected);
  } finally {
    endpoint.closeAllConnections();
    endpoint.close();
    await once(endpoint, "close");
    await fs.rm(root, { recursive: true, force: true });
  }
});
