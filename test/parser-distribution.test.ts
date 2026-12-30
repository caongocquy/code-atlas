import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { artifactFiles, unpack } from '../scripts/parser-distribution.mjs';

const script = fileURLToPath(new URL('../scripts/parser-distribution.mjs', import.meta.url));
const platforms = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'];
const sources = JSON.parse(String(readFileSync(new URL('../scripts/parser-sources.json', import.meta.url))));
const nativeHost = `${process.platform}-${process.arch}`;

test('unpack passes tar a relative archive name and extraction destination', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'parser-tar-path-'));
  try {
    const archiveDirectory = path.join(root, 'archives');
    const extractionDirectory = path.join(root, 'extract', 'package');
    mkdirSync(archiveDirectory);
    const archive = path.join(archiveDirectory, 'grammar.tgz');
    writeFileSync(archive, 'fixture');
    const calls: Array<{ command: string; args: string[]; cwd?: string }> = [];
    const execute = (command: string, args: string[], options: { cwd: string }) => {
      calls.push({ command, args, cwd: options.cwd });
      if (args[0] === '-tzf') return 'package/\npackage/package.json\n';
      const destination = args[args.indexOf('-C') + 1];
      mkdirSync(path.join(options.cwd, destination, 'package'), { recursive: true });
      writeFileSync(path.join(options.cwd, destination, 'package', 'package.json'), '{}');
      return '';
    };

    await unpack(archive, path.dirname(extractionDirectory), execute);

    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.command, 'tar');
      assert.equal(call.cwd, archiveDirectory);
      assert.equal(call.args[1], path.basename(archive));
      assert.ok(call.args.every((argument) => !path.isAbsolute(argument)));
    }
    const extractionPath = calls[1].args[calls[1].args.indexOf('-C') + 1];
    assert.ok(extractionPath);
    assert.ok(!extractionPath.includes('\\'));
    assert.equal(await readFileSync(path.join(extractionDirectory, 'package.json'), 'utf8'), '{}');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function sha256(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex');
}

function binary(platform: string) {
  const data = Buffer.alloc(128);
  if (platform.startsWith('linux-')) {
    data.set([0x7f, 0x45, 0x4c, 0x46, 2, 1], 0);
    data.writeUInt16LE(62, 18);
  } else if (platform.startsWith('win32-')) {
    data.set([0x4d, 0x5a], 0);
    data.writeUInt32LE(64, 0x3c);
    data.set([0x50, 0x45, 0, 0], 64);
    data.writeUInt16LE(0x8664, 68);
  } else {
    data.writeUInt32LE(0xfeedfacf, 0);
    data.writeUInt32LE(platform.endsWith('arm64') ? 0x0100000c : 0x01000007, 4);
  }
  return data;
}

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'parser-distribution-'));
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  copyFileSync(script, path.join(root, 'scripts/parser-distribution.mjs'));
  const fixtureSources = structuredClone(sources);
  const packages = [fixtureSources.runtime, ...fixtureSources.grammars].map(({ name, version, integrity, patch }) => {
    const destination = path.join(root, 'vendor/parsers', name);
    mkdirSync(destination, { recursive: true });
    const license = name === '@driftlog/tree-sitter-dart' ? 'ISC' : 'MIT';
    const provenance = JSON.stringify({ name, version: patch?.grammarVersion ?? version, license });
    writeFileSync(path.join(destination, 'package.json'), provenance);
    writeFileSync(path.join(destination, 'LICENSE'), `License: ${license}\n`);
    const files = fixturePackageFiles(destination, provenance, license, patch);
    const prebuilds: Record<string, Array<{ file: string; sha256: string }>> = {};
    for (const platform of platforms) {
      const filename = patch || (name === sources.runtime.name && platform === 'linux-x64') ? `prebuilds/${platform}/napi.node` : `prebuilds/${platform}/parser.node`;
      const bytes = binary(platform);
      mkdirSync(path.dirname(path.join(destination, filename)), { recursive: true });
      writeFileSync(path.join(destination, filename), bytes);
      files[filename] = sha256(bytes);
      prebuilds[platform] = [{ file: filename, sha256: sha256(bytes) }];
      if (['tree-sitter-kotlin', '@driftlog/tree-sitter-dart'].includes(name)) {
        const generatedFile = `prebuilds/${platform}/napi.node`;
        writeFileSync(path.join(destination, generatedFile), bytes);
        files[generatedFile] = sha256(bytes);
        prebuilds[platform].push({ file: generatedFile, sha256: sha256(bytes) });
      }
    }
    return { name, version, integrity, sourceSha256: 'a'.repeat(64), ...(patch ? { patchSha256: patch.sha256 } : {}), sourceManifest: { name, version, license }, files, licenseFiles: { LICENSE: files.LICENSE }, prebuilds };
  });
  const buildLicenseFiles: Record<string, string> = {};
  for (const version of ['7.1.1', '8.9.2']) {
    const relative = `BUILD_LICENSES/node-addon-api-${version}/LICENSE.md`;
    const contents = `MIT License for node-addon-api ${version}\n`;
    const absolute = path.join(root, 'vendor/parsers', relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, contents);
    buildLicenseFiles[relative] = sha256(contents);
  }
  writeFixtureDistribution(root, fixtureSources, {
    schemaVersion: 1,
    runtime: 'tree-sitter@0.25.1',
    build: { napiVersion: 8, nodeAddonApiVersion: '7.1.1', runtimeLinuxAddonApiVersion: '8.9.2', runtimeLinuxCompilers: { cc: '/usr/bin/gcc-11', cxx: '/usr/bin/g++-11', baseline: 'ubuntu-22.04' }, licenseFiles: buildLicenseFiles },
    packages,
  });
  assert.ok(packages.every((pkg) => pkg.prebuilds[nativeHost]?.length));
  return root;
}

function prebuildFixture(root: string) {
  const native = sources.grammars.filter(({ name }: { name: string }) => ['tree-sitter-kotlin', '@driftlog/tree-sitter-dart', 'tree-sitter-javascript', 'tree-sitter-typescript'].includes(name));
  for (const target of platforms) {
    const directory = path.join(root, '.parser-build', target);
    mkdirSync(directory, { recursive: true });
    const packages: Record<string, unknown> = {};
    const artifactSources = target === 'linux-x64' ? [...native, sources.runtime] : native;
    for (const source of artifactSources) {
      const file = source.name === '@driftlog/tree-sitter-dart' ? 'tree-sitter-dart.node' : source.name === 'tree-sitter' ? 'tree-sitter-runtime.node' : `${source.name}.node`;
      const bytes = binary(target);
      writeFileSync(path.join(directory, file), bytes);
      packages[file] = {
        name: source.name,
        version: target === 'darwin-arm64' && source.name === 'tree-sitter-kotlin' ? '0.0.0' : source.version,
        integrity: source.integrity,
        ...fixtureArtifactProvenance(source),
        sha256: sha256(bytes),
        addonApiVersion: source.name === 'tree-sitter' ? '8.9.2' : '7.1.1',
        ...(source.name === 'tree-sitter' ? { toolchain: { cc: '/usr/bin/gcc-11', ccVersion: '11.4.0', cxx: '/usr/bin/g++-11', cxxVersion: '11.4.0', baseline: 'ubuntu-22.04' } } : {}),
      };
    }
    writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      platform: target.split('-')[0],
      arch: target.split('-')[1],
      nodeVersion: 'v22.23.3',
      napiVersion: 8,
      nodeAddonApiVersion: '7.1.1',
      packages,
    }));
  }
}

function run(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [path.join(root, 'scripts/parser-distribution.mjs'), ...args], { cwd: root, encoding: 'utf8' });
}

test('verify rejects a prebuild whose bytes no longer match its recorded checksum', () => {
  const root = fixture();
  try {
    writeFileSync(path.join(root, 'vendor/parsers/tree-sitter-kotlin/prebuilds/linux-x64/parser.node'), 'corrupt');
    const result = run(root, 'verify', '--all-targets');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /checksum|hash|inventory/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify rejects a binary whose machine architecture disagrees with its target directory', () => {
  const root = fixture();
  try {
    const bytes = binary('linux-x64');
    bytes.writeUInt16LE(183, 18);
    const file = path.join(root, 'vendor/parsers/tree-sitter-kotlin/prebuilds/linux-x64/parser.node');
    writeFileSync(file, bytes);
    const manifest = JSON.parse(String(readFileSync(path.join(root, 'vendor/parsers/parser-distribution.json'))));
    const kotlin = manifest.packages.find((pkg: { name: string }) => pkg.name === 'tree-sitter-kotlin');
    kotlin.files['prebuilds/linux-x64/parser.node'] = sha256(bytes);
    kotlin.prebuilds['linux-x64'][0].sha256 = sha256(bytes);
    writeFileSync(path.join(root, 'vendor/parsers/parser-distribution.json'), JSON.stringify(manifest));
    const result = run(root, 'verify');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /architecture|machine|target/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify --all-targets fails closed when one required grammar binary is missing', () => {
  const root = fixture();
  try {
    const manifestPath = path.join(root, 'vendor/parsers/parser-distribution.json');
    const manifest = JSON.parse(String(readFileSync(manifestPath)));
    const dart = manifest.packages.find((pkg: { name: string }) => pkg.name === '@driftlog/tree-sitter-dart');
    delete dart.files['prebuilds/win32-x64/parser.node'];
    delete dart.files['prebuilds/win32-x64/napi.node'];
    delete dart.prebuilds['win32-x64'];
    rmSync(path.join(root, 'vendor/parsers/@driftlog/tree-sitter-dart/prebuilds/win32-x64'), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const result = run(root, 'verify', '--all-targets');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing|required|win32-x64/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify checks only host coverage when --all-targets is omitted', () => {
  const root = fixture();
  try {
    const absent = platforms.find((target) => target !== nativeHost);
    assert.ok(absent);
    rmSync(path.join(root, 'vendor/parsers/tree-sitter-kotlin/prebuilds', absent, 'parser.node'));
    const manifestPath = path.join(root, 'vendor/parsers/parser-distribution.json');
    const manifest = JSON.parse(String(readFileSync(manifestPath)));
    const kotlin = manifest.packages.find((pkg: { name: string }) => pkg.name === 'tree-sitter-kotlin');
    delete kotlin.files[`prebuilds/${absent}/parser.node`];
    delete kotlin.prebuilds[absent];
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const all = run(root, 'verify', '--all-targets');
    const host = run(root, 'verify');
    assert.notEqual(all.status, 0);
    assert.equal(host.status, 0, host.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify --all-targets rejects the upstream runtime binary on Linux x64', () => {
  const root = fixture();
  try {
    const directory = path.join(root, 'vendor/parsers/tree-sitter');
    const oldFile = 'prebuilds/linux-x64/napi.node';
    const upstreamFile = 'prebuilds/linux-x64/tree-sitter.node';
    const bytes = readFileSync(path.join(directory, oldFile));
    writeFileSync(path.join(directory, upstreamFile), bytes);
    rmSync(path.join(directory, oldFile));
    const manifestPath = path.join(root, 'vendor/parsers/parser-distribution.json');
    const manifest = JSON.parse(String(readFileSync(manifestPath)));
    const runtime = manifest.packages.find((pkg: { name: string }) => pkg.name === 'tree-sitter');
    delete runtime.files[oldFile];
    runtime.files[upstreamFile] = sha256(bytes);
    runtime.prebuilds['linux-x64'][0].file = upstreamFile;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const result = run(root, 'verify', '--all-targets');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must use only the generated N-API prebuild/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify rejects a package after its license asset and checksums are removed', () => {
  const root = fixture();
  try {
    const manifestPath = path.join(root, 'vendor/parsers/parser-distribution.json');
    const manifest = JSON.parse(String(readFileSync(manifestPath)));
    const kotlin = manifest.packages.find((pkg: { name: string }) => pkg.name === 'tree-sitter-kotlin');
    delete kotlin.files.LICENSE;
    delete kotlin.licenseFiles.LICENSE;
    rmSync(path.join(root, 'vendor/parsers/tree-sitter-kotlin/LICENSE'));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const result = run(root, 'verify');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /license/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify rejects a missing node-addon-api build license asset', () => {
  const root = fixture();
  try {
    rmSync(path.join(root, 'vendor/parsers/BUILD_LICENSES/node-addon-api-8.9.2/LICENSE.md'));
    const result = run(root, 'verify');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /build license|license asset/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('prepare rejects native artifacts built from a different pinned grammar version', () => {
  const root = fixture();
  try {
    prebuildFixture(root);
    const result = run(root, 'prepare', '--prebuild-input', '.parser-build');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /source provenance or build dependency mismatch/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('artifactFiles accepts the Linux runtime plus Kotlin and Dart binaries', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'parser-artifact-input-'));
  try {
    prebuildFixture(root);
    const artifacts = await artifactFiles(path.join(root, '.parser-build'), 'linux-x64');
    assert.deepEqual(Object.keys(artifacts).sort(), ['tree-sitter-dart.node', 'tree-sitter-javascript.node', 'tree-sitter-kotlin.node', 'tree-sitter-runtime.node', 'tree-sitter-typescript.node']);
    assert.deepEqual(Object.keys(artifacts['tree-sitter-kotlin.node']), ['bytes', 'sourceSha256', 'addonApiVersion']);
    assert.equal(artifacts['tree-sitter-kotlin.node'].sourceSha256, 'b'.repeat(64));
    assert.equal(artifacts['tree-sitter-runtime.node'].addonApiVersion, '8.9.2');
    assert.equal(artifacts['tree-sitter-runtime.node'].toolchain.baseline, 'ubuntu-22.04');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('artifactFiles rejects Linux artifacts without the rebuilt runtime binary', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'parser-artifact-input-'));
  try {
    prebuildFixture(root);
    const directory = path.join(root, '.parser-build/linux-x64');
    const manifestPath = path.join(directory, 'manifest.json');
    const manifest = JSON.parse(String(readFileSync(manifestPath)));
    delete manifest.packages['tree-sitter-runtime.node'];
    rmSync(path.join(directory, 'tree-sitter-runtime.node'));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await assert.rejects(artifactFiles(path.join(root, '.parser-build'), 'linux-x64'), /runtime.*prebuild|runtime.*artifact|exactly/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('artifactFiles rejects a pre-patch artifact set without the rebuilt JavaScript parser', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'parser-artifact-input-'));
  try {
    prebuildFixture(root);
    const directory = path.join(root, '.parser-build/linux-x64');
    const manifestPath = path.join(directory, 'manifest.json');
    const manifest = JSON.parse(String(readFileSync(manifestPath)));
    delete manifest.packages['tree-sitter-javascript.node'];
    rmSync(path.join(directory, 'tree-sitter-javascript.node'), { force: true });
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await assert.rejects(artifactFiles(path.join(root, '.parser-build'), 'linux-x64'), /exactly/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify rejects a JavaScript parser without the pinned patch provenance', () => {
  const root = fixture();
  try {
    const manifestPath = path.join(root, 'vendor/parsers/parser-distribution.json');
    const manifest = JSON.parse(String(readFileSync(manifestPath)));
    const js = manifest.packages.find((pkg: { name: string }) => pkg.name === 'tree-sitter-javascript');
    delete js.patchSha256;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const result = run(root, 'verify');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /patch.*provenance/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('artifactFiles rejects the JavaScript binary with an incorrect patch digest', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'parser-artifact-input-'));
  try {
    prebuildFixture(root);
    const artifacts = await artifactFiles(path.join(root, '.parser-build'), 'linux-x64');
    assert.equal(artifacts['tree-sitter-javascript.node'].patchSha256, sources.grammars.find(({ name }: { name: string }) => name === 'tree-sitter-javascript').patch.sha256);
    const manifestPath = path.join(root, '.parser-build/linux-x64/manifest.json');
    const manifest = JSON.parse(String(readFileSync(manifestPath)));
    manifest.packages['tree-sitter-javascript.node'].patchSha256 = '0'.repeat(64);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await assert.rejects(artifactFiles(path.join(root, '.parser-build'), 'linux-x64'), /patch provenance/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify rejects an unlisted upstream JavaScript prebuild even if inventory hashes match', () => {
  const root = fixture();
  try {
    const target = nativeHost;
    const upstream = `prebuilds/${target}/tree-sitter-javascript.node`;
    const bytes = binary(target);
    writeFileSync(path.join(root, 'vendor/parsers/tree-sitter-javascript', upstream), bytes);
    const manifestPath = path.join(root, 'vendor/parsers/parser-distribution.json');
    const manifest = JSON.parse(String(readFileSync(manifestPath)));
    const js = manifest.packages.find((pkg: { name: string }) => pkg.name === 'tree-sitter-javascript');
    js.files[upstream] = sha256(bytes);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const result = run(root, 'verify');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /patched parser.*prebuild/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Keep the existing registration locations stable for the strict CA-01 comparator.
// These helpers only construct synthetic parser provenance and never modify the oracle.
function fixturePackageFiles(destination: string, provenance: string, license: string, patch?: { after: Record<string, string> }) {
  const files: Record<string, string> = { 'package.json': sha256(provenance), LICENSE: sha256(`License: ${license}\n`) };
  if (patch) {
    for (const relative of Object.keys(patch.after)) {
      const content = `synthetic patched source for ${relative}\n`;
      mkdirSync(path.dirname(path.join(destination, relative)), { recursive: true });
      writeFileSync(path.join(destination, relative), content);
      files[relative] = patch.after[relative] = sha256(content);
    }
  }
  return files;
}

function writeFixtureDistribution(root: string, fixtureSources: unknown, distribution: unknown) {
  writeFileSync(path.join(root, 'scripts/parser-sources.json'), JSON.stringify(fixtureSources));
  writeFileSync(path.join(root, 'vendor/parsers/parser-distribution.json'), JSON.stringify(distribution, null, 2));
}

function fixtureArtifactProvenance(source: { patch?: { sha256: string } }) {
  return { sourceSha256: 'b'.repeat(64), ...(source.patch ? { patchSha256: source.patch.sha256 } : {}) };
}

test('artifactFiles rejects old native artifacts lacking TypeScript import-type repair', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'parser-artifact-input-'));
  try {
    prebuildFixture(root);
    const directory = path.join(root, '.parser-build/linux-x64');
    const manifestPath = path.join(directory, 'manifest.json');
    const manifest = JSON.parse(String(readFileSync(manifestPath)));
    delete manifest.packages['tree-sitter-typescript.node'];
    rmSync(path.join(directory, 'tree-sitter-typescript.node'));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await assert.rejects(artifactFiles(path.join(root, '.parser-build'), 'linux-x64'), /exactly/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verify rejects either unpatched TypeScript or TSX WASM even with matching inventory', () => {
  for (const file of ['tree-sitter-typescript.wasm', 'tree-sitter-tsx.wasm']) {
    const root = fixture();
    try {
      const packageRoot = path.join(root, 'vendor/parsers/tree-sitter-typescript');
      const manifestPath = path.join(root, 'vendor/parsers/parser-distribution.json');
      const manifest = JSON.parse(String(readFileSync(manifestPath)));
      const record = manifest.packages.find((pkg: { name: string }) => pkg.name === 'tree-sitter-typescript');
      const bytes = Buffer.from('upstream WASM');
      writeFileSync(path.join(packageRoot, file), bytes);
      record.files[file] = sha256(bytes);
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const result = run(root, 'verify');
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /unpatched WASM/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
