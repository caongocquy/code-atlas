import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import process from 'node:process';
import { URL } from 'node:url';

const workflow = readFileSync(new URL('../.github/workflows/phase14b-parser-platform.yml', import.meta.url), 'utf8');
const diffScript = workflow.match(/ {10}base="\$EVENT_BASE"\n[\s\S]*? {10}git diff --name-only "\$base" HEAD > "\$RUNNER_TEMP\/ca01-paths.txt"/)?.[0];
assert.ok(diffScript, 'Expected the actual workflow diff-base block');

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'atlas-branch-base-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-b', 'master');
  git('config', 'user.name', 'Atlas Test'); git('config', 'user.email', 'atlas@example.invalid');
  writeFileSync(path.join(root, 'package.json'), '{}'); git('add', '.'); git('commit', '-m', 'historical');
  const historical = git('rev-parse', 'HEAD');
  mkdirSync(path.join(root, 'src/core/graph'), { recursive: true });
  writeFileSync(path.join(root, 'src/core/graph/symbol.ts'), 'export const old = 1;');
  git('add', '.'); git('commit', '-m', 'already qualified graph change');
  const master = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/master', master);
  git('switch', '-c', 'release/test');
  writeFileSync(path.join(root, 'package.json'), '{"version":"1.10.1"}'); git('add', '.'); git('commit', '-m', 'release metadata');
  const changed = (event, base, ref) => {
    const script = diffScript.replace('d2570bd789095d82442ff332beb36a5ddd998194', historical);
    execFileSync('bash', ['-e', '-c', script], { cwd: root, env: { ...process.env, EVENT_NAME: event, EVENT_BASE: base, EVENT_REF: ref, RUNNER_TEMP: root } });
    const output = path.join(root, 'ca01-paths.txt');
    try { return readFileSync(output, 'utf8').trim().split('\n'); }
    finally { rmSync(output, { force: true }); }
  };
  return {root,git,master,historical,changed};
}

test('first branch push compares with verified master merge base, not historical commits', () => {
  const f = fixture();
  try {
    assert.deepEqual(f.changed('push', '0'.repeat(40), 'refs/heads/release/test'), ['package.json']);
    writeFileSync(path.join(f.root, 'src/core/graph/symbol.ts'), 'export const old = 2;'); f.git('add', '.'); f.git('commit', '-m', 'new protected change');
    assert.deepEqual(f.changed('push', '0'.repeat(40), 'refs/heads/release/test'), ['package.json','src/core/graph/symbol.ts']);
    assert.deepEqual(f.changed('pull_request', f.master, 'refs/pull/1/merge'), ['package.json','src/core/graph/symbol.ts']);
    f.git('update-ref', '-d', 'refs/remotes/origin/master');
    assert.throws(() => f.changed('push', '0'.repeat(40), 'refs/heads/release/test'));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('release tag creation compares only its verified master commit to its first parent', () => {
  const f = fixture();
  try {
    f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    assert.deepEqual(f.changed('push', '0'.repeat(40), 'refs/tags/v1.10.1'), ['package.json']);
    writeFileSync(path.join(f.root, 'src/core/graph/symbol.ts'), 'export const old = 2;');
    f.git('add', '.'); f.git('commit', '-m', 'not on master');
    assert.throws(() => f.changed('push', '0'.repeat(40), 'refs/tags/v1.10.2'));
    f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    assert.deepEqual(f.changed('push', '0'.repeat(40), 'refs/tags/v1.10.2'), ['src/core/graph/symbol.ts']);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
