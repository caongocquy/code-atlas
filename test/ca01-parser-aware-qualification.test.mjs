import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { qualifyReports, verifyRoleManifests, verifySourceBindings, verifyProcess, verifyInventory } from '../scripts/ca01-parser-aware-qualification.mjs';
const policy = JSON.parse(readFileSync(new URL('./fixtures/ca01-parser-aware-v1.json', import.meta.url)));
const none = {$type:'undefined'};
const normal = {file:'test/control.test.ts',line:1,column:1,nesting:0,name:'stable'};
const row = identity => ({type:'test:pass',identity,skip:false,todo:false,error:none});
const report = records => [...records,...Object.entries({tests:records.length,pass:records.filter(x=>x.type==='test:pass'&&!x.skip&&!x.todo).length,fail:records.filter(x=>x.type==='test:fail'&&!x.todo).length,cancelled:0,skipped:records.filter(x=>x.skip).length,todo:records.filter(x=>x.todo).length}).map(([key,value])=>({type:'test:diagnostic',message:`${key} ${value}`}))];
const base = [...policy.pairs.map(p=>row(p.before)),row(normal)];
const candidate = [...policy.pairs.map(p=>row(p.after)),row(normal)];
const locations = {baseline:{root:'/base',tempRoot:'/tmp'},candidate:{root:'/candidate',tempRoot:'/tmp'}};
const qualify = (b=base,c=candidate,p=policy) => qualifyReports(report(b),report(c),locations,p);
test('only eight explicit exact location pairs qualify; raw remains red',()=>{
 const r=qualify(); assert.equal(r.raw.differentialPass,false); assert.equal(r.raw.missingTests.length,8); assert.equal(r.translated.differentialPass,true); assert.equal(r.releaseAuthorization,false);
});
test('reject missing, moved, duplicate, added failures, new skips/todos and changed failures',()=>{
 const fail={type:'test:fail',error:{name:'Error',message:'failure'}};
 const mutants=[candidate.slice(1),candidate.map((x,i)=>i===0?{...x,identity:{...x.identity,column:999}}:x),[...candidate,candidate[0]],candidate.slice(0,-1),[...candidate,row({...normal,name:'new'})].map((x,i)=>i===candidate.length?{...x,...fail}:x),candidate.map((x,i)=>i===0?{...x,skip:true}:x),candidate.map((x,i)=>i===0?{...x,todo:true}:x),candidate.map((x,i)=>i===0?{...x,...fail}:x)];
 for(const m of mutants) assert.throws(()=>qualify(base,m));
 assert.throws(()=>qualify(base.map((x,i)=>i===0?{...x,...fail}:x),candidate.map((x,i)=>i===0?{...x,...fail,error:{name:'Error',message:'changed'}}:x)),/strict green/);
});
test('reject arbitrary mapping, source digest/body and duplicate registry',()=>{
 for(const p of [{...policy,pairs:policy.pairs.slice(1)},{...policy,pairs:[...policy.pairs.slice(0,-1),policy.pairs[0]]},{...policy,sources:[{...policy.sources[0],pairSha256:'0'.repeat(64)},policy.sources[1]]}]) assert.throws(()=>qualify(base,candidate,p));
 const actual=policy.sources.flatMap(s=>[['baseline',s.file,s.baselineBlob],['candidate',s.file,s.candidateBlob]]);
 const read=(role,file)=>actual.find(x=>x[0]===role&&x[1]===file)[2]; verifySourceBindings(policy,read);
 assert.throws(()=>verifySourceBindings(policy,(role,file)=>role==='candidate'?'0'.repeat(40):read(role,file)));
});
test('strict runtime/process and exact target tuple',()=>{
 const p={node:'v24.21.0',platform:'linux',arch:'x64',exitCode:0,signal:null,error:null}; verifyProcess(p,p,'v24.21.0','linux','x64');
 for(const bad of [{...p,exitCode:1},{...p,signal:'SIGKILL'},{...p,error:'spawn'},{...p,node:'v22.23.3'},{...p,arch:'arm64'}]) assert.throws(()=>verifyProcess(p,bad,'v24.21.0','linux','x64'));
});
test('role manifests reject swaps, unexpected source provenance, missing/duplicate records',()=>{
 const js={name:'tree-sitter-javascript',version:'0.25.0',integrity:'sha512-pinned',sourceSha256:'1'.repeat(64),sourceManifest:{name:'tree-sitter-javascript'}};
 const other={name:'tree-sitter',version:'0.25.1',integrity:'sha512-runtime',sourceSha256:'2'.repeat(64),sourceManifest:{name:'tree-sitter'},files:{'index.js':'source','prebuilds/linux-x64/napi.node':'oldNative'},prebuilds:{'linux-x64':[{file:'prebuilds/linux-x64/napi.node',sha256:'oldNative',format:'ELF'}]}};
 const old={packages:[other,{...js,patchSha256:policy.oldPatch,files:{'src/scanner.c':'b3d3f64284d97bf80749c026862427782cf7ecc0b7dc094e6698ab311c9a42c7','package.json':'4311700f6ed262449cde7162cb993ed79763faa5df6d78607db9888220803393'}}]}, next={packages:[{...other,files:{...other.files,'prebuilds/linux-x64/napi.node':'newNative'}},{...js,patchSha256:policy.newPatch,files:{'src/scanner.c':'638898c45bce79c007b4a832e63978bdf79e7a9f64f793130c7196b5757fd9c1','package.json':'ae3c8bb0b396fbb51e8ea703021af13e5af81a054428e9e3d87b807a75bc091f'}}]};
 verifyRoleManifests(old,next,policy); assert.throws(()=>verifyRoleManifests(next,old,policy));
 for(const m of [{packages:[{...other,files:{...other.files,'index.js':'changed'}},next.packages[1]]},{packages:[other,{...next.packages[1],files:{...next.packages[1].files,'unexpected.js':'unexpected'}}]},{packages:[other,{...next.packages[1],files:{...next.packages[1].files,'src/scanner.c':'bad'}}]},{packages:[next.packages[1]]},{packages:[other,other,next.packages[1]]},{packages:[{...other,sourceSha256:'3'.repeat(64)},next.packages[1]]},{packages:[{...other,patchSha256:'4'.repeat(64)},next.packages[1]]}]) assert.throws(()=>verifyRoleManifests(old,m,policy));
});

test('separate workflow pins both native roles, exact 4x2 matrix, keeps historical gate',()=>{
 const wf=readFileSync(new URL('../.github/workflows/ca01-parser-aware-qualification.yml',import.meta.url),'utf8');
 const native=readFileSync(new URL('../.github/workflows/tree-sitter-installation.yml',import.meta.url),'utf8');
 assert.match(wf,/ca01-parser-aware-qualification\.mjs route/);
 assert.match(wf,/artifact_prefix: ca01-pa-baseline-/);assert.match(wf,/artifact_prefix: ca01-pa-candidate-/);
 assert.match(wf,new RegExp(`ref: ${policy.baseline}`));assert.match(wf,new RegExp(`ref: ${policy.candidate}`));
 for(const runner of ['macos-15','macos-15-intel','ubuntu-22.04','windows-2022']) assert.ok(wf.includes(`runner: ${runner}\n`));
 assert.match(wf,/node: \['22\.23\.3', '24\.21\.0'\]/);assert.match(wf,/fail-fast: false/);
 assert.match(wf,/baseline\/scripts\/compare-ca01-tests\.mjs/);assert.match(wf,/ca01-parser-aware-qualification\.mjs compare/);assert.match(wf,/ca01-packed-mcp-smoke\.mjs/);
 assert.doesNotMatch(wf,/pull_request_target|continue-on-error: true|--ignore-scripts.*pnpm install|legacy-parity\.ts.*--integration-target/);
 assert.match(native,/artifact_prefix:\s+type: string\s+required: false\s+default: ""/);
 assert.match(native,/CA01_BASE: c2aba29eb786fd163eff780442f822fe7aadcd16/);
 assert.match(native,/legacy-parity\.ts \.release-base --integration-target/);
 assert.match(native,/!r\.strictGreen\.baseline\|\|!r\.strictGreen\.candidate\|\|!r\.differentialPass/);
});

test('reject incomplete or expanded test file inventories even when event summary is green',()=>{
 const expected=['test/a.test.ts','test/b.test.ts']; verifyInventory(expected,expected);
 assert.throws(()=>verifyInventory(expected,expected.slice(1)));assert.throws(()=>verifyInventory(expected,[...expected,'test/untracked.test.ts']));
});

test('routing selects parser-aware only for the exact approved product pair and control delta', async()=>{
 const {selectQualificationRoute}=await import('../scripts/ca01-parser-aware-qualification.mjs');
 const control='9cd91aacbafa7b44c96a0849dfe6e5411a0f8202';
 const context={event:'pull_request',base:policy.baseline,head:control,master:policy.baseline,ref:'refs/pull/68/merge',candidateAncestor:true,baseAncestor:true,controlChanges:[]};
 assert.equal(selectQualificationRoute(context),'parser-aware');
 assert.equal(selectQualificationRoute({...context,event:'workflow_dispatch',base:''}),'parser-aware');
 const merged={...context,event:'push',ref:'refs/heads/master',head:'1'.repeat(40),master:'1'.repeat(40),candidateAncestor:false};
 assert.equal(selectQualificationRoute(merged),'parser-aware');
 for(const bad of [
  {...context,base:'0'.repeat(40)}, {...context,master:'0'.repeat(40)}, {...context,candidateAncestor:false},
  {...context,baseAncestor:false}, {...context,controlChanges:['src/cli.ts']},
  {...context,controlChanges:['test/fixtures/ca01-parser-aware-v1.json']},
  {...context,controlChanges:['.github/workflows/tree-sitter-installation.yml']},
  {...context,event:'push',ref:'refs/heads/feature'}, {...merged,master:policy.baseline},
  {...merged,base:'0'.repeat(40)}, {...context,event:'pull_request_target'},
 ]) assert.equal(selectQualificationRoute(bad),'historical');
 assert.equal(selectQualificationRoute({...context,controlChanges:['.github/workflows/phase14b-parser-platform.yml','docs/ca01-parser-aware-qualification.md']}),'parser-aware');
});

test('Phase14B routes the exact pair to reusable parser-aware qualification; other changes retain historical qualification',()=>{
 const phase=readFileSync(new URL('../.github/workflows/phase14b-parser-platform.yml',import.meta.url),'utf8');
 const wf=readFileSync(new URL('../.github/workflows/ca01-parser-aware-qualification.yml',import.meta.url),'utf8');
 assert.match(phase,/ca01-qualification:[\s\S]*?if: .*changed == 'true'.*route == 'historical'[\s\S]*?ca01: true/);
 assert.match(phase,/ca01-parser-aware:[\s\S]*?if: .*changed == 'true'.*route == 'parser-aware'[\s\S]*?uses: \.\/\.github\/workflows\/ca01-parser-aware-qualification\.yml/);
 assert.ok(phase.includes('test/fixtures/ca01-parser-aware-v1\\.json$'));
 assert.ok(phase.includes('ca01-parser-aware-qualification\\.yml'));
 assert.match(wf,/workflow_call:/);
 assert.doesNotMatch(wf,/^ {2}pull_request:/m);
 assert.match(wf,/route/);
 assert.match(wf,/summary:\s+needs: qualify/);
});
