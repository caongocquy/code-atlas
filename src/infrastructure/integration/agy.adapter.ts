import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
  ConnectionStatus,
  DurableMcpLaunch,
  IntegrationAdapter,
  IntegrationChange,
  IntegrationContext,
  IntegrationOptions,
} from "../../core/integration/integration.types.js";
import { CODE_ATLAS_NAME, isCodeAtlasCommand } from "./agent-entry.js";
import { agyConfigPath } from "./config-paths.js";
import { commandAvailable, type ResolvedIntegrationEnvironment } from "./integration-environment.js";
import { isJsonObject, readJsoncConfig, removeJsoncValue, writeJsoncValue } from "./jsonc-config.js";
import { configuredMcpLaunch, validateConfiguredLaunch } from "./mcp-launcher.js";

const displayName = "Antigravity";
const entryPath = ["mcpServers", CODE_ATLAS_NAME];
const installedCliPath = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));

export class AgyIntegration implements IntegrationAdapter {
  readonly descriptor = {
    id: "agy" as const,
    displayName,
    scopes: ["user", "project"] as const,
    configFormat: "json" as const,
    supportsEnablement: true,
  };

  constructor(private readonly environment: ResolvedIntegrationEnvironment) {}

  async detect(_context: IntegrationContext) {
    if (await commandAvailable("agy", this.environment)) {
      return { state: "installed" as const, evidence: "agy executable found on PATH" };
    }
    // Desktop-only installations may not expose a CLI. Only treat an existing,
    // valid Antigravity-specific MCP file as safely configurable; never infer
    // Antigravity from Gemini CLI settings or malformed/empty arbitrary files.
    for (const scope of ["user", "project"] as const) {
      const configPath = agyConfigPath(this.environment, scope);
      try {
        const { file, value } = await readJsoncConfig(configPath);
        if (file.exists && isJsonObject(value.mcpServers)) {
          return { state: "installed" as const, evidence: `Antigravity MCP config found at ${configPath}` };
        }
      } catch {
        // Connection status reports invalid configuration and prevents batch writes.
      }
    }
    return { state: "not_detected" as const, evidence: "No agy executable or valid Antigravity MCP config found" };
  }

  async status(options: IntegrationOptions): Promise<ConnectionStatus> {
    const scope = options.scope ?? "user";
    const configPath = agyConfigPath(this.environment, scope);
    const base = { scope, configPath };
    try {
      const entry = await readEntry(configPath);
      const managed = isManagedEntry(entry);
      if (!managed) {
        return {
          ...base, managedConfigPresent: false,
          state: entry === undefined ? "disconnected" : "invalid_config",
          warnings: entry === undefined ? [] : ["A CodeAtlas-named entry exists but does not point to `code-atlas mcp`."],
        };
      }
      const launch = launchFromEntry(entry);
      if (launch && await validateConfiguredLaunch(launch) !== "valid") {
        return {
          ...base, managedConfigPresent: true, state: "stale",
          warnings: ["The CodeAtlas MCP launcher is stale; run `code-atlas connect agy` again."],
        };
      }
      const disabled = entry.disabled === true;
      return {
        ...base, managedConfigPresent: true, state: disabled ? "disconnected" : "connected",
        warnings: disabled ? ["The CodeAtlas MCP server is disabled in Antigravity; run `code-atlas connect agy` to enable it."] : [],
      };
    } catch (error) {
      return {
        ...base, managedConfigPresent: true, state: "invalid_config",
        warnings: [error instanceof Error ? error.message : String(error)],
      };
    }
  }

  async connect(options: IntegrationOptions, launch: DurableMcpLaunch): Promise<IntegrationChange> {
    const configPath = agyConfigPath(this.environment, options.scope);
    const entry = await readEntry(configPath);
    if (entry !== undefined && !isManagedEntry(entry)) {
      throw new Error("Refusing to replace an unrelated CodeAtlas-named Antigravity configuration.");
    }
    const changed = await writeJsoncValue(configPath, entryPath, {
      ...(isJsonObject(entry) ? entry : {}),
      command: launch.command,
      args: [...launch.args],
      disabled: false,
    });
    return { id: this.descriptor.id, displayName, operation: "connect", changed, status: await this.status(options), strictGuidanceChanged: false };
  }

  async disconnect(options: IntegrationOptions): Promise<IntegrationChange> {
    const configPath = agyConfigPath(this.environment, options.scope);
    const entry = await readEntry(configPath);
    const changed = isManagedEntry(entry) ? await removeJsoncValue(configPath, entryPath) : false;
    return { id: this.descriptor.id, displayName, operation: "disconnect", changed, status: await this.status(options), strictGuidanceChanged: false };
  }
}

async function readEntry(configPath: string): Promise<unknown> {
  const { value } = await readJsoncConfig(configPath);
  const servers = value.mcpServers;
  if (servers !== undefined && !isJsonObject(servers)) throw new Error("Antigravity `mcpServers` must be an object");
  return isJsonObject(servers) ? servers[CODE_ATLAS_NAME] : undefined;
}

function launchFromEntry(entry: unknown): DurableMcpLaunch | undefined {
  if (!isJsonObject(entry) || typeof entry.command !== "string" || !Array.isArray(entry.args)) return undefined;
  if (!entry.args.every((arg): arg is string => typeof arg === "string")) return undefined;
  const launch = configuredMcpLaunch(entry.command, entry.args);
  if (!launch) return undefined;
  const executable = path.basename(launch.command).toLowerCase();
  if (launch.args.length === 1) {
    return ["code-atlas", "code-atlas.exe", "code-atlas.cmd"].includes(executable) ? launch : undefined;
  }
  if (!["node", "node.exe", "nodejs"].includes(executable)) return undefined;
  const cli = path.normalize(launch.args[0]!);
  // Recognize our current entrypoint and installed package paths even after
  // removal; do not claim arbitrary node scripts named cli.js.
  const packageCli = path.join("code-atlas", "dist", "cli.js");
  return cli === installedCliPath || cli.endsWith(path.sep + packageCli) ? launch : undefined;
}

function isManagedEntry(entry: unknown): entry is Record<string, unknown> {
  return isJsonObject(entry)
    && !("serverUrl" in entry) && !("url" in entry)
    && (isCodeAtlasCommand(entry.command, entry.args) || launchFromEntry(entry) !== undefined);
}
