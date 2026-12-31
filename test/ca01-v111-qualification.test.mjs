import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { qualifyReports, selectRoute } from '../scripts/ca01-v111-qualification.mjs';

const policy=JSON.parse(readFileSync(new URL('./fixtures/ca01-v111-v1.json',import.meta.url)));
const row=(identity,skip=false)=>({type:'test:pass',identity,skip,todo:false,error:{$type:'undefined'}});
const report=rows=>[...rows,...Object.entries({tests:rows.length,pass:rows.filter(r=>r.type==='test:pass'&&!r.skip&&!r.todo).length,fail:rows.filter(r=>r.type==='test:fail'&&!r.todo).length,cancelled:0,skipped:rows.filter(r=>r.skip).length,todo:rows.filter(r=>r.todo).length}).map(([key,value])=>({type:'test:diagnostic',message:`${key} ${value}`}))];
const locations={baseline:{root:'/baseline',tempRoot:'/tmp'},candidate:{root:'/candidate',tempRoot:'/tmp'}};
const base=[...policy.moves,...policy.replacements].map(pair=>row(pair.before));
const candidate=platform=>[...policy.moves,...policy.replacements].map(pair=>row(pair.after)).concat(policy.addedPlatformTests.map(entry=>row(entry.identity,entry.skipPlatforms.includes(platform)?entry.skip:false)));
const qualify=(platform,b=base,c=candidate(platform))=>qualifyReports(report(b),report(c),locations,platform);

test('exact reviewed identities translate without masking raw missing tests or platform-only new skips',()=>{
 for(const platform of ['darwin','linux','win32']){
  const result=qualify(platform);
  assert.equal(result.raw.missingTests.length,policy.moves.length+policy.replacements.length);
  assert.equal(result.translated.missingTests.length,0);
  assert.equal(result.translated.newSkips.length,{darwin:3,linux:2,win32:1}[platform]);
  assert.equal(result.translated.differentialPass,false);
  assert.equal(result.qualification,'V111_CELL_PASS');
  assert.equal(result.historicalGateChanged,false);
  assert.equal(result.releaseAuthorization,false);
 }
});

test('fails closed for unmapped disappearance, changed coordinates or disposition, and unreviewed platform skips',()=>{
 const c=candidate('darwin');
 for(const altered of [c.slice(1),c.map((r,i)=>i===0?{...r,identity:{...r.identity,column:r.identity.column+1}}:r),c.map((r,i)=>i===0?{...r,skip:true}:r),c.map((r,i)=>i===0?{...r,type:'test:fail',error:{message:'broken'}}:r),c.map((r,i)=>i===c.length-1?{...r,skip:false}:r),[...c,row({file:'test/existing.test.ts',line:1,column:1,nesting:0,name:'unreviewed skip'},true)]])assert.throws(()=>qualify('darwin',base,altered));
 assert.throws(()=>qualify('win32',base,c));
});

test('exact scoped route keeps historical protection for unrelated branches, changed base, or product delta',()=>{
 const ctx={event:'pull_request',base:policy.baseline,head:'head',master:policy.baseline,ref:'refs/pull/75/merge',headParent:null,candidateAncestor:true,baseAncestor:true,eventBaseAncestor:true,controlChanges:[]};
 assert.equal(selectRoute(ctx),'v111');
 assert.equal(selectRoute({...ctx,event:'push',ref:policy.branch,base:'0'.repeat(40)}),'v111');
 assert.equal(selectRoute({...ctx,event:'push',ref:'refs/heads/master',master:ctx.head,headParent:policy.baseline,candidateAncestor:false}),'v111');
 assert.equal(selectRoute({...ctx,event:'push',ref:policy.tag,base:'0'.repeat(40),master:ctx.head,headParent:policy.baseline,candidateAncestor:false}),'v111');
 for(const bad of [{...ctx,base:'wrong'},{...ctx,master:'wrong'},{...ctx,candidateAncestor:false},{...ctx,baseAncestor:false},{...ctx,controlChanges:['src/adapters/mcp/mcp-server.ts']},{...ctx,event:'push',ref:'refs/heads/other'},{...ctx,event:'push',ref:policy.tag,master:ctx.head,base:'0'.repeat(40),headParent:'wrong'},{...ctx,event:'pull_request_target'}])assert.equal(selectRoute(bad),'historical');
});

test('workflow binds exact role revisions, all eight native cells, raw comparator, and both packed MCP modes',()=>{
 const wf=readFileSync(new URL('../.github/workflows/ca01-v111-qualification.yml',import.meta.url),'utf8');
 const phase=readFileSync(new URL('../.github/workflows/phase14b-parser-platform.yml',import.meta.url),'utf8');
 for(const ref of [policy.baseline,policy.candidate])assert.ok(wf.includes('ref: '+ref));
 for(const runner of ['macos-15','macos-15-intel','ubuntu-22.04','windows-2022'])assert.ok(wf.includes('runner: '+runner+'\n'));
 assert.match(wf,/node: \['22\.23\.3', '24\.21\.0'\]/);
 for(const token of ['90c3193ac3d798aa7aa005730911131c69d1506e670275421180d06cb0ba2270','baseline/scripts/compare-ca01-tests.mjs','candidate/scripts/ca01-packed-mcp-smoke.mjs','control/scripts/ca01-v111-packed-compact.mjs','pnpm install --frozen-lockfile','run-ca01-suite.mjs','raw-comparator.exit'])assert.ok(wf.includes(token),token);
 assert.match(wf,/summary:\s+needs: qualify/);
 assert.doesNotMatch(wf,/pull_request_target|continue-on-error: true/);
 assert.match(phase,/ca01-qualification:[\s\S]*?route == 'historical'[\s\S]*?ca01: true/);
 assert.match(phase,/ca01-parser-aware:[\s\S]*?route == 'parser-aware'/);
 assert.match(phase,/ca01-core-tsx:[\s\S]*?route == 'core-tsx'/);
 assert.match(phase,/ca01-v111:[\s\S]*?route == 'v111'[\s\S]*?uses: \.\/\.github\/workflows\/ca01-v111-qualification\.yml/);
});
