import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { indexRepository, syncRepository, reindexRepository } from "../src/core/indexing/index-pipeline.service.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import type { ScipIndexer } from "../src/core/indexing/scip-indexer.types.js";

const scipIndexer: ScipIndexer = { discover: async () => ({ status:"unavailable" }), index: async () => { throw new Error("SCIP must not run"); } };
const options = { skipGit:true, scipIndexer };
function snapshot(root: string) {
  const databasePath=path.join(root,".codeatlas","atlas.db");
  const store=new AtlasStore(databasePath,{readOnly:true});
  const id=getRepositoryIdentity(root).id;
  const active=store.getActiveGenerationId(id);
  const graph=store.loadGraph(id), coverage=store.getGraphResolutionCoverage(id), diagnostics=store.getGraphResolutionDiagnostics(id);
  store.close();
  const db=new DatabaseSync(databasePath,{readOnly:true});
  try {
    const lexical=db.prepare("SELECT document_id,file,symbol_name,qualified_name,symbol_type,content,start_line,end_line,assigned_name FROM generation_lexical_documents WHERE generation_id=? ORDER BY document_id").all(active!);
    return {graph,coverage,diagnostics,lexical};
  } finally { db.close(); }
}

test("fact-identical same-path body comment edit skips graph resolution but refreshes lexical and matches clean rebuild", async () => {
  const root=await mkdtemp(path.join(tmpdir(),"atlas-identical-facts-"));
  try {
    const a=path.join(root,"a.ts"), b=path.join(root,"b.ts"), c=path.join(root,"c.ts");
    await writeFile(a,"export function a(x: number): number { /*old*/ return x; }\n");
    await writeFile(b,'import { a } from "./a.js"; export function b(x: number) { return a(x); }\n');
    await writeFile(c,'import { b } from "./b.js"; export function c(x: number) { return b(x); }\n');
    const initial=await indexRepository(root,options);
    assert.equal(initial.kind,"published");
    const before=snapshot(root);
    await writeFile(a,"export function a(x: number): number { /*new*/ return x; }\n");
    const sync=await syncRepository(root,options);
    assert.equal(sync.kind,"published");
    assert.equal(sync.counters.filesParsed,1);
    assert.equal(sync.counters.filesResolved,0);
    assert.equal(sync.counters.lexicalFilesUpdated,1);
    const incremental=snapshot(root);
    assert.deepEqual(incremental.graph,before.graph);
    assert.notDeepEqual(incremental.lexical,before.lexical);
    assert.ok(incremental.lexical.some(row=>String(row.content).includes("/*new*/")));
    assert.equal((await reindexRepository(root,options)).kind,"published");
    assert.deepEqual(snapshot(root),incremental);

    // Real semantic changes, topology edits and config edits retain existing fallback.
    await writeFile(a,"export function a(x: number): number { /*new*/ return b(x); }\n");
    let result=await syncRepository(root,options);
    assert.equal(result.kind,"published"); assert.ok(result.counters.filesResolved>0);
    let expected=snapshot(root);
    assert.equal((await reindexRepository(root,options)).kind,"published"); assert.deepEqual(snapshot(root),expected);
    await writeFile(a,"export function a(x: string): string { /*new*/ return x; }\n");
    result=await syncRepository(root,options);
    assert.equal(result.kind,"published"); assert.ok(result.counters.filesResolved>0);
    expected=snapshot(root);
    assert.equal((await reindexRepository(root,options)).kind,"published"); assert.deepEqual(snapshot(root),expected);
    await rename(a,path.join(root,"renamed.ts"));
    result=await syncRepository(root,options);
    assert.equal(result.kind,"published"); assert.equal(result.plan.fullGraphResolution,true);
    expected=snapshot(root); assert.equal((await reindexRepository(root,options)).kind,"published"); assert.deepEqual(snapshot(root),expected);
    await writeFile(a,"export function a(x: number) { return x; }\n");
    result=await syncRepository(root,options);
    assert.equal(result.kind,"published"); assert.ok(result.counters.filesResolved>0);
    expected=snapshot(root); assert.equal((await reindexRepository(root,options)).kind,"published"); assert.deepEqual(snapshot(root),expected);
    await rm(a);
    result=await syncRepository(root,options);
    assert.equal(result.kind,"published"); assert.ok(result.counters.filesResolved>0);
    expected=snapshot(root); assert.equal((await reindexRepository(root,options)).kind,"published"); assert.deepEqual(snapshot(root),expected);
    await writeFile(path.join(root,"tsconfig.json"),'{"compilerOptions":{"strict":true}}');
    result=await syncRepository(root,options);
    assert.equal(result.kind,"published"); assert.equal(result.plan.fullGraphResolution,true);
    expected=snapshot(root); assert.equal((await reindexRepository(root,options)).kind,"published"); assert.deepEqual(snapshot(root),expected);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("unavailable old fact proof or ready SCIP never suppresses resolver work", async () => {
  const root=await mkdtemp(path.join(tmpdir(),"atlas-identical-guard-"));
  try {
    const a=path.join(root,"a.ts");
    await writeFile(a,"export function a(x: number) { /*old*/ return x; }\n");
    assert.equal((await indexRepository(root,options)).kind,"published");
    const db=new DatabaseSync(path.join(root,".codeatlas","atlas.db"));
    try { db.exec("UPDATE fact_blobs SET payload_json='invalid'"); } finally { db.close(); }
    await writeFile(a,"export function a(x: number) { /*new*/ return x; }\n");
    const missingProof=await syncRepository(root,options);
    assert.equal(missingProof.kind,"published"); assert.equal(missingProof.counters.filesResolved,1);
    const ready: ScipIndexer={discover:async()=>({status:"ready",tool:{executablePath:"fixture",source:"path",version:"fixture"}}),index:async()=>[]};
    assert.equal((await syncRepository(root,{...options,scipIndexer:ready})).kind,"published");
    await writeFile(a,"export function a(x: number) { /*two*/ return x; }\n");
    const scip=await syncRepository(root,{...options,scipIndexer:ready});
    assert.equal(scip.kind,"published"); assert.equal(scip.plan.fullGraphResolution,true); assert.equal(scip.counters.filesResolved,1);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("same-length comment that creates raw export ambiguity retains repository fallback", async () => {
  const root=await mkdtemp(path.join(tmpdir(),"atlas-identical-raw-source-"));
  try {
    const carrier=path.join(root,"carrier.ts");
    const fake='export * from "./x.js"; export * from "./y.js";';
    const source=(comment:string)=>`/*${comment.padEnd(fake.length," ")}*/\nexport function carrier() { return 1; }\n`;
    await writeFile(carrier,source(""));
    await writeFile(path.join(root,"x.ts"),"export function shared() { return 1; }\n");
    await writeFile(path.join(root,"y.ts"),"export function shared() { return 2; }\n");
    assert.equal((await indexRepository(root,options)).kind,"published");
    await writeFile(carrier,source(fake));
    const ambiguous=await syncRepository(root,options);
    assert.equal(ambiguous.kind,"published");
    assert.equal(ambiguous.plan.fullGraphResolution,true);
    assert.ok(ambiguous.plan.reasons.includes("export_ambiguous"));
    assert.equal(ambiguous.counters.filesResolved,3);
    const full=snapshot(root);
    assert.equal((await reindexRepository(root,options)).kind,"published");
    assert.deepEqual(snapshot(root),full);
    await writeFile(carrier,source('extends Missing; import "not-a-module";'));
    const neutral=await syncRepository(root,options);
    assert.equal(neutral.kind,"published");
    assert.equal(neutral.counters.filesResolved,0);
    const reused=snapshot(root);
    assert.equal((await reindexRepository(root,options)).kind,"published");
    assert.deepEqual(snapshot(root),reused);
  } finally { await rm(root,{recursive:true,force:true}); }
});
