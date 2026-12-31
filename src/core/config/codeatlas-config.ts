import path from "node:path";

export type NextApplicationRoot = { path: string; packageJson: string };

export type CodeAtlasRepositoryConfig = {
  version: 1;
  architecture?: Record<string, unknown>;
  gate?: Record<string, unknown>;
  semantic?: SemanticConfig;
  excludes?: string[];
  maxSourceFileBytes?: number;
  framework?: { next: { applicationRoots: NextApplicationRoot[] } };
};

export type SemanticProviderConfig =
  | { type: "builtin-local"; model?: string; revision?: string; dimensions?: number; backend?: "rust-ort"; precision?: "fp32" | "q8"; runnerPath?: string }
  | { type: "openai-compatible"; baseUrl: string; model: string; apiKeyEnv?: string; dimensions?: number };

export type SemanticConfig = {
  enabled: boolean;
  provider: SemanticProviderConfig;
};

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string.`);
  return value.trim();
}

function modelId(value: unknown, label: string): string {
  const model = nonEmptyString(value, label);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model)) {
    throw new Error(`${label} must be a Hugging Face model ID in namespace/name form.`);
  }
  return model;
}

function normalizeBaseUrl(value: unknown): string {
  const text = nonEmptyString(value, "semantic.provider.baseUrl");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("semantic.provider.baseUrl must be a valid HTTP or HTTPS URL.");
  }
  if (!(["http:", "https:"].includes(url.protocol)) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error("semantic.provider.baseUrl must be an HTTP or HTTPS URL without credentials, query, or fragment.");
  }
  return url.toString().replace(/\/+$/, "");
}

/** Require an explicitly local, fully qualified native executable path. */
export function isAbsoluteNativeRunnerPath(value: string): boolean {
  if (value.includes("\0") || !path.isAbsolute(value)) return false;
  return process.platform !== "win32" || /^[a-z]:[\\/]/i.test(value);
}

export function parseSemanticProviderConfig(raw: unknown): SemanticProviderConfig {
  const provider = object(raw, "semantic.provider");
  if (provider.type === "builtin-local") {
    for (const key of Object.keys(provider)) if (!["type", "model", "revision", "dimensions", "backend", "precision", "runnerPath"].includes(key)) throw new Error(`semantic.provider.${key} is not supported.`);
    const dimensions = provider.dimensions;
    if (dimensions !== undefined && (!Number.isSafeInteger(dimensions) || Number(dimensions) <= 0)) {
      throw new Error("semantic.provider.dimensions must be a positive integer.");
    }
    const backend = provider.backend;
    if (backend !== undefined && backend !== "rust-ort") throw new Error("semantic.provider.backend must be rust-ort when specified.");
    const precision = provider.precision;
    if (precision !== undefined && (precision !== "q8" && (precision !== "fp32" || backend !== "rust-ort"))) {
      throw new Error("semantic.provider.precision must be q8, or fp32 with rust-ort.");
    }
    const runnerPath = provider.runnerPath;
    if (runnerPath !== undefined && (backend !== "rust-ort" || typeof runnerPath !== "string" || !isAbsoluteNativeRunnerPath(runnerPath))) {
      throw new Error("semantic.provider.runnerPath requires rust-ort and an absolute local path.");
    }
    if (backend === "rust-ort" && (provider.model !== "Xenova/all-MiniLM-L6-v2"
      || provider.revision !== "751bff37182d3f1213fa05d7196b954e230abad9" || provider.dimensions !== 384)) {
      throw new Error("The experimental native backend requires the pinned MiniLM model, revision and 384 dimensions.");
    }
    if (precision === "q8" && backend === undefined && (
      (provider.model !== undefined && provider.model !== "Xenova/all-MiniLM-L6-v2")
      || (provider.revision !== undefined && provider.revision !== "751bff37182d3f1213fa05d7196b954e230abad9")
      || (provider.dimensions !== undefined && provider.dimensions !== 384))) {
      throw new Error("q8 requires the pinned MiniLM model, revision and 384 dimensions.");
    }
    return {
      type: "builtin-local",
      ...(backend ? { backend } : {}),
      ...(precision ? { precision } : {}),
      ...(typeof runnerPath === "string" ? { runnerPath } : {}),
      ...(precision === "q8" && backend === undefined ? { model: "Xenova/all-MiniLM-L6-v2", revision: "751bff37182d3f1213fa05d7196b954e230abad9", dimensions: 384 } : {
        ...(provider.model === undefined ? {} : { model: modelId(provider.model, "semantic.provider.model") }),
        ...(provider.revision === undefined ? {} : { revision: nonEmptyString(provider.revision, "semantic.provider.revision") }),
        ...(dimensions === undefined ? {} : { dimensions: dimensions as number }),
      }),
    };
  }
  if (provider.type === "openai-compatible") {
    for (const key of Object.keys(provider)) if (!["type", "baseUrl", "model", "apiKeyEnv", "dimensions"].includes(key)) throw new Error(`semantic.provider.${key} is not supported.`);
    const apiKeyEnv = provider.apiKeyEnv === undefined ? undefined : nonEmptyString(provider.apiKeyEnv, "semantic.provider.apiKeyEnv");
    if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) throw new Error("semantic.provider.apiKeyEnv must be an environment variable name.");
    const dimensions = provider.dimensions;
    if (dimensions !== undefined && (!Number.isSafeInteger(dimensions) || Number(dimensions) <= 0)) {
      throw new Error("semantic.provider.dimensions must be a positive integer.");
    }
    return {
      type: "openai-compatible",
      baseUrl: normalizeBaseUrl(provider.baseUrl),
      model: nonEmptyString(provider.model, "semantic.provider.model"),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(dimensions === undefined ? {} : { dimensions: dimensions as number }),
    };
  }
  throw new Error('semantic.provider.type must be "builtin-local" or "openai-compatible".');
}

function parseSemanticConfig(raw: unknown): SemanticConfig {
  const semantic = object(raw, "semantic");
  for (const key of Object.keys(semantic)) if (!["enabled", "provider"].includes(key)) throw new Error(`semantic.${key} is not supported.`);
  if (typeof semantic.enabled !== "boolean") throw new Error("semantic.enabled must be a boolean.");
  return { enabled: semantic.enabled, provider: parseSemanticProviderConfig(semantic.provider) };
}

export function parseNextApplicationRoots(raw: unknown): NextApplicationRoot[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) throw new Error("Next applicationRoots must contain 1–32 roots.");
  const canonical = (value: unknown): value is string => typeof value === "string" && value.length <= 512
    && value.split("/").every(part => part !== "." && part !== ".." && /^[A-Za-z0-9_.-]+$/.test(part));
  const roots = raw.map(value => {
    const entry = object(value, "Next application root");
    if (Object.keys(entry).sort().join(",") !== "packageJson,path" || !canonical(entry.path) || !canonical(entry.packageJson)
      || !/(?:^|\/)package\.json$/.test(entry.packageJson)) throw new Error("Invalid Next application root mapping.");
    if (/^(?:app|pages|src\/(?:app|pages))(?:\/|$)/i.test(entry.path)) throw new Error("Next application root overlaps legacy route directory.");
    const parent = entry.packageJson.slice(0, -"package.json".length);
    if (parent && entry.path !== parent.slice(0, -1) && !entry.path.startsWith(parent)) throw new Error("Next packageJson must be in the application root or an ancestor.");
    return {path: entry.path, packageJson: entry.packageJson};
  });
  const paths = roots.map(root => root.path.toLowerCase());
  if (paths.some((name, i) => paths.some((other, j) => i !== j && (name === other || name.startsWith(other + "/"))))) throw new Error("Overlapping Next application roots.");
  return roots.sort((a,b)=>a.path.localeCompare(b.path));
}

export function validateNextAppRootMarker(raw: Record<string, unknown>): void {
  if (Object.keys(raw).join(",") !== "applicationRoots" || !Array.isArray(raw.applicationRoots)) throw new Error("Invalid Next root marker.");
  const entries = raw.applicationRoots.map(value => object(value, "Next root marker"));
  parseNextApplicationRoots(entries.map(entry=>({path:entry.path,packageJson:entry.packageJson})));
  for (const entry of entries) {
    if (Object.keys(entry).sort().join(",") !== "configPath,moduleMode,packageJson,path,routeDirectory"
      || (entry.moduleMode !== "commonjs" && entry.moduleMode !== "module")
      || (entry.routeDirectory !== null && entry.routeDirectory !== entry.path + "/app" && entry.routeDirectory !== entry.path + "/src/app")
      || (entry.configPath !== null && !["next.config.js","next.config.mjs","next.config.ts"].some(name=>entry.configPath===entry.path+"/"+name))) {
      throw new Error("Invalid Next root marker.");
    }
  }
}

function parseFrameworkConfig(raw: unknown): CodeAtlasRepositoryConfig["framework"] {
  const framework = object(raw, "framework");
  if (Object.keys(framework).join(",") !== "next") throw new Error("Only framework.next is supported.");
  const next = object(framework.next, "framework.next");
  if (Object.keys(next).join(",") !== "applicationRoots") throw new Error("Only framework.next.applicationRoots is supported.");
  return { next: { applicationRoots: parseNextApplicationRoots(next.applicationRoots) } };
}

export function parseCodeAtlasRepositoryConfig(raw: unknown): CodeAtlasRepositoryConfig {
  const root = object(raw, "codeatlas.config.json");
  for (const key of Object.keys(root)) {
    if (!["version", "architecture", "gate", "semantic", "excludes", "framework", "maxSourceFileBytes"].includes(key)) {
      throw new Error(`codeatlas.config.json.${key} is not supported.`);
    }
  }
  if (root.version !== 1) throw new Error("codeatlas.config.json version must be 1.");
  const excludes = root.excludes;
  if (excludes !== undefined && (!Array.isArray(excludes) || excludes.some((pattern) =>
    typeof pattern !== "string" || !pattern.trim() || pattern.startsWith("/") || pattern.includes("\\") || pattern.split("/").some((part) => part === "..") || /[\r\n]/.test(pattern),
  ))) {
    throw new Error("codeatlas.config.json.excludes must contain repository-relative ignore patterns.");
  }
  const maxSourceFileBytes = root.maxSourceFileBytes;
  if (maxSourceFileBytes !== undefined && (!Number.isSafeInteger(maxSourceFileBytes) || Number(maxSourceFileBytes) <= 0)) {
    throw new Error("codeatlas.config.json.maxSourceFileBytes must be a positive integer (bytes).");
  }
  return {
    version: 1,
    ...(maxSourceFileBytes === undefined ? {} : { maxSourceFileBytes: maxSourceFileBytes as number }),
    ...(root.architecture === undefined ? {} : { architecture: object(root.architecture, "architecture") }),
    ...(root.gate === undefined ? {} : { gate: object(root.gate, "gate") }),
    ...(root.semantic === undefined ? {} : { semantic: parseSemanticConfig(root.semantic) }),
    ...(root.framework === undefined ? {} : { framework: parseFrameworkConfig(root.framework) }),
    ...(excludes === undefined ? {} : { excludes: excludes.map((pattern) => pattern.trim()) }),
  };
}
