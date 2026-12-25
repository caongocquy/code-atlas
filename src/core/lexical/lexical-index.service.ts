import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

import type { ProgressReporter, ProgressRunner } from "../progress/progress.types.js";
import { LEXICAL_INDEX_VERSION } from "../../config/constants.js";
import { AtlasStore } from "../../storage/atlas/atlas.store.js";
import type { LexicalDocument, LexicalFileUpdate } from "../../storage/atlas/atlas.types.js";
import { parseCodeSymbols } from "../graph/parsers/code-parser.js";
import type { CodeChunk } from "../graph/parsers/types.js";
import { createFileHash } from "../repository/file-hash.js";
import {
  canonicalRepositoryPath,
  getRepositoryIdentity,
} from "../repository/repository-identity.js";
import {
  repositoryRelativePath,
  scanRepo,
} from "../repository/repository-files.js";
import { splitLargeSymbol } from "../semantic/split-symbol.js";
import { silentProgressRunner } from "../progress/silent-progress-runner.js";
import { codeChunksFromFacts, type IndexedSourceUnit } from "../indexing/indexing.types.js";
import { searchableIdentifier } from "./searchable-identifier.js";
import { assignedCallableNames } from "./assigned-callable-name.js";

export type LexicalIndexOptions = {
  progress?: ProgressRunner;
  files?: string[];
  candidateFiles?: string[];
  deletedFiles?: string[];
  fileHashes?: Map<string, string>;
  forceFullRebuild?: boolean;
  units?: IndexedSourceUnit[];
};

export type LexicalIndexResult = {
  repoPath: string;
  repoId: string;
  status: "indexed" | "current";
  storedVersion?: string;
  version: string;
  versionChanged: boolean;
  fullRebuild: boolean;
  files: number;
  indexedFiles: number;
  skippedFiles: number;
  deletedFiles: number;
  documents: number;
  totalMs: number;
};

function documentId(repoId: string, file: string, chunk: CodeChunk, index: number): string {
  return createHash("sha256")
    .update([
      repoId, file, chunk.symbolType, chunk.symbolName, chunk.startLine,
      chunk.endLine, chunk.part ?? 1, index,
    ].join("\0"))
    .digest("hex");
}

function toDocuments(repoId: string, file: string, chunks: CodeChunk[], qualifiedNames?: readonly string[], assignedNames?: readonly (string | undefined)[]): LexicalDocument[] {
  return chunks.map((chunk, index) => ({
    documentId: documentId(repoId, file, chunk, index),
    file,
    symbolName: searchableIdentifier(chunk.symbolName),
    qualifiedName: searchableIdentifier(qualifiedNames?.[index] ?? chunk.symbolName),
    symbolType: chunk.symbolType,
    ...(assignedNames?.[index] ? { assignedName: assignedNames[index] } : {}),
    content: chunk.content,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
  }));
}

export function toLexicalDocumentsFromFacts(repositoryId: string, unit: IndexedSourceUnit): LexicalDocument[] {
  const aliases = assignedCallableNames(unit);
  const scopes = new Map(unit.facts.containmentScopes.map((scope) => [scope.localId, scope]));
  const entries = codeChunksFromFacts(unit).flatMap((chunk, index) => {
    const symbol = unit.facts.symbols[index];
    const symbolScope = symbol?.scopeId ? scopes.get(symbol.scopeId) : undefined;
    const ownerScope = symbolScope?.kind === "method_definition" && symbolScope.parentId
      ? scopes.get(symbolScope.parentId)
      : undefined;
    const owner = ownerScope?.kind === "class_declaration" && ownerScope.name
      ? unit.facts.symbols.find((candidate) => candidate.kind === "class"
        && candidate.scopeId === ownerScope.localId
        && candidate.name === ownerScope.name)
      : undefined;
    const qualifiedName = symbol?.kind === "method" && owner
      ? `${owner.name}.${symbol.name}`
      : chunk.symbolName;

    const assignedName = symbol ? aliases.get(symbol.localId) : undefined;
    return splitLargeSymbol(chunk).map((part) => ({ part, qualifiedName, assignedName }));
  });

  return toDocuments(
    repositoryId,
    unit.relativePath,
    entries.map(({ part }) => part),
    entries.map(({ qualifiedName }) => qualifiedName),
    entries.map(({ assignedName }) => assignedName),
  );
}

async function createUpdates(
  repoPath: string,
  repoId: string,
  files: string[],
  reporter: ProgressReporter,
  unitsByFile?: Map<string, IndexedSourceUnit>,
): Promise<LexicalFileUpdate[]> {
  const updates: LexicalFileUpdate[] = [];

  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (!file) continue;

    const relativePath = repositoryRelativePath(repoPath, file);
    const indexedUnit = unitsByFile?.get(relativePath);
    const content = indexedUnit?.source ?? await fs.readFile(file, "utf8");
    const chunks = indexedUnit
      ? codeChunksFromFacts(indexedUnit).flatMap(splitLargeSymbol)
      : parseCodeSymbols(content, relativePath).flatMap(splitLargeSymbol);
    updates.push({
      file: relativePath,
      fileHash: createFileHash(content),
      documents: indexedUnit
        ? toLexicalDocumentsFromFacts(repoId, indexedUnit)
        : toDocuments(repoId, relativePath, chunks),
    });
    reporter.setProgress(index + 1, files.length);
  }

  return updates;
}

export async function indexLexical(
  inputPath: string,
  options: LexicalIndexOptions = {},
): Promise<LexicalIndexResult> {
  const repoPath = canonicalRepositoryPath(path.resolve(inputPath));
  const progress = options.progress ?? silentProgressRunner;
  const startedAt = performance.now();
  const store = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
  const repoId = store.ensureRepository(getRepositoryIdentity(repoPath)).id;
  const attemptedFiles: Array<{ file: string; fileHash: string }> = [];

  try {
    const storedVersion = store.getVersion(repoId, "lexical");
    const fullRebuild = options.forceFullRebuild === true || storedVersion !== LEXICAL_INDEX_VERSION;
    const files = options.files ?? await progress.run("Scanning repository", async (reporter) => {
      const scannedFiles = await scanRepo(repoPath);
      reporter.update(`${scannedFiles.length} found`);
      return scannedFiles;
    });
    const capabilityStates = store.getFileCapabilityStates(repoId, "lexical");
    const currentFiles = new Set(files.map((file) => repositoryRelativePath(repoPath, file)));
    const candidateFiles = options.candidateFiles
      ? new Set(options.candidateFiles)
      : undefined;
    const filesToIndex: string[] = [];
    let skippedFiles = 0;

    for (const file of files) {
      const relativePath = repositoryRelativePath(repoPath, file);
      const shouldConsider = fullRebuild || !candidateFiles || candidateFiles.has(relativePath);

      if (!shouldConsider) {
        skippedFiles += 1;
        continue;
      }

      const fileHash = options.fileHashes?.get(relativePath) ?? createFileHash(await fs.readFile(file, "utf8"));
      const previous = capabilityStates.get(relativePath);
      if (!fullRebuild && previous?.state === "ready" && previous.fileHash === fileHash) {
        skippedFiles += 1;
      } else {
        if (previous?.state === "ready") {
          store.setFileCapabilityState(repoId, relativePath, "lexical", {
            fileHash,
            version: LEXICAL_INDEX_VERSION,
            state: "stale",
            generation: previous.generation,
            itemCount: previous.itemCount,
          });
        }
        attemptedFiles.push({ file: relativePath, fileHash });
        filesToIndex.push(file);
      }
    }

    const deletedFiles = Array.from(capabilityStates.keys()).filter(
      (file) => !currentFiles.has(file),
    );
    const updates = await progress.run(
      "Parsing source",
      (reporter) => createUpdates(repoPath, repoId, filesToIndex, reporter, new Map(options.units?.map((unit) => [unit.relativePath, unit]))),
    );

    if (updates.length === 0 && deletedFiles.length === 0 && !fullRebuild) {
      return {
        repoPath, repoId, status: "current", storedVersion,
        version: LEXICAL_INDEX_VERSION, versionChanged: false, fullRebuild: false,
        files: files.length, indexedFiles: 0, skippedFiles, deletedFiles: 0,
        documents: 0, totalMs: performance.now() - startedAt,
      };
    }

    await progress.run("Writing SQLite", () => store.replaceLexicalDocuments(
      repoId, updates, deletedFiles, LEXICAL_INDEX_VERSION,
    ));

    return {
      repoPath, repoId, status: "indexed", storedVersion,
      version: LEXICAL_INDEX_VERSION, versionChanged: fullRebuild, fullRebuild,
      files: files.length, indexedFiles: updates.length, skippedFiles,
      deletedFiles: deletedFiles.length,
      documents: updates.reduce((total, update) => total + update.documents.length, 0),
      totalMs: performance.now() - startedAt,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const states = store.getFileCapabilityStates(repoId, "lexical");

    for (const attempted of attemptedFiles) {
      const previous = states.get(attempted.file);
      store.setFileCapabilityState(repoId, attempted.file, "lexical", {
        fileHash: attempted.fileHash,
        version: LEXICAL_INDEX_VERSION,
        state: "error",
        generation: previous?.generation,
        itemCount: previous?.itemCount ?? 0,
        lastError: message,
      });
    }

    throw error;
  } finally {
    store.close();
  }
}

export const syncLexical = indexLexical;
