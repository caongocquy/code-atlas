import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { indexRepository } from "../src/core/indexing/index-pipeline.service.js";

import { createBudgetLedger } from "../src/core/graph/resolver/budgets.js";
import { createResolverMemo } from "../src/core/graph/resolver/memo.js";
import { createGenerationResolverContext } from "../src/core/graph/resolver/generation-context.js";
import { resolveStrategy, createScopedEvidenceMembership } from "../src/core/graph/resolver/strategies.js";
import type { ParsedFactsBlob } from "../src/core/facts/facts.types.js";
import type { BindingEvidence, LanguageSemanticAdapter, SemanticEvidenceBatch, SymbolIdentity } from "../src/core/graph/resolver/types.js";
import type { LookupResult, TypeEnvironment } from "../src/core/graph/resolver/type-environment.js";

const sourceUnit = { repositoryId: "repo", relativePath: "src/app.ts", language: "typescript" } as const;
const evidence: SemanticEvidenceBatch = {
  bindings: [], imports: [], exports: [], typeAnnotations: [], constructors: [], assignments: [], parameters: [], returns: [], members: [], inheritance: [], implementations: [], aliases: [], modules: [], calls: [], diagnostics: [],
};
const makeFacts = (language = "typescript"): ParsedFactsBlob => ({
  factsSchemaVersion: "1", factsVersion: "1", contentHash: "hash", language: language as never,
  parserIdentity: { language: language as never, runtimeName: "tree-sitter", runtimeVersion: "1", packageName: "parser", grammarName: language, grammarVersion: "1" },
  parseStatus: "complete", parserDiagnostics: [], symbols: [], containmentScopes: [], imports: [], exports: [], references: [], callSites: [], bindingSeeds: [], declaredTypeAnnotations: [], expressions: [], members: [], assignments: [], parameters: [], returns: [], constructors: [], inheritances: [], implementations: [], aliases: [], modules: [], namespaces: [],
});
const source = { repositoryId: "repo", relativePath: "src/app.ts", language: "typescript" } as const;
const target = (name: string, sourceUnit = source): SymbolIdentity => ({ repositoryId: sourceUnit.repositoryId, relativePath: sourceUnit.relativePath, language: sourceUnit.language, kind: "class", qualifiedName: name, discriminator: name });
const environment = (lookup: (scope: BindingEvidence["scope"], name: string) => LookupResult<BindingEvidence>): TypeEnvironment => ({
  lookupBinding: lookup,
  inferType: () => ({ status: "unknown", reason: "insufficient_evidence", evidenceIds: [] }),
  resolveMember: () => ({ status: "unknown", reason: "insufficient_evidence", evidenceIds: [] }),
  resolveReturn: () => ({ status: "unknown", reason: "insufficient_evidence", evidenceIds: [] }),
  resolveInheritance: () => ({ status: "unknown", reason: "insufficient_evidence", evidenceIds: [] }),
  resolveImport: () => ({ status: "unknown", reason: "unresolved_import", evidenceIds: [] }),
});
const baseContext = (options: { memo?: ReturnType<typeof createResolverMemo>; budget?: ReturnType<typeof budgets>; adapter?: LanguageSemanticAdapter; typeEnvironment?: TypeEnvironment } = {}) => createGenerationResolverContext({
  generationId: "generation:1", repositoryIdentity: { id: "repo", identityKey: "path-v1:repo", rootPath: "/repo", displayName: "repo" }, parsedFactsView: [], languageRegistry: options.adapter ? [options.adapter] : [], typeEnvironment: options.typeEnvironment ?? environment(() => ({ status: "unknown", reason: "insufficient_evidence", evidenceIds: [] })), budget: createBudgetLedger(options.budget ?? { candidateExpansions: 10, bindingHops: 10, returnDepth: 10, inheritanceDepth: 10, memberCandidates: 10, expressionNodes: 10, propagationRounds: 10 }), memo: options.memo ?? createResolverMemo(), resolutionVersion: "14b-2",
});
const budgets = () => ({ candidateExpansions: 1, bindingHops: 10, returnDepth: 10, inheritanceDepth: 10, memberCandidates: 10, expressionNodes: 10, propagationRounds: 10 });
const fixtureBinding: BindingEvidence = {
  evidenceId: "binding:fixture" as never, sourceUnit, range: { startLine: 1, endLine: 1 }, kind: "binding", scope: { sourceUnit, localId: "scope:1" }, name: "service", bindingId: "site:fixture", declaredType: { kind: "known", symbol: target("Fixture") },
};
test("file membership preserves source collisions, duplicates, and direct-call fallback", () => {
 const variants = [
   {...source,repositoryId:"other"},
   {...source,relativePath:"src/other.ts"},
   {...source,language:"tsx" as const},
 ];
 const current={...fixtureBinding,sourceUnit:source,evidenceId:"current" as never,bindingId:"site:fixture",scope:{sourceUnit:source,localId:"scope:1"}};
 const foreign=variants.map((sourceUnit,i)=>({...current,sourceUnit,scope:{sourceUnit,localId:"scope:1"},evidenceId:("foreign:"+i) as never}));
 const batch={...evidence,bindings:[current,...foreign,current]};
 const membership=createScopedEvidenceMembership(batch,source);
 assert.ok(membership.has("current"));
 for(const other of foreign)assert.equal(membership.has(other.evidenceId),false);
 const typeEnvironment=environment(()=>({status:"found",values:[current],evidenceIds:[foreign[0]!.evidenceId,"missing" as never,current.evidenceId,current.evidenceId,...foreign.slice(1).map(x=>x.evidenceId)]}));
 const run=(prepared?:ReturnType<typeof createScopedEvidenceMembership>)=>{
   const context=baseContext({typeEnvironment});
   return resolveStrategy({facts:makeFacts(),evidence:batch,environment:typeEnvironment,context,scopedEvidenceMembership:prepared}, {sourceUnit:source,localId:"site:fixture"}, "lexical-local");
 };
 const expected=run();
 assert.equal(expected.length,1);
 assert.deepEqual(expected[0]!.evidenceIds,["current"]);
 assert.deepEqual(run(membership),expected);
 for(const other of variants)assert.deepEqual(run(createScopedEvidenceMembership(batch,other)),expected);
 assert.deepEqual(run(createScopedEvidenceMembership({...batch,bindings:foreign},source)),expected);
});

test("dense repository scans whole evidence membership once per file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "atlas-evidence-membership-"));
  try {
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), '{"dependencies":{"react":"19"}}');
    await writeFile(path.join(root, "src/shared.ts"), "export class Worker { constructor(public value:number) {} step(n:number):number { return n+this.value; } }\nexport function shared(n:number):number { return n+1; }");
    await writeFile(path.join(root, "src/barrel.ts"), 'export { Worker,shared } from "./shared";');
    for (let f = 0; f < 2; f++) {
      const functions = Array.from({ length: 4 }, (_, i) => `export function run${f}_${i}(x:number):number { const obj:W = new W(x); const alias:W = obj; const y = shared(x); return alias.step(local${f}(y)) + shared(local${f}(x)) + alias.step(y); }`).join("\n");
      const jsx = f === 0 ? "\nexport function View({value}:{value:number}) { return <div>{run0_0(value)}</div>; }" : "";
      await writeFile(path.join(root, `src/file${f}.${f === 0 ? "tsx" : "ts"}`), `import { Worker as W, shared } from "./barrel";\ntype Alias${f} = W;\nfunction local${f}(n:number):number { return n+1; }\n${functions}${jsx}`);
    }
    const values = Object.values;
    let scans = 0;
    Object.values = ((value: Record<string, unknown>) => {
      if (value && typeof value === "object" && Array.isArray(value.bindings)
        && Array.isArray(value.typeAnnotations) && Array.isArray(value.calls) && Array.isArray(value.diagnostics)) scans++;
      return values(value);
    }) as typeof Object.values;
    let result;
    try { result = await indexRepository(root, { skipGit: true }); }
    finally { Object.values = values; }
    assert.equal(result.kind, "published");
    assert.equal(result.counters?.filesParsed, 4);
    assert.ok(scans > 0 && scans <= 4, `whole evidence scans must be bounded by actual files: ${scans}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
