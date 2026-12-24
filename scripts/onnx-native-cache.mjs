#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import console from "node:console";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ONNX_RUNTIME_VERSION, ONNX_RUNTIME_SOURCE_COMMIT, DARWIN_X64_MINIMUM_VERSION, validateDarwinX64OnnxPayload } from "./onnx-darwin-x64.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPOSITORY = "caongocquy/code-atlas";
const WORKFLOW = ".github/workflows/onnx-native-cache.yml";
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 64;
const SOURCE_TREE = "6b84a1b42d42b515460b1d502fe6d30b9b2964f8";
const CMAKE_SHA256 = "d1449f969c54d5c00886d5b643340d493dfb3c81cb39ee29b35453395c11ebf7";
const sha256 = data => createHash("sha256").update(data).digest("hex");
const validName = name => typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.(?:dylib|node)$/.test(name);
const validId = value => Number.isSafeInteger(value) && value > 0;
const entryExists = file => {try{fs.lstatSync(file);return true;}catch(e){if(e.code==="ENOENT")return false;throw e;}};
const sameStat=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
const validSha = value => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
const exactKeys = (value, keys) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(",");
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])) : value;
export const recipeKey = inputs => sha256(JSON.stringify(stable(inputs)));
export const artifactName = (key,attempt) => `onnx-native-v1-${key}-attempt-${attempt}`;

function capture(command,args,options={}) {
  const r=spawnSync(command,args,{encoding:"utf8",...options});
  if(r.error||r.status!==0)throw new Error(`${command} failed: ${r.error?.message??r.stderr}`);
  return r.stdout;
}
export function recipeInputs() {
  if(process.platform!=="darwin"||process.arch!=="x64"||process.version!=="v24.24.0"||!process.env.ImageOS||!process.env.ImageVersion)throw new Error("Unknown Intel runner/toolchain for trusted ONNX cache");
  const recipes=["scripts/build-onnx-darwin-x64.mjs","scripts/checkout-onnx-source.sh","scripts/onnx-darwin-x64.mjs","scripts/onnx-native-cache.mjs","scripts/build-onnx-cache-payload.sh",WORKFLOW,".github/workflows/portable-packaging-smoke.yml"];
  return {schema:1,source:{commit:ONNX_RUNTIME_SOURCE_COMMIT,tree:SOURCE_TREE,version:ONNX_RUNTIME_VERSION,recursiveSubmodules:"gitlinks"},runner:{platform:process.platform,arch:process.arch,imageOS:process.env.ImageOS,imageVersion:process.env.ImageVersion,xcode:capture("xcodebuild",["-version"]).trim(),sdk:capture("xcrun",["--sdk","macosx","--show-sdk-version"]).trim(),clang:capture("clang",["--version"]).trim()},toolchain:{node:process.version,python:"3.12.10",cmake:"3.31.8",cmakeSha256:CMAKE_SHA256,minimumMacOS:DARWIN_X64_MINIMUM_VERSION},recipes:Object.fromEntries(recipes.map(f=>[f,sha256(fs.readFileSync(path.join(ROOT,f)))]))};
}
export function trustedRuns(runs,repo,workflow) {
  return runs.filter(r=>validId(r.id)&&validId(r.run_attempt)&&validSha(r.head_sha)&&r.workflow_id===workflow.id&&r.path===workflow.path&&r.head_branch==="master"&&r.repository?.id===repo.id&&r.repository?.full_name===repo.full_name&&r.head_repository?.id===repo.id&&r.head_repository?.full_name===repo.full_name&&["push","workflow_dispatch"].includes(r.event)&&r.status==="completed"&&r.conclusion==="success");
}
export function matchingArtifact(artifacts,run,repo,key) {
  const matches=artifacts.filter(a=>validId(a.id)&&a.name===artifactName(key,run.run_attempt)&&a.expired===false&&typeof a.digest==="string"&&/^sha256:[0-9a-f]{64}$/.test(a.digest)&&Number.isSafeInteger(a.size_in_bytes)&&a.size_in_bytes>0&&a.size_in_bytes<=MAX_BYTES&&a.workflow_run?.id===run.id&&a.workflow_run?.repository_id===repo.id&&a.workflow_run?.head_repository_id===repo.id&&a.workflow_run?.head_branch==="master"&&a.workflow_run?.head_sha===run.head_sha);
  return matches.length===1?matches[0]:undefined;
}
function validateManifest(manifest,inputs) {
  if(!exactKeys(manifest,["schema","key","inputs","files","build"])||manifest.schema!==1||manifest.key!==recipeKey(inputs)||recipeKey(manifest.inputs)!==manifest.key||!Array.isArray(manifest.files)||!manifest.files.length||manifest.files.length>MAX_FILES)throw new Error("Invalid ONNX cache manifest");
  if(inputs.source){
    const b=manifest.build;
    if(!exactKeys(b,["commit","tree","submodules","python","cmake","pipFreeze"])||b.commit!==inputs.source.commit||b.tree!==inputs.source.tree||b.python!=="Python "+inputs.toolchain.python||b.cmake!=="cmake version "+inputs.toolchain.cmake||typeof b.submodules!=="string"||b.submodules.length>32768||b.submodules.split("\n").some(line=>line&&!/^ [0-9a-f]{40} /.test(line))||typeof b.pipFreeze!=="string"||b.pipFreeze.length>16384)throw new Error("Invalid ONNX build evidence");
  }
  const byName=new Map();let bytes=0;
  for(const entry of manifest.files){
    if(!validName(entry?.name)||byName.has(entry.name)||!Number.isInteger(entry.mode)||entry.mode<0||entry.mode>0o777)throw new Error("Unsafe ONNX cache entry");
    if(entry.type==="file"){
      if(!exactKeys(entry,["name","type","mode","size","sha256"])||!Number.isSafeInteger(entry.size)||entry.size<1||entry.size>MAX_BYTES||typeof entry.sha256!=="string"||!/^[0-9a-f]{64}$/.test(entry.sha256))throw new Error("Invalid ONNX file record");
      bytes+=entry.size;
    }else if(entry.type==="link"){
      if(!exactKeys(entry,["name","type","mode","target"])||!validName(entry.target))throw new Error("Unsafe ONNX link");
    }else throw new Error("Unknown ONNX cache entry");
    byName.set(entry.name,entry);
  }
  if(bytes>MAX_BYTES)throw new Error("ONNX cache payload too large");
  for(const e of byName.values()){
    let target=e;const seen=new Set();
    while(target?.type==="link"){if(seen.has(target.name))throw new Error("Cyclic ONNX link");seen.add(target.name);target=byName.get(target.target);}
    if(!target)throw new Error("Uncontained ONNX link");
  }
  return byName;
}
export function createPayload(nativeDir,staged,inputs,validate=validateDarwinX64OnnxPayload,build=null){
  const st=fs.lstatSync(nativeDir);if(!st.isDirectory()||st.isSymbolicLink()||entryExists(staged))throw new Error("Unsafe ONNX staging path");
  validate(nativeDir);
  const manifest={schema:1,key:recipeKey(inputs),inputs,files:[],build};
  let owned=false;
  try{
    fs.mkdirSync(staged);owned=true;fs.mkdirSync(path.join(staged,"files"));
    for(const name of fs.readdirSync(nativeDir).sort()){
      if(!validName(name))throw new Error("Unexpected native payload file: "+name);
      const source=path.join(nativeDir,name),s=fs.lstatSync(source,{bigint:true}),mode=Number(s.mode&0o777n);
      if(s.isSymbolicLink()){
        const target=fs.readlinkSync(source);
        if(!sameStat(s,fs.lstatSync(source,{bigint:true})))throw new Error("Native link changed: "+name);
        manifest.files.push({name,type:"link",mode,target});continue;
      }
      if(!s.isFile()||s.size>BigInt(MAX_BYTES))throw new Error("Invalid native file: "+name);
      const bytes=fs.readFileSync(source);
      if(!sameStat(s,fs.lstatSync(source,{bigint:true}))||BigInt(bytes.length)!==s.size)throw new Error("Native file changed: "+name);
      manifest.files.push({name,type:"file",mode,size:bytes.length,sha256:sha256(bytes)});
      fs.writeFileSync(path.join(staged,"files",name),bytes,{flag:"wx"});
    }
    validateManifest(manifest,inputs);
    fs.writeFileSync(path.join(staged,"manifest.json"),JSON.stringify(manifest,null,2)+"\n",{flag:"wx"});
  }catch(e){if(owned)fs.rmSync(staged,{recursive:true,force:true});throw e;}
}
export function restorePayload(manifest,readFile,output,inputs,validate=validateDarwinX64OnnxPayload){
  const entries=validateManifest(manifest,inputs);
  if(entryExists(output))throw new Error("ONNX output already exists");
  const temp=fs.mkdtempSync(path.join(path.dirname(output),".onnx-restore-"));
  try{
    for(const e of entries.values())if(e.type==="file"){
      const bytes=readFile(e.name);if(!Buffer.isBuffer(bytes)||bytes.length!==e.size||sha256(bytes)!==e.sha256)throw new Error("ONNX cache content mismatch: "+e.name);
      const dest=path.join(temp,e.name);fs.writeFileSync(dest,bytes,{flag:"wx"});fs.chmodSync(dest,e.mode);
    }
    for(const e of entries.values())if(e.type==="link")fs.symlinkSync(e.target,path.join(temp,e.name));
    if(process.platform!=="win32")for(const e of entries.values())if((fs.lstatSync(path.join(temp,e.name)).mode&0o777)!==e.mode)throw new Error("ONNX cache mode mismatch: "+e.name);
    validate(temp);
    if(entryExists(output))throw new Error("ONNX output already exists");
    fs.renameSync(temp,output);
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
export function validateArchiveNames(names,manifest){
  const expected=new Set(["manifest.json","producer.json",...manifest.files.filter(e=>e.type==="file").map(e=>"files/"+e.name)]);
  const seen=new Set();
  for(const name of names){if(seen.has(name)||(name!=="files/"&&!expected.has(name)))throw new Error("Unexpected ONNX archive entry: "+name);seen.add(name);}
  seen.delete("files/");
  if(seen.size!==expected.size)throw new Error("Incomplete ONNX archive");
}
function unzipFile(zip,name,maxBuffer=MAX_BYTES){
  return Buffer.from(capture("unzip",["-p",zip,name],{encoding:"buffer",maxBuffer}));
}
async function json(url,token,request=globalThis.fetch){
  const response=await request("https://api.github.com"+url,{headers:{authorization:"Bearer "+token,accept:"application/vnd.github+json"}});
  if(!response.ok)throw new Error("GitHub API unavailable: "+response.status);
  return response.json();
}
export async function restoreTrusted(output,inputs,token,{request=globalThis.fetch,validate=validateDarwinX64OnnxPayload}={}){
  const key=recipeKey(inputs);
  const api="/repos/"+REPOSITORY;
  const repo=await json(api,token,request), workflow=await json(api+"/actions/workflows/onnx-native-cache.yml",token,request);
  if(repo.full_name!==REPOSITORY||repo.default_branch!=="master"||workflow.path!==WORKFLOW||!validId(workflow.id))throw new Error("Unexpected ONNX producer identity");
  const {workflow_runs:runs}=await json(api+"/actions/workflows/"+workflow.id+"/runs?branch=master&status=success&per_page=20",token,request);
  for(const run of trustedRuns(runs,repo,workflow)){
    const {artifacts}=await json(api+"/actions/runs/"+run.id+"/artifacts?per_page=100",token,request);
    const artifact=matchingArtifact(artifacts,run,repo,key);if(!artifact)continue;
    const comparison=await json(api+"/compare/"+run.head_sha+"...master",token,request);
    if(comparison.merge_base_commit?.sha!==run.head_sha||!["ahead","identical"].includes(comparison.status))continue;
    const temp=fs.mkdtempSync(path.join(path.dirname(output),".onnx-download-"));
    try{
      const response=await request("https://api.github.com"+api+"/actions/artifacts/"+artifact.id+"/zip",{headers:{authorization:"Bearer "+token,accept:"application/vnd.github+json"},redirect:"follow"});
      if(!response.ok)throw new Error("ONNX artifact download failed: "+response.status);
      const chunks=[];let count=0;
      if(!response.body)throw new Error("Missing ONNX artifact body");
      for await(const chunk of response.body){count+=chunk.length;if(count>artifact.size_in_bytes||count>MAX_BYTES)throw new Error("ONNX artifact exceeds expected size");chunks.push(Buffer.from(chunk));}
      const bytes=Buffer.concat(chunks,count);
      if(bytes.length!==artifact.size_in_bytes||bytes.length>MAX_BYTES||"sha256:"+sha256(bytes)!==artifact.digest)throw new Error("ONNX artifact digest mismatch");
      const zip=path.join(temp,"artifact.zip");fs.writeFileSync(zip,bytes,{flag:"wx"});
      const names=capture("unzip",["-Z1",zip],{maxBuffer:65536}).trimEnd().split("\n");
      if(names.filter(n=>n==="manifest.json").length!==1||names.filter(n=>n==="producer.json").length!==1)throw new Error("Missing or ambiguous ONNX metadata");
      const manifest=JSON.parse(unzipFile(zip,"manifest.json",65536).toString("utf8")),producer=JSON.parse(unzipFile(zip,"producer.json",65536).toString("utf8"));
      validateManifest(manifest,inputs);validateArchiveNames(names,manifest);
      if(!exactKeys(producer,["key","repositoryId","runId","attempt","headSha"])||producer.key!==key||producer.repositoryId!==repo.id||producer.runId!==run.id||producer.attempt!==run.run_attempt||producer.headSha!==run.head_sha)throw new Error("ONNX producer manifest mismatch");
      restorePayload(manifest,n=>unzipFile(zip,"files/"+n),output,inputs,validate);
      console.log(`Trusted ONNX artifact restored: run ${run.id} attempt ${run.run_attempt}, artifact ${artifact.id}, digest ${artifact.digest}`);
      return true;
    }finally{fs.rmSync(temp,{recursive:true,force:true});}
  }
  return false;
}
export function restoreStaged(staged,output,inputs,validate=validateDarwinX64OnnxPayload){
  const regular=(file,limit)=>{const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||s.size>limit)throw new Error("Unsafe ONNX cache file: "+file);return fs.readFileSync(file);};
  const directory=(dir)=>{const s=fs.lstatSync(dir);if(!s.isDirectory()||s.isSymbolicLink())throw new Error("Unsafe ONNX cache directory: "+dir);};
  directory(staged);directory(path.join(staged,"files"));
  if(fs.readdirSync(staged).sort().join(",")!=="files,manifest.json")throw new Error("Unexpected ONNX staging entries");
  const manifest=JSON.parse(regular(path.join(staged,"manifest.json"),65536).toString("utf8"));
  validateManifest(manifest,inputs);
  const actual=fs.readdirSync(path.join(staged,"files")).sort();
  const expected=manifest.files.filter(e=>e.type==="file").map(e=>e.name).sort();
  if(JSON.stringify(actual)!==JSON.stringify(expected))throw new Error("Unexpected ONNX staged files");
  restorePayload(manifest,name=>regular(path.join(staged,"files",name),MAX_BYTES),output,inputs,validate);
}
function output(name,value){if(!process.env.GITHUB_OUTPUT)throw new Error("GITHUB_OUTPUT is required");fs.appendFileSync(process.env.GITHUB_OUTPUT,`${name}=${value}\n`);}
async function main(){
  const [command,native,staged]=process.argv.slice(2);
  if(command==="key"){const inputs=recipeInputs();output("key",recipeKey(inputs));return;}
  const inputs=recipeInputs();
  if(command==="stage"){
    const build={commit:capture("git",["-C",".onnx-source","rev-parse","HEAD"]).trim(),tree:capture("git",["-C",".onnx-source","rev-parse","HEAD^{tree}"]).trim(),submodules:capture("git",["-C",".onnx-source","submodule","status","--recursive"]).trimEnd(),python:capture("python3",["--version"]).trim(),cmake:capture("cmake",["--version"]).split("\n")[0],pipFreeze:capture("python3",["-m","pip","freeze"]).trim()};
    createPayload(native,staged,inputs,validateDarwinX64OnnxPayload,build);return;
  }
  if(command==="restore-cache"){
    restoreStaged(staged,native,inputs);return;
  }
  if(command==="producer"){
    if(process.env.GITHUB_REPOSITORY!==REPOSITORY||process.env.GITHUB_REF!=="refs/heads/master"||!["push","workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME)||!validId(Number(process.env.GITHUB_REPOSITORY_ID))||!validId(Number(process.env.GITHUB_RUN_ID))||!validId(Number(process.env.GITHUB_RUN_ATTEMPT))||!validSha(process.env.GITHUB_SHA))throw new Error("Untrusted ONNX producer event");
    if(capture("git",["rev-parse","HEAD"]).trim()!==process.env.GITHUB_SHA)throw new Error("ONNX producer checkout mismatch");
    fs.writeFileSync(path.join(staged,"producer.json"),JSON.stringify({key:recipeKey(inputs),repositoryId:Number(process.env.GITHUB_REPOSITORY_ID),runId:Number(process.env.GITHUB_RUN_ID),attempt:Number(process.env.GITHUB_RUN_ATTEMPT),headSha:process.env.GITHUB_SHA}),{flag:"wx"});return;
  }
  if(command==="restore-trusted"){
    if(!process.env.GITHUB_TOKEN)throw new Error("Missing read-only GitHub token");
    output("cache-hit",await restoreTrusted(native,inputs,process.env.GITHUB_TOKEN));return;
  }
  throw new Error("Unknown ONNX native cache command");
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().catch(e=>{
    if(process.argv[2]==="restore-trusted"){console.error("Trusted ONNX cache miss:",e.message);output("cache-hit",false);}
    else {console.error(e.message);process.exitCode=1;}
  });
}
