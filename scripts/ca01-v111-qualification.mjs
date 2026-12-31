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

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const policy = read(new URL('../test/fixtures/ca01-v111-v1.json', import.meta.url));
const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const git = (root,...args) => execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
const records = prefix => readFileSync(prefix+'.jsonl','utf8').trim().split(/\r?\n/).map(JSON.parse);
const controlPaths = new Set([
  '.github/workflows/phase14b-parser-platform.yml',
  '.github/workflows/ca01-v111-qualification.yml',
  'scripts/ca01-v111-qualification.mjs',
  'scripts/ca01-v111-packed-compact.mjs',
  'test/ca01-v111-qualification.test.mjs',
  'test/fixtures/ca01-v111-v1.json',
  'docs/ca01-v111-qualification.md',
]);

export function selectRoute(context, contract = policy) {
  const {event,base,head,master,ref,headParent,candidateAncestor,baseAncestor,eventBaseAncestor,controlChanges} = context;
  if (!baseAncestor || !Array.isArray(controlChanges) || controlChanges.some(file => !controlPaths.has(file))) return 'historical';
  if (event === 'pull_request' && base === contract.baseline && master === contract.baseline && candidateAncestor) return 'v111';
  if (event === 'push' && ref === contract.branch && master === contract.baseline && candidateAncestor && (/^0+$/.test(base) || eventBaseAncestor)) return 'v111';
  if (event === 'push' && ref === 'refs/heads/master' && base === contract.baseline && head === master && headParent === contract.baseline) return 'v111';
  if (event === 'push' && ref === contract.tag && /^0+$/.test(base) && head === master && headParent === contract.baseline) return 'v111';
  return 'historical';
}

function route(event,base,ref) {
  const head = git('.','rev-parse','HEAD'), master = git('.','rev-parse','refs/remotes/origin/master');
  const ancestor = revision => {
    if (!/^[a-f0-9]{40}$/.test(revision) || /^0+$/.test(revision)) return false;
    try { execFileSync('git',['merge-base','--is-ancestor',revision,head],{stdio:'ignore'}); return true; } catch { return false; }
  };
  let controlChanges;
  try { controlChanges = execFileSync('git',['diff','--name-only','--no-renames','-z',policy.candidate,head],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).split('\0').filter(Boolean); }
  catch { return 'historical'; }
  const parents = git('.','show','-s','--format=%P','HEAD').split(' ');
  return selectRoute({event,base,ref,head,master,headParent:parents.length===1?parents[0]:null,controlChanges,candidateAncestor:ancestor(policy.candidate),baseAncestor:ancestor(policy.baseline),eventBaseAncestor:ancestor(base)});
}

export function qualifyReports(baseline,candidate,locations,platform,contract = policy) {
  const raw = compareReports(baseline,candidate,locations);
  assert.ok(raw.strictGreen.baseline && raw.strictGreen.candidate,'Both suites must be strict green');
  const audit = auditTestIdentityDrift(baseline,candidate);
  assert.deepEqual(sorted(audit.moved),sorted(contract.moves),'Unexpected identity migration');
  assert.deepEqual(sorted(audit.removed),sorted(contract.replacements.map(pair=>pair.before)),'Unexpected removed test');
  for (const pair of contract.replacements) {
    assert.ok(audit.added.some(id=>same(id,pair.after)),'Missing reviewed replacement');
    for (const [rows,id] of [[baseline,pair.before],[candidate,pair.after]]) {
      const matches=rows.filter(row=>(row.type==='test:pass'||row.type==='test:fail')&&same(row.identity,id));
      assert.ok(matches.length===1&&matches[0].type==='test:pass'&&!matches[0].skip&&!matches[0].todo,'Reviewed replacement must pass on both sides');
    }
  }
  assert.equal(audit.ambiguous.length,0,'Ambiguous identity');
  assert.equal(audit.outcomeChanges.length,0,'Existing test disposition changed');
  const expectedSkips = [];
  for (const entry of contract.addedPlatformTests) {
    assert.ok(audit.added.some(id => same(id,entry.identity)),'Platform-specific test was not newly added');
    const rows = candidate.filter(row => (row.type==='test:pass'||row.type==='test:fail') && same(row.identity,entry.identity));
    assert.equal(rows.length,1,'Platform-specific test must have one outcome');
    assert.equal(rows[0].type,'test:pass');
    assert.equal(rows[0].todo,false);
    const skip = entry.skipPlatforms.includes(platform);
    assert.deepEqual(rows[0].skip,skip?entry.skip:false,'Unexpected platform-specific skip disposition');
    if (skip) expectedSkips.push(entry.identity);
  }
  const unchanged = ['addedFailures','changedFailures','equivalentFailures','removedFailures','changedSkips','newTodos'];
  const check = (result,missing) => {
    assert.ok(result.strictGreen.baseline && result.strictGreen.candidate,'Strict green required');
    assert.ok(unchanged.every(key => result[key].length===0),'Unexpected failure, skip or todo');
    assert.deepEqual(sorted(result.missingTests),sorted(missing),'Unexpected missing test identities');
    assert.deepEqual(sorted(result.newSkips),sorted(expectedSkips),'Unexpected new skip');
    assert.equal(result.differentialPass,missing.length===0&&expectedSkips.length===0,'Inconsistent differential disposition');
  };
  check(raw,[...contract.moves,...contract.replacements].map(pair=>pair.before));
  const migrated=applyReviewedIdentityMigration(baseline,candidate,contract.moves);
  const revised=migrated.map(row=>{
    const pair=contract.replacements.find(item=>row.type==='test:pass'&&same(row.identity,item.after));
    return pair?{...row,identity:pair.before}:row;
  });
  const translated = compareReports(baseline,revised,locations);
  check(translated,[]);
  return {raw,translated,audit,reviewedPairs:contract.moves,reviewedReplacements:contract.replacements,platformSkips:expectedSkips,qualification:'V111_CELL_PASS',releaseAuthorization:false,historicalGateChanged:false};
}

export function verifySources(baseRoot,candidateRoot,contract = policy) {
  const roots = {baseline:baseRoot,candidate:candidateRoot};
  for (const [role,root] of Object.entries(roots)) {
    assert.equal(git(root,'rev-parse','HEAD'),contract[role]);
    assert.equal(git(root,'rev-parse','HEAD^{tree}'),contract[role+'Tree']);
    git(root,'diff','--quiet','HEAD','--');
  }
  for (const source of contract.sources) for (const [role,root] of Object.entries(roots)) {
    assert.equal(git(root,'rev-parse','HEAD:'+source.file),source[role+'Blob']);
    assert.equal(git(root,'hash-object','--no-filters',source.file),source[role+'Blob']);
  }
  for (const pair of [...contract.moves,...contract.replacements]) assert.ok(contract.sources.some(source=>source.file===pair.before.file&&source.file===pair.after.file),'Migration outside reviewed test source');
  for (const entry of contract.addedPlatformTests) {
    assert.throws(()=>execFileSync('git',['-C',baseRoot,'cat-file','-e','HEAD:'+entry.identity.file],{stdio:'ignore'}),'Platform-specific test file unexpectedly existed in baseline');
    assert.equal(git(candidateRoot,'rev-parse','HEAD:'+entry.identity.file),entry.candidateBlob);
    assert.equal(git(candidateRoot,'hash-object','--no-filters',entry.identity.file),entry.candidateBlob);
  }
  const inputs=['pnpm-lock.yaml','pnpm-workspace.yaml','scripts/parser-sources.json','scripts/run-ca01-suite.mjs','scripts/compare-ca01-tests.mjs','scripts/ca01-test-reporter.mjs','scripts/ca01-test-identity-audit.mjs','scripts/ca01-reviewed-identity-migration.mjs','scripts/ca01-reviewed-location-pairs.mjs','scripts/ca01-reviewed-source-pairs.mjs','scripts/ca01-parser-aware-qualification.mjs','test/fixtures/ca01-parser-aware-v1.json'];
  for (const file of inputs) {
    const bytes=readFileSync(path.join(baseRoot,file));
    assert.ok(bytes.equals(readFileSync(path.join(candidateRoot,file))),'Changed frozen comparison input: '+file);
    assert.ok(bytes.equals(readFileSync(new URL('../'+file,import.meta.url))),'Changed controller comparison input: '+file);
  }
  const basePackage=read(path.join(baseRoot,'package.json')), candidatePackage=read(path.join(candidateRoot,'package.json'));
  assert.equal(basePackage.version,contract.baselineVersion); assert.equal(candidatePackage.version,contract.candidateVersion);
  assert.deepEqual({...basePackage,version:candidatePackage.version},candidatePackage,'Only package version may change');
  const smoke='scripts/ca01-packed-mcp-smoke.mjs';
  const before=readFileSync(path.join(baseRoot,smoke),'utf8'),after=readFileSync(path.join(candidateRoot,smoke),'utf8');
  const expected=before.replace('], stderr: "pipe" });','], env: { CODE_ATLAS_MCP_MODE: "advanced" }, stderr: "pipe" });');
  assert.notEqual(expected,before,'Missing reviewed transport environment insertion');
  assert.equal(after,expected,'Packed legacy smoke changed outside reviewed advanced opt-in');
  assert.equal(after,readFileSync(new URL('../'+smoke,import.meta.url),'utf8'));
}

if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  const [command,baseRoot,candidateRoot,evidence,node,platform,arch]=process.argv.slice(2);
  if(command==='route'){process.stdout.write(route(baseRoot,candidateRoot,evidence)+'\n');process.exit(0);}
  assert.ok(baseRoot&&candidateRoot&&evidence,'Missing role/evidence roots');
  verifySources(baseRoot,candidateRoot);
  if(command==='verify'){
    for (const root of [baseRoot,candidateRoot]) execFileSync(process.execPath,['scripts/parser-distribution.mjs','verify','--all-targets'],{cwd:root,stdio:'inherit'});
    const manifests=[baseRoot,candidateRoot].map(root=>read(path.join(root,'vendor/parsers/parser-distribution.json')));
    assert.deepEqual(manifests[0],manifests[1],'Parser package payload must be identical');
    writeFileSync(path.join(evidence,'parser-role-provenance.json'),JSON.stringify({baseline:policy.baseline,candidate:policy.candidate,manifests},null,2)+'\n');
  }else if(command==='compare'){
    const a=path.join(evidence,'baseline'),b=path.join(evidence,'candidate'),bp=read(a+'.process.json'),cp=read(b+'.process.json');
    verifyProcess(bp,cp,node,platform,arch);
    for (const [root,p] of [[baseRoot,bp],[candidateRoot,cp]]) {
      const expected=git(root,'ls-tree','-r','--name-only','HEAD','test').split('\n').filter(file=>/^test\/[^/]+\.test\.ts$/.test(file)).sort().map(file=>path.normalize(file));
      verifyInventory(expected,p.files);
    }
    const locations={baseline:{root:baseRoot,tempRoot:tmpdir()},candidate:{root:candidateRoot,tempRoot:tmpdir()}},runtime={node,platform,arch};
    const result=qualifyReports(records(a),records(b),locations,platform);
    assert.deepEqual({...result.raw,runtime},read(path.join(evidence,'comparison.json')),'Raw comparator evidence differs');
    assert.equal(Number(readFileSync(path.join(evidence,'raw-comparator.exit'),'utf8').trim()),result.raw.differentialPass?0:1,'Raw comparator exit mismatch');
    writeFileSync(path.join(evidence,'v111-comparison.json'),JSON.stringify({...result,runtime,baselineRevision:policy.baseline,candidateRevision:policy.candidate},null,2)+'\n');
  }else throw new Error('Unknown v1.11.0 qualification command');
}
