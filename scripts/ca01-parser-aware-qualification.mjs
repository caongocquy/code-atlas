import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { URL, pathToFileURL } from 'node:url';
import { compareReports } from './compare-ca01-tests.mjs';
import { auditTestIdentityDrift } from './ca01-test-identity-audit.mjs';
import { selectReviewedLocationPairs } from './ca01-reviewed-location-pairs.mjs';
import { applyReviewedIdentityMigration } from './ca01-reviewed-identity-migration.mjs';

const policy = JSON.parse(readFileSync(new URL('../test/fixtures/ca01-parser-aware-v1.json', import.meta.url)));
const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
const keys = ['addedFailures','changedFailures','equivalentFailures','removedFailures','newSkips','changedSkips','newTodos'];

export function qualifyReports(baseline, candidate, locations, contract = policy) {
  const raw = compareReports(baseline, candidate, locations);
  assert.ok(raw.strictGreen.baseline && raw.strictGreen.candidate, 'Both product suites must be strict green');
  assert.ok(keys.every(key => raw[key].length === 0), 'No failure, skip or todo migration permitted');
  const audit = auditTestIdentityDrift(baseline, candidate);
  assert.ok(!audit.removed.length && !audit.ambiguous.length && !audit.outcomeChanges.length, 'Unreviewed removal, ambiguity or changed disposition');
  const pairs = selectReviewedLocationPairs(audit, contract.sources);
  assert.equal(pairs.length, 8, 'Exactly eight reviewed moves required');
  assert.deepEqual(sorted(pairs), sorted(contract.pairs), 'Reviewed exact old/new locations changed');
  assert.deepEqual(sorted(raw.missingTests), sorted(pairs.map(pair => pair.before)), 'Unexpected missing identities');
  const translated = compareReports(baseline, applyReviewedIdentityMigration(baseline, candidate, pairs), locations);
  assert.ok(translated.strictGreen.baseline && translated.strictGreen.candidate && translated.differentialPass, 'Reviewed parser-aware comparison failed');
  return { raw, translated, reviewedPairs: pairs, audit, releaseAuthorization: false, historicalGateChanged: false, qualification: 'PARSER_AWARE_CELL_PASS' };
}

export function verifySourceBindings(contract, readBlob) {
  for (const source of contract.sources) {
    for (const role of ['baseline','candidate']) assert.equal(readBlob(role, source.file), source[`${role}Blob`], `Reviewed source bytes changed: ${role}/${source.file}`);
  }
}

export function verifyInventory(expected, observed) {
  assert.deepEqual(observed,expected,'Incomplete or expanded full-suite test file inventory');
}

export function verifyProcess(baseline, candidate, node, platform, arch) {
  assert.ok(['v22.23.3','v24.21.0'].includes(node), 'Unapproved Node runtime');
  assert.ok(['darwin-arm64','darwin-x64','linux-x64','win32-x64'].includes(`${platform}-${arch}`), 'Unapproved native target');
  for (const p of [baseline,candidate]) {
    assert.equal(p.exitCode,0,'Suite process failed');
    assert.equal(p.signal,null); assert.equal(p.error,null);
    assert.deepEqual([p.node,p.platform,p.arch],[node,platform,arch],'Incomparable or unapproved runtime');
  }
}

export function verifyRoleManifests(old, next, contract = policy) {
  const index = manifest => {
    const records = new Map();
    for (const row of manifest.packages) {
      assert.ok(row.name && row.version && row.integrity && /^[a-f0-9]{64}$/.test(row.sourceSha256), 'Invalid source provenance');
      assert.ok(!records.has(row.name), 'Duplicate parser record');
      records.set(row.name,row);
    }
    return records;
  };
  const a = index(old), b = index(next);
  assert.deepEqual([...a.keys()].sort(),[...b.keys()].sort(),'Parser package sets differ');
  assert.equal(a.get('tree-sitter-javascript')?.patchSha256,contract.oldPatch,'Wrong baseline parser role');
  assert.equal(b.get('tree-sitter-javascript')?.patchSha256,contract.newPatch,'Wrong candidate parser role');
  for (const [name, before] of a) {
    const after = b.get(name);
    assert.deepEqual([before.version,before.integrity,before.sourceSha256],[after.version,after.integrity,after.sourceSha256],`Parser source provenance changed: ${name}`);
    assert.deepEqual(before.sourceManifest,after.sourceManifest,`Source manifest changed: ${name}`);
    const sourceFiles = row => Object.fromEntries(Object.entries(row.files).filter(([file]) => !file.endsWith('.node')));
    const oldFiles = sourceFiles(before), newFiles = sourceFiles(after);
    if (name !== 'tree-sitter-javascript') assert.equal(before.patchSha256,after.patchSha256,`Unexpected parser patch change: ${name}`);
    else {
      for (const [file, oldHash, newHash] of [
        ['src/scanner.c','b3d3f64284d97bf80749c026862427782cf7ecc0b7dc094e6698ab311c9a42c7','638898c45bce79c007b4a832e63978bdf79e7a9f64f793130c7196b5757fd9c1'],
        ['package.json','4311700f6ed262449cde7162cb993ed79763faa5df6d78607db9888220803393','ae3c8bb0b396fbb51e8ea703021af13e5af81a054428e9e3d87b807a75bc091f'],
      ]) {
        assert.equal(oldFiles[file],oldHash,`Unexpected baseline JS payload: ${file}`);
        assert.equal(newFiles[file],newHash,`Unexpected candidate JS payload: ${file}`);
        delete oldFiles[file]; delete newFiles[file];
      }
    }
    assert.deepEqual(oldFiles,newFiles,`Unreviewed non-native payload changes: ${name}`);
    // Independently compiled native bytes need not be bit-identical. Each is
    // checked by its own pinned distribution verifier; require the same paths/formats.
    const nativeShape = row => Object.fromEntries(Object.entries(row.prebuilds ?? {}).map(([target,entries])=>[target,entries.map(({file,format})=>({file,format}))]));
    assert.deepEqual(nativeShape(before),nativeShape(after),`Native target/file layout changed: ${name}`);
  }
}

const git = (root, ...args) => execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();

const controlAnchor = '9cd91aacbafa7b44c96a0849dfe6e5411a0f8202';
const routeControlPaths = new Set([
  '.github/workflows/phase14b-parser-platform.yml',
  '.github/workflows/ca01-parser-aware-qualification.yml',
  'scripts/ca01-parser-aware-qualification.mjs',
  'test/ca01-parser-aware-qualification.test.mjs',
  'docs/ca01-parser-aware-qualification.md',
]);

// The historical contract is the default; only the reviewed immutable product
// pair and a narrow controller delta may select the parser-aware workflow.
export function selectQualificationRoute({event,base,head,master,ref,candidateAncestor,baseAncestor,controlChanges}) {
  if (!baseAncestor || !Array.isArray(controlChanges) || controlChanges.some(file => !routeControlPaths.has(file))) return 'historical';
  if (event === 'pull_request' && base === policy.baseline && master === policy.baseline && candidateAncestor) return 'parser-aware';
  if (event === 'workflow_dispatch' && master === policy.baseline && candidateAncestor) return 'parser-aware';
  if (event === 'push' && ref === 'refs/heads/master' && base === policy.baseline && head === master) return 'parser-aware';
  return 'historical';
}

function qualificationRoute(event,base,ref) {
  const head = git('.', 'rev-parse', 'HEAD');
  const master = git('.', 'rev-parse', 'refs/remotes/origin/master');
  const ancestor = revision => {
    try { git('.', 'merge-base', '--is-ancestor', revision, head); return true; }
    catch { return false; }
  };
  // --no-renames prevents an allowed destination obscuring an unapproved deletion.
  let controlChanges;
  try {
    controlChanges = execFileSync('git',['diff','--name-only','--no-renames','-z',controlAnchor,head],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).split('\0').filter(Boolean);
  } catch { return 'historical'; }
  return selectQualificationRoute({event,base,head,master,ref,candidateAncestor:ancestor(policy.candidate),baseAncestor:ancestor(policy.baseline),controlChanges});
}

export function verifySources(baseRoot,candidateRoot) {
  const roots = {baseline:baseRoot,candidate:candidateRoot};
  for (const [role,root] of Object.entries(roots)) {
    assert.equal(git(root,'rev-parse','HEAD'),policy[role],`Wrong ${role} revision`);
    assert.equal(git(root,'rev-parse','HEAD^{tree}'),policy[`${role}Tree`]);
    git(root,'diff','--quiet','HEAD','--');
  }
  const locked = ['package.json','pnpm-lock.yaml','pnpm-workspace.yaml','scripts/parser-distribution.mjs','scripts/run-ca01-suite.mjs','scripts/compare-ca01-tests.mjs','scripts/ca01-test-reporter.mjs','scripts/ca01-test-identity-audit.mjs','scripts/ca01-reviewed-location-pairs.mjs','scripts/ca01-reviewed-identity-migration.mjs','scripts/ca01-reviewed-source-pairs.mjs','scripts/ca01-packed-mcp-smoke.mjs'];
  for (const file of locked) {
    const a = readFileSync(path.join(baseRoot,file)), b = readFileSync(path.join(candidateRoot,file));
    assert.ok(a.equals(b),`Locked comparison input changed: ${file}`);
    // Bind controller's imported frozen comparator/helpers to actual tested source.
    if (file.startsWith('scripts/')) assert.ok(a.equals(readFileSync(new URL(`../${file}`,import.meta.url))),`Controller input changed: ${file}`);
  }
  verifySourceBindings(policy,(role,file) => {
    const root = roots[role], committed = git(root,'rev-parse',`HEAD:${file}`);
    assert.equal(git(root,'hash-object','--no-filters',file),committed,`Reviewed worktree bytes changed: ${file}`);
    return committed;
  });
  const recipe = root => JSON.parse(readFileSync(path.join(root,'scripts/parser-sources.json')));
  const a = recipe(baseRoot), b = recipe(candidateRoot);
  const js = r => r.grammars.find(x=>x.name==='tree-sitter-javascript');
  assert.equal(js(a).patch.sha256,policy.oldPatch); assert.equal(js(b).patch.sha256,policy.newPatch);
  delete js(a).patch; delete js(b).patch;
  assert.deepEqual(a,b,'Unexpected parser recipe changes outside JS patch');
}
const read = file => JSON.parse(readFileSync(file,'utf8'));
const records = prefix => readFileSync(`${prefix}.jsonl`,'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [command,baseRoot,candidateRoot,evidence,node,platform,arch] = process.argv.slice(2);
  if (command === 'route') {
    process.stdout.write(qualificationRoute(baseRoot,candidateRoot,evidence) + "\n");
    process.exit(0);
  }
  assert.ok(baseRoot && candidateRoot && evidence,'Missing exact role/evidence roots');
  verifySources(baseRoot,candidateRoot);
  if (command === 'verify') {
    for (const root of [baseRoot,candidateRoot]) execFileSync(process.execPath,['scripts/parser-distribution.mjs','verify','--all-targets'],{cwd:root,stdio:'inherit'});
    const manifests = [baseRoot,candidateRoot].map(root=>read(path.join(root,'vendor/parsers/parser-distribution.json')));
    verifyRoleManifests(...manifests);
    writeFileSync(path.join(evidence,'parser-role-provenance.json'),JSON.stringify({baseline:policy.baseline,candidate:policy.candidate,manifests},null,2)+'\n');
  } else if (command === 'compare') {
    const a = path.join(evidence,'baseline'), b = path.join(evidence,'candidate');
    const bp = read(`${a}.process.json`), cp = read(`${b}.process.json`);
    const runtime = {node,platform,arch};
    const locations = {baseline:{root:baseRoot,tempRoot:tmpdir()},candidate:{root:candidateRoot,tempRoot:tmpdir()}};
    const baseline = records(a), candidate = records(b);
    const raw = {...compareReports(baseline,candidate,locations),runtime};
    assert.deepEqual(raw,read(path.join(evidence,'comparison.json')),'Raw frozen comparator evidence differs');
    verifyProcess(bp,cp,node,platform,arch);
    for (const [root,p] of [[baseRoot,bp],[candidateRoot,cp]]) {
      const expected = git(root,'ls-tree','-r','--name-only','HEAD','test').split('\n').filter(file=>/^test\/[^/]+\.test\.ts$/.test(file)).sort().map(file=>path.normalize(file));
      verifyInventory(expected,p.files);
    }
    const result = qualifyReports(baseline,candidate,locations);
    writeFileSync(path.join(evidence,'parser-aware-comparison.json'),JSON.stringify({...result,runtime,baselineRevision:policy.baseline,candidateRevision:policy.candidate},null,2)+'\n');
  } else throw new Error('Unknown parser-aware command');
}
