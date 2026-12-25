import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { extractParsedFacts } from "../src/core/facts/facts-extractor.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { codeChunksFromFacts, type IndexedSourceUnit } from "../src/core/indexing/indexing.types.js";
import { toLexicalDocumentsFromFacts } from "../src/core/lexical/lexical-index.service.js";
import { searchLexical } from "../src/core/lexical/lexical-search.service.js";
import { searchableIdentifier } from "../src/core/lexical/searchable-identifier.js";
import { createFileHash } from "../src/core/repository/file-hash.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { FACTS_SCHEMA_VERSION, FACTS_VERSION } from "../src/core/repository/index-version.js";
import { inspectHybridSearch } from "../src/core/retrieval/hybrid-search.service.js";
import type { EmbeddingProvider } from "../src/core/semantic/embedding-provider.js";
import { splitLargeSymbol } from "../src/core/semantic/split-symbol.js";
import type { VectorStore } from "../src/core/semantic/vector-store.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";

function unit(source: string, relativePath = "sample.js", language: "javascript" | "typescript" = "javascript"): IndexedSourceUnit {
  const result = extractParsedFacts({
    source, filePath: relativePath, language, contentHash: createFileHash(source),
    factsVersion: FACTS_VERSION, factsSchemaVersion: FACTS_SCHEMA_VERSION,
  });
  if (result.kind !== "facts") throw result.error;
  return { source, relativePath, facts: result.facts };
}

test("static member assignment names annotate exactly their canonical RHS callable documents", () => {
  const source = [
    "client.prototype.persist = function (value) { return value; };",
    "client.flush = (value) => value;",
    "client.cache_key = function named() { return 1; };",
    "client.flush = () => 2;",
    "function Container() { this.clear = () => 3; this.prototype.restart = () => 4; }",
    "client.nested.refresh = function () { return 5; };",
  ].join("\n");
  const input = unit(source);
  const originalFacts = structuredClone(input.facts);
  const chunks = codeChunksFromFacts(input).flatMap(splitLargeSymbol);
  const documents = toLexicalDocumentsFromFacts("repo", input);
  assert.deepEqual(input.facts, originalFacts);
  assert.equal(documents.length, chunks.length);
  assert.deepEqual(documents.filter((doc) => doc.assignedName).map((doc) => [doc.assignedName, doc.startLine]), [
    ["persist", 1], ["flush", 2], ["cache_key", 3], ["flush", 4], ["clear", 5], ["restart", 5], ["refresh", 6],
  ]);
  for (const doc of documents.filter((row) => row.assignedName)) {
    assert.ok(input.facts.members.some((member) => member.memberName === doc.assignedName && member.range.endLine <= doc.startLine!));
  }
  documents.forEach((doc, index) => {
    const chunk = chunks[index]!;
    assert.equal(doc.documentId, createHash("sha256").update([
      "repo", input.relativePath, chunk.symbolType, chunk.symbolName, chunk.startLine, chunk.endLine, chunk.part ?? 1, index,
    ].join("\0")).digest("hex"));
    assert.equal(doc.symbolName, searchableIdentifier(chunk.symbolName));
    assert.equal(doc.content, chunk.content);
    assert.equal(doc.startLine, chunk.startLine);
    assert.equal(doc.endLine, chunk.endLine);
  });
});

test("unsupported assignments, reads and callbacks do not invent aliases", () => {
  const input = unit([
    "client[key] = function () {};",
    "client['literal'] = () => 1;",
    "client[key].persist = () => 1;",
    "getClient().persist = () => 1;",
    "client.persist ||= function () {};",
    "client.persist = flag ? () => 1 : () => 2;",
    "consume(client.persist, () => 1);",
    "const alias = function () {};",
    "const obj = { persist: () => 1 };",
    "const text = 'client.persist = () => 1';",
    "// client.fake = () => 1;",
  ].join("\n"));
  assert.equal(input.facts.parseStatus, "complete");
  assert.ok(toLexicalDocumentsFromFacts("repo", input).every((doc) => doc.assignedName === undefined));
  const malformed = unit("client.persist = () => 1;\nfunction broken(");
  assert.notEqual(malformed.facts.parseStatus, "complete");
  assert.ok(toLexicalDocumentsFromFacts("repo", malformed).every((doc) => doc.assignedName === undefined));
  const local = unit("const local = () => 1;");
  assert.equal(local.facts.members.length, 0);
  assert.ok(toLexicalDocumentsFromFacts("repo", local).every((doc) => doc.assignedName === undefined));
  const ts = unit("client.persist = () => 1;", "sample.ts", "typescript");
  assert.ok(toLexicalDocumentsFromFacts("repo", ts).every((doc) => doc.assignedName === undefined));
});

test("large callable alias preserves one canonical document per original chunk", () => {
  const source = ["client.persist = function () {", ...Array.from({ length: 250 }, () => "  consume();"), "};"].join("\n");
  const input = unit(source);
  const chunks = codeChunksFromFacts(input).flatMap(splitLargeSymbol);
  const docs = toLexicalDocumentsFromFacts("repo", input);
  assert.equal(docs.length, chunks.length);
  assert.ok(docs.length > 1);
  assert.ok(docs.every((doc) => doc.assignedName === "persist"));
  assert.deepEqual(docs.map((doc) => [doc.startLine, doc.endLine]), chunks.map((chunk) => [chunk.startLine, chunk.endLine]));
});

const sources = {
  "a.js": "client.prototype.persist = function (value) { return value; };\nclient.cache_key = () => 9;\n",
  "b.js": "other.prototype.persist = () => 3;\nother.flush = () => 4;\nother.cacheXkey = () => 7;\n",
};
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "atlas-assigned-alias-"));
  await Promise.all(Object.entries(sources).map(([name, source]) => writeFile(path.join(root, name), source)));
  return root;
}
const versionBefore = "1.1.0";
function persisted(root: string) {
  const id = getRepositoryIdentity(root).id;
  const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"), { readOnly: true });
  try {
    return {
      id,
      graph: store.loadGraph(id),
      points: store.getActiveSemanticPoints(id, Object.keys(sources)),
      facts: store.getGenerationManifest(id)?.files.map(({ generationId: _generationId, ...file }) => file),
      semanticStates: [...store.getFileCapabilityStates(id, "semantic").entries()].map(([f, state]) => [f, state.generation, state.providerIdentity, state.itemCount]),
    };
  } finally { store.close(); }
}

test("old schema3 active index upgrades lexical only, preserves graph/vector/facts and alias copy/delete", async () => {
  const root = await fixture();
  let embedded = 0;
  const provider: EmbeddingProvider = {
    id: "alias-test", version: "1", dimensions: 2, isAvailable: async () => true,
    embedBatch: async (texts) => { embedded += texts.length; return texts.map(() => [1, 0]); },
  };
  const vectorStore: VectorStore = {
    id: "alias-test-vectors", isAvailable: async () => true, ensureCollection: async () => {},
    search: async () => [], count: async () => 0, getIndexedFileStates: async () => new Map(),
    upsert: async () => {}, deletePointIds: async () => {}, deleteFile: async () => {},
  };
  const options = { skipGit: true, includeSemantic: true, semanticProviders: { embeddingProvider: provider, vectorStore } };
  try {
    const first = await indexRepository(root, options);
    assert.equal(first.kind, "published");
    const before = persisted(root);
    const dbPath = path.join(root, ".codeatlas", "atlas.db");
    const db = new DatabaseSync(dbPath);
    let oldDocumentId: string;
    try {
      const doc = db.prepare("SELECT document_id FROM generation_lexical_documents WHERE generation_id = ? AND file = ? AND start_line = 1 AND symbol_name LIKE 'function_expression@%'").get(first.kind === "published" ? first.generationId : "", "a.js") as { document_id: string } | undefined;
      assert.ok(doc);
      oldDocumentId = doc.document_id;
      // Emulate the prior on-disk lexical schema and version, with actual active facts/graph/vectors intact.
      const columns = db.prepare("PRAGMA table_info(generation_lexical_documents)").all() as { name: string }[];
      if (columns.some((column) => column.name === "assigned_name")) db.exec("ALTER TABLE generation_lexical_documents DROP COLUMN assigned_name");
      db.prepare("UPDATE index_versions SET version = ? WHERE axis = 'lexical'").run(versionBefore);
      db.prepare("UPDATE file_capability_state SET version = ? WHERE capability = 'lexical'").run(versionBefore);
      db.prepare("UPDATE index_generations SET versions_json = json_set(versions_json, '$.derivedVersion', '1.1.0:1.0.1')").run();
      db.prepare("UPDATE index_manifests SET versions_json = json_set(versions_json, '$.derivedVersion', '1.1.0:1.0.1')").run();
      db.prepare("UPDATE repository_index_state SET active_derived_version = '1.1.0:1.0.1'").run();
      assert.equal((db.prepare("SELECT version FROM atlas_schema").get() as { version: string }).version, "3");
    } finally { db.close(); }
    const readonlyOld = new AtlasStore(dbPath, { readOnly: true });
    try {
      const rows = readonlyOld.searchLexical(before.id, "function*", 10);
      assert.ok(rows.length > 0);
      assert.ok(rows.every((row) => row.assignedName === undefined));
    }
    finally { readonlyOld.close(); }
    const count = embedded;
    const upgraded = await syncRepository(root, options);
    assert.equal(upgraded.kind, "published", upgraded.kind === "failed" ? upgraded.failure.message : "");
    if (upgraded.kind !== "published") return;
    assert.equal(upgraded.incrementalPlan.lexical.mode, "full");
    assert.equal(upgraded.incrementalPlan.graph.mode, "reuse");
    assert.equal(upgraded.counters.filesParsed, 0);
    assert.equal(upgraded.counters.filesResolved, 0);
    assert.equal(upgraded.counters.semanticUnitsEmbedded, 0);
    assert.equal(embedded, count);
    assert.deepEqual(persisted(root), before);
    const aliases = (await searchLexical("persist", 20, root)).filter((row) => row.assignedName === "persist");
    assert.equal(aliases.length, 2);
    assert.ok(aliases.every((row) => row.lexicalRankGroup === "bare-exact:persist" && row.score === 0));
    const exact = (await searchLexical("cache_key", 5, root))[0];
    assert.equal(exact?.assignedName, "cache_key");
    assert.ok(exact);
    assert.ok(exact.symbolName?.startsWith("arrow_function@"));
    // The named RHS occurrence, not a fabricated new graph symbol, is returned.
    assert.equal((await searchLexical("persist", 5, root, "a.js")).find((row) => row.assignedName === "persist")?.documentId, oldDocumentId);
    const same = await syncRepository(root, options);
    assert.equal(same.kind, "published");
    if (same.kind === "published") assert.equal(same.generationReused, true);
    assert.equal(embedded, count);
    await writeFile(path.join(root, "a.js"), "client.prototype.save = function (value) { return value; };\n");
    assert.equal((await syncRepository(root, options)).kind, "published");
    assert.equal((await searchLexical("persist", 20, root)).filter((row) => row.assignedName === "persist").length, 1);
    assert.equal((await searchLexical("flush", 20, root)).filter((row) => row.assignedName === "flush").length, 1);
    assert.ok((await searchLexical("save", 20, root)).some((row) => row.assignedName === "save"));
    await unlink(path.join(root, "b.js"));
    assert.equal((await syncRepository(root, options)).kind, "published");
    assert.ok(!(await searchLexical("persist", 20, root)).some((row) => row.assignedName === "persist"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("alias contributes lexical evidence without duplicating fused canonical occurrence", async () => {
  const root = await fixture();
  try {
    assert.equal((await indexRepository(root, { skipGit: true })).kind, "published");
    const lexical = (await searchLexical("cache_key", 5, root)).find((row) => row.assignedName === "cache_key");
    assert.ok(lexical);
    const original = persisted(root).graph.nodes.find((node) => node.file === lexical.file && node.startLine === lexical.startLine && node.type === lexical.symbolType);
    assert.ok(original);
    const provider: EmbeddingProvider = { id: "fake", version: "1", dimensions: 2, isAvailable: async () => true, embedBatch: async () => [[1, 0]] };
    const vectorStore: VectorStore = {
      id: "fake", isAvailable: async () => true, ensureCollection: async () => {},
      search: async () => [{ id: "one", score: 1, payload: { repoId: lexical.repoId, file: lexical.file, symbolName: original.name, symbolType: lexical.symbolType, startLine: lexical.startLine, endLine: lexical.endLine, content: lexical.content } }],
      count: async () => 0, getIndexedFileStates: async () => new Map(), upsert: async () => {}, deletePointIds: async () => {}, deleteFile: async () => {},
    };
    const fused = (await inspectHybridSearch("cache_key", 10, root, { embeddingProvider: provider, vectorStore, semanticState: "ready" })).fusedResults;
    const matching = fused.filter((row) => row.file === lexical.file && row.startLine === lexical.startLine && row.endLine === lexical.endLine);
    assert.equal(matching.length, 1);
    assert.equal(matching[0]?.assignedName, "cache_key");
    assert.equal(matching[0]?.symbolName, original.name);
    assert.ok(matching[0]?.vectorRank && matching[0]?.lexicalRank);
  } finally { await rm(root, { recursive: true, force: true }); }
});
