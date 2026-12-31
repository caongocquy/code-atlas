import fs from "node:fs/promises";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import { LANGUAGE_CONFIGS } from "../graph/parsers/languages.js";
import { readConfigBytes } from "../indexing/framework-config-acquisition.js";
import { readRepositoryConfig } from "../../infrastructure/semantic/semantic-config.store.js";
import { canonicalRepositoryPath } from "./repository-identity.js";

export { getRepoId } from "./repository-identity.js";

const BASELINE_ALLOWED_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".dart",
  ".py",
  ".md",
] as const;

const allowedExtensions = new Set([
  ...BASELINE_ALLOWED_EXTENSIONS,
  ...LANGUAGE_CONFIGS.flatMap((config) => config.extensions),
]);

const safeExcludedDirectories = new Set([
  ".git",
  ".codeatlas",
  ".code-rag",
  ".opencode",
  ".codex",
  ".claude",
  ".omo",
  ".specify",
  ".agents",
  ".local",
  ".playwright-mcp",
  ".jarvis-chat-session",
]);

const STACK_EXCLUDES: Record<string, readonly string[]> = {
  node: ["node_modules/", "dist/", "build/", "coverage/", ".turbo/"],
  next: [".next/", "out/"],
  java: ["target/", "build/", ".gradle/"],
  dart: [".dart_tool/", "build/"],
  python: ["build/", "__pycache__/", ".pytest_cache/", ".mypy_cache/", ".venv/", "venv/"],
  rust: ["target/"],
  go: ["vendor/"],
  ios: ["Pods/", "DerivedData/", ".build/"],
};

export const DEFAULT_MAX_SOURCE_FILE_BYTES = 512 * 1024;

export type RepositoryScanSummary = {
  maxSourceFileBytes: number;
  skippedLargeFileCount: number;
  skippedLargeFiles: { path: string; bytes: number }[];
};

export type RepositoryScan = RepositoryScanSummary & { files: string[] };

export type RepositoryExcludeResolution = {
  maxSourceFileBytes: number;
  stacks: string[];
  patterns: string[];
  gitignorePatterns: string[];
  summary: string;
  matches(relativePath: string, isDirectory?: boolean): boolean;
};

export async function resolveRepositoryExcludes(repoPath: string): Promise<RepositoryExcludeResolution> {
  const rootPath = path.resolve(repoPath);
  const entries = await fs.readdir(rootPath, { withFileTypes: true });
  const names = new Set(entries.map((entry) => entry.name));
  const sourceLanguages = new Set(entries
    .filter((entry) => entry.isFile())
    .map((entry) => LANGUAGE_CONFIGS.find((config) => config.extensions.includes(path.extname(entry.name).toLowerCase()))?.language)
    .filter((language): language is NonNullable<typeof language> => language !== undefined));
  for (const name of ["src", "app", "lib", "pages", "test", "tests"]) {
    const entry = entries.find((candidate) => candidate.name === name && candidate.isDirectory());
    if (entry) for (const language of await readSourceLanguages(path.join(rootPath, name), 2)) sourceLanguages.add(language);
  }
  const stacks = new Set<string>();
  const packageJson = await readRootJson(rootPath, "package.json");
  if (packageJson || names.has("node_modules") || sourceLanguages.has("typescript") || sourceLanguages.has("tsx") || sourceLanguages.has("javascript")) stacks.add("node");
  if ([...names].some((name) => /^next\.config\.(c?js|mjs|ts)$/.test(name)) || hasDependency(packageJson, "next")) stacks.add("next");
  if (names.has("pom.xml") || names.has("build.gradle") || names.has("build.gradle.kts") || sourceLanguages.has("java") || sourceLanguages.has("kotlin")) stacks.add("java");
  if (names.has("pubspec.yaml") || sourceLanguages.has("dart")) stacks.add("dart");
  if (names.has("pyproject.toml") || names.has("requirements.txt") || names.has("setup.py") || sourceLanguages.has("python")) stacks.add("python");
  if (names.has("Cargo.toml") || sourceLanguages.has("rust")) stacks.add("rust");
  if (names.has("go.mod") || sourceLanguages.has("go")) stacks.add("go");
  if (names.has("Podfile") || names.has("Package.swift") || [...names].some((name) => name.endsWith(".xcodeproj")) || sourceLanguages.has("swift")) stacks.add("ios");

  const config = await readRepositoryConfig(rootPath);
  const projectPatterns = config.excludes ?? [];
  const gitignorePatterns = readIgnorePatterns(rootPath, true);
  const patterns = [
    ...[...safeExcludedDirectories].map((name) => `${name}/`),
    ...[...stacks].flatMap((stack) => STACK_EXCLUDES[stack] ?? []),
    ...projectPatterns,
    ...gitignorePatterns,
  ];
  const matcher = createMatcher(patterns);
  const directoryMatchers = new Map<string, Ignore>([["", matcher]]);
  // Only materialize a new matcher when a directory supplies additional rules.
  // Scope each nested rule into the repository-root matcher so negation can
  // override an ancestor rule without weakening Git's ignored-parent rule.
  function matcherFor(directory: string): Ignore {
    const cached = directoryMatchers.get(directory);
    if (cached) return cached;
    const parent = matcherFor(path.posix.dirname(directory) === "." ? "" : path.posix.dirname(directory));
    const nestedPatterns = readIgnorePatterns(path.join(rootPath, directory));
    const scoped = nestedPatterns.flatMap(rule => scopeIgnoreRule(directory, rule));
    const result = scoped.length ? createMatcher([parent, ...scoped]) : parent;
    directoryMatchers.set(directory, result);
    return result;
  }
  const sources = [
    `built-ins ${safeExcludedDirectories.size}`,
    ...[...stacks].sort().map((stack) => `${stack} ${STACK_EXCLUDES[stack]?.length ?? 0}`),
    ...(projectPatterns.length > 0 ? [`project config ${projectPatterns.length}`] : []),
    ...(gitignorePatterns.length > 0 ? [`.gitignore ${gitignorePatterns.length}`] : []),
  ];
  return {
    maxSourceFileBytes: config.maxSourceFileBytes ?? DEFAULT_MAX_SOURCE_FILE_BYTES,
    stacks: [...stacks].sort(),
    patterns,
    gitignorePatterns,
    summary: sources.join(" · "),
    matches(relativePath, isDirectory = false) {
      const normalized = relativePath.split(path.sep).join("/");
      if (normalized.split("/").some((part) => safeExcludedDirectories.has(part))) return true;
      // Check parents before consulting their .gitignore; ignored directories
      // cannot be reopened by an ignore file inside them.
      const parts = normalized.replace(/\/$/, "").split("/");
      let directory = "";
      for (const [index, part] of parts.entries()) {
        const current = directory ? `${directory}/${part}` : part;
        const directoryEntry = index < parts.length - 1 || isDirectory;
        if (matcherFor(directory).ignores(directoryEntry ? `${current}/` : current)) return true;
        directory = current;
      }
      return false;
    },
  };
}

async function readRootJson(rootPath: string, name: string): Promise<Record<string, unknown> | undefined> {
  try {
    const bytes = await readConfigBytes(path.join(rootPath, name));
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

async function readSourceLanguages(
  directory: string,
  maxDepth: number,
): Promise<Set<(typeof LANGUAGE_CONFIGS)[number]["language"]>> {
  const languages = new Set<(typeof LANGUAGE_CONFIGS)[number]["language"]>();
  const excluded = new Set([".git", "node_modules", "dist", "build", "target", "vendor", ".codeatlas"]);
  const pending = [{ directory, depth: 0 }];
  let visited = 0;
  while (pending.length && visited < 500) {
    const current = pending.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current.directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++visited >= 500) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && current.depth < maxDepth && !excluded.has(entry.name)) {
        pending.push({ directory: path.join(current.directory, entry.name), depth: current.depth + 1 });
      } else if (entry.isFile()) {
        const language = LANGUAGE_CONFIGS.find((config) => config.extensions.includes(path.extname(entry.name).toLowerCase()))?.language;
        if (language) languages.add(language);
      }
    }
  }
  return languages;
}

function hasDependency(packageJson: Record<string, unknown> | undefined, name: string): boolean {
  const dependencies = packageJson?.dependencies;
  const devDependencies = packageJson?.devDependencies;
  return [dependencies, devDependencies].some((value) =>
    value && typeof value === "object" && name in value,
  );
}

function createMatcher(patterns: readonly (string | Ignore)[]): Ignore {
  const matcher = (ignore as unknown as () => Ignore)();
  for (const pattern of patterns) {
    try { matcher.add(pattern); } catch {
      // Ignore malformed patterns and keep scanning with the remaining rules.
    }
  }
  return matcher;
}

function scopeIgnoreRule(directory: string, rule: string): string[] {
  if (!rule.trim() || rule.startsWith("#")) return [];
  const negation = rule.startsWith("!") ? "!" : "";
  const pattern = negation ? rule.slice(1) : rule;
  if (!pattern.trim() || pattern.trimEnd() === "/") return [];
  // A slash (apart from the trailing directory marker) anchors the rule
  // relative to its .gitignore. Otherwise it matches at every depth.
  const anchored = pattern.trimEnd().replace(/\/$/, "").includes("/");
  const literalDirectory = directory.replace(/[\\*?[\]#!]/g, "\\$&");
  return [`${negation}${literalDirectory}/${anchored ? "" : "**/"}${pattern.replace(/^\//, "")}`];
}

async function scanDirectory(
  directory: string,
  rootPath: string,
  excludes: RepositoryExcludeResolution,
  scan: RepositoryScan,
): Promise<void> {
  if (directory !== rootPath && await hasRepositoryMarker(directory)) return;
  const entries = await fs.readdir(directory, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    const relativePath = path.relative(rootPath, fullPath).split(path.sep).join("/");
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!excludes.matches(relativePath, true)) await scanDirectory(fullPath, rootPath, excludes, scan);
      continue;
    }
    if (!entry.isFile() || !allowedExtensions.has(path.extname(entry.name)) || excludes.matches(relativePath)) continue;
    const stat = await fs.lstat(fullPath);
    if (!stat.isFile()) continue;
    if (stat.size > excludes.maxSourceFileBytes) {
      scan.skippedLargeFiles.push({ path: relativePath, bytes: stat.size });
      continue;
    }
    scan.files.push(fullPath);
  }
}

export async function scanRepository(
  repoPath: string,
  resolvedExcludes?: RepositoryExcludeResolution,
): Promise<RepositoryScan> {
  const rootPath = path.resolve(repoPath);
  const excludes = resolvedExcludes ?? await resolveRepositoryExcludes(rootPath);
  const scan: RepositoryScan = { maxSourceFileBytes: excludes.maxSourceFileBytes, skippedLargeFileCount: 0, skippedLargeFiles: [], files: [] };
  await scanDirectory(rootPath, rootPath, excludes, scan);
  scan.files.sort();
  scan.skippedLargeFileCount = scan.skippedLargeFiles.length;
  scan.skippedLargeFiles.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return scan;
}

export async function scanRepo(
  repoPath: string,
  resolvedExcludes?: RepositoryExcludeResolution,
): Promise<string[]> {
  return (await scanRepository(repoPath, resolvedExcludes)).files;
}

function readIgnorePatterns(directory: string, root = false): string[] {
  try {
    const file = path.join(directory, ".gitignore");
    if (!lstatSync(file).isFile()) return [];
    const patterns = readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
    // AtlasStore can protect a custom database path with this generated root rule.
    const generatedRules = patterns.map(line => line.trim()).filter(Boolean);
    if (root && generatedRules.length === 2 && generatedRules[0] === "*" && generatedRules[1] === "!.gitignore") return [];
    return patterns;
  } catch {
    return [];
  }
}

async function hasRepositoryMarker(directory: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(directory, ".git"));
    return true;
  } catch {
    return false;
  }
}

export function repositoryRelativePath(
  repoPath: string,
  filePath: string,
): string {
  const rootPath = canonicalRepositoryPath(repoPath);
  const absolutePath = canonicalRepositoryPath(filePath);
  const relativePath = path.relative(rootPath, absolutePath);

  if (
    !relativePath ||
    path.isAbsolute(relativePath) ||
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`)
  ) {
    throw new Error(`File is outside repository root: ${filePath}`);
  }

  return relativePath.split(path.sep).join("/");
}
