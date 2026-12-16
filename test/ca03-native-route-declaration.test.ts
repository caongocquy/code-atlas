import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { decodeFacts, encodeFacts } from "../src/core/facts/facts-codec.js";
import { extractParsedFacts } from "../src/core/facts/facts-extractor.js";
import { loadIndexedGraphReadOnly } from "../src/core/graph/indexed-graph.service.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { createFileHash } from "../src/core/repository/file-hash.js";
import { FACTS_SCHEMA_VERSION, FACTS_VERSION } from "../src/core/repository/index-version.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";
import { expectation } from "./helpers/phase14b-facts.js";

const factory = 'import { createBrowserRouter } from "react-router";';
const declaration = 'export const router = createBrowserRouter([{path:"/orders",children:[{path:":orderId",lazy:()=>import("./OrderRoute")}]}]);';
const source = `${factory}\n${declaration}`;

function parsed(input = source, language: "javascript" | "typescript" | "tsx" = "tsx") {
  const extension = { javascript: "js", typescript: "ts", tsx: "tsx" }[language];
  const result = extractParsedFacts({
    language, filePath: `routes.${extension}`, source: input,
    contentHash: createFileHash(input), factsVersion: FACTS_VERSION, factsSchemaVersion: FACTS_SCHEMA_VERSION,
  });
  assert.equal(result.kind, "facts");
  return result.facts;
}

test("native route declaration attests direct grammar edges without resolving any component", () => {
  for (const language of ["javascript", "typescript", "tsx"] as const) {
    for (const input of [source, source.replace("[{path:", "[/* literal */{path:"), source.replace("}]}]", "},]},]")]) {
      const facts = parsed(input, language);
      const attested = facts.reactRouterDeclaration;
      assert.ok(attested, input);
      assert.equal(facts.parseStatus, "complete");
      assert.equal(attested.path, "/orders/:orderId");
      assert.equal(attested.moduleSpecifier, "./OrderRoute");
      assert.equal(attested.factoryImportId, facts.imports[0]?.localId);
      const { startLine, endLine, startColumn, endColumn } = attested.lazyImportRange;
      assert.equal(startLine, 2);
      assert.equal(endLine, startLine);
      assert.equal(input.split("\n")[1]?.slice(startColumn, endColumn), 'import("./OrderRoute")');
    }
  }
});

test("flattened lookalikes and missing value-import evidence do not attest", () => {
  for (const input of [
    source.replace('path:"/orders"', 'path:void "/orders"'),
    source.replace("()=>import", "()=>void import"),
    source.replace('()=>import("./OrderRoute")', '()=>{ import("./OrderRoute"); }'),
    source.replace("()=>import", "async()=>import"),
    source.replace('[{path:"/orders"', '[,{path:"/orders"'),
    source.replace('children:[{', 'children:[,{'),
    source.replace('createBrowserRouter([', 'false && createBrowserRouter(['),
    source.replace('()=>import("./OrderRoute")', '()=>import("./OrderRoute", {})'),
    source.replace('path:":orderId"', 'path:":orderId", path:":alias"'),
    source.replace('path:":orderId"', '["path"]:":orderId"'),
    source.replace('"/orders"', '"/ord\\u0065rs"'),
    source.replace("import {", "import type {"),
    source.replace("{ createBrowserRouter", "{ type createBrowserRouter"),
    source.replace('"react-router"', '"./router-shim"'),
    source.replace("createBrowserRouter }", "createBrowserRouter as routerFactory }"),
    source + "\nconst other = createBrowserRouter([]);",
    source + "\nconst createBrowserRouter = 1;",
    source + "\nfunction createBrowserRouter() {}",
    source + "\nclass createBrowserRouter {}",
    source + "\nenum createBrowserRouter { A }",
    source + "\nconst { createBrowserRouter } = other;",
    source + "\nconst { p: createBrowserRouter } = other;",
    source + "\nconst [createBrowserRouter] = other;",
    source + "\nconst create\\u0042rowserRouter = other;",
    source + "\nif (flag) { var createBrowserRouter; }",
    source + "\nconst broken = ;",
  ]) {
    assert.equal(parsed(input).reactRouterDeclaration, undefined, input);
  }
});

test("the codec preserves new declaration evidence without inventing it for old blobs", () => {
  const facts = parsed();
  const { reactRouterDeclaration: attested, ...old } = facts;
  assert.ok(attested);
  const expect = expectation(facts);
  const fresh = decodeFacts(encodeFacts(facts), expect);
  assert.equal(fresh.kind, "hit");
  assert.deepEqual(fresh.facts.reactRouterDeclaration, attested);
  const legacy = decodeFacts(encodeFacts(old), expect);
  assert.equal(legacy.kind, "hit");
  assert.equal(legacy.facts.reactRouterDeclaration, undefined);
  for (const malformed of [
    null, { ...attested, path: "/orders/:orderId/*" }, { ...attested, moduleSpecifier: "./../secret" },
    { ...attested, factoryImportId: "import:9999" }, { ...attested, lazyImportRange: { startLine: 2, endLine: 2 } },
    { ...attested, lazyImportRange: attested.routeRange },
    { ...attested, lazyImportRange: { ...attested.lazyImportRange, startColumn: attested.lazyImportRange.startColumn + 1 } },
  ]) {
    assert.deepEqual(decodeFacts(JSON.stringify({ ...old, reactRouterDeclaration: malformed }), expect),
      { kind: "miss", reason: "schema_mismatch" });
  }
  for (const altered of [
    { ...facts, parseStatus: "deterministic_partial" },
    { ...facts, imports: facts.imports.map(item => ({ ...item, isTypeOnly: true })) },
  ]) {
    assert.deepEqual(decodeFacts(JSON.stringify(altered), expect), { kind: "miss", reason: "schema_mismatch" });
  }
});

test("real SQLite keeps old facts unattested and writes fresh declaration evidence on reparse", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ca03-native-decl-"));
  const file = path.join(root, "routes.tsx");
  const database = path.join(root, ".codeatlas", "atlas.db");
  try {
    await writeFile(file, source);
    const fresh = parsed();
    const { reactRouterDeclaration: _newEvidence, ...old } = fresh;
    const writer = new AtlasStore(database);
    try { writer.putFactBlob(expectation(old).key, old); } finally { writer.close(); }
    const read = (facts: ReturnType<typeof parsed>) => {
      const reader = new AtlasStore(database, { readOnly: true });
      try {
        const expect = expectation(facts);
        const hit = decodeFacts(reader.getFactBlob(expect.key), expect);
        assert.equal(hit.kind, "hit");
        return hit.facts.reactRouterDeclaration;
      } finally { reader.close(); }
    };
    const indexed = await indexRepository(root, { skipGit: true });
    assert.equal(indexed.kind, "published", JSON.stringify(indexed));
    assert.equal(read(fresh), undefined);
    const changed = source + "\nexport const edited = true;\n";
    await writeFile(file, changed);
    const synced = await syncRepository(root, { skipGit: true });
    assert.equal(synced.kind, "published", JSON.stringify(synced));
    assert.equal(read(parsed(changed))?.path, "/orders/:orderId");
    const graph = await loadIndexedGraphReadOnly(root);
    assert.ok(!JSON.stringify(graph.framework).includes("/orders/:orderId"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
