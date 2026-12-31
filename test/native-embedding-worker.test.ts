import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { parseSemanticProviderConfig } from "../src/core/config/codeatlas-config.js";
import { NativeEmbeddingWorker, NATIVE_EMBEDDING_HELLO } from "../src/infrastructure/semantic/native-embedding-worker.js";
import { createSemanticEmbeddingProvider } from "../src/infrastructure/semantic/provider-factory.js";
import { embeddingProviderIdentity } from "../src/core/semantic/provider-identity.js";

const model = "Xenova/all-MiniLM-L6-v2";
const revision = "751bff37182d3f1213fa05d7196b954e230abad9";
const script = `
const readline=require("node:readline");
const mode=process.argv[1];
const precision=process.argv[2] || "fp32";
let seen=0;
const hello={...${JSON.stringify(NATIVE_EMBEDDING_HELLO)},precision};
const rl=readline.createInterface({input:process.stdin});
rl.on("line",line=>{
 const req=JSON.parse(line);
 if(req.op==="hello"){
  if(mode==="badHandshake") return console.log(JSON.stringify({...hello,id:req.id,protocol:99}));
  return console.log(JSON.stringify({...hello,id:req.id}));
 }
 if(mode==="hang") return;
 if(mode==="exit") return process.exit(17);
 if(mode==="oversized") return process.stdout.write("x".repeat(1100000));
 if(mode==="wrongId") return console.log(JSON.stringify({protocol:1,id:req.id+1,vectors:[]}));
 if(mode==="malformed") return console.log("not json");
 seen++;
 const vectors=req.texts.map(()=>[1,...Array(383).fill(0)]);
 if(mode==="wrongShape")return console.log(JSON.stringify({protocol:1,id:req.id,vectors:[[1]]}));
 console.log(JSON.stringify({protocol:1,id:req.id,vectors}));
});
`;
function worker(mode="good", timeoutMs=500, expectedPrecision: "fp32" | "q8" = "fp32", actualPrecision: "fp32" | "q8" = expectedPrecision){
 return new NativeEmbeddingWorker(process.execPath,["-e",script,mode,actualPrecision],{timeoutMs, precision:expectedPrecision});
}

test("native local config is explicit, pinned and does not alter default provider identity",()=>{
 const config={ type:"builtin-local",model,revision,dimensions:384 } as const;
 assert.deepEqual(parseSemanticProviderConfig(config),config);
 assert.deepEqual(parseSemanticProviderConfig({...config,backend:"rust-ort",runnerPath:path.resolve("approved/native")}),{...config,backend:"rust-ort",runnerPath:path.resolve("approved/native")});
 for(const bad of [{backend:"other"},{backend:"rust-ort",revision:"main"},{backend:"rust-ort",model:"other/model"},{backend:"rust-ort",dimensions:128},{runnerPath:"/unapproved"},{backend:"rust-ort",runnerPath:"relative"}]){
  assert.throws(()=>parseSemanticProviderConfig({...config,...bad}),/backend|native|runnerPath|pinned|dimensions/i);
 }
 const existing=createSemanticEmbeddingProvider(config);
 assert.equal(existing.id,"transformers-local");
 const native=createSemanticEmbeddingProvider({...config,backend:"rust-ort"});
 assert.notEqual(embeddingProviderIdentity(native),embeddingProviderIdentity(existing));
 native.close?.();
});

test("persistent worker validates handshake, response, and reuses one process for batches",async()=>{
 const w=worker();
 try{
  const first=await w.embed(["one","two"]);
  const pid=w.pid;
  const next=await w.embed(["three"]);
  assert.ok(pid);
  assert.equal(w.pid,pid);
  assert.equal(first.length,2);assert.equal(next[0]?.length,384);
 }finally{await w.close()}
 assert.equal(w.pid,undefined);
});

test("native worker closes on malformed output, oversized output, wrong ID and bad handshake",async()=>{
 for(const mode of ["badHandshake","wrongId","malformed","oversized","wrongShape","exit"]){
  const w=worker(mode);
  try{await assert.rejects(w.embed(["test"]),/native|worker|response|protocol|exit/i)}
  finally{await w.close()}
  assert.equal(w.pid,undefined);
 }
});

test("worker timeout and abort kill and reap hung process; request bounds fail closed",async()=>{
 const timeout=worker("hang",80);
 try{await assert.rejects(timeout.embed(["test"]),/timeout/i)}finally{await timeout.close()}
 assert.equal(timeout.pid,undefined);
 const abort=worker("hang");
 const controller=new AbortController();
 const pending=abort.embed(["test"],controller.signal);
 setTimeout(()=>controller.abort(),30);
 try{await assert.rejects(pending,/cancel|abort/i)}finally{await abort.close()}
 assert.equal(abort.pid,undefined);
 const tooLarge=worker();
 try{
  await assert.rejects(tooLarge.embed(Array(33).fill("test")),/batch/i);
  await assert.rejects(tooLarge.embed(["x".repeat(1100000)]),/limit|large|size/i);
 }finally{await tooLarge.close()}
});

test("explicit required provider failure keeps previous active generation and never falls back", async ()=>{
 const { mkdtemp,writeFile,rm }=await import("node:fs/promises");
 const { tmpdir }=await import("node:os");
 const { default:path }=await import("node:path");
 const { indexRepository,syncRepository }=await import("../src/core/indexing/index-pipeline.service.js");
 const { SqliteVectorStore }=await import("../src/storage/atlas/sqlite-vector.store.js");
 const root=await mkdtemp(path.join(tmpdir(),"atlas-native-fail-"));
 const vectorStore=new SqliteVectorStore(path.join(root,".codeatlas","atlas.db"));
 try{
  await writeFile(path.join(root,"small.ts"),"export const x = 1;");
  const first=await indexRepository(root,{skipGit:true});
  assert.equal(first.kind,"published");
  const bad={id:"native-test",version:"1",dimensions:384,required:true,isAvailable:async()=>true,embedBatch:async()=>{throw new Error("native failed")}};
  // Force a real semantic batch; no graph/semantic publication if explicit embedding fails.
  await writeFile(path.join(root,"small.ts"),"export const x = 2;");
  const failed=await syncRepository(root,{skipGit:true,includeSemantic:true,semanticProviders:{embeddingProvider:bad,vectorStore}});
  assert.equal(failed.kind,"failed");
  if(first.kind==="published"&&failed.kind==="failed")assert.equal(failed.activeGenerationId,first.generationId);
 }finally{vectorStore.close();await rm(root,{recursive:true,force:true})}
});

test("untrusted repository runner selection cannot launch without explicit environment approval", async ()=>{
 const key="CODEATLAS_NATIVE_EMBEDDING_RUNNER";
 const hashKey="CODEATLAS_NATIVE_EMBEDDING_RUNNER_SHA256";
 const saved=process.env[key],savedHash=process.env[hashKey];
 delete process.env[key];delete process.env[hashKey];
 try{
  const provider=createSemanticEmbeddingProvider({type:"builtin-local",model,revision,dimensions:384,backend:"rust-ort",runnerPath:process.execPath});
  await assert.rejects(provider.isAvailable(),/explicit absolute|only developer/i);
  await provider.close?.();
 }finally{
  if(saved===undefined)delete process.env[key];else process.env[key]=saved;
  if(savedHash===undefined)delete process.env[hashKey];else process.env[hashKey]=savedHash;
 }
});

test("q8 precision is explicit, pinned to MiniLM, and has a distinct native index identity",()=>{
 const config={type:"builtin-local",model,revision,dimensions:384,backend:"rust-ort"} as const;
 assert.deepEqual(parseSemanticProviderConfig({...config,precision:"q8"}),{...config,precision:"q8"});
 assert.deepEqual(parseSemanticProviderConfig({...config,precision:"fp32"}),{...config,precision:"fp32"});
 assert.throws(()=>parseSemanticProviderConfig({...config,precision:"fp16"}),/precision/i);
 assert.deepEqual(parseSemanticProviderConfig({...config,backend:undefined,precision:"q8"}),{type:"builtin-local",model,revision,dimensions:384,precision:"q8"});
 const fp32=createSemanticEmbeddingProvider(config);
 const explicit=createSemanticEmbeddingProvider({...config,precision:"fp32"});
 const q8=createSemanticEmbeddingProvider({...config,precision:"q8"});
 assert.equal(embeddingProviderIdentity(fp32),embeddingProviderIdentity(explicit));
 assert.notEqual(embeddingProviderIdentity(fp32),embeddingProviderIdentity(q8));
 assert.match(q8.version,/q8.*batch32/);
});

test("native handshake binds configured q8 and rejects an fp32 worker",async()=>{
 const good=worker("good",1000,"q8");
 try{assert.equal((await good.embed(["q8"]))[0]?.length,384)}finally{await good.close()}
 const wrong=worker("good",1000,"q8","fp32");
 try{await assert.rejects(wrong.embed(["q8"]),/handshake/i)}finally{await wrong.close()}
 assert.equal(wrong.pid,undefined);
});

test("Native runner configuration rejects drive-relative or root-relative Windows paths",()=>{
 const config={type:"builtin-local",model,revision,dimensions:384,backend:"rust-ort"} as const;
 for(const runnerPath of [String.raw`C:relative.exe`,String.raw`\runner.exe`,String.raw`\\server\share\runner.exe`]){
   assert.throws(()=>parseSemanticProviderConfig({...config,runnerPath}),/runnerPath/i);
 }
});

test("Native worker binds the platform runtime identity and requires explicit trust", async () => {
 const key = "CODEATLAS_NATIVE_EMBEDDING_RUNNER";
 const hashKey = "CODEATLAS_NATIVE_EMBEDDING_RUNNER_SHA256";
 const previous = process.env[key];
 const previousHash = process.env[hashKey];
 delete process.env[key];
 delete process.env[hashKey];
 try {
  const provider = createSemanticEmbeddingProvider({type:"builtin-local",model,revision,dimensions:384,backend:"rust-ort",precision:"q8"});
  const platform = `${process.platform}-${process.arch}`;
  const runtimeHashes: Record<string, string> = {
   "linux-x64": "ffb75a925ba05e47b235bb66e3e3911714a80b328a9c9425539feb204aa32a23",
   "darwin-arm64": "685d2be5dba1309c89d3a5324b7fd06a5c42f1a61bfea32d14c4cc28d072121d",
   "win32-x64": "508c362f5673483dd3a086379c392795b2e42d10d5e6f3f90ebd7ac21c97af67-234e8898778cdec88d3cb0539508273494082812c968699f3de665a018971625-593d42df78c7f9cbd97c1374af107cfe20985759f98b77afc1448fe41ee3cc76-cf9a3981263f8ec30c9905d136eeaf4b4573209c602198671b958ec86905dea8",
  };
  assert.ok(provider.version.includes(`:runtime-${platform}-${runtimeHashes[platform] ?? "unsupported"}:runner-missing`));
  await assert.rejects(provider.isAvailable(), runtimeHashes[platform] ? /explicit absolute/ : /only developer/);
  await provider.close?.();
 } finally {
  if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
  if (previousHash === undefined) delete process.env[hashKey]; else process.env[hashKey] = previousHash;
 }
});
