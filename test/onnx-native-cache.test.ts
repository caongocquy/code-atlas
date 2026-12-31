import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import { recipeKey, artifactName, trustedRuns, matchingArtifact, createPayload, restorePayload, validateArchiveNames } from "../scripts/onnx-native-cache.mjs";

const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
const inputs={schema:1,recipe:"fixture"};
const key=recipeKey(inputs);
const repo={id:123,full_name:"caongocquy/code-atlas"};
const workflow={id:42,path:".github/workflows/onnx-native-cache.yml"};
const run={id:12,run_attempt:2,workflow_id:42,path:workflow.path,head_branch:"master",head_sha:"a".repeat(40),repository:repo,head_repository:repo,event:"push",status:"completed",conclusion:"success"};
const artifact={id:17,name:artifactName(key,2),expired:false,digest:"sha256:"+sha("zip"),size_in_bytes:100,workflow_run:{id:12,repository_id:123,head_repository_id:123,head_branch:"master",head_sha:run.head_sha}};

test("trusted run selection rejects foreign repository, ref, event, workflow, failed attempt",()=>{
 const candidates=[run,{...run,id:13,event:"pull_request"},{...run,id:14,head_branch:"feature"},{...run,id:15,head_repository:{...repo,id:999}},{...run,id:16,workflow_id:999},{...run,id:17,conclusion:"failure"},{...run,id:18,run_attempt:0},{...run,id:19,event:"workflow_dispatch"}];
 assert.deepEqual(trustedRuns(candidates,repo,workflow).map(r=>r.id),[12,19]);
});
test("only exact key and attempt artifact bound to the selected run can restore",()=>{
 assert.equal(matchingArtifact([artifact],run,repo,key)?.id,17);
 for(const candidate of [{...artifact,name:artifactName(key,1)},{...artifact,name:artifactName(recipeKey({different:true}),2)},{...artifact,expired:true},{...artifact,digest:null},{...artifact,workflow_run:{...artifact.workflow_run,id:99}},{...artifact,workflow_run:{...artifact.workflow_run,head_branch:"other"}}]){
   assert.equal(matchingArtifact([candidate],run,repo,key),undefined);
 }
 assert.equal(matchingArtifact([artifact,{...artifact,id:18}],run,repo,key),undefined);
});
test("manifest round trip preserves native executable mode, bytes and link without allowing extra paths",()=>{
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"onnx-cache-test-"));
 try{
  const native=path.join(temp,"native");fs.mkdirSync(native);
  fs.writeFileSync(path.join(native,"binding.node"),"binary",{mode:0o755});
  fs.writeFileSync(path.join(native,"lib.dylib"),"library",{mode:0o644});
  if(process.platform!=="win32")fs.symlinkSync("lib.dylib",path.join(native,"link.dylib"));
  const staged=path.join(temp,"staged");createPayload(native,staged,inputs,()=>{});
  const restored=path.join(temp,"restored"),manifest=JSON.parse(fs.readFileSync(path.join(staged,"manifest.json"),"utf8"));
  restorePayload(manifest,n=>fs.readFileSync(path.join(staged,"files",n)),restored,inputs,()=>{});
  assert.equal(fs.readFileSync(path.join(restored,"binding.node"),"utf8"),"binary");
  if(process.platform!=="win32"){assert.equal(fs.statSync(path.join(restored,"binding.node")).mode&0o777,0o755);assert.equal(fs.readlinkSync(path.join(restored,"link.dylib")),"lib.dylib");}
  const bad=path.join(temp,"bad");
  assert.throws(()=>restorePayload(manifest,()=>Buffer.from("corrupt"),bad,inputs,()=>{}));
  assert.ok(!fs.existsSync(bad));
  const invalid=structuredClone(manifest);invalid.files[0].name="../escape";
  assert.throws(()=>restorePayload(invalid,()=>Buffer.from("binary"),bad,inputs,()=>{}));
  assert.ok(!fs.existsSync(bad));
  assert.throws(()=>validateArchiveNames(["manifest.json","producer.json","files/binding.node","files/binding.node"],manifest));
  assert.throws(()=>validateArchiveNames(["manifest.json","producer.json","../escape"],manifest));
  assert.throws(()=>validateArchiveNames(["manifest.json","producer.json","files/binding.node"],manifest));
 }finally{fs.rmSync(temp,{recursive:true,force:true})}
});

import {restoreTrusted,restoreStaged} from "../scripts/onnx-native-cache.mjs";
import {spawnSync} from "node:child_process";
const payloadResponse=(value:unknown)=>new Response(JSON.stringify(value));
test("read-only resolver rejects wrong artifact digest before extracting native bytes",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"onnx-resolver-"));
 try{
  const output=path.join(dir,"out");
  const calls:string[]=[];
  const request=async(url:string)=>{
   calls.push(url);
   if(url.endsWith("/repos/caongocquy/code-atlas"))return payloadResponse({...repo,default_branch:"master"});
   if(url.endsWith("/actions/workflows/onnx-native-cache.yml"))return payloadResponse(workflow);
   if(url.includes("/runs?"))return payloadResponse({workflow_runs:[{...run,event:"pull_request"},run]});
   if(url.endsWith("/runs/12/artifacts?per_page=100"))return payloadResponse({artifacts:[{...artifact,size_in_bytes:3}]});
   if(url.includes("/compare/"))return payloadResponse({merge_base_commit:{sha:run.head_sha},status:"ahead"});
   if(url.endsWith("/artifacts/17/zip"))return new Response("bad");
   throw new Error("unexpected API "+url);
  };
  await assert.rejects(restoreTrusted(output,inputs,"read-token",{request,validate:()=>{throw Error("not reached");}}),/digest mismatch/);
  assert.equal(fs.existsSync(output),false);
  assert.equal(calls.filter(url=>url.includes("/artifacts/17/zip")).length,1);
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
test("foreign key and non-ancestor producer are misses, with no download",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"onnx-resolver-"));
 try{
  for(const foreign of [true,false]){
   const output=path.join(dir,"out");
   const request=async(url:string)=>{
    if(url.endsWith("/repos/caongocquy/code-atlas"))return payloadResponse({...repo,default_branch:"master"});
    if(url.endsWith("/actions/workflows/onnx-native-cache.yml"))return payloadResponse(workflow);
    if(url.includes("/runs?"))return payloadResponse({workflow_runs:[run]});
    if(url.endsWith("/runs/12/artifacts?per_page=100"))return payloadResponse({artifacts:[foreign?{...artifact,name:artifactName(recipeKey({foreign:true}),2)}:artifact]});
    if(url.includes("/compare/"))return payloadResponse({merge_base_commit:{sha:"b".repeat(40)},status:"diverged"});
    throw new Error("unexpected download "+url);
   };
   assert.equal(await restoreTrusted(output,inputs,"read-token",{request,validate:()=>{throw Error("not reached");}}),false);
   assert.equal(fs.existsSync(output),false);
  }
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
test("staged cache requires exact regular file inventory and rejects tampering",()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"onnx-stage-"));
 try{
  const native=path.join(dir,"native"),staged=path.join(dir,"stage");fs.mkdirSync(native);fs.writeFileSync(path.join(native,"binding.node"),"binary");
  createPayload(native,staged,inputs,()=>{});
  const extra=path.join(staged,"files","extra.node");fs.writeFileSync(extra,"extra");
  assert.throws(()=>restoreStaged(staged,path.join(dir,"out"),inputs,()=>{}),/Unexpected ONNX staged files/);fs.rmSync(extra);
  fs.writeFileSync(path.join(staged,"files","binding.node"),"corrupt");
  assert.throws(()=>restoreStaged(staged,path.join(dir,"out"),inputs,()=>{}),/content mismatch/);
  assert.ok(!fs.existsSync(path.join(dir,"out")));
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
test("producer artifact ZIP round-trip with mock REST and real archive on supported host",async()=>{
 if(process.platform!=="darwin"&&process.platform!=="linux")return;
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"onnx-zip-"));
 try{
  const native=path.join(dir,"native"),staged=path.join(dir,"stage"),output=path.join(dir,"out");fs.mkdirSync(native);
  fs.writeFileSync(path.join(native,"binding.node"),"binary",{mode:0o755});fs.writeFileSync(path.join(native,"lib.dylib"),"library");
  fs.symlinkSync("lib.dylib",path.join(native,"link.dylib"));
  createPayload(native,staged,inputs,()=>{});
  fs.writeFileSync(path.join(staged,"producer.json"),JSON.stringify({key,repositoryId:repo.id,runId:run.id,attempt:run.run_attempt,headSha:run.head_sha}));
  const zip=path.join(dir,"archive.zip");assert.equal(spawnSync("zip",["-qr",zip,"manifest.json","producer.json","files"],{cwd:staged}).status,0);
  const bytes=fs.readFileSync(zip);
  const matching={...artifact,size_in_bytes:bytes.length,digest:"sha256:"+createHash("sha256").update(bytes).digest("hex")};
  const request=async(url:string)=>{
   if(url.endsWith("/repos/caongocquy/code-atlas"))return payloadResponse({...repo,default_branch:"master"});
   if(url.endsWith("/actions/workflows/onnx-native-cache.yml"))return payloadResponse(workflow);
   if(url.includes("/runs?"))return payloadResponse({workflow_runs:[run]});
   if(url.endsWith("/runs/12/artifacts?per_page=100"))return payloadResponse({artifacts:[matching]});
   if(url.includes("/compare/"))return payloadResponse({merge_base_commit:{sha:run.head_sha},status:"ahead"});
   if(url.endsWith("/artifacts/17/zip"))return new Response(bytes);
   throw new Error("unexpected API "+url);
  };
  assert.equal(await restoreTrusted(output,inputs,"read-token",{request,validate:()=>{}}),true);
  assert.equal(fs.readFileSync(path.join(output,"binding.node"),"utf8"),"binary");
  assert.equal(fs.statSync(path.join(output,"binding.node")).mode&0o777,0o755);
  assert.equal(fs.readlinkSync(path.join(output,"link.dylib")),"lib.dylib");
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
test("workflow contract: trusted master producer, restore-only consumers, original full gates",()=>{
 const producer=fs.readFileSync(new URL("../.github/workflows/onnx-native-cache.yml",import.meta.url),"utf8");
 const consumer=fs.readFileSync(new URL("../.github/workflows/portable-packaging-smoke.yml",import.meta.url),"utf8");
 const release=fs.readFileSync(new URL("../.github/workflows/release-artifacts.yml",import.meta.url),"utf8");
 assert.match(producer,/branches: \[master\]/);assert.match(producer,/github\.ref == 'refs\/heads\/master'/);assert.doesNotMatch(producer,/pull_request(?:_target)?:/);
 assert.match(producer,/actions\/cache\/save@v4/);assert.match(producer,/trusted-master-onnx-v1-/);assert.doesNotMatch(producer,/restore-keys:/);
 assert.match(producer,/onnx-native-v1-/);assert.match(producer,/steps\.recipe\.outputs\.key/);
 assert.match(consumer,/actions: read/);assert.match(consumer,/restore-trusted/);assert.doesNotMatch(consumer,/actions\/cache\/(?:restore|save)/);
 for(const text of ["Build full ONNX Runtime 1.30.0 macOS x64 payload","steps.onnx-cache.outputs.cache-hit != 'true'","Run full candidate suite and compare failure assertions","Install external SCIP compiler for enrichment smoke only","Recheck extracted artifact runtime","Enforce full-suite regression gate"])assert.ok(consumer.includes(text),text);
 assert.match(release,/key: onnx-1\.30\.0-f2c39fe2f838cf35ce7da92824f5a5e3ee6e88a7-macos15-x64-coreml-webgpu-cmake3\.31\.8-minos13\.5-v2/);assert.match(release,/node scripts\/onnx-native-cache\.mjs restore-trusted/);
});


test("release uses only exact trusted Intel payloads, keeping the pinned build fallback",()=>{
 const release=fs.readFileSync(new URL("../.github/workflows/release-artifacts.yml",import.meta.url),"utf8");
 assert.match(release,/actions: read/);
 assert.match(release,/id: trusted-onnx[\s\S]*?GITHUB_TOKEN: \$\{\{ github\.token \}\}[\s\S]*?restore-trusted/);
 assert.match(release,/if \[\[ -f scripts\/onnx-native-cache\.mjs \]\]/);
 assert.match(release,/echo "cache-hit=false" >> "\$GITHUB_OUTPUT"/);
 for(const step of ["Restore validated ONNX macOS x64 payload","Check out exact ONNX Runtime source and submodules","Build full ONNX Runtime 1.30.0 macOS x64 payload","Save validated ONNX payload before artifact installation"]){
  const body=release.slice(release.indexOf("- name: "+step),release.indexOf("\n      - name:",release.indexOf("- name: "+step)+10));
  assert.ok(body.includes("steps.trusted-onnx.outputs.cache-hit != 'true'"),step);
  if(!step.startsWith("Restore"))assert.ok(body.includes("steps.onnx-cache.outputs.cache-hit != 'true'"),step);
 }
 assert.match(release,/python-version: '3\.12\.10'/);
 assert.match(release,/checkout-onnx-source\.sh \.onnx-source f2c39fe2f838cf35ce7da92824f5a5e3ee6e88a7 1\.30\.0/);
 assert.match(release,/node scripts\/smoke-release-bundle\.mjs/);
 assert.doesNotMatch(release,/restore-keys:/);
});
