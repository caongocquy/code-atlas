import assert from "node:assert/strict";
import test from "node:test";
import { createBudgetLedger } from "../src/core/graph/resolver/budgets.js";
import { createResolverMemo } from "../src/core/graph/resolver/memo.js";
import { createTypeEnvironment, inferFromEvidence, lookupMembers, lookupReturns, lookupInheritance } from "../src/core/graph/resolver/type-environment.js";
import type { SemanticEvidenceBatch, SymbolIdentity, TypeRef } from "../src/core/graph/resolver/types.js";

const budget = () => createBudgetLedger({ candidateExpansions: 100, bindingHops:100, memberCandidates:1, returnDepth:1, inheritanceDepth:1, expressionNodes:100, propagationRounds:100 });
const sourceUnit = { repositoryId:"repo", relativePath:"a.ts", language:"typescript" } as const;
const symbol = (name:string): SymbolIdentity => ({ ...sourceUnit, kind:"class", qualifiedName:name, discriminator:name });
const type: TypeRef = {kind:"known",symbol:symbol("Owner")};
const base = {sourceUnit,range:{startLine:1,endLine:1}};
const empty = (): SemanticEvidenceBatch => ({bindings:[],imports:[],exports:[],typeAnnotations:[],constructors:[],assignments:[],parameters:[],returns:[],members:[],inheritance:[],implementations:[],aliases:[],modules:[],calls:[],diagnostics:[]});

test("generation evidence lookups scan once, preserve ordered budget, duplicates and global unsupported reason", () => {
  const shared = { ...base, evidenceId:"z" as never,kind:"return" as const,callable:symbol("Owner"),type };
  const e: SemanticEvidenceBatch = {...empty(),
    typeAnnotations:[{...base,evidenceId:"annotation" as never,kind:"type_annotation",subjectLocalId:"expr",type}],
    assignments:[{...base,evidenceId:"assignment" as never,kind:"assignment",targetBindingId:"binding",sourceExpression:{sourceUnit,localId:"expr"},sourceType:type}],
    returns:[shared, {...shared,evidenceId:"a" as never},shared],
    members:[{...base,evidenceId:"z" as never,kind:"member",ownerType:type,memberName:"fn",member:symbol("Owner.fn"),access:"instance"},{...base,evidenceId:"a" as never,kind:"member",ownerType:type,memberName:"fn",member:symbol("Owner.fn2"),access:"instance"}],
    inheritance:[{...base,evidenceId:"z" as never,kind:"inheritance",subject:symbol("Owner"),target:type,relation:"extends"},{...base,evidenceId:"a" as never,kind:"inheritance",subject:symbol("Owner"),target:type,relation:"extends"}],
  };
  const raw = [e,{...empty(),diagnostics:[{sourceUnit,code:"compiler_semantics_required",message:"unsupported"}]}];
  let reads=0;
  const batches=raw.map(b=>Object.fromEntries(Object.entries(b).map(([k,v])=>[k,v])) as SemanticEvidenceBatch);
  for(const batch of batches)for(const key of ["typeAnnotations","assignments","members","returns","inheritance","diagnostics"] as const){
    const values=batch[key];Object.defineProperty(batch,key,{get(){reads++;return values},enumerable:true});
  }
  const env=createTypeEnvironment({generationId:"gen",symbols:[],evidence:batches,budget:budget(),memo:createResolverMemo()});
  reads=0;
  const expr={sourceUnit,localId:"expr"};
  assert.deepEqual(env.inferType(expr),inferFromEvidence(raw,expr,budget(),createResolverMemo()));
  assert.deepEqual(env.resolveMember(type,"fn"),lookupMembers(raw,type,"fn",budget()));
  assert.deepEqual(env.resolveReturn(symbol("Owner")),lookupReturns(raw,symbol("Owner"),budget()));
  assert.deepEqual(env.resolveInheritance(type),lookupInheritance(raw,type,budget()));
  assert.deepEqual(env.resolveMember(type,"missing"),lookupMembers(raw,type,"missing",budget()));
  assert.equal(reads,0);
});

test("import lookup indexes all OR branches and preserves evidence-ID duplicates, ordinal ties, symbol fallback and budgets", async () => {
  const {lookupImports}=await import("../src/core/graph/resolver/type-environment.js");
  const query={repositoryId:"repo", normalizedName:"pkg", relativePath:"target.ts"};
  const e={...base,kind:"import" as const,evidenceId:"z" as never,specifier:"pkg",importedName:"Z"};
  const imports=[
    e,{...e,evidenceId:"a" as never,specifier:"other",module:{...query},importedName:"A"},
    {...e,evidenceId:"b" as never,specifier:"path",resolvedPath:"target.ts",importedName:"B"},
    {...e,evidenceId:"z" as never,specifier:"unmatched",importedName:"Also"},
    e,
  ];
  const symbols=[symbol("Z"),symbol("A"),{...symbol("Any"),relativePath:"target.ts"},symbol("Also"),symbol("A")];
  const raw=[{...empty(),imports}];
  let reads=0;
  const observed=[{...empty(),get imports(){reads++;return imports}}];
  const env=createTypeEnvironment({generationId:"g",symbols,evidence:observed,budget:budget(),memo:createResolverMemo()});
  reads=0;
  const old=lookupImports(raw,query,budget());
  assert.equal(old.status,"unknown");
  const expectedImports=imports.filter(item=>old.evidenceIds.includes(item.evidenceId)&&(item.importedName));
  const expectedSymbols=symbols.filter(candidate=>expectedImports.some(item=>candidate.qualifiedName===item.importedName||candidate.relativePath===("resolvedPath" in item?item.resolvedPath:undefined)));
  const {symbolIdentityKey}=await import("../src/core/graph/resolver/identities.js");
  assert.deepEqual(env.resolveImport(query),{status:"found",values:[...expectedSymbols].sort((a,b)=>symbolIdentityKey(a).localeCompare(symbolIdentityKey(b))),evidenceIds:[...new Set(expectedImports.map(item=>item.evidenceId))].sort()});
  const low=createBudgetLedger({...budget().snapshot(),candidateExpansions:1});
  assert.deepEqual(env.fork!(low,createResolverMemo()).resolveImport(query),lookupImports(raw,query,createBudgetLedger({...budget().snapshot(),candidateExpansions:1})));
  assert.equal(reads,0);
});
