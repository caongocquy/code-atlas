import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractParsedFacts } from "../src/core/facts/facts-extractor.js";
import { decodeFacts, encodeFacts } from "../src/core/facts/facts-codec.js";
import { factBlobKey } from "../src/core/facts/facts-identity.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";
import { CURRENT_INDEX_VERSION_DOMAINS } from "../src/core/repository/index-version.js";

const positive = [
  "class First {",
  "  #work() { return 1; }",
  "  run() { return this.#work(); }",
  "}",
  "class Second {",
  "  #work() { return 2; }",
  "  run() { return this.#work(); }",
  "}",
].join("\n");
const negative = [
  "class Service {",
  "  #work() {}",
  "  static #staticWork() {}",
  "  static runStatic() { return this.#staticWork(); }",
  "  get #accessor() { return () => 1; }",
  "  #field = () => 1;",
  "  publicWork() {}",
  "  run() { this.#accessor(); this.#field(); this.publicWork(); }",
  "  nested() { return function () { return this.#work(); }; }",
  "  nestedArrow() { return () => this.#work(); }",
  "  read() { return this.#work; }",
  "}",
].join("\n");

function extract(source: string, language: "typescript" | "javascript" | "tsx" = "typescript") {
  const result = extractParsedFacts({ source, language, contentHash: "ca02-private-method", factsVersion: CURRENT_INDEX_VERSION_DOMAINS.factsVersion, factsSchemaVersion: CURRENT_INDEX_VERSION_DOMAINS.factsSchemaVersion });
  if (result.kind !== "facts") throw result.error;
  assert.equal(result.facts.parseStatus, "complete");
  return result.facts;
}

async function fixture(source: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ca02-private-this-"));
  await writeFile(path.join(root, "source.ts"), source);
  return root;
}

function calls(root: string) {
  const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"), { readOnly: true });
  try {
    const graph = store.loadGraph(getRepositoryIdentity(root).id);
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    return graph.edges.filter(edge => edge.type === "calls").map(edge => ({
      from: nodes.get(edge.from)?.qualifiedName,
      to: nodes.get(edge.to)?.qualifiedName,
      strategy: edge.resolution?.strategy,
      line: edge.resolution?.evidence[0]?.startLine,
      version: edge.resolution?.resolutionVersion,
    })).sort((a, b) => String(a.from).localeCompare(String(b.from)) || String(a.to).localeCompare(String(b.to)));
  } finally { store.close(); }
}

test("CA-02 extracts and round-trips exact private instance method ownership across ECMAScript grammars", () => {
  for (const language of ["typescript", "javascript", "tsx"] as const) {
    const facts = extract(positive, language);
    const proven = facts.members.filter(member => member.privateThisMethod);
    assert.equal(proven.length, 2, language);
    assert.notEqual(proven[0]?.privateThisMethod?.ownerScopeId, proven[1]?.privateThisMethod?.ownerScopeId);
    const expected = { key: factBlobKey(facts), contentHash: facts.contentHash, language: facts.language,
      parserIdentity: facts.parserIdentity, factsVersion: facts.factsVersion, factsSchemaVersion: facts.factsSchemaVersion };
    assert.equal(decodeFacts(encodeFacts(facts), expected).kind, "hit");
    const malformed = { ...facts, members: facts.members.map(member => member.privateThisMethod
      ? { ...member, privateThisMethod: { ownerScopeId: "bad", declarationRange: member.range } } : member) };
    assert.equal(decodeFacts(JSON.stringify(malformed), expected).kind, "miss");
    assert.equal(decodeFacts(encodeFacts({ ...facts, factsVersion: "3.1.5" }), expected).kind, "miss");
  }
});

test("CA-02 rejects private field/accessor/static calls, public dispatch, nested functions and member reads", () => {
  for (const language of ["typescript", "javascript", "tsx"] as const) {
    const facts = extract(negative, language);
    assert.equal(facts.members.filter(member => member.privateThisMethod).length, 0, language);
  }
});

test("CA-02 publishes private this calls to their exact class owner with provenance", async () => {
  const root = await fixture(positive);
  try {
    assert.equal((await indexRepository(root, { skipGit: true })).kind, "published");
    const expected = [
      { from: "First.run", to: "First.#work", strategy: "receiver-member", line: 3, version: CURRENT_INDEX_VERSION_DOMAINS.resolutionVersion },
      { from: "Second.run", to: "Second.#work", strategy: "receiver-member", line: 7, version: CURRENT_INDEX_VERSION_DOMAINS.resolutionVersion },
    ];
    assert.deepEqual(calls(root), expected);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("CA-02 publishes no speculative edges for unsupported private or public this receivers", async () => {
  const root = await fixture(negative);
  try {
    assert.equal((await indexRepository(root, { skipGit: true })).kind, "published");
    assert.deepEqual(calls(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("CA-02 private method target change agrees between sync and clean indexing", async () => {
  const changed = positive.replace("#work() { return 1; }", "#work() { return 1; }\n  #other() { return 3; }").replace("return this.#work();", "return this.#other();");
  const incremental = await fixture(positive), clean = await fixture(changed);
  try {
    assert.equal((await indexRepository(incremental, { skipGit: true })).kind, "published");
    await writeFile(path.join(incremental, "source.ts"), changed);
    assert.equal((await syncRepository(incremental, { skipGit: true })).kind, "published");
    assert.equal((await indexRepository(clean, { skipGit: true })).kind, "published");
    const actual = calls(incremental);
    assert.deepEqual(actual, calls(clean));
    assert.deepEqual(actual.map(edge => [edge.from, edge.to]), [["First.run", "First.#other"], ["Second.run", "Second.#work"]]);
  } finally {
    await rm(incremental, { recursive: true, force: true });
    await rm(clean, { recursive: true, force: true });
  }
});
