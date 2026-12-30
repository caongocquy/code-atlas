import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import { parse as parseToml } from "smol-toml";
import { parse as parseJsonc } from "jsonc-parser";

import { GRAPH_INDEX_VERSION, LEXICAL_INDEX_VERSION } from "../src/config/constants.js";
import { createFileHash } from "../src/core/repository/file-hash.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { scanRepo } from "../src/core/repository/repository-files.js";
import { getRepositoryStatus } from "../src/core/repository/repository-status.service.js";
import { indexRepository } from "../src/core/indexing/index-pipeline.service.js";
import { isInteractiveMcpSession, MCP_INTERACTIVE_NOTICE } from "../src/adapters/mcp/mcp-server.js";
import { isEphemeralMcpPath, resolveDurableMcpLaunch } from "../src/infrastructure/integration/mcp-launcher.js";
import { createAgentIntegrationService } from "../src/infrastructure/integration/default-integrations.js";
import { installGuidance } from "../src/infrastructure/integration/strict-guidance.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";

const execFile = promisify(execFileCallback);
const cliPath = path.resolve("src/cli.ts");
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;

async function fixture(name: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), `code-atlas-phase-12-${name}-`));
}

async function runCli(repoPath: string, ...args: string[]): Promise<{ stdout: string; stderr: string }> {
  const durableCliPath = path.resolve("node_modules/.bin", process.platform === "win32" ? "code-atlas.cmd" : "code-atlas");
  const env = {
    ...process.env,
    CODEX_HOME: path.join(repoPath, ".codex-home"),
    XDG_CONFIG_HOME: path.join(repoPath, ".xdg"),
    USERPROFILE: repoPath,
    APPDATA: path.join(repoPath, ".appdata"),
    HOME: repoPath,
    NO_COLOR: "1",
  };
  if (process.env.CODE_ATLAS_CLI || process.env.GITHUB_WORKSPACE) {
    env.CODE_ATLAS_CLI = process.env.CODE_ATLAS_CLI ?? durableCliPath;
  }
  return execFile(process.execPath, ["--import", tsxLoader, cliPath, ...args], {
    cwd: repoPath,
    env,
  });
}

test("scanner prunes ignored and built-in dependency trees before walking", async () => {
  const repoPath = await fixture("scanner");
  try {
    await mkdir(path.join(repoPath, "src"), { recursive: true });
    await mkdir(path.join(repoPath, "node_modules", "pkg"), { recursive: true });
    await mkdir(path.join(repoPath, "voice", ".venv", "lib"), { recursive: true });
    await mkdir(path.join(repoPath, "references", "deepseek-harness", "packages"), { recursive: true });
    await mkdir(path.join(repoPath, "references", "deepseek-harness", ".git"));
    await mkdir(path.join(repoPath, "references", "kept"), { recursive: true });
    await mkdir(path.join(repoPath, "ignored-by-gitignore"), { recursive: true });
    await writeFile(path.join(repoPath, "src", "a.ts"), "export const a = true;\n");
    await writeFile(path.join(repoPath, "src", "b.ts"), "export const b = true;\n");
    await writeFile(path.join(repoPath, "src", "main.go"), "package main\n");
    await writeFile(path.join(repoPath, "node_modules", "pkg", "fake.ts"), "export const fake = true;\n");
    await writeFile(path.join(repoPath, "voice", ".venv", "lib", "fake.py"), "fake = True\n");
    await writeFile(path.join(repoPath, "references", "deepseek-harness", "packages", "fake.py"), "fake = True\n");
    await writeFile(path.join(repoPath, "references", "kept", "source.ts"), "export const kept = true;\n");
    await writeFile(path.join(repoPath, "ignored-by-gitignore", "fake.ts"), "export const fake = true;\n");
    await writeFile(path.join(repoPath, "README.md"), "# docs\n");
    await writeFile(path.join(repoPath, "pyproject.toml"), "[project]\nname='fixture'\n");
    await writeFile(path.join(repoPath, ".gitignore"), "ignored-by-gitignore/\n");

    const files = (await scanRepo(repoPath)).map((file) => path.relative(repoPath, file));
    assert.deepEqual(files, [
      "README.md",
      path.join("references", "kept", "source.ts"),
      path.join("src", "a.ts"),
      path.join("src", "b.ts"),
      path.join("src", "main.go"),
    ]);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("CLI index uses human progress and completion output", async () => {
  const repoPath = await fixture("index-output");
  try {
    await writeFile(path.join(repoPath, "source.ts"), "export function source() { return true; }\n");
    const result = await runCli(repoPath, "index");
    assert.match(result.stdout, /Analyzing repository|Scanning repository/);
    assert.match(result.stdout, /Index complete/);
    assert.doesNotMatch(result.stdout, /"operation"/);

    const json = await runCli(repoPath, "index", "--json");
    assert.doesNotThrow(() => JSON.parse(json.stdout));
    assert.doesNotMatch(json.stdout, /Scanning repository|Index complete/);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("default CLI output is human-readable while --json stays machine-readable", async () => {
  const repoPath = await fixture("output");
  try {
    const init = await runCli(repoPath, "init");
    assert.match(init.stdout, /CodeAtlas initialized/);
    assert.doesNotMatch(init.stdout, /^\s*\{/);
    const guidancePath = path.join(repoPath, "AGENTS.md");
    const firstGuidance = await readFile(guidancePath, "utf8");
    assert.match(firstGuidance, /sync once against the final tree/);
    await runCli(repoPath, "init");
    const secondGuidance = await readFile(guidancePath, "utf8");
    assert.equal(secondGuidance.match(/sync once against the final tree/g)?.length, 1);

    const status = await runCli(repoPath, "status");
    assert.match(status.stdout, /Repository\n/);
    assert.doesNotMatch(status.stdout, /CODEATLAS/);
    assert.doesNotMatch(status.stdout, /^\s*\{/);
    assert.doesNotMatch(status.stdout, /Reranker/);

    const json = await runCli(repoPath, "status", "--json");
    assert.equal(JSON.parse(json.stdout).capabilities.reranker.state, "not_configured");
    assert.doesNotMatch(json.stdout, /CODEATLAS|Repository status/);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("connect configures Codex and default CodeAtlas guidance", async () => {
  const repoPath = await fixture("connect");
  try {
    const result = await runCli(repoPath, "connect", "codex");
    assert.match(result.stdout, /Connecting CodeAtlas to Codex/);
    assert.match(result.stdout, /Codex is ready to use CodeAtlas/);
    const guidance = await readFile(path.join(repoPath, "AGENTS.md"), "utf8");
    assert.match(guidance, /code-atlas:start/);
    assert.doesNotMatch(guidance, /code-atlas:final-newline/);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("modern and legacy integration aliases produce equivalent config changes", async () => {
  for (const id of ["codex", "opencode", "claude", "gemini", "cursor", "cline", "windsurf", "zoo", "agy"] as const) {
    const modernRoot = await fixture(`alias-modern-${id}`);
    const legacyRoot = await fixture(`alias-legacy-${id}`);
    try {
      await runCli(modernRoot, "connect", id, "--no-guidance");
      await runCli(legacyRoot, "integration", "install", id, "--no-guidance");
      assert.deepEqual(await integrationConfig(modernRoot, id), await integrationConfig(legacyRoot, id));

      await runCli(modernRoot, "disconnect", id, "--no-guidance");
      await runCli(legacyRoot, "integration", "uninstall", id, "--no-guidance");
      assert.deepEqual(await integrationConfig(modernRoot, id), await integrationConfig(legacyRoot, id));
    } finally {
      await rm(modernRoot, { recursive: true, force: true });
      await rm(legacyRoot, { recursive: true, force: true });
    }
  }
});

test("modern and legacy integration aliases use the same unknown-id error", async () => {
  const modernRoot = await fixture("unknown-modern");
  const legacyRoot = await fixture("unknown-legacy");
  try {
    const errors = [];
    for (const [root, args] of [
      [modernRoot, ["connect", "missing"]],
      [legacyRoot, ["integration", "install", "missing"]],
    ] as const) {
      try {
        await runCli(root, ...args);
        assert.fail("expected an unknown integration error");
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    for (const error of errors) {
      assert.match(error, /Unknown integration id `missing`/);
      assert.match(error, /codex\|opencode\|claude\|gemini\|cursor\|cline\|windsurf\|zoo\|agy/);
    }
  } finally {
    await rm(modernRoot, { recursive: true, force: true });
    await rm(legacyRoot, { recursive: true, force: true });
  }
});

async function integrationConfig(root: string, id: "codex" | "opencode" | "claude" | "gemini" | "cursor" | "cline" | "windsurf" | "zoo" | "agy"): Promise<unknown> {
  if (id === "codex") {
    return parseToml(await readFile(path.join(root, ".codex-home", "config.toml"), "utf8"));
  }
  if (id === "opencode") {
    const configRoot = process.platform === "win32" ? ".appdata" : ".xdg";
    return parseJsonc(await readFile(path.join(root, configRoot, "opencode", "opencode.json"), "utf8"));
  }
  if (id === "gemini") return parseJsonc(await readFile(path.join(root, ".gemini", "settings.json"), "utf8"));
  if (id === "cursor") return parseJsonc(await readFile(path.join(root, ".cursor", "mcp.json"), "utf8"));
  if (id === "claude") return parseJsonc(await readFile(path.join(root, ".mcp.json"), "utf8"));
  if (id === "windsurf") return parseJsonc(await readFile(path.join(root, ".codeium", "windsurf", "mcp_config.json"), "utf8"));
  if (id === "agy") return parseJsonc(await readFile(path.join(root, ".gemini", "config", "mcp_config.json"), "utf8"));
  if (id === "zoo") return parseJsonc(await readFile(path.join(root, ".roo", "mcp.json"), "utf8"));
  return parseJsonc(await readFile(path.join(root, ".cline", "mcp.json"), "utf8"));
}

test("generated guidance stays concise and gives the final-tree indexing workflow", async () => {
  const repoPath = await fixture("guidance-graph");
  try {
    await writeFile(path.join(repoPath, "source.ts"), "export function source() { return true; }\n");
    await indexRepository(repoPath, { skipGit: true });
    await installGuidance(repoPath);
    const guidance = await readFile(path.join(repoPath, "AGENTS.md"), "utf8");
    assert.doesNotMatch(guidance, /code-atlas:final-newline/);
    assert.match(guidance, /structural and relationship analysis/);
    assert.match(guidance, /grep and direct source reads/);
    assert.match(guidance, /run validation/);
    assert.match(guidance, /sync once against the final tree/);
    assert.match(guidance, /avoid repeated syncs during intermediate edits/);
    assert.doesNotMatch(guidance, /\| Task \| Use \|/);
    assert.equal(guidance.match(/<!-- code-atlas:start -->/g)?.length, 1);
    assert.equal(guidance.match(/<!-- code-atlas:end -->/g)?.length, 1);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("generated guidance remains stable when index freshness changes", async () => {
  const repoPath = await fixture("guidance-stale");
  try {
    const sourcePath = path.join(repoPath, "source.ts");
    await writeFile(sourcePath, "export function source() { return true; }\n");
    await indexRepository(repoPath, { skipGit: true });
    await writeFile(sourcePath, "export function source() { return false; }\n");
    await installGuidance(repoPath);
    const guidance = await readFile(path.join(repoPath, "AGENTS.md"), "utf8");
    assert.match(guidance, /sync once against the final tree/);
    assert.match(guidance, /avoid repeated syncs during intermediate edits/);
    assert.doesNotMatch(guidance, /find_callers|find_callees|find_imports|find_imported_by|`impact`|`trace`/);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("generated guidance reports an unavailable graph conservatively", async () => {
  const repoPath = await fixture("guidance-unavailable");
  const databasePath = path.join(repoPath, ".codeatlas", "atlas.db");
  try {
    const source = "export function source() { return true; }\n";
    await writeFile(path.join(repoPath, "source.ts"), source);
    const store = new AtlasStore(databasePath);
    const repository = store.ensureRepository(getRepositoryIdentity(repoPath));
    store.setFileCapabilityState(repository.id, "source.ts", "graph", {
      fileHash: createFileHash(source),
      version: GRAPH_INDEX_VERSION,
      state: "unavailable",
      itemCount: 0,
    });
    store.setFileCapabilityState(repository.id, "source.ts", "lexical", {
      fileHash: createFileHash(source),
      version: LEXICAL_INDEX_VERSION,
      state: "unavailable",
      itemCount: 0,
    });
    store.close();

    await installGuidance(repoPath);
    const guidance = await readFile(path.join(repoPath, "AGENTS.md"), "utf8");
    assert.match(guidance, /grep and direct source reads/);
    assert.match(guidance, /sync once against the final tree/);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("generated guidance reports a missing index and gives index recovery", async () => {
  const repoPath = await fixture("guidance-not-indexed");
  try {
    await installGuidance(repoPath);
    const guidance = await readFile(path.join(repoPath, "AGENTS.md"), "utf8");
    assert.match(guidance, /structural and relationship analysis/);
    assert.match(guidance, /sync once against the final tree/);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("guidance refresh removes internal newline metadata and preserves the final newline", async () => {
  const repoPath = await fixture("guidance-newline");
  try {
    await writeFile(path.join(repoPath, "AGENTS.md"), [
      "# Local guidance",
      "",
      "<!-- code-atlas:start -->",
      "code-atlas:final-newline=0",
      "old guidance",
      "<!-- code-atlas:end -->",
    ].join("\n"));
    await installGuidance(repoPath);
    const guidancePath = path.join(repoPath, "AGENTS.md");
    const guidance = await readFile(guidancePath, "utf8");
    assert.match(guidance, /^# Local guidance\n/);
    assert.doesNotMatch(guidance, /code-atlas:final-newline|old guidance/);
    assert.equal(guidance.endsWith("\n"), false);
    assert.equal(await installGuidance(repoPath), false);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("Codex MCP configuration launches with a minimal PATH and clean JSON-RPC stdout", async () => {
  const repoPath = await fixture("codex-launch");
  let child: ReturnType<typeof spawn> | undefined;
  let childClosed: Promise<void> | undefined;
  let initializeTimeout: NodeJS.Timeout | undefined;
  try {
    const result = await runCli(repoPath, "connect", "codex", "--no-guidance", "--json");
    assert.doesNotThrow(() => JSON.parse(result.stdout));
    const config = parseToml(await readFile(path.join(repoPath, ".codex-home", "config.toml"), "utf8")) as Record<string, any>;
    const entry = config.mcp_servers["code-atlas"];

    assert.ok(path.isAbsolute(entry.command));
    if (process.platform === "win32") {
      assert.equal(entry.command, process.execPath);
      assert.deepEqual(entry.args, [path.resolve("dist/cli.js"), "mcp"]);
      await access(entry.args[0]);
      assert.equal(isEphemeralMcpPath(entry.args[0]), false);
    } else {
      assert.equal(path.basename(entry.command), "code-atlas");
      assert.deepEqual(entry.args, ["mcp"]);
    }
    await access(entry.command);
    assert.equal(isEphemeralMcpPath(entry.command), false);
    assert.equal(entry.cwd, undefined);

    const systemPath = process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32") : undefined;
    const minimalPath = [path.dirname(process.execPath), systemPath].filter(Boolean).join(path.delimiter);
    child = spawn(entry.command, entry.args, {
      cwd: repoPath,
      env: {
        PATH: minimalPath,
        HOME: repoPath,
        USERPROFILE: repoPath,
        APPDATA: path.join(repoPath, ".appdata"),
        CODEX_HOME: path.join(repoPath, ".codex-home"),
        SystemRoot: process.env.SystemRoot,
      },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    childClosed = new Promise<void>((resolve, reject) => {
      child!.once("error", reject);
      child!.once("close", () => resolve());
    });
    void childClosed.catch(() => undefined);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const response = await new Promise<Record<string, any>>((resolve, reject) => {
      initializeTimeout = setTimeout(() => {
        child!.kill();
        reject(new Error(`MCP initialize timed out. stderr: ${stderr}`));
      }, 10_000);
      childClosed!.then(() => {
        if (initializeTimeout) clearTimeout(initializeTimeout);
        if (!stdout.trim()) {
          reject(new Error(`MCP exited before responding. stderr: ${stderr}`));
        }
      }, (error) => {
        if (initializeTimeout) clearTimeout(initializeTimeout);
        reject(error);
      });
      child.stdout.on("data", () => {
        const line = stdout.trim().split("\n").find(Boolean);
        if (!line) return;
        try {
          const parsed = JSON.parse(line) as Record<string, any>;
          resolve(parsed);
        } catch {
          // Wait for a complete JSON-RPC line.
        }
      });
      child.stdin.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "code-atlas-regression", version: "1" },
        },
      })}\n`);
    });
    if (initializeTimeout) clearTimeout(initializeTimeout);
    assert.equal(response.jsonrpc, "2.0");
    assert.equal(response.id, 1);
    assert.equal(response.result.serverInfo.name, "code-atlas");
    assert.ok(stdout.trim().split("\n").every((line) => {
      try {
        JSON.parse(line);
        return true;
      } catch {
        return false;
      }
    }));
    child.stdin.end();
    let closeTimeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        childClosed,
        new Promise<never>((_, reject) => {
          closeTimeout = setTimeout(() => reject(new Error("MCP process did not exit after stdin closed")), 10_000);
        }),
      ]);
    } finally {
      if (closeTimeout) clearTimeout(closeTimeout);
    }
    assert.equal(child.exitCode, 0);
  } finally {
    if (initializeTimeout) clearTimeout(initializeTimeout);
    if (child && !child.stdin.destroyed) child.stdin.end();
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (childClosed) {
      let cleanupTimeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          childClosed.catch(() => undefined),
          new Promise<void>((resolve) => { cleanupTimeout = setTimeout(resolve, 10_000); }),
        ]);
      } finally {
        if (cleanupTimeout) clearTimeout(cleanupTimeout);
      }
    }
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("Codex refuses an ephemeral CLI path before writing persistent integration", async () => {
  const repoPath = await fixture("codex-ephemeral");
  try {
    const modulePath = path.join(repoPath, "dist", "infrastructure", "integration", "codex.adapter.js");
    await mkdir(path.dirname(modulePath), { recursive: true });
    await writeFile(path.join(repoPath, "dist", "cli.js"), "#!/usr/bin/env node\n");
    await assert.rejects(
      () => resolveDurableMcpLaunch(pathToFileURL(modulePath).href),
      /ephemeral installation.*install CodeAtlas durably/,
    );
    assert.equal(isEphemeralMcpPath(path.join(repoPath, "dist", "cli.js")), true);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("Codex reports an absolute launcher with missing files as stale", async () => {
  const repoPath = await fixture("codex-stale");
  try {
    const home = path.join(repoPath, "home");
    const bin = path.join(repoPath, "bin");
    const missingNode = path.resolve(repoPath, "missing-node");
    const missingCli = path.resolve(repoPath, "missing-cli.js");
    await mkdir(path.join(home, ".codex"), { recursive: true });
    const configPath = path.join(home, ".codex", "config.toml");
    await writeFile(configPath, `[mcp_servers.code-atlas]\ncommand = ${JSON.stringify(missingNode)}\nargs = ${JSON.stringify([missingCli, "mcp"])}\nenabled = true\n`);
    const status = await createAgentIntegrationService({
      cwd: repoPath,
      home,
      env: { PATH: bin, USERPROFILE: home },
      platform: process.platform,
    }).status("codex", { repoPath });
    assert.equal(status.state, "stale");
    assert.equal(status.codeAtlasMcpConfigured, false);
    assert.equal(status.configurationValid, false);
    assert.match(status.warnings[0], /stale.*connect codex/);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("MCP has a TTY-only human notice and preserves piped protocol mode", () => {
  assert.equal(isInteractiveMcpSession({ isTTY: true }, { isTTY: true }), true);
  assert.equal(isInteractiveMcpSession({ isTTY: false }, { isTTY: false }), false);
  assert.match(MCP_INTERACTIVE_NOTICE, /intended to be launched by an MCP client/);
  assert.match(MCP_INTERACTIVE_NOTICE, /Press Ctrl\+C to stop/);
});

test("serve is exposed by the compiled CLI", async () => {
  const repoPath = await fixture("serve-help");
  try {
    const help = await runCli(repoPath, "--help");
    assert.match(help.stdout, /serve \[path\]/);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});
