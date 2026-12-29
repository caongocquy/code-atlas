import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createProgressTask } from "../src/adapters/cli/cli-progress-reporter.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { acquireIndexWriterLock } from "../src/core/indexing/index-writer-lock.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";

const cliPath=path.resolve("src/cli.ts");
const tsxLoader=pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;

test("phase start and final counts survive the progress throttle without per-update spam", async () => {
  const messages:string[]=[];
  const task=createProgressTask("First", reporter=>{
    reporter.update("first");
    reporter.update("too soon");
    reporter.setTitle?.("Second");
    reporter.update("start");
    reporter.update("end",true);
    reporter.setProgress(2,2);
  });
  await task.task(message=>messages.push(message));
  assert.ok(messages.some(message=>/First.*first/.test(message)));
  assert.ok(!messages.some(message=>message.includes("too soon")));
  assert.ok(messages.some(message=>/Second.*start/.test(message)));
  assert.ok(messages.some(message=>/Second.*end/.test(message)));
  assert.ok(messages.some(message=>/Second.*2\/2/.test(message)));
});

async function fixture(n=200) {
  const root=await mkdtemp(path.join(tmpdir(),"atlas-cancel-"));
  for(let i=0;i<n;i++){
    const previous=(i+n-1)%n;
    await writeFile(path.join(root,`f${i}.ts`),`import { f${previous} } from "./f${previous}.js";\nexport function f${i}(x:number) { ${Array.from({length:8},(_,j)=>`unknown${j}(x);`).join(" ")} return f${previous}(x); }\n`);
  }
  return root;
}
function snapshot(root:string) {
  const store=new AtlasStore(path.join(root,".codeatlas","atlas.db"),{readOnly:true});
  try{
    const id=getRepositoryIdentity(root).id;
    return {active:store.getActiveGenerationId(id),graph:store.loadGraph(id),coverage:store.getGraphResolutionCoverage(id),diagnostics:store.getGraphResolutionDiagnostics(id)};
  }finally{store.close();}
}
function committedCount(root:string) {
  const db=new DatabaseSync(path.join(root,".codeatlas","atlas.db"),{readOnly:true});
  try{return Number(db.prepare("SELECT count(*) AS n FROM index_generations WHERE status='committed'").get()?.n);}
  finally{db.close();}
}
async function signalAtResolver(root:string,args:string[]){
  return await new Promise<{code:number|null;signal:NodeJS.Signals|null;output:string;sent:boolean;latencyMs:number}>( (resolve,reject)=>{
    const proc=spawn(process.execPath,["--import",tsxLoader,cliPath,...args],{cwd:root,env:{...process.env,HOME:root,CODEX_HOME:path.join(root,".codex-home"),XDG_CONFIG_HOME:path.join(root,".xdg"),NO_COLOR:"1",CI:"true",CODE_ATLAS_EVAL_OFFLINE:"1"},stdio:["ignore","pipe","pipe"]});
    let output="",sent=false,sentAt=0;
    const capture=(chunk:Buffer)=>{
      output+=chunk.toString();
      const match=output.match(/Resolving language relationships[^\r\n]*\b([1-9]\d*)\/(\d+)\b/);
      if(!sent&&match&&Number(match[1])<Number(match[2])){
        sent=true;sentAt=performance.now();proc.kill("SIGINT");
      }
    };
    proc.stdout.on("data",capture);proc.stderr.on("data",capture);
    const timer=setTimeout(()=>{proc.kill("SIGKILL");reject(new Error("Timed out waiting for cancellation: "+output.slice(-2500)));},60_000);
    proc.once("error",error=>{clearTimeout(timer);reject(error)});
    proc.once("close",(code,signal)=>{clearTimeout(timer);resolve({code,signal,output,sent,latencyMs:sentAt?performance.now()-sentAt:0})});
  });
}
const posixOnly={skip:process.platform==="win32"?"Node child.kill(SIGINT) on Windows is not a real console Ctrl+C":false};
test("actual init SIGINT during resolver exits 130 once, publishes nothing, and releases writer lock",posixOnly,async(t)=>{
  const root=await fixture();
  try{
    const result=await signalAtResolver(root,["init","--no-guidance","--agent","codex"]);
    assert.equal(result.sent,true,result.output);
    assert.equal(result.code,130,result.output.slice(-2500));
    assert.equal(result.signal,null);
    t.diagnostic(`signal-to-exit ms: ${result.latencyMs.toFixed(1)}`);
    assert.ok(result.latencyMs<5000,`cancellation took ${result.latencyMs}ms`);
    assert.equal((result.output.match(/\bcancel(?:led|ed)\b/gi)??[]).length,1,result.output.slice(-2500));
    assert.equal(snapshot(root).active,undefined);
    assert.equal(committedCount(root),0);
    await assert.rejects(access(path.join(root,".codex","config.toml")));
    const release=await acquireIndexWriterLock(root);await release();
    // Existing failed-candidate retention remains inert even if stale metadata
    // is malformed; cancellation must not activate or invent a cleanup path.
    const stale=new DatabaseSync(path.join(root,".codeatlas","atlas.db"));
    try {
      const changed=stale.prepare("UPDATE index_generations SET versions_json='invalid' WHERE status='candidate'").run();
      assert.ok(Number(changed.changes)>0);
    }finally{stale.close();}
    assert.equal((await indexRepository(root,{skipGit:true})).kind,"published");
    assert.ok(snapshot(root).active);
  }finally{await rm(root,{recursive:true,force:true});}
});
test("actual sync SIGINT during resolver preserves exact last-good generation and permits retry",posixOnly,async(t)=>{
  const root=await fixture();
  try{
    assert.equal((await indexRepository(root,{skipGit:true})).kind,"published");
    const before=snapshot(root),count=committedCount(root);
    await writeFile(path.join(root,"f0.ts"),'import { f199 } from "./f199.js"; export function f0(x:number) { unknown0(x); return f199(x); }\n');
    const result=await signalAtResolver(root,["sync","--skip-git"]);
    assert.equal(result.sent,true,result.output);
    assert.equal(result.code,130,result.output.slice(-2500));
    assert.equal(result.signal,null);
    t.diagnostic(`signal-to-exit ms: ${result.latencyMs.toFixed(1)}`);
    assert.ok(result.latencyMs<5000,`cancellation took ${result.latencyMs}ms`);
    assert.equal((result.output.match(/\bcancel(?:led|ed)\b/gi)??[]).length,1,result.output.slice(-2500));
    assert.deepEqual(snapshot(root),before);
    assert.equal(committedCount(root),count);
    const release=await acquireIndexWriterLock(root);await release();
    assert.equal((await syncRepository(root,{skipGit:true})).kind,"published");
    assert.notEqual(snapshot(root).active,before.active);
  }finally{await rm(root,{recursive:true,force:true});}
});
test("pre-aborted core request fails as cancelled without publishing, and leaves writer usable",async()=>{
  const root=await fixture(1);
  try{
    const abort=new AbortController();abort.abort();
    const result=await indexRepository(root,{skipGit:true,signal:abort.signal});
    assert.equal(result.kind,"failed");
    assert.equal(result.failure.kind,"cancelled");
    const release=await acquireIndexWriterLock(root);await release();
    assert.equal((await indexRepository(root,{skipGit:true})).kind,"published");
  }finally{await rm(root,{recursive:true,force:true});}
});

test("real terminal Ctrl+C byte during interactive init is cooperative instead of Clack raw-mode exit", {skip:process.platform!=="linux"?"controlling PTY regression is Linux-specific":false},async(t)=>{
  const root=await fixture(100);
  try{
    const script=[
      "import fcntl,json,os,pty,re,select,struct,subprocess,sys,termios,time",
      "master,slave=pty.openpty()",
      "fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',24,100,0,0))",
      "def setup():",
      " os.setsid(); fcntl.ioctl(slave,termios.TIOCSCTTY,0); os.tcsetpgrp(slave,os.getpgrp())",
      "child=subprocess.Popen(sys.argv[1:],stdin=slave,stdout=slave,stderr=slave,preexec_fn=setup)",
      "os.close(slave); chunks=[]; sent=False; sent_at=0; deadline=time.monotonic()+60",
      "while time.monotonic()<deadline:",
      " ready,_,_=select.select([master],[],[],0.1)",
      " if ready:",
      "  try: chunk=os.read(master,65536)",
      "  except OSError: break",
      "  if not chunk: break",
      "  chunks.append(chunk)",
      "  text=b''.join(chunks).decode(errors='replace')",
      "  match=re.search(r'Resolving language relationships[^\\r\\n]*\\b([1-9]\\d*)/(\\d+)\\b',text)",
      "  if not sent and match and int(match[1])<int(match[2]):",
      "   sent=True; sent_at=time.monotonic(); os.write(master,b'\\x03')",
      " elif child.poll() is not None: break",
      "if child.poll() is None: child.kill()",
      "status=child.wait(); os.close(master)",
      "print(json.dumps({'status':status,'sent':sent,'latencyMs':(time.monotonic()-sent_at)*1000 if sent else 0,'output':b''.join(chunks).decode(errors='replace')}))",
    ].join("\n");
    const {execFile}=await import("node:child_process");const {promisify}=await import("node:util");
    const {stdout}=await promisify(execFile)("python3",["-c",script,process.execPath,"--import",tsxLoader,cliPath,"init","--no-guidance","--agent","codex"],{cwd:root,env:{...process.env,HOME:root,CODEX_HOME:path.join(root,".codex-home"),XDG_CONFIG_HOME:path.join(root,".xdg"),NO_COLOR:"1",CI:"false",CODE_ATLAS_EVAL_OFFLINE:"1"},timeout:65_000,maxBuffer:4*1024*1024});
    const result=JSON.parse(stdout);
    assert.equal(result.sent,true,result.output.slice(-2000));
    assert.equal(result.status,130,result.output.slice(-2000));
    t.diagnostic(`keyboard ETX-to-exit ms: ${result.latencyMs.toFixed(1)}`);
    assert.ok(result.latencyMs<5000,`PTY cancellation took ${result.latencyMs}ms`);
    assert.equal((result.output.match(/\bcancel(?:led|ed)\b/gi)??[]).length,1,result.output.slice(-2000));
    assert.equal(snapshot(root).active,undefined);
    assert.equal(committedCount(root),0);
    const release=await acquireIndexWriterLock(root);await release();
  }finally{await rm(root,{recursive:true,force:true});}
});

async function signalAtCandidate(root:string,operation:"index"|"reindex",flags=["--json"]){
  return await new Promise<{code:number|null;signal:NodeJS.Signals|null;stdout:string;stderr:string;sent:boolean}>((resolve,reject)=>{
    const proc=spawn(process.execPath,["--import",tsxLoader,cliPath,operation,"--skip-git",...flags],{cwd:root,env:{...process.env,HOME:root,CODEX_HOME:path.join(root,".codex-home"),XDG_CONFIG_HOME:path.join(root,".xdg"),CODE_ATLAS_EVAL_OFFLINE:"1"},stdio:["ignore","pipe","pipe"]});
    let stdout="",stderr="",sent=false;
    proc.stdout.on("data",data=>{stdout+=String(data)});
    proc.stderr.on("data",data=>{stderr+=String(data)});
    const poll=setInterval(()=>{
      if(sent)return;
      let db:DatabaseSync|undefined;
      try {
        db=new DatabaseSync(path.join(root,".codeatlas","atlas.db"),{readOnly:true});
        if(Number(db.prepare("SELECT count(*) AS n FROM index_generations WHERE status='candidate'").get()?.n)>0){
          sent=true;proc.kill("SIGINT");
        }
      }catch{/* Index has not created the candidate yet. */}
      finally{db?.close();}
    },10);
    const timer=setTimeout(()=>{clearInterval(poll);proc.kill("SIGKILL");reject(new Error("JSON cancellation timed out"));},60_000);
    proc.once("error",error=>{clearInterval(poll);clearTimeout(timer);reject(error)});
    proc.once("close",(code,signal)=>{clearInterval(poll);clearTimeout(timer);resolve({code,signal,stdout,stderr,sent})});
  });
}

test("JSON index and reindex cancel once, preserving cold or prior committed generation",posixOnly,async()=>{
  for(const operation of ["index","reindex"] as const){
    const root=await fixture(60);
    try{
      if(operation==="reindex")assert.equal((await indexRepository(root,{skipGit:true})).kind,"published");
      const before=operation==="reindex"?snapshot(root):undefined;
      const result=await signalAtCandidate(root,operation);
      assert.equal(result.sent,true,result.stderr);
      assert.equal(result.code,130,result.stdout+result.stderr);
      assert.equal(result.signal,null);
      assert.deepEqual(JSON.parse(result.stdout),{cancelled:true,operation});
      assert.doesNotMatch(result.stderr,/Resolving language relationships|Parsing repository|Publishing index/);
      if(before)assert.deepEqual(snapshot(root),before);
      else assert.equal(snapshot(root).active,undefined);
      const release=await acquireIndexWriterLock(root);await release();
    }finally{await rm(root,{recursive:true,force:true});}
  }
});

test("abort at the final publication phase preserves last-good generation and permits immediate retry",async()=>{
  const root=await fixture(2);
  try{
    assert.equal((await indexRepository(root,{skipGit:true})).kind,"published");
    const before=snapshot(root);
    await writeFile(path.join(root,"f0.ts"),"export function f0(x:number) { return x; }\n");
    const controller=new AbortController();
    let seen=false;
    const reporter={setProgress(){},update(message:string){if(message==="Publishing index"){seen=true;controller.abort()}}};
    const progress={update:reporter.update,async run<T>(_title:string,work:(r:typeof reporter)=>Promise<T>|T){return work(reporter)},async runAll(tasks:readonly {work:(r:typeof reporter)=>void|Promise<void>}[]){for(const task of tasks)await task.work(reporter)}};
    const outcome=await syncRepository(root,{skipGit:true,signal:controller.signal,progress});
    assert.equal(seen,true);
    assert.equal(outcome.kind,"failed");assert.equal(outcome.failure.kind,"cancelled");
    assert.deepEqual(snapshot(root),before);
    const release=await acquireIndexWriterLock(root);await release();
    assert.equal((await syncRepository(root,{skipGit:true})).kind,"published");
    assert.notEqual(snapshot(root).active,before.active);
  }finally{await rm(root,{recursive:true,force:true});}
});

test("init cancellation after actual publication reports committed generation and skips integration",async()=>{
  const root=await fixture(1);
  try{
    const {execFile}=await import("node:child_process");const {promisify}=await import("node:util");
    const initModule=pathToFileURL(path.resolve("src/adapters/cli/init.command.ts")).href;
    const pipelineModule=pathToFileURL(path.resolve("src/core/indexing/index-pipeline.service.ts")).href;
    const script=`import {runInitCommand} from ${JSON.stringify(initModule)}; import {indexRepository} from ${JSON.stringify(pipelineModule)};
      await runInitCommand(["--json","--no-guidance","--agent","codex"],process.cwd(),{indexRepository:async(root,options)=>{
       const result=await indexRepository(root,{...options,skipGit:true});process.emit("SIGINT");return result;
      }});`;
    const out=await promisify(execFile)(process.execPath,["--import",tsxLoader,"--input-type=module","-e",script],{cwd:root,env:{...process.env,HOME:root,CODEX_HOME:path.join(root,".codex-home"),XDG_CONFIG_HOME:path.join(root,".xdg"),CODE_ATLAS_EVAL_OFFLINE:"1"}}).then(()=>assert.fail("expected cancellation exit"),error=>error);
    assert.equal(out.code,130);
    const active=snapshot(root).active;
    assert.ok(active);
    assert.deepEqual(JSON.parse(out.stdout),{cancelled:true,operation:"init",published:true,generationId:active});
    assert.equal(committedCount(root),1);
    await assert.rejects(access(path.join(root,".codex","config.toml")));
    const release=await acquireIndexWriterLock(root);await release();
  }finally{await rm(root,{recursive:true,force:true});}
});

test("quiet cancellation preserves silent output and exits 130 without publishing",posixOnly,async()=>{
  const root=await fixture(60);
  try {
    const result=await signalAtCandidate(root,"index",["--quiet"]);
    assert.equal(result.sent,true,result.stderr);
    assert.equal(result.code,130,result.stdout+result.stderr);
    assert.equal(result.signal,null);
    assert.equal(result.stdout,"");
    assert.doesNotMatch(result.stderr,/Resolving language relationships|Parsing repository|Publishing index|cancel(?:led|ed)/i);
    assert.equal(snapshot(root).active,undefined);
    const release=await acquireIndexWriterLock(root);await release();
  }finally{await rm(root,{recursive:true,force:true});}
});
