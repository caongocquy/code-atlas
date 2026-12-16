import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractParsedFacts } from "../src/core/facts/facts-extractor.js";
import { encodeFacts, decodeFacts } from "../src/core/facts/facts-codec.js";
import { factBlobKey } from "../src/core/facts/facts-identity.js";
import { CURRENT_INDEX_VERSION_DOMAINS } from "../src/core/repository/index-version.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";

const positive = [
  "const validateLimit = () => 1;",
  "const validateRateLimit = () => {",
  "  validateLimit();",
  "};",
  "function local() {",
  "  const validateLimit = () => 2;",
  "  return validateLimit();",
  "}",
  "const concise = () => validateLimit();",
].join("\n");

const negatives = [
  "let target = () => 1; const caller = () => target();",
  "var target = () => 1; const caller = () => target();",
  "const caller = () => target(); const target = () => 1;",
  "const target = () => 1; function caller() { return target(); }",
  "const target = () => 1; const caller = (target) => target();",
  "const target = () => 1; const caller = ({target}) => target();",
  "const target = () => 1; const caller = () => { return target(); var target; };",
  "const target = () => 1; const caller = () => { if (true) { const target = () => 2; return target(); } };",
  "function caller() { target(); const target = () => 1; }",
  "function caller() { if (true) { const target = () => 1; } return target(); }",
  "const target = () => 1; const caller = () => { eval('var target'); return target(); };",
  "const target = () => 1; const caller = (t\\u0061rget) => target();",
  "const target = () => 1; const caller = () => target?.();",
  "const target = function () {}; const caller = () => target();",
  "const target = () => 1; const alias = target; const caller = () => alias();",
  "const target = () => 1, caller = () => target();",
];

function extract(source: string, language: "typescript" | "javascript" | "tsx" = "typescript") {
  const result = extractParsedFacts({ source, language, contentHash: "ca02-immutable-arrow", factsVersion: CURRENT_INDEX_VERSION_DOMAINS.factsVersion, factsSchemaVersion: CURRENT_INDEX_VERSION_DOMAINS.factsSchemaVersion });
  if (result.kind !== "facts") throw result.error;
  assert.equal(result.facts.parseStatus, "complete", source);
  return result.facts;
}

async function fixture(source: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ca02-immutable-arrow-"));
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
    })).sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  } finally { store.close(); }
}

test("CA-02 records exact initialized const arrow bindings and round-trips them across ECMAScript grammars", () => {
  for (const language of ["typescript", "javascript", "tsx"] as const) {
    const facts = extract(positive, language);
    const proven = facts.callSites.filter(call => call.immutableArrowBindingId);
    assert.equal(proven.length, 3, language);
    assert.equal(proven[0]?.immutableArrowBindingId, proven[2]?.immutableArrowBindingId);
    assert.notEqual(proven[0]?.immutableArrowBindingId, proven[1]?.immutableArrowBindingId);
    const expected = { key: factBlobKey(facts), contentHash: facts.contentHash, language: facts.language,
      parserIdentity: facts.parserIdentity, factsVersion: facts.factsVersion, factsSchemaVersion: facts.factsSchemaVersion };
    assert.equal(decodeFacts(encodeFacts(facts), expected).kind, "hit");
    const malformed = { ...facts, callSites: facts.callSites.map(call => call.immutableArrowBindingId
      ? { ...call, immutableArrowBindingId: "bad" } : call) };
    assert.equal(decodeFacts(JSON.stringify(malformed), expected).kind, "miss");
    assert.equal(decodeFacts(encodeFacts({ ...facts, factsVersion: "3.1.6" }), expected).kind, "miss");
  }
});

test("CA-02 withholds immutable arrow proof for TDZ, shadowing, mutable bindings and unsupported syntax", () => {
  for (const language of ["typescript", "javascript", "tsx"] as const) {
    for (const source of negatives) {
      const facts = extract(source, language);
      assert.equal(facts.callSites.filter(call => call.immutableArrowBindingId).length, 0, source);
    }
  }
});

test("CA-02 publishes exact anonymous arrow graph edges with callsite provenance", async () => {
  const root = await fixture(positive);
  try {
    assert.equal((await indexRepository(root, { skipGit: true })).kind, "published");
    assert.deepEqual(calls(root), [
      { from: "arrow_function@" + positive.indexOf("() => {"), to: "arrow_function@" + positive.indexOf("() => 1"), strategy: "lexical-local", line: 3, version: CURRENT_INDEX_VERSION_DOMAINS.resolutionVersion },
      { from: "local", to: "arrow_function@" + positive.indexOf("() => 2"), strategy: "lexical-local", line: 7, version: CURRENT_INDEX_VERSION_DOMAINS.resolutionVersion },
      { from: "arrow_function@" + positive.indexOf("() => validateLimit()"), to: "arrow_function@" + positive.indexOf("() => 1"), strategy: "lexical-local", line: 9, version: CURRENT_INDEX_VERSION_DOMAINS.resolutionVersion },
    ]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("CA-02 does not publish speculative anonymous arrow edges for unsupported bindings", async () => {
  for (const source of negatives) {
    const root = await fixture(source);
    try {
      assert.equal((await indexRepository(root, { skipGit: true })).kind, "published");
      assert.deepEqual(calls(root), [], source);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("CA-02 incremental const-to-let edit removes the arrow edge and agrees with a clean index", async () => {
  const source = "const target = () => 1;\nconst caller = () => target();";
  const changed = source.replace("const target", "let target");
  const incremental = await fixture(source), clean = await fixture(changed);
  try {
    assert.equal((await indexRepository(incremental, { skipGit: true })).kind, "published");
    assert.equal(calls(incremental).length, 1);
    await writeFile(path.join(incremental, "source.ts"), changed);
    assert.equal((await syncRepository(incremental, { skipGit: true })).kind, "published");
    assert.equal((await indexRepository(clean, { skipGit: true })).kind, "published");
    assert.deepEqual(calls(incremental), calls(clean));
    assert.deepEqual(calls(incremental), []);
  } finally {
    await rm(incremental, { recursive: true, force: true });
    await rm(clean, { recursive: true, force: true });
  }
});

test("CA-02 preserves the nearest initialized arrow when a sibling arrow declares a local shadow", async () => {
  const source = [
    "const target = () => 1;",
    "const caller = () => {",
    "  const target = () => 2;",
    "  return target();",
    "};",
  ].join("\n");
  for (const language of ["typescript", "javascript", "tsx"] as const) {
    const facts = extract(source, language);
    const call = facts.callSites.find(item => item.calleeText === "target");
    const local = facts.bindingSeeds.find(item => item.name === "target" && item.range.startLine === 3);
    assert.ok(local);
    assert.equal(call?.immutableArrowBindingId, local.localId);
  }
  const root = await fixture(source);
  try {
    assert.equal((await indexRepository(root, { skipGit: true })).kind, "published");
    assert.deepEqual(calls(root), [{
      from: "arrow_function@" + source.indexOf("() => {"),
      to: "arrow_function@" + source.indexOf("() => 2"),
      strategy: "lexical-local", line: 4, version: CURRENT_INDEX_VERSION_DOMAINS.resolutionVersion,
    }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("CA-02 withholds outer const-arrow proof across unmodeled lexical boundaries", () => {
  for (const language of ["typescript", "javascript", "tsx"] as const) {
    for (const source of [
      "const target = () => 1; const caller = () => { target(); const target = () => 2; };",
      "const target = () => 1; const caller = () => { function target() {} target(); };",
      "const target = () => 1; const caller = () => { try {} catch (target) { target(); } };",
      "const target = () => 1; const caller = () => { for (const target of []) { target(); } };",
      "const target = () => 1; const caller = () => { return function () { target(); }; };",
      "const target = () => 1; const caller = () => { switch (1) { case 1: target(); break; } };",
      "const target = () => 1; const caller = (value = target()) => value;",
    ]) {
      const facts = extract(source, language);
      assert.equal(facts.callSites.filter(call => call.immutableArrowBindingId).length, 0, source);
    }
  }
});
