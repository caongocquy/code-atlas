import assert from "node:assert/strict";
import test from "node:test";
import { assembleFactsGraph, buildCodeGraphWithResolutionFromFacts, type GraphResolutionFile } from "../src/core/graph/build-graph.js";
import { buildPipelineResolverContext } from "../src/core/indexing/index-pipeline.service.js";
import { ecmascriptSemanticAdapter } from "../src/core/graph/resolver/adapters/ecmascript.js";
import { makeFacts } from "./helpers/phase14b-facts.js";

const repositoryIdentity = { id: "repo", identityKey: "path-v1:repo", rootPath: "/repo", displayName: "repo" };
const units = ["a.ts", "b.ts"].map(relativePath => ({
  relativePath, source: "missing();", facts: makeFacts({
    symbols: [{ localId: "symbol:1" as never, name: "run", kind: "function", range: { startLine: 1, endLine: 1 } }],
    callSites: [{ localId: "call:1" as never, callerId: "symbol:1" as never, calleeText: "missing", range: { startLine: 1, endLine: 1 } }],
  }),
}));
function context() {
  return buildPipelineResolverContext({ generationId: "generation", repositoryIdentity, facts: units.map(unit => unit.facts),
    adapters: [ecmascriptSemanticAdapter], resolutionVersion: "14b-2", relativePaths: units.map(unit => unit.relativePath) });
}

test("internal facts graph serializes each trace once and returns exact canonical graph", async () => {
  const ctx = context();
  const add = ctx.diagnostics.add;
  let reads = 0;
  let events = 0;
  ctx.diagnostics.add = event => {
    events++;
    // Only canonical serialization reads this enumerable probe; decisions and
    // trace accounting continue to use the original event fields.
    Object.defineProperty(event, "serializationProbe", { enumerable: true, get() { reads++; return "fixed"; } });
    add(event);
  };
  const result = await buildCodeGraphWithResolutionFromFacts("/repo", units, undefined, "repo", undefined, ctx);
  assert.ok(events > 0);
  assert.equal(reads, events, "internal assembly must not recanonicalize already canonical records");
  assert.equal(result.resolutionByFile.size, 2);
  assert.deepEqual(result.graph, assembleFactsGraph("/repo", units, result.resolutionByFile, undefined, "repo"));
});

test("external assembler still canonicalizes duplicate records and ignores foreign paths", async () => {
  const result = await buildCodeGraphWithResolutionFromFacts("/repo", units, undefined, "repo", undefined, context());
  let reads = 0;
  const original = result.resolutionByFile.get("a.ts")!;
  const duplicate: GraphResolutionFile = { ...original, trace: original.trace.map(event => ({
    ...event, get reason() { reads++; return event.reason; },
  })) };
  const foreign: GraphResolutionFile = { relativePath: "foreign.ts", decisions: [], trace: [{
    site: { sourceUnit: { repositoryId: "repo", relativePath: "foreign.ts", language: "typescript" }, localId: "foreign" },
    status: "unknown", get reason() { throw new Error("foreign path must not be serialized"); },
  }] };
  const supplied = new Map([["first", original], ["duplicate", duplicate], ["foreign", foreign], ["b", result.resolutionByFile.get("b.ts")!]]);
  const graph = assembleFactsGraph("/repo", units, supplied, undefined, "repo");
  assert.ok(reads >= duplicate.trace.length);
  assert.deepEqual(graph, result.graph);
  assert.deepEqual(assembleFactsGraph("/repo", units, new Map([...supplied].reverse()), undefined, "repo"), graph);
});
