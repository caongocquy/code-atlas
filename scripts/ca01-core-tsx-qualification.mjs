import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL, URL } from 'node:url';
import { verifyProcess, verifyInventory } from './ca01-parser-aware-qualification.mjs';
import { compareReports } from './compare-ca01-tests.mjs';
import { auditTestIdentityDrift } from './ca01-test-identity-audit.mjs';
import { applyReviewedIdentityMigration } from './ca01-reviewed-identity-migration.mjs';

const policy = JSON.parse(readFileSync(new URL('../test/fixtures/ca01-core-tsx-v1.json', import.meta.url)));
const sorted = rows => rows.map(row=>JSON.stringify(row)).sort();
const sameIdentity = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const keys = ['addedFailures','changedFailures','equivalentFailures','removedFailures','newSkips','changedSkips','newTodos'];

// Exact source-bound review, not a generalized test-name fallback.
export function qualifyReports(baseline,candidate,locations) {
  const raw=compareReports(baseline,candidate,locations);
  assert.ok(raw.strictGreen.baseline && raw.strictGreen.candidate,'Both suites must be strict green');
  assert.ok(keys.every(key=>raw[key].length===0),'No failure, skip or todo migration permitted');
  const audit=auditTestIdentityDrift(baseline,candidate);
  assert.deepEqual(sorted(audit.moved),sorted(policy.moves),'Unexpected location moves');
  assert.deepEqual(audit.removed,[policy.replacement.before],'Unexpected removed identity');
  assert.ok(!audit.ambiguous.length && !audit.outcomeChanges.length,'Ambiguous or changed disposition');
  assert.equal(audit.added.filter(id=>sameIdentity(id,policy.replacement.after)).length,1,'Missing reviewed replacement');
  const outcome=(rows,id)=>rows.filter(r=>(r.type==='test:pass'||r.type==='test:fail')&&sameIdentity(r.identity,id));
  for(const [rows,id] of [[baseline,policy.replacement.before],[candidate,policy.replacement.after]]) {
    const matches=outcome(rows,id);
    assert.ok(matches.length===1 && matches[0].type==='test:pass' && !matches[0].skip && !matches[0].todo,'Reviewed replacement must pass on both sides');
  }
  assert.deepEqual(sorted(raw.missingTests),sorted([...policy.moves.map(p=>p.before),policy.replacement.before]),'Unexpected raw missing identities');
  const moved=applyReviewedIdentityMigration(baseline,candidate,policy.moves);
  const translatedRows=moved.map(row=>row.type==='test:pass'&&sameIdentity(row.identity,policy.replacement.after)?{...row,identity:policy.replacement.before}:row);
  const translated=compareReports(baseline,translatedRows,locations);
  assert.ok(translated.strictGreen.baseline && translated.strictGreen.candidate && translated.differentialPass,'Reviewed core/TSX comparison failed');
  return {raw,translated,audit,reviewedPairs:policy.moves,reviewedReplacement:policy.replacement,releaseAuthorization:false,historicalGateChanged:false,qualification:'CORE_TSX_CELL_PASS'};
}

export function verifyRoleManifests(old,next) {
  const index=manifest=>{
    const rows=new Map();
    for(const row of manifest.packages){
      assert.ok(row.name && row.version && row.integrity && /^[a-f0-9]{64}$/.test(row.sourceSha256),'Invalid source provenance');
      assert.ok(!rows.has(row.name),'Duplicate parser record');
      rows.set(row.name,row);
    }
    return rows;
  };
  const a=index(old),b=index(next),delta=policy.parserDelta;
  assert.deepEqual([...a.keys()].sort(),[...b.keys()].sort(),'Parser package sets differ');
  assert.ok(a.has(delta.package),'Missing TS parser');
  const nonnative=row=>Object.fromEntries(Object.entries(row.files).filter(([file])=>!file.endsWith('.node')));
  const nativeShape=row=>Object.fromEntries(Object.entries(row.prebuilds??{}).map(([target,entries])=>[target,entries.map(({file,format})=>({file,format}))]));
  for(const [name,before] of a){
    const after=b.get(name),oldFiles=nonnative(before),newFiles=nonnative(after);
    assert.deepEqual([before.version,before.integrity,before.sourceSha256,before.sourceManifest],[after.version,after.integrity,after.sourceSha256,after.sourceManifest],'Source provenance changed: '+name);
    if(name===delta.package){
      assert.equal(before.patchSha256??null,delta.baselinePatch);
      assert.equal(after.patchSha256,delta.candidatePatch);
      for(const {file,baseline,candidate} of delta.changed){
        assert.equal(oldFiles[file]??null,baseline,'Wrong baseline file: '+file);
        assert.equal(newFiles[file]??null,candidate,'Wrong candidate file: '+file);
        delete oldFiles[file];delete newFiles[file];
      }
      assert.deepEqual(nativeShape(before),delta.baselineNative);
      assert.deepEqual(nativeShape(after),delta.candidateNative);
    }else{
      assert.equal(before.patchSha256,after.patchSha256,'Unreviewed patch: '+name);
      assert.deepEqual(nativeShape(before),nativeShape(after),'Unreviewed native layout: '+name);
    }
    assert.deepEqual(oldFiles,newFiles,'Unreviewed non-native payload: '+name);
  }
}

const git=(root,...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
const controlPaths=new Set([
  '.github/workflows/phase14b-parser-platform.yml',
  '.github/workflows/ca01-core-tsx-qualification.yml',
  'scripts/ca01-core-tsx-qualification.mjs',
  'test/ca01-core-tsx-qualification.test.mjs',
  'test/fixtures/ca01-core-tsx-v1.json',
  'docs/ca01-core-tsx-qualification.md',
]);
export function selectRoute({event,base,head,master,ref,candidateAncestor,baseAncestor,controlChanges}){
  if(!baseAncestor||!Array.isArray(controlChanges)||controlChanges.some(file=>!controlPaths.has(file)))return 'historical';
  if(event==='pull_request'&&base===policy.baseline&&master===policy.baseline&&candidateAncestor)return 'core-tsx';
  if(event==='push'&&ref==='refs/heads/master'&&base===policy.baseline&&head===master)return 'core-tsx';
  return 'historical';
}
function route(event,base,ref){
  const head=git('.','rev-parse','HEAD'),master=git('.','rev-parse','refs/remotes/origin/master');
  const ancestor=revision=>{
    try{git('.','merge-base','--is-ancestor',revision,head);return true;}catch{return false;}
  };
  let controlChanges;
  try{controlChanges=execFileSync('git',['diff','--name-only','--no-renames','-z',policy.candidate,head],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).split('\0').filter(Boolean);}catch{return 'historical';}
  return selectRoute({event,base,head,master,ref,controlChanges,candidateAncestor:ancestor(policy.candidate),baseAncestor:ancestor(policy.baseline)});
}
export function verifySources(baseRoot,candidateRoot){
  const roots={baseline:baseRoot,candidate:candidateRoot};
  for(const [role,root] of Object.entries(roots)){
    assert.equal(git(root,'rev-parse','HEAD'),policy[role]);
    assert.equal(git(root,'rev-parse','HEAD^{tree}'),policy[role+'Tree']);
    git(root,'diff','--quiet','HEAD','--');
  }
  for(const source of policy.sources)for(const [role,root] of Object.entries(roots)){
    assert.equal(git(root,'rev-parse','HEAD:'+source.file),source[role+'Blob']);
    assert.equal(git(root,'hash-object','--no-filters',source.file),source[role+'Blob']);
  }
  const inputs=['package.json','pnpm-lock.yaml','pnpm-workspace.yaml','scripts/run-ca01-suite.mjs','scripts/compare-ca01-tests.mjs','scripts/ca01-test-reporter.mjs','scripts/ca01-test-identity-audit.mjs','scripts/ca01-reviewed-identity-migration.mjs','scripts/ca01-packed-mcp-smoke.mjs'];
  for(const file of inputs){
    const baseline=readFileSync(path.join(baseRoot,file));
    assert.ok(baseline.equals(readFileSync(path.join(candidateRoot,file))),'Changed frozen comparison input: '+file);
    if(file.startsWith('scripts/'))assert.ok(baseline.equals(readFileSync(new URL('../'+file,import.meta.url))),'Changed controller comparison input: '+file);
  }
  const recipe=root=>JSON.parse(readFileSync(path.join(root,'scripts/parser-sources.json')));
  const a=recipe(baseRoot),b=recipe(candidateRoot),ts=r=>r.grammars.find(x=>x.name===policy.parserDelta.package);
  assert.equal(ts(a).patch?.sha256??null,policy.parserDelta.baselinePatch);
  assert.equal(ts(b).patch.sha256,policy.parserDelta.candidatePatch);
  delete ts(a).patch;delete ts(b).patch;
  assert.deepEqual(a,b,'Unreviewed parser recipe changes');
}
const read=file=>JSON.parse(readFileSync(file,'utf8'));
const records=prefix=>readFileSync(prefix+'.jsonl','utf8').trim().split(/\r?\n/).map(JSON.parse);
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const [command,baseRoot,candidateRoot,evidence,node,platform,arch]=process.argv.slice(2);
  if(command==='route'){
    process.stdout.write(route(baseRoot,candidateRoot,evidence)+'\n');process.exit(0);
  }
  assert.ok(baseRoot&&candidateRoot&&evidence,'Missing role/evidence roots');
  verifySources(baseRoot,candidateRoot);
  if(command==='verify'){
    for(const root of [baseRoot,candidateRoot])execFileSync(process.execPath,['scripts/parser-distribution.mjs','verify','--all-targets'],{cwd:root,stdio:'inherit'});
    const manifests=[baseRoot,candidateRoot].map(root=>read(path.join(root,'vendor/parsers/parser-distribution.json')));
    verifyRoleManifests(...manifests);
    writeFileSync(path.join(evidence,'parser-role-provenance.json'),JSON.stringify({baseline:policy.baseline,candidate:policy.candidate,manifests},null,2)+'\n');
  }else if(command==='compare'){
    const a=path.join(evidence,'baseline'),b=path.join(evidence,'candidate'),bp=read(a+'.process.json'),cp=read(b+'.process.json');
    verifyProcess(bp,cp,node,platform,arch);
    for(const [root,p] of [[baseRoot,bp],[candidateRoot,cp]]){
      const expected=git(root,'ls-tree','-r','--name-only','HEAD','test').split('\n').filter(file=>/^test\/[^/]+\.test\.ts$/.test(file)).sort().map(file=>path.normalize(file));
      verifyInventory(expected,p.files);
    }
    const locations={baseline:{root:baseRoot,tempRoot:tmpdir()},candidate:{root:candidateRoot,tempRoot:tmpdir()}},runtime={node,platform,arch};
    const result=qualifyReports(records(a),records(b),locations);
    assert.deepEqual({...result.raw,runtime},read(path.join(evidence,'comparison.json')),'Raw comparator evidence differs');
    writeFileSync(path.join(evidence,'core-tsx-comparison.json'),JSON.stringify({...result,runtime,baselineRevision:policy.baseline,candidateRevision:policy.candidate},null,2)+'\n');
  }else throw new Error('Unknown core/TSX command');
}
