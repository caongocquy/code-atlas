import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { detectFilesystemChanges } from '../src/core/indexing/filesystem-change-detector.js';
import { AtlasStore } from '../src/storage/atlas/atlas.store.js';
import { getRepositoryIdentity } from '../src/core/repository/repository-identity.js';
import { createFileHash } from '../src/core/repository/file-hash.js';

async function fixture(label:string,body:(root:string,options:any)=>Promise<void>){
 const root=await fs.mkdtemp(path.join(tmpdir(),'atlas-bounded-hash-'+label+'-'));
 for(let i=0;i<12;i++)await fs.writeFile(path.join(root,'f'+String(i).padStart(2,'0')+'.ts'),'export const f'+i+' = '+i+';\r\n');
 const store=new AtlasStore(path.join(root,'.codeatlas','atlas.db'));
 try{const repoId=store.ensureRepository(getRepositoryIdentity(root)).id;await body(root,{store,repoId,capabilities:['graph','lexical'],versions:{}});}
 finally{store.close();await fs.rm(root,{recursive:true,force:true,maxRetries:15,retryDelay:100});}
}
const original=fs.readFile;
function sourceName(input:any,root:string){
 if(typeof input!=='string'||path.dirname(input)!==root)return undefined;
 const basename=path.basename(input);return /^f\d\d\.ts$/.test(basename)?basename:undefined;
}
test('bounded hashing overlaps source reads but commits exact ordered hashes and progress',async()=>fixture('ordered',async(root,options)=>{
 let active=0,peak=0; const progress:number[]=[];
 fs.readFile=(async(input:any,...args:any[])=>{
  const file=sourceName(input,root);if(!file)return(original as any)(input,...args);
  active++;peak=Math.max(peak,active);
  try{await delay(file==='f00.ts'?25:5);return (original as any)(input,...args);}finally{active--;}
 }) as typeof fs.readFile;
 try{
  options.progress={run:async(title:any,work:any)=>await work({update(){},setProgress(current:number){if(title==='Hashing files')progress.push(current)}}),runAll:async()=>{}};
  const result=await detectFilesystemChanges(root,options);
  assert.ok(peak>1&&peak<=8,'expected bounded overlap, got '+peak);
  assert.deepEqual([...result.fileHashes.keys()],result.relativeFiles);
  for(const file of result.relativeFiles)assert.equal(result.fileHashes.get(file),createFileHash(await original(path.join(root,file),'utf8')));
  assert.deepEqual(progress,Array.from({length:13},(_,i)=>i));assert.equal(active,0);
 }finally{fs.readFile=original;}
}));
test('source failures retain first input-order error and drain all in-flight reads',async()=>fixture('failed',async(root,options)=>{
 let active=0;const started:string[]=[];
 fs.readFile=(async(input:any,...args:any[])=>{
  const file=sourceName(input,root);if(!file)return(original as any)(input,...args);
  started.push(file);active++;
  try{await delay(file==='f00.ts'?25:5);if(file==='f00.ts'||file==='f01.ts')throw Error('failure-'+file);return(original as any)(input,...args);}finally{active--;}
 }) as typeof fs.readFile;
 try{await assert.rejects(detectFilesystemChanges(root,options),/failure-f00.ts/);assert.equal(active,0);assert.ok(started.length<=8);}
 finally{fs.readFile=original;}
}));
test('cancellation drains current bounded batch without starting the next batch',async()=>fixture('cancelled',async(root,options)=>{
 const controller=new AbortController();let active=0;let started=0;
 fs.readFile=(async(input:any,...args:any[])=>{
  const file=sourceName(input,root);if(!file)return(original as any)(input,...args);
  if(++started===1)setTimeout(()=>controller.abort(),1);active++;
  try{await delay(25);return(original as any)(input,...args);}finally{active--;}
 }) as typeof fs.readFile;
 try{await assert.rejects(detectFilesystemChanges(root,{...options,signal:controller.signal}),{name:'IndexCancelledError'});assert.equal(active,0);assert.ok(started<=8);}
 finally{fs.readFile=original;}
}));
