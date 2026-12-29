import assert from "node:assert/strict";
import test from "node:test";
import { createBudgetLedger } from "../src/core/graph/resolver/budgets.js";
import { createResolverMemo } from "../src/core/graph/resolver/memo.js";
import { createGenerationResolverContext } from "../src/core/graph/resolver/generation-context.js";
import { uniqueTargetGate } from "../src/core/graph/resolver/decision.js";
import { ecmascriptSemanticAdapter } from "../src/core/graph/resolver/adapters/ecmascript.js";
import type { ResolverTraceEvent, ResolverTraceCollector } from "../src/core/graph/resolver/types.js";
import { makeFacts } from "./helpers/phase14b-facts.js";

const repositoryIdentity = { id: "repo", identityKey: "path-v1:repo", rootPath: "/repo", displayName: "repo" };
const sourceUnit = { repositoryId: "repo", relativePath: "consumer.ts", language: "typescript" } as const;
const otherSite = { sourceUnit: { ...sourceUnit, relativePath: "other.ts" }, localId: "other" };
const site = { sourceUnit, localId: "reference" };
const facts = makeFacts();
const evidence = ecmascriptSemanticAdapter.normalizeFile(facts, { repositoryIdentity, sourceUnit, generationId: "generation", resolutionVersion: "14b" });
function input(diagnostics?: ResolverTraceCollector) {
  const context = createGenerationResolverContext({
    generationId: "generation", repositoryIdentity, parsedFactsView: [facts],
    languageRegistry: [ecmascriptSemanticAdapter], typeEnvironment: {} as never,
    budget: createBudgetLedger({ candidateExpansions: 100, bindingHops: 10, returnDepth: 10, inheritanceDepth: 10, memberCandidates: 10, expressionNodes: 10, propagationRounds: 10 }),
    memo: createResolverMemo(), resolutionVersion: "14b", diagnostics,
  });
  return { facts, evidence, environment: context.typeEnvironment, context };
}

test("unresolved decisions do not copy accumulated trace and keep global unsupported-strategy semantics", () => {
  const actual = input();
  const legacyEvents: ResolverTraceEvent[] = [];
  const legacy = input({ add: event => { legacyEvents.push(event); }, snapshot: () => [...legacyEvents] });
  const collector = actual.context.diagnostics;
  const snapshot = collector.snapshot;
  let snapshots = 0;
  collector.snapshot = () => { snapshots++; return snapshot(); };
  const check = () => {
    const strategies = ["lexical-local", "imports-exports"] as const;
    assert.deepEqual(uniqueTargetGate(actual, site, [], strategies), uniqueTargetGate(legacy, site, [], strategies));
  };
  const add = (event: ResolverTraceEvent) => { collector.add(event); legacy.context.diagnostics.add(event); };
  check();
  add({ site: otherSite, status: "attempted", strategy: "lexical-local" });
  add({ site: otherSite, status: "unsupported", strategy: "lexical-local" });
  add({ site: otherSite, status: "unsupported", strategy: "lexical-local" });
  check();
  add({ site: otherSite, status: "unsupported" });
  check();
  add({ site: otherSite, status: "unsupported", strategy: "imports-exports" });
  check();
  assert.equal(snapshots, 0);
  assert.deepEqual(snapshot(), legacyEvents);
  assert.equal(legacyEvents.at(-1)?.status, "unsupported");
  assert.equal(uniqueTargetGate(input(), site, [], ["lexical-local"]).status, "unknown");
});

test("facts graph retains complete decisions and trace with one initial snapshot", async () => {
  const { buildCodeGraphWithResolutionFromFacts, normalizeFacts } = await import("../src/core/graph/build-graph.js");
  const { createTypeEnvironment } = await import("../src/core/graph/resolver/type-environment.js");
  const units = ["a.ts", "b.ts"].map(relativePath => ({
    relativePath, source: "missing();", facts: makeFacts({
      callSites: [{ localId: "call:1" as never, calleeText: "missing", range: { startLine: 1, endLine: 1 } }],
    }),
  }));
  const legacyEvents: ResolverTraceEvent[] = [];
  const actual = input().context;
  const legacy = input({ add: e => { legacyEvents.push(e); }, snapshot: () => [...legacyEvents] }).context;
  const collector = actual.diagnostics;
  const snapshot = collector.snapshot;
  let snapshots = 0;
  collector.snapshot = () => { snapshots++; return snapshot(); };
  for (const context of [actual, legacy]) {
    const evidence = normalizeFacts(units.map(unit => ({ facts: unit.facts, sourceUnit: { ...sourceUnit, relativePath: unit.relativePath } })), context);
    context.typeEnvironment = createTypeEnvironment({ generationId: context.generationId, evidence, symbols: [], budget: context.budget, memo: context.memo });
  }
  const baseline = await buildCodeGraphWithResolutionFromFacts("/repo", units, undefined, "repo", undefined, legacy);
  const candidate = await buildCodeGraphWithResolutionFromFacts("/repo", units, undefined, "repo", undefined, actual);
  assert.deepEqual(candidate, baseline);
  assert.deepEqual(snapshot(), legacyEvents);
  assert.equal(snapshots, 1);
});
