import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { decodeFacts, encodeFacts } from "../src/core/facts/facts-codec.js";
import { extractParsedFacts } from "../src/core/facts/facts-extractor.js";
import { createFileHash } from "../src/core/repository/file-hash.js";
import { FACTS_SCHEMA_VERSION, FACTS_VERSION } from "../src/core/repository/index-version.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";
import { expectation } from "./helpers/phase14b-facts.js";

const source = [
  'import { createBrowserRouter, type RouteObject, matchPath as match, type as typeValue } from "react-router";',
  'import type { RouteObject as Definition } from "react-router";',
  'import * as runtime from "react-router";',
  'import "./side-effect";',
].join("\n");

const attested = [
  ["createBrowserRouter", false], ["RouteObject", true], ["match", false], ["typeValue", false],
  ["Definition", true], ["runtime", undefined], [undefined, undefined],
];

function parsed(input = source) {
  const result = extractParsedFacts({
    language: "typescript",
    filePath: "router.ts",
    source: input,
    contentHash: createFileHash(input),
    factsVersion: FACTS_VERSION,
    factsSchemaVersion: FACTS_SCHEMA_VERSION,
  });
  assert.equal(result.kind, "facts");
  assert.equal(result.facts.parseStatus, "complete");
  return result.facts;
}

test("only parser-proven named ECMAScript imports attest type-vs-value syntax", () => {
  const facts = parsed();
  assert.deepEqual(facts.imports.map(({ localName, isTypeOnly }) => [localName, isTypeOnly]), attested);
  const codec = decodeFacts(encodeFacts(facts), expectation(facts));
  assert.equal(codec.kind, "hit");
  assert.deepEqual(codec.facts.imports, facts.imports);
  const first = facts.imports[0]!;
  const invalid = JSON.stringify({ ...facts, imports: [{ ...first, isTypeOnly: "false" }, ...facts.imports.slice(1)] });
  assert.equal(decodeFacts(invalid, expectation(facts)).kind, "miss");
  const unrecognized = JSON.stringify({ ...facts, imports: [{ ...first, kind: "default" }, ...facts.imports.slice(1)] });
  assert.equal(decodeFacts(unrecognized, expectation(facts)).kind, "miss");
});

test("fresh index persists evidence while old blobs remain unattested until source changes", async () => {
  for (const legacyCache of [false, true]) {
    const repoPath = await mkdtemp(path.join(tmpdir(), "ca03-named-import-"));
    try {
      const file = path.join(repoPath, "router.ts");
      const database = path.join(repoPath, ".codeatlas", "atlas.db");
      const fresh = parsed();
      await writeFile(file, source);
      if (legacyCache) {
        const legacy = { ...fresh, imports: fresh.imports.map(({ isTypeOnly: _unattested, ...entry }) => entry) };
        const store = new AtlasStore(database);
        try { store.putFactBlob(expectation(legacy).key, legacy); } finally { store.close(); }
      }
      const first = await indexRepository(repoPath, { skipGit: true });
      assert.equal(first.kind, "published", JSON.stringify(first));
      const loadPhases = (facts: ReturnType<typeof parsed>) => {
        const store = new AtlasStore(database, { readOnly: true });
        try {
          const expected = expectation(facts);
          const payload = store.getFactBlob(expected.key);
          assert.ok(payload);
          const result = decodeFacts(payload, expected);
          assert.equal(result.kind, "hit");
          return result.facts.imports.map(({ localName, isTypeOnly }) => [localName, isTypeOnly]);
        } finally { store.close(); }
      };
      assert.deepEqual(loadPhases(fresh), legacyCache ? attested.map(([name]) => [name, undefined]) : attested);
      const unchanged = await syncRepository(repoPath, { skipGit: true });
      assert.equal(unchanged.kind, "published", JSON.stringify(unchanged));
      assert.deepEqual(loadPhases(fresh), legacyCache ? attested.map(([name]) => [name, undefined]) : attested);

      if (legacyCache) {
        const changed = source + "\nexport const changed = 1;\n";
        await writeFile(file, changed);
        const delta = await syncRepository(repoPath, { skipGit: true });
        assert.equal(delta.kind, "published", JSON.stringify(delta));
        assert.deepEqual(loadPhases(parsed(changed)), attested);
      }
    } finally { await rm(repoPath, { recursive: true, force: true }); }
  }
});

test("parser-recovered named imports stay unattested", () => {
  const malformed = 'import { createBrowserRouter, , type RouteObject } from "react-router";';
  const result = extractParsedFacts({
    language: "typescript", filePath: "router.ts", source: malformed,
    contentHash: createFileHash(malformed), factsVersion: FACTS_VERSION, factsSchemaVersion: FACTS_SCHEMA_VERSION,
  });
  assert.equal(result.kind, "facts");
  assert.equal(result.facts.parseStatus, "deterministic_partial");
  assert.deepEqual(result.facts.imports.map(({ localName, isTypeOnly }) => [localName, isTypeOnly]),
    [["createBrowserRouter", undefined], ["RouteObject", undefined]]);
});
