import assert from "node:assert/strict";
import test from "node:test";
import { assembleFactsGraph, type GraphResolutionFile } from "../src/core/graph/build-graph.js";
import { buildCandidateSymbolBindings } from "../src/core/graph/build-file-updates.js";
import type { CodeGraph } from "../src/core/graph/types.js";
import { makeFacts } from "./helpers/phase14b-facts.js";

const range = { startLine: 1, endLine: 1 };
const units = ["a.ts", "b.ts", "c.ts"].map(relativePath => ({
  relativePath, source: "", facts: makeFacts({
    symbols: [{ localId: "symbol" as never, name: "fn", kind: "function", range }],
  }),
}));

test("assembly indexes resolution records once and serializes each trace key once", () => {
  let reads = 0;
  let scans = 0;
  const record = (relativePath: string): GraphResolutionFile => ({
    relativePath, decisions: [], trace: Array.from({ length: 16 }, (_, i) => ({
      site: { sourceUnit: { repositoryId: "repo", relativePath, language: "typescript" }, localId: String(i) },
      status: "unknown", get reason() { reads++; return "insufficient_evidence"; },
    })),
  });
  const map = new Map(units.map(unit => [unit.relativePath, record(unit.relativePath)]));
  const values = map.values.bind(map);
  map.values = () => { scans++; return values(); };
  const result = assembleFactsGraph("/repo", units, map, undefined, "repo");
  assert.equal(result.nodes.length, 6);
  assert.equal(result.edges.length, 3);
  assert.equal(scans, 1);
  assert.equal(reads, 48);
});

test("symbol bindings index node identities once while rejecting duplicate nodes and fact collisions", () => {
  let reads = 0;
  const graph: CodeGraph = {
    nodes: units.map((unit, index) => ({
      id: String(index), type: "function", name: "fn", qualifiedName: "fn",
      get file() { reads++; return unit.relativePath; },
    })),
    edges: [],
  };
  assert.equal(buildCandidateSymbolBindings("repo", units, graph).length, 3);
  assert.equal(reads, 3);
  const duplicateGraph = { ...graph, nodes: [...graph.nodes, { ...graph.nodes[0]!, id: "duplicate" }] };
  assert.deepEqual(buildCandidateSymbolBindings("repo", units, duplicateGraph).map(x => x.identity.relativePath), ["b.ts", "c.ts"]);
  const collided = [{ ...units[0]!, facts: makeFacts({ symbols: [
    ...units[0]!.facts.symbols, { localId: "second" as never, name: "fn", kind: "function", range },
  ] }) }, ...units.slice(1)];
  assert.deepEqual(buildCandidateSymbolBindings("repo", collided, graph).map(x => x.identity.relativePath), ["b.ts", "c.ts"]);
});
