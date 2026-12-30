import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { qualifyReports } from '../scripts/ca01-core-tsx-qualification.mjs';

const policy = JSON.parse(readFileSync(new URL('./fixtures/ca01-core-tsx-v1.json', import.meta.url)));
const row = identity => ({type:'test:pass',identity,skip:false,todo:false,error:{$type:'undefined'}});
const base = [...policy.moves.map(p=>row(p.before)),row(policy.replacement.before)];
const candidate = [...policy.moves.map(p=>row(p.after)),row(policy.replacement.after)];
const report = rows => [...rows,...Object.entries({tests:rows.length,pass:rows.filter(r=>r.type==='test:pass'&&!r.skip&&!r.todo).length,fail:rows.filter(r=>r.type==='test:fail'&&!r.todo).length,cancelled:0,skipped:rows.filter(r=>r.skip).length,todo:rows.filter(r=>r.todo).length}).map(([key,value])=>({type:'test:diagnostic',message:`${key} ${value}`}))];
const locations = {baseline:{root:'/base',tempRoot:'/tmp'},candidate:{root:'/candidate',tempRoot:'/tmp'}};
const qualify = (b=base,c=candidate) => qualifyReports(report(b),report(c),locations);
test('qualifies only the exact 15 moves and reviewed successful replacement while retaining raw red',()=>{
 const result=qualify();
 assert.equal(result.raw.differentialPass,false);
 assert.equal(result.raw.missingTests.length,16);
 assert.equal(result.translated.differentialPass,true);
 assert.equal(result.releaseAuthorization,false);
 assert.equal(result.historicalGateChanged,false);
});
test('rejects unseen removal, changed coordinates, ambiguity, skip and failure',()=>{
 for(const c of [candidate.slice(1),candidate.map((r,i)=>i===0?{...r,identity:{...r.identity,column:r.identity.column+1}}:r),[...candidate,{...candidate[0],identity:{...candidate[0].identity,column:99999}}],candidate.map((r,i)=>i===candidate.length-1?{...r,skip:true}:r),candidate.map((r,i)=>i===candidate.length-1?{...r,type:'test:fail',error:{message:'broken'}}:r)]) assert.throws(()=>qualify(base,c));
 assert.throws(()=>qualify([...base,row({file:'test/test.ts',line:1,column:1,nesting:0,name:'not reviewed'})],candidate));
});

test('parser roles require exact reviewed source delta and native layout',async()=>{
 const {verifyRoleManifests}=await import('../scripts/ca01-core-tsx-qualification.mjs');
 const d=policy.parserDelta;
 const row=(name,patchSha256,files,prebuilds)=>({name,version:'1',integrity:'sha512-test',sourceSha256:'f'.repeat(64),sourceManifest:{src:'a'},patchSha256,files,prebuilds});
 const shape=role=>Object.fromEntries(Object.entries(d[role+'Native']).map(([target,entries])=>[target,entries.map(e=>({...e,sha256:'a'.repeat(64)}))]));
 const files=role=>Object.fromEntries(d.changed.filter(x=>x[role]!==null).map(x=>[x.file,x[role]]));
 const common=row('unchanged',null,{src:'a'}, {});
 const old={packages:[common,row(d.package,d.baselinePatch,files('baseline'),shape('baseline'))]};
 const next={packages:[common,row(d.package,d.candidatePatch,files('candidate'),shape('candidate'))]};
 verifyRoleManifests(old,next);
 for(const bad of [
  {...next,packages:[common,{...next.packages[1],patchSha256:'bad'}]},
  {...next,packages:[common,{...next.packages[1],files:{...next.packages[1].files,'unreviewed.c':'b'}}]},
  {...next,packages:[common,{...next.packages[1],prebuilds:shape('baseline')}]},
  {...next,packages:[{...common,files:{src:'b'}},next.packages[1]]},
  {packages:[common,common,next.packages[1]]},
 ]) assert.throws(()=>verifyRoleManifests(old,bad));
});

test('exact scoped route does not replace historical parser-aware selection for other revisions',async()=>{
 const {selectRoute}=await import('../scripts/ca01-core-tsx-qualification.mjs');
 const context={event:'pull_request',base:policy.baseline,head:policy.candidate,master:policy.baseline,ref:'refs/pull/70/merge',candidateAncestor:true,baseAncestor:true,controlChanges:[]};
 assert.equal(selectRoute(context),'core-tsx');
 assert.equal(selectRoute({...context,controlChanges:['.github/workflows/ca01-core-tsx-qualification.yml']}),'core-tsx');
 assert.equal(selectRoute({...context,event:'push',ref:'refs/heads/master',head:'new',master:'new',candidateAncestor:false}),'core-tsx');
 for(const bad of [{...context,base:'wrong'},{...context,master:'wrong'},{...context,candidateAncestor:false},{...context,baseAncestor:false},{...context,controlChanges:['src/index.ts']},{...context,event:'push',ref:'refs/heads/feature'},{...context,event:'pull_request_target'}]) assert.equal(selectRoute(bad),'historical');
});

test('workflow binds the real candidate package, exact paired cells and preserved historical routes',()=>{
 const wf=readFileSync(new URL('../.github/workflows/ca01-core-tsx-qualification.yml',import.meta.url),'utf8');
 const phase=readFileSync(new URL('../.github/workflows/phase14b-parser-platform.yml',import.meta.url),'utf8');
 for(const ref of [policy.baseline,policy.candidate])assert.ok(wf.includes('ref: '+ref));
 for(const runner of ['macos-15','macos-15-intel','ubuntu-22.04','windows-2022'])assert.ok(wf.includes('runner: '+runner+'\n'));
 assert.match(wf,/node: \['22\.23\.3', '24\.21\.0'\]/);
 for(const token of ['18207251192','52667901075','2500a47298aa9bba3961678ae4b44237cdcd728b35bed6b2c1d75b12704cb8d2','cec1c4bfff27daddc26b195c7950491beb674ff94989ca9196452561368c8217','z.testzip() is None','baseline/scripts/compare-ca01-tests.mjs','ca01-packed-mcp-smoke.mjs','test/ca09-index-cancellation.test.ts','test/ca10-typescript-import-types.test.ts'])assert.ok(wf.includes(token),token);
 assert.match(wf,/summary:\s+needs: qualify/);
 assert.doesNotMatch(wf,/pull_request_target|continue-on-error: true/);
 assert.match(phase,/ca01-qualification:[\s\S]*?route == 'historical'[\s\S]*?ca01: true/);
 assert.match(phase,/ca01-parser-aware:[\s\S]*?route == 'parser-aware'/);
 assert.match(phase,/ca01-core-tsx:[\s\S]*?route == 'core-tsx'[\s\S]*?uses: \.\/\.github\/workflows\/ca01-core-tsx-qualification\.yml/);
});
