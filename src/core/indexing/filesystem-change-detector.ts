import fs from "node:fs/promises";
import path from "node:path";

import { getLanguageAdapter } from "../graph/parsers/registry.js";
import type { AtlasCapability, AtlasFileCapabilityState } from "../../storage/atlas/atlas.types.js";
import type { AtlasStore } from "../../storage/atlas/atlas.store.js";
import type { ProgressRunner } from "../progress/progress.types.js";
import { throwIfIndexCancelled } from "./index-cancellation.js";
import { createFileHash } from "../repository/file-hash.js";
import type { FactExtractionOutcome } from "../facts/facts-extractor.js";
import type { ParsedFactsBlob } from "../facts/facts.types.js";
import {
  repositoryRelativePath,
  scanRepository,
  type RepositoryScan,
  type RepositoryExcludeResolution,
  resolveRepositoryExcludes,
} from "../repository/repository-files.js";
import type {
  ChangeDetectionMode,
  IndexCapability,
  IndexingChanges,
} from "./indexing.types.js";

export type ChangeDetectorOptions = {
  store: AtlasStore;
  repoId: string;
  capabilities: IndexCapability[];
  versions: Partial<Record<IndexCapability, string>>;
  candidateFiles?: Set<string>;
  progress?: ProgressRunner;
  signal?: AbortSignal;
  changeDetection?: ChangeDetectionMode;
  forceFullScan?: boolean;
  onPhaseTiming?: (phase: "scan" | "hash", elapsedMs: number) => void;
};

type FileStates = Map<IndexCapability, Map<string, AtlasFileCapabilityState>>;

export function isModuleConfigPath(relativePath: string): boolean {
  const name = path.posix.basename(relativePath);
  return name === "package.json" || /^(?:tsconfig|jsconfig)(?:\.[^/]+)?\.json$/i.test(name);
}

export function isIndexConfigPath(relativePath: string): boolean {
  const name = path.posix.basename(relativePath);
  return isModuleConfigPath(relativePath) || /^next\.config\.(js|mjs|ts)$/.test(name)
    || ["pom.xml", "build.gradle", "build.gradle.kts", "pubspec.yaml", "codeatlas.config.json", ".gitignore"].includes(name);
}

export async function scanModuleConfigFiles(repoPath: string, resolvedExcludes?: RepositoryExcludeResolution): Promise<string[]> {
  const found: string[] = [];
  const rootPath = path.resolve(repoPath);
  const excludes = resolvedExcludes ?? await resolveRepositoryExcludes(rootPath);

  async function visit(directory: string): Promise<void> {
    if (directory !== rootPath) {
      try {
        await fs.lstat(path.join(directory, ".git"));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }

    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(directory, entry.name);
      const relativePath = path.relative(repoPath, fullPath).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (!excludes.matches(relativePath, true)) await visit(fullPath);
      } else if (entry.isFile() && isIndexConfigPath(relativePath) && !excludes.matches(relativePath)) {
        found.push(relativePath);
      }
    }
  }

  await visit(repoPath);
  return found;
}

export type SourceRead = { source: string; contentHash: string };
export type SourceReader = (relativePath: string) => Promise<SourceRead>;
export type StableFactExtraction = { source: string; facts: ParsedFactsBlob };

export class SourceRaceError extends Error {
  constructor(relativePath: string) {
    super(`Source changed during fact extraction: ${relativePath}`);
    this.name = "SourceRaceError";
  }
}

export async function extractStableFacts(
  relativePath: string,
  reader: SourceReader,
  extractor: (read: SourceRead) => FactExtractionOutcome,
  maxAttempts = 2,
): Promise<StableFactExtraction> {
  const attempts = Math.min(2, Math.max(1, maxAttempts));

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const before = await reader(relativePath);
    const extracted = extractor(before);
    if (extracted.kind !== "facts") throw extracted.error;
    const after = await reader(relativePath);

    if (before.contentHash === after.contentHash) {
      return { source: before.source, facts: extracted.facts };
    }
  }

  throw new SourceRaceError(relativePath);
}

function statesByCapability(
  store: AtlasStore,
  repoId: string,
  capabilities: IndexCapability[],
): FileStates {
  return new Map(
    capabilities.map((capability) => [
      capability,
      store.getFileCapabilityStates(repoId, capability as AtlasCapability),
    ]),
  );
}

function stateNeedsIndex(
  state: AtlasFileCapabilityState | undefined,
  binding: { contentHash: string; language: string } | undefined,
  capability: IndexCapability,
  version: string | undefined,
  fileHash: string | undefined,
): boolean {
  if (!state && binding?.contentHash === fileHash) return false;
  if (!state || state.state !== "ready" || state.version !== version) {
    return true;
  }

  return fileHash !== undefined && state.fileHash !== fileHash;
}

async function scanFiles(
  repoPath: string,
  progress: ChangeDetectorOptions["progress"],
  excludes: RepositoryExcludeResolution,
  onPhaseTiming?: ChangeDetectorOptions["onPhaseTiming"],
): Promise<RepositoryScan> {
  const startedAt = onPhaseTiming ? performance.now() : undefined;
  try {
    if (!progress) return await scanRepository(repoPath, excludes);
    return await progress.run("Scanning repository", async (reporter) => {
      const scan = await scanRepository(repoPath, excludes);
      reporter.update(`${scan.files.length} found · ${scan.skippedLargeFileCount} oversized skipped`);
      return scan;
    });
  } finally {
    if (startedAt !== undefined) onPhaseTiming?.("scan", performance.now() - startedAt);
  }
}

export async function detectFilesystemChanges(
  repoPath: string,
  options: ChangeDetectorOptions,
): Promise<IndexingChanges> {
  throwIfIndexCancelled(options.signal);
  const excludes = await resolveRepositoryExcludes(repoPath);
  const { files, ...scan } = await scanFiles(repoPath, options.progress, excludes, options.onPhaseTiming);
  throwIfIndexCancelled(options.signal);
  const relativeFiles = files.map((file) => repositoryRelativePath(repoPath, file));
  const currentFiles = new Set(relativeFiles);
  const persistedFiles = options.store.getIndexedFilePaths(options.repoId);
  const states = statesByCapability(options.store, options.repoId, options.capabilities);
  const activeBindings = new Map(
    options.store.getGenerationManifest(options.repoId)?.files.map((file) => [file.relativePath, file]) ?? [],
  );
  const candidateHint = options.candidateFiles;
  const configPaths = await scanModuleConfigFiles(repoPath, excludes);
  // The unified pipeline needs hashes for every current file to materialize
  // generation bindings and distinguish fact reuse from a parser miss.
  const shouldHashAll = true;
  const fileHashes = new Map<string, string>();

  const hashes = async (reporter: { setProgress(current: number, total: number): void }) => {
    reporter.setProgress(0, files.length);
    const maxConcurrentSourceHashes = 8;
    for (let start = 0; start < files.length; start += maxConcurrentSourceHashes) {
      throwIfIndexCancelled(options.signal);
      // Drain every started read before failing or cancelling; apply results in
      // original file order so hash map order and the first source error stay stable.
      const batch = await Promise.allSettled(files.slice(start, start + maxConcurrentSourceHashes).map(async (file, offset) => {
        const index = start + offset;
        const relativeFile = relativeFiles[index];
        if (!file || !relativeFile) return undefined;
        const shouldHash = shouldHashAll || candidateHint?.has(relativeFile) === true;
        const hash = shouldHash ? createFileHash(await fs.readFile(file, "utf8")) : undefined;
        return { index, relativeFile, hash };
      }));

      for (const result of batch) {
        throwIfIndexCancelled(options.signal);
        if (result.status === "rejected") throw result.reason;
        if (!result.value) continue;
        const { index, relativeFile, hash } = result.value;
        if (hash !== undefined) fileHashes.set(relativeFile, hash);
        reporter.setProgress(index + 1, files.length);
      }
    }
  };

  const hashStartedAt = options.onPhaseTiming ? performance.now() : undefined;
  try {
    if (options.progress) {
      await options.progress.run("Hashing files", hashes, "graph");
    } else {
      await hashes({ setProgress() {} });
    }
    for (const relativeFile of configPaths) {
      throwIfIndexCancelled(options.signal);
      try {
        fileHashes.set(relativeFile, createFileHash(await fs.readFile(path.join(repoPath, relativeFile), "utf8")));
        currentFiles.add(relativeFile);
      } catch {
        // A removed config is reported from persistedFiles below.
      }
    }
  } finally {
    if (hashStartedAt !== undefined) options.onPhaseTiming?.("hash", performance.now() - hashStartedAt);
  }

  const candidateFiles = new Set<string>();
  const addedFiles: string[] = [];
  const changedFiles: string[] = [];

  for (const relativeFile of relativeFiles) {
    const hash = fileHashes.get(relativeFile);
    const persisted = persistedFiles.has(relativeFile);
    const needsIndex = options.forceFullScan || options.capabilities.some((capability) =>
      (capability !== "semantic" || getLanguageAdapter(relativeFile) !== null) && stateNeedsIndex(
        states.get(capability)?.get(relativeFile),
        capability === "graph" || capability === "lexical" ? activeBindings.get(relativeFile) : undefined,
        capability,
        options.versions[capability],
        hash,
      ),
    );

    if (needsIndex) {
      candidateFiles.add(relativeFile);
    }

    if (!persisted) {
      addedFiles.push(relativeFile);
    } else if (needsIndex) {
      changedFiles.push(relativeFile);
    }
  }

  const deletedFiles = Array.from(persistedFiles)
    .filter((file) => !currentFiles.has(file))
    .sort();
  for (const relativeFile of configPaths) {
    const hash = fileHashes.get(relativeFile);
    const state = states.get("graph")?.get(relativeFile);
    const needsIndex = hash !== undefined && stateNeedsIndex(state, undefined, "graph", options.versions.graph, hash);
    if (needsIndex) candidateFiles.add(relativeFile);
    if (!persistedFiles.has(relativeFile)) addedFiles.push(relativeFile);
    else if (needsIndex) changedFiles.push(relativeFile);
  }
  const moduleConfigChanged = deletedFiles.some(isModuleConfigPath) || configPaths.some((file) =>
    isModuleConfigPath(file) && ((fileHashes.has(file) && candidateFiles.has(file)) || deletedFiles.includes(file)),
  );

  return {
    changeDetection: options.changeDetection ?? "filesystem",
    scan,
    files,
    relativeFiles,
    candidateFiles: Array.from(candidateFiles).sort(),
    fileHashes,
    addedFiles: [...new Set(addedFiles)].sort(),
    changedFiles: [...new Set(changedFiles)].sort(),
    deletedFiles,
    ...(moduleConfigChanged ? { moduleConfigChanged: true } : {}),
  };
}
