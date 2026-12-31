import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAgentIntegrationService } from "../src/infrastructure/integration/default-integrations.js";
import { agyConfigPath } from "../src/infrastructure/integration/config-paths.js";
import { runIntegrationCommand } from "../src/adapters/cli/integration.command.js";
import { formatIntegrationStatuses } from "../src/adapters/cli/cli-output.js";
import { resolveIntegrationEnvironment } from "../src/infrastructure/integration/integration-environment.js";

async function withFixture(run: (fixture: {
  root: string; home: string; bin: string; userConfig: string; projectConfig: string;
  service: ReturnType<typeof createAgentIntegrationService>;
}) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "code-atlas-agy-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const userConfig = path.join(home, ".gemini", "config", "mcp_config.json");
  const projectConfig = path.join(root, ".agents", "mcp_config.json");
  await mkdir(bin);
  const service = createAgentIntegrationService(
    { home, cwd: root, env: { PATH: bin } },
    async () => ({ command: process.execPath, args: [path.resolve("dist/cli.js"), "mcp"] }),
  );
  try { await run({ root, home, bin, userConfig, projectConfig, service }); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("Antigravity is distinct from Gemini and detects CLI or its valid MCP config", async () => {
  await withFixture(async ({ root, home, bin, userConfig, service }) => {
    const options = { repoPath: root };
    assert.deepEqual(service.listDescriptors().find(({ id }) => id === "agy")?.scopes, ["user", "project"]);
    assert.equal((await service.status("agy", options)).connection.state, "disconnected");
    await assert.rejects(() => access(userConfig));
    await mkdir(path.dirname(userConfig), { recursive: true });
    await writeFile(path.join(home, ".gemini", "settings.json"), '{"mcpServers":{}}');
    await writeFile(path.join(bin, "gemini"), "", { mode: 0o755 });
    assert.equal((await service.status("agy", options)).installation.state, "not_detected");
    await writeFile(path.join(bin, process.platform === "win32" ? "agy.exe" : "agy"), "", { mode: 0o755 });
    assert.equal((await service.status("agy", options)).installation.state, "installed");
    assert.equal((await service.status("agy", options)).connection.configPath, userConfig);
    assert.equal(await readFile(path.join(home, ".gemini", "settings.json"), "utf8"), '{"mcpServers":{}}');
  });
});

test("Antigravity connect enables managed entry and preserves unrelated options and servers", async () => {
  await withFixture(async ({ root, userConfig, projectConfig, service }) => {
    const options = { repoPath: root, noGuidance: true };
    const other = { serverUrl: "https://example.invalid/mcp", disabled: true };
    await mkdir(path.dirname(userConfig), { recursive: true });
    await writeFile(userConfig, JSON.stringify({ mcpServers: {
      other,
      "code-atlas": { command: "code-atlas", args: ["mcp"], disabled: true, timeoutSeconds: 234, enabledTools: ["search"] },
    }, theme: "dark" }));
    assert.equal((await service.status("agy", options)).connection.state, "disconnected");
    const connected = await service.connect("agy", options);
    assert.equal(connected.changed, true);
    assert.equal(connected.status.state, "connected");
    const config = JSON.parse(await readFile(userConfig, "utf8"));
    assert.deepEqual(config.mcpServers.other, other);
    assert.equal(config.theme, "dark");
    assert.deepEqual(config.mcpServers["code-atlas"], {
      command: process.execPath, args: [path.resolve("dist/cli.js"), "mcp"],
      disabled: false, timeoutSeconds: 234, enabledTools: ["search"],
    });
    assert.equal((await service.connect("agy", options)).changed, false);
    await service.connect("agy", { ...options, scope: "project" });
    assert.equal((await service.status("agy", { ...options, scope: "project" })).connection.configPath, projectConfig);
    await service.disconnect("agy", { ...options, scope: "project" });
    assert.deepEqual(JSON.parse(await readFile(userConfig, "utf8")), config);
    assert.equal((await service.disconnect("agy", options)).changed, true);
    assert.deepEqual(JSON.parse(await readFile(userConfig, "utf8")), { mcpServers: { other }, theme: "dark" });
  });
});

test("Antigravity repairs a stale installed package launcher", async () => {
  await withFixture(async ({ root, home, userConfig, service }) => {
    const options = { repoPath: root, noGuidance: true };
    const obsolete = path.join(home, "node_modules", "@showdar2112", "code-atlas", "dist", "cli.js");
    await mkdir(path.dirname(userConfig), { recursive: true });
    await writeFile(userConfig, JSON.stringify({ mcpServers: {
      "code-atlas": { command: process.execPath, args: [obsolete, "mcp"], timeoutSeconds: 90 },
    } }));
    const before = await service.status("agy", options);
    assert.equal(before.connection.state, "stale");
    assert.equal(before.connection.managedConfigPresent, true);
    const result = await service.connect("agy", options);
    assert.equal(result.status.state, "connected");
    assert.equal(JSON.parse(await readFile(userConfig, "utf8")).mcpServers["code-atlas"].timeoutSeconds, 90);
  });
});

test("Antigravity refuses malformed and unrelated entries without changing them", async () => {
  await withFixture(async ({ root, userConfig, service }) => {
    const options = { repoPath: root, noGuidance: true };
    await mkdir(path.dirname(userConfig), { recursive: true });
    for (const source of [
      "{malformed",
      '{"mcpServers":[]}',
      '{"mcpServers":{"code-atlas":{"serverUrl":"https://example.invalid/mcp"}}}',
      '{"mcpServers":{"code-atlas":{"serverUrl":"https://example.invalid/mcp","command":"code-atlas","args":["mcp"]}}}',
      JSON.stringify({ mcpServers: { "code-atlas": { command: path.resolve("other-server"), args: ["mcp"] } } }),
      JSON.stringify({ mcpServers: { "code-atlas": { command: process.execPath, args: [path.resolve("other-package/dist/cli.js"), "mcp"] } } }),
    ]) {
      await writeFile(userConfig, source);
      assert.equal((await service.status("agy", options)).connection.state, "invalid_config");
      await assert.rejects(() => service.connect("agy", options));
      await service.disconnect("agy", options).catch(() => undefined);
      assert.equal(await readFile(userConfig, "utf8"), source);
    }
  });
});

test("Antigravity Windows scope paths use the documented user and workspace directories", async () => {
  const environment = resolveIntegrationEnvironment({ platform: "win32", home: "C:\\Users\\test", cwd: "D:\\repo" });
  assert.equal(agyConfigPath(environment, "user"), "C:\\Users\\test\\.gemini\\config\\mcp_config.json");
  assert.equal(agyConfigPath(environment, "project"), "D:\\repo\\.agents\\mcp_config.json");
});

test("PATH-less Antigravity Desktop config is safely connected by --all and reports success", async () => {
  await withFixture(async ({ root, userConfig, service }) => {
    const options = { repoPath: root, noGuidance: true };
    const other = { command: "other", args: ["serve"] };
    await mkdir(path.dirname(userConfig), { recursive: true });
    await writeFile(userConfig, JSON.stringify({ mcpServers: { other } }));
    const before = await service.status("agy", options);
    assert.equal(before.installation.state, "installed");
    assert.match(before.installation.evidence ?? "", /config/i);
    await runIntegrationCommand(["connect", "--all", "--no-guidance", "--json"], root, { createService: () => service });
    const status = await service.status("agy", options);
    assert.equal(status.connection.state, "connected");
    assert.deepEqual(JSON.parse(await readFile(userConfig, "utf8")).mcpServers.other, other);
    assert.match(formatIntegrationStatuses([status]), /✓ connected/);
    assert.doesNotMatch(formatIntegrationStatuses([status]), /connected +connected/);
  });
});

test("PATH-less Antigravity refuses malformed config and does not claim generic JSON", async () => {
  await withFixture(async ({ root, userConfig, projectConfig, service }) => {
    const options = { repoPath: root, noGuidance: true };
    await mkdir(path.dirname(userConfig), { recursive: true });
    for (const source of ["{", '{"mcpServers":[]}', '{}']) {
      await writeFile(userConfig, source);
      assert.equal((await service.status("agy", options)).installation.state, "not_detected");
      assert.equal(await readFile(userConfig, "utf8"), source);
    }
    await mkdir(path.dirname(projectConfig), { recursive: true });
    await writeFile(projectConfig, '{"mcpServers":{}}');
    assert.equal((await service.status("agy", { ...options, scope: "project" })).installation.state, "installed");
  });
});
