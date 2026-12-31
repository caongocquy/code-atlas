import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/adapters/mcp/mcp-server.js";

const root = path.resolve(".");
const packageJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Record<string, unknown>;
const publish = readFileSync(path.join(root, ".github/workflows/publish.yml"), "utf8");
const artifacts = readFileSync(path.join(root, ".github/workflows/release-artifacts.yml"), "utf8");
const release = readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8");
const smoke = readFileSync(path.join(root, ".github/workflows/release-smoke.yml"), "utf8");
const portable = readFileSync(path.join(root, ".github/workflows/portable-packaging-smoke.yml"), "utf8");
const parserBuild = readFileSync(path.join(root, ".github/workflows/tree-sitter-installation.yml"), "utf8");
const bundleSmoke = readFileSync(path.join(root, "scripts/smoke-release-bundle.mjs"), "utf8");
const bundlePackage = readFileSync(path.join(root, "scripts/package-release-bundle.mjs"), "utf8");
const workspace = readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");

test("Phase14F release workflows are valid YAML", () => {
  const result = spawnSync("ruby", ["-e", "require 'yaml'; ARGV.each { |file| YAML.load_file(file) }", ".github/workflows/publish.yml", ".github/workflows/release-artifacts.yml", ".github/workflows/release.yml", ".github/workflows/release-smoke.yml", ".github/workflows/portable-packaging-smoke.yml", ".github/workflows/tree-sitter-installation.yml"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || "Ruby YAML parser failed");
});

test("manual release smoke verifies a real clean npm consumer", () => {
  assert.match(smoke, /workflow_dispatch/);
  assert.match(smoke, /ubuntu-latest/);
  assert.match(smoke, /node-version: 24/);
  assert.match(smoke, /npm@11\.5\.1/);
  assert.match(smoke, /pnpm@11\.22\.0/);
  assert.match(smoke, /pnpm install --frozen-lockfile/);
  assert.match(smoke, /npm pack --silent/);
  assert.match(smoke, /npm pack --silent[^\n]*\| tail -n 1/);
  assert.match(smoke, /workspace:|link:|file:/);
  assert.match(smoke, /npm install "\$TARBALL"/);
  assert.match(smoke, /npm install -g "\$TARBALL" --prefix/);
  assert.match(smoke, /code-atlas-init|init --no-guidance/);
  assert.match(smoke, /code-atlas-status|status/);
  assert.match(smoke, /code-atlas-mcp|initialize/);
  assert.match(smoke, /context-compile --help/);
  assert.match(smoke, /compile_task_context/);
  assert.match(smoke, /GITHUB_STEP_SUMMARY/);
  assert.match(smoke, /upload-artifact@v4/);
  assert.doesNotMatch(smoke, /--legacy-peer-deps|--force|--ignore-scripts/);
});

test("release and portable checks restore and verify the complete parser payload before builds", () => {
  assert.match(parserBuild, /workflow_call:[\s\S]*assemble_only:[\s\S]*type: boolean/);
  for (const workflow of [smoke, portable, publish, artifacts]) {
    assert.match(workflow, /uses: \.\/\.github\/workflows\/tree-sitter-installation\.yml/);
    assert.match(workflow, /code-atlas-parser-consumer-package/);
    assert.match(workflow, /tar -xzf/);
    assert.match(workflow, /tmp\/parser-package/);
    assert.doesNotMatch(workflow, /RUNNER_TEMP\/parser-package/);
    assert.match(workflow, /rm -rf tmp\/parser-package/);
    assert.match(workflow, /node scripts\/parser-distribution\.mjs verify --all-targets/);
    const verified = workflow.indexOf("verify --all-targets");
    const build = Math.max(workflow.indexOf("pnpm run build"), workflow.indexOf("pnpm build"));
    assert.ok(verified >= 0 && build >= 0 && verified < build);
  }
  assert.match(publish, /needs: parser-payload/);
  assert.match(publish, /output\.lastIndexOf\("\\n\["\)/);
  assert.match(publish, /npm pack --silent[^\n]*\| tail -n 1/);
  assert.match(artifacts, /needs: \[metadata, parser-payload\]/);
  assert.match(artifacts, /needs\.metadata\.outputs\.tag/);
  assert.match(artifacts, /WORKFLOW_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(artifacts, /git fetch origin "\$WORKFLOW_SHA"/);
  for (const script of ["parser-distribution.mjs", "parser-sources.json"]) {
    assert.ok(artifacts.includes(`git show FETCH_HEAD:scripts/${script} > scripts/${script}`));
  }
  assert.match(parserBuild, /ref: \$\{\{ inputs\.ref \|\| github\.ref \}\}/);
  assert.match(smoke, /node --import tsx\/esm --input-type=module[^\n]*native-runtime\.ts/);
  assert.match(smoke, /native-runtime\.js/);
  assert.match(smoke, /require\.resolve\("@showdar2112\/code-atlas\/dist\/core\/graph\/parsers\/native-runtime\.js"\)/);
  assert.match(bundleSmoke, /native parsers load every supported language from the artifact/);
  assert.match(bundleSmoke, /load\("core\/graph\/parsers\/native-runtime\.js"\)/);
  assert.match(bundlePackage, /function parsePackMetadata\(/);
  assert.match(bundlePackage, /lastIndexOf\("\\n\["\)/);
});

test("native parser policy delivers every grammar with only required tooling approvals", () => {
  const approved = workspace.split(/\r?\n/).flatMap((line) => {
    const match = /^ {2}["']?([^"':]+)["']?: true$/.exec(line);
    return match ? [match[1]] : [];
  });
  assert.deepEqual(approved.sort(), [
    "@modelcontextprotocol/inspector", "esbuild", "onnxruntime-node", "protobufjs", "tree-sitter", "tree-sitter-cli",
  ].sort());
  const sources = JSON.parse(readFileSync(path.join(root, "scripts/parser-sources.json"), "utf8"));
  assert.equal(sources.runtime.version, "0.25.1");
  assert.deepEqual(sources.grammars.map((grammar: { name: string }) => grammar.name).sort(), [
    "@driftlog/tree-sitter-dart", "tree-sitter-c", "tree-sitter-cpp", "tree-sitter-go", "tree-sitter-java",
    "tree-sitter-javascript", "tree-sitter-kotlin", "tree-sitter-python", "tree-sitter-rust", "tree-sitter-swift", "tree-sitter-typescript",
  ].sort());
  const dependencies = packageJson.dependencies as Record<string, string>;
  for (const name of [sources.runtime.name, ...sources.grammars.map((grammar: { name: string }) => grammar.name), "tree-sitter-cli"]) {
    assert.equal(dependencies[name], undefined, `${name} must not reintroduce consumer install hooks or peer conflicts`);
  }
  const devDependencies = packageJson.devDependencies as Record<string, string>;
  assert.equal(devDependencies["tree-sitter"], "0.25.1");
  assert.equal(devDependencies["tree-sitter-cli"], "0.23.2");
  assert.ok((packageJson.files as string[]).includes("vendor/parsers"));
  assert.match((packageJson.scripts as Record<string, string>)["parsers:verify"], /verify --all-targets/);
  assert.equal((packageJson.scripts as Record<string, string>).prepack, "npm run parsers:verify");
});

test("publish workflow validates the exact tag and package contract", () => {
  assert.match(publish, /tags:\s*\n\s+- ["']v\*["']/);
  assert.match(publish, /node-version: 24/);
  assert.match(publish, /npm@11\.5\.1/);
  assert.match(publish, /id-token:\s*write/);
  assert.match(publish, /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/);
  assert.match(publish, /package_name.*@showdar2112\/code-atlas|== "@showdar2112\/code-atlas"/);
  assert.match(publish, /bin_path.*dist\/cli\.js/);
  assert.match(publish, /npm install --global pnpm@11\.22\.0/);
  assert.match(publish, /pnpm install --frozen-lockfile/);
  assert.doesNotMatch(publish, /npm publish.*NPM_TOKEN/);
});

test("public package metadata points to the canonical repository", () => {
  assert.equal(packageJson.name, "@showdar2112/code-atlas");
  assert.equal(packageJson.version, "1.11.0");
  assert.deepEqual(packageJson.bin, { "code-atlas": "dist/cli.js" });
  assert.deepEqual(packageJson.publishConfig, { access: "public" });
  assert.equal(packageJson.license, "ISC");
  assert.deepEqual(packageJson.repository, {
    type: "git",
    url: "git+https://github.com/caongocquy/code-atlas.git",
  });
  assert.equal(packageJson.homepage, "https://github.com/caongocquy/code-atlas#readme");
  assert.deepEqual(packageJson.bugs, {
    url: "https://github.com/caongocquy/code-atlas/issues",
  });
});

test("CLI and MCP advertise the package release version", async () => {
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "release-version-test", version: "1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.getServerVersion();
    assert.equal(result?.version, packageJson.version);
  } finally {
    await client.close();
    await server.close();
  }
});

test("publish workflow validates package contents and real packed consumers", () => {
  for (const file of ["dist/cli.js", "dist/adapters/cli/cli-presentation.js", "dist/adapters/mcp/mcp-server.js", "README.md", "LICENSE", "package.json"]) {
    assert.match(publish, new RegExp(file.replaceAll(".", "\\.")));
  }
  assert.match(publish, /npm pack --dry-run --json/);
  assert.match(publish, /npm install --ignore-scripts=false/);
  assert.match(publish, /--help/);
  assert.match(publish, /init --no-index --no-guidance/);
  assert.match(publish, /status/);
  assert.match(publish, /JSON\.parse/);
  assert.match(publish, /code-atlas-mcp|"initialize"/);
});

test("publish workflow is duplicate-safe and fails closed on registry errors", () => {
  assert.match(publish, /npm view "@showdar2112\/code-atlas@\$VERSION"/);
  assert.match(publish, /@showdar2112\/code-atlas/);
  assert.match(publish, /already exists; skipping duplicate publish/);
  assert.match(publish, /npm publish --access public --provenance/);
  assert.match(publish, /else[\s\S]*cat "\$error_file" >&2[\s\S]*exit "\$query_status"/);
});

test("release workflow requires npm first and safely handles duplicate releases", () => {
  assert.match(release, /needs: verify-npm/);
  assert.match(release, /contents:\s*write/);
  assert.match(release, /npm view "@showdar2112\/code-atlas@\$VERSION"/);
  assert.match(release, /bin\['code-atlas'\].*dist\/cli\.js/);
  assert.match(release, /releases\/tags\/\$TAG/);
  assert.match(release, /CodeAtlas \$TAG/);
  assert.match(release, /--verify-tag/);
  assert.match(release, /--generate-notes/);
  assert.match(release, /--latest/);
  assert.match(release, /Existing GitHub Release does not match/);
  assert.match(release, /HTTP\/\[\^ \]\+ 404|status code 404/);
  assert.match(release, /for attempt in \{1\.\.60\}/);
  assert.match(release, /sleep 10/);
});

test("manual portable backfill refuses a different parser source contract before refreshing tooling", () => {
  const guard = '"$(git rev-parse HEAD:scripts/parser-sources.json)" != "$(git rev-parse FETCH_HEAD:scripts/parser-sources.json)"';
  const refresh = 'git show FETCH_HEAD:scripts/parser-distribution.mjs > scripts/parser-distribution.mjs';
  const check = artifacts.indexOf(guard);
  assert.ok(check >= 0 && check < artifacts.indexOf(refresh));
});

test("release attachment downloads only the four portable artifacts without merging directories", () => {
  const attach = artifacts.split(/\r?\n {2}publish:\r?\n/)[1]!;
  assert.match(attach, /uses: actions\/download-artifact@v4/);
  assert.match(attach, /pattern: ['"]\{darwin-arm64,darwin-x64,linux-x64,windows-x64\}['"]/);
  assert.match(attach, /merge-multiple: false/);
});

test("release attachment uploads exactly eight verified files and rejects invalid inventories", () => {
  const attach = artifacts.split(/\r?\n {2}publish:\r?\n/)[1]!;
  const script = attach.split(/\r?\n {8}run: \|\r?\n/)[1]!.replaceAll("\r\n", "\n");
  // Exercise the actual workflow shell; intercept only the GitHub CLI boundary.
  const gh = 'gh() { if [[ "$1 $2" == "release view" ]]; then return 0; fi; printf "%s\\n" "$@"; }';
  // Older macOS runners provide the equivalent Perl shasum, not GNU sha256sum.
  const checksumTool = 'rawSha256() { local executable; if executable=$(type -P sha256sum); then "$executable" "$@"; else shasum -a 256 "$@"; fi; }\nsha256sum() { rawSha256 "$@"; }';
  const targets = ["darwin-arm64", "darwin-x64", "linux-x64", "windows-x64"];
  const expected = targets.flatMap((target) => {
    const name = `code-atlas-${target}.${target.startsWith("windows") ? "zip" : "tar.gz"}`;
    return [`release-assets/${target}/${name}`, `release-assets/${target}/${name}.sha256`];
  });
  const cases = [
    "flat mixed artifacts", "valid", "binary hash output", "text hash output", "CRLF hash output", "extra target", "hidden extra file", "missing archive", "wrong checksum", "wrong name", "hash tool failure",
    "noncanonical hash tool output", "extra hash tool line", "binary sidecar marker", "CRLF sidecar", "wrong sidecar basename", "extra checksum line",
  ];
  for (const scenario of cases) {
    const cwd = mkdtempSync(path.join(tmpdir(), "atlas-release-assets-"));
    try {
      for (let i = 0; i < expected.length; i += 2) {
        const file = expected[i]!;
        const body = Buffer.from(file);
        mkdirSync(path.join(cwd, path.dirname(file)), { recursive: true });
        writeFileSync(path.join(cwd, file), body);
        writeFileSync(path.join(cwd, expected[i + 1]!), `${createHash("sha256").update(body).digest("hex")}  ${path.basename(file)}\n`);
      }
      const first = path.join(cwd, expected[0]!);
      const inventory = path.join(cwd, "release-assets");
      if (scenario === "flat mixed artifacts") {
        for (const file of expected) renameSync(path.join(cwd, file), path.join(inventory, path.basename(file)));
        for (const target of targets) rmSync(path.join(inventory, target), { recursive: true });
        writeFileSync(path.join(inventory, "manifest.json"), "parser manifest");
        writeFileSync(path.join(inventory, "tree-sitter-runtime.node"), "colliding parser binaries");
      }
      if (scenario === "extra target") mkdirSync(path.join(inventory, "parser-prebuild"));
      if (scenario === "hidden extra file") writeFileSync(path.join(path.dirname(first), ".unexpected"), "extra");
      if (scenario === "missing archive") rmSync(first);
      if (scenario === "wrong checksum") writeFileSync(first, "corrupted");
      if (scenario === "wrong name") renameSync(first, `${first}.wrong`);
      const firstSidecar = path.join(cwd, expected[1]!);
      if (scenario === "binary sidecar marker") writeFileSync(firstSidecar, readFileSync(firstSidecar, "utf8").replace("  ", " *"));
      if (scenario === "CRLF sidecar") writeFileSync(firstSidecar, readFileSync(firstSidecar, "utf8").replace("\n", "\r\n"));
      if (scenario === "wrong sidecar basename") writeFileSync(firstSidecar, readFileSync(firstSidecar, "utf8").replace(path.basename(first), `../${path.basename(first)}`));
      if (scenario === "extra checksum line") writeFileSync(firstSidecar, readFileSync(firstSidecar, "utf8").repeat(2));
      if (scenario === "hash tool failure") {
        for (const file of expected.filter((file) => file.endsWith(".sha256"))) writeFileSync(path.join(cwd, file), "");
      }
      const toolOutput = scenario === "hash tool failure" ? "sha256sum() { return 1; }\n"
        : scenario === "binary hash output" ? 'sha256sum() { rawSha256 -b "$@"; }\n'
        : scenario === "text hash output" ? 'sha256sum() { local value; value=$(rawSha256 -b "$@") || return; printf "%s  %s\\n" "${value%% *}" "${@: -1}"; }\n'
        : scenario === "CRLF hash output" ? 'sha256sum() { local value; value=$(rawSha256 "$@") || return; printf "%s\\r\\n" "$value"; }\n'
        : scenario === "noncanonical hash tool output" ? 'sha256sum() { local value; value=$(rawSha256 "$@") || return; printf "%s  wrong-name\\n" "${value%% *}"; }\n'
        : scenario === "extra hash tool line" ? 'sha256sum() { rawSha256 "$@" || return; printf "unexpected\\n"; }\n'
        : "";
      const result = spawnSync("bash", ["-c", gh + "\n" + checksumTool + "\n" + toolOutput + script], {
        cwd, encoding: "utf8", timeout: 10_000, env: { ...process.env, TAG: "v1.8.0", GH_REPO: "fixture/repo" },
      });
      assert.ifError(result.error);
      if (["valid", "binary hash output", "text hash output", "CRLF hash output"].includes(scenario)) {
        assert.equal(result.status, 0, `${scenario}: ${result.stderr}`);
        assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
          "release", "upload", "v1.8.0", ...expected, "--repo", "fixture/repo", "--clobber",
        ]);
      } else {
        assert.notEqual(result.status, 0, `${scenario} should fail before upload`);
        assert.doesNotMatch(result.stdout, /^upload$/m, scenario);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});

test("GitHub Release follows successful npm publication instead of racing the tag push", () => {
  assert.match(publish, /github-release:\s*\n\s+needs: publish/);
  assert.match(publish, /uses: \.\/\.github\/workflows\/release\.yml/);
  assert.match(publish, /tag: \$\{\{ github\.ref_name \}\}/);
  assert.match(release, /workflow_call:/);
  assert.match(release, /workflow_dispatch:/);
  assert.doesNotMatch(release, /on:\s*\n\s+push:/);
  assert.match(release, /npm view "@showdar2112\/code-atlas@\$VERSION" version gitHead --json/);
  assert.match(release, /git rev-parse HEAD/);
  assert.match(release, /Registry returned unexpected Git commit/);
});

test("release registry gate rejects same version from the wrong Git commit and retries only 404", () => {
  const script = release.replace(/\r\n/g, "\n").match(/ {10}set -euo pipefail\n {10}expected_commit=.+\n[\s\S]*?(?=\n\n {2}github-release:)/)?.[0];
  assert.ok(script, "Expected actual registry gate shell step");
  const stub = `
    git() { printf '%s\\n' "$EXPECTED_COMMIT"; }
    sleep() { :; }
    npm() {
      if [[ "$SCENARIO" == temporary_404 && ! -f "$RUNNER_TEMP/retried" ]]; then
        touch "$RUNNER_TEMP/retried"
        echo E404 >&2
        return 1
      fi
      if [[ "$SCENARIO" == denied ]]; then echo E401 >&2; return 2; fi
      printf '%s\\n' "$REGISTRY_JSON"
    }
  `;
  const revision = "a".repeat(40);
  for (const [scenario, metadata, ok] of [
    ["matched", {version:"1.10.1",gitHead:revision}, true],
    ["temporary_404", {version:"1.10.1",gitHead:revision}, true],
    ["version_mismatch", {version:"1.10.0",gitHead:revision}, false],
    ["commit_mismatch", {version:"1.10.1",gitHead:"b".repeat(40)}, false],
    ["denied", {}, false],
  ] as const) {
    const temp = mkdtempSync(path.join(tmpdir(), "atlas-release-registry-' quoted-"));
    try {
      const result = spawnSync("bash", ["-c", stub + "\n" + script], {
        cwd: root, encoding: "utf8", timeout: 10_000,
        env: { ...process.env, VERSION:"1.10.1", RUNNER_TEMP:temp, SCENARIO:scenario,
          EXPECTED_COMMIT:revision, REGISTRY_JSON:JSON.stringify(metadata) },
      });
      assert.ifError(result.error);
      assert.equal(result.status === 0, ok, scenario + ": " + result.stderr);
      if (scenario === "commit_mismatch") assert.match(result.stderr, /unexpected Git commit/);
      if (scenario === "temporary_404") assert.match(result.stdout, /retry 1\/60/);
      if (scenario === "denied") assert.match(result.stderr, /E401/);
    } finally { rmSync(temp, { recursive:true, force:true }); }
  }
});
