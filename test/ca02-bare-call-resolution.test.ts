import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { indexRepository } from "../src/core/indexing/index-pipeline.service.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";

async function indexSource(source: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ca02-bare-call-"));
  await writeFile(path.join(root, "source.ts"), source);
  const published = await indexRepository(root, { skipGit: true });
  assert.equal(published.kind, "published", JSON.stringify(published));
  const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"));
  return { root, store, graph: store.loadGraph(getRepositoryIdentity(root).id) };
}

test("CA-02 resolves a unique bare lexical target and preserves provenance", async () => {
  const source = [
    "export function target() { return 1; }",
    "export function caller() {",
    "  return target();",
    "}",
  ].join("\n");
  const { root, store, graph } = await indexSource(source);
  try {
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const calls = graph.edges.filter((edge) => edge.type === "calls");
    const caller = graph.nodes.find((node) => node.type === "function" && node.name === "caller");
    assert.ok(caller);
    const fromCaller = calls.filter((edge) => edge.from === caller.id);
    assert.equal(fromCaller.length, 1, JSON.stringify({ calls, nodes: graph.nodes, coverage: store.getGraphResolutionCoverage(getRepositoryIdentity(root).id) }));
    const target = nodes.get(fromCaller[0]!.to);
    assert.equal(target?.startLine, 1);
    assert.equal(fromCaller[0]!.resolution?.strategy, "lexical-local");
    assert.equal(fromCaller[0]!.resolution?.confidence, "strong");
    assert.ok(fromCaller[0]!.resolution?.evidence.some((item) => item.sourceUnit === "source.ts" && item.startLine === 3));
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("CA-02 resolves same-name lexical shadowing to distinct scoped targets", async () => {
  const source = [
    "export function target() { return 1; }",
    "export function outer() {",
    "  function target() { return 2; }",
    "  return target();",
    "}",
    "export function caller() { return target(); }",
  ].join("\n");
  const { root, store, graph } = await indexSource(source);
  try {
    // Nested function names now contain the lexical owner, so both targets must be distinct.
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const calls = graph.edges.filter((edge) => edge.type === "calls");
    assert.deepEqual(calls.map((edge) => [
      nodes.get(edge.from)?.qualifiedName, nodes.get(edge.to)?.qualifiedName,
    ]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))), [
      ["caller", "target"],
      ["outer", "outer.target"],
    ]);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("CA-02 does not invent bare calls for parameter shadow, duplicate declarations or missing targets", async () => {
  for (const [label, source] of [
    ["parameter shadow", "function target() {} function outer(target: () => void) { target(); }"],
    ["mutable binding shadow", "function target() {} function outer() { let target = () => 1; target(); }"],
    ["unbound name", "function outer() { missing(); }"],
    ["ambiguous same-scope", "function target() {} function target() {} function outer() { target(); }"],
  ] as const) {
    const { root, store, graph } = await indexSource(source);
    try {
      assert.equal(graph.edges.filter((edge) => edge.type === "calls").length, 0, label);
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("CA-02 member or computed calls are not reinterpreted as lexical function calls", async () => {
  const { root, store, graph } = await indexSource(
    "function work() {} function outer(receiver: unknown) { (receiver as { work(): void }).work(); }",
  );
  try {
    assert.equal(graph.edges.filter((edge) => edge.type === "calls").length, 0);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

// The historical negative remains a mutable-binding test. A proven const arrow
// must resolve to its own symbol, never the shadowed outer function.
test("CA-02 resolves an initialized local const arrow instead of the shadowed outer function", async () => {
  const source = "function target() {} function outer() { const target = () => 1; target(); }";
  const { root, store, graph } = await indexSource(source);
  try {
    const caller = graph.nodes.find(node => node.type === "function" && node.qualifiedName === "outer");
    const shadowed = graph.nodes.find(node => node.type === "function" && node.qualifiedName === "target");
    const local = graph.nodes.find(node => node.type === "function" && node.qualifiedName === "arrow_function@" + source.indexOf("() => 1"));
    assert.ok(caller);
    assert.ok(shadowed);
    assert.ok(local);
    assert.notEqual(local.id, shadowed.id);
    const edges = graph.edges.filter(edge => edge.type === "calls");
    assert.equal(edges.length, 1);
    assert.equal(edges[0]!.from, caller.id);
    assert.equal(edges[0]!.to, local.id);
    assert.equal(edges[0]!.resolution?.strategy, "lexical-local");
    assert.equal(edges[0]!.resolution?.confidence, "strong");
    assert.ok(edges[0]!.resolution?.evidence.some(item => item.sourceUnit === "source.ts" && item.startLine === 1));
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("CA-02 keeps unknown and mutable local shadows from falling through to an outer function", async () => {
  for (const source of [
    "function target() {} function outer() { var target = () => 1; target(); }",
    "function target() {} function outer() { const target = () => 1; const alias = target; alias(); }",
    "function target() {} function outer() { target(); const target = () => 1; }",
    "function target() {} function outer() { const target = 1; target(); }",
  ]) {
    const { root, store, graph } = await indexSource(source);
    try {
      assert.deepEqual(graph.edges.filter(edge => edge.type === "calls"), [], source);
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});
