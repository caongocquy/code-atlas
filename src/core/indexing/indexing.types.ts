import type { ProgressRunner } from "../progress/progress.types.js";
import type { EmbeddingProvider } from "../semantic/embedding-provider.js";
import type { VectorStore } from "../semantic/vector-store.js";
import type { ParsedFactsBlob } from "../facts/facts.types.js";
import type { CodeChunk } from "../graph/parsers/types.js";
import type { CodeGraph } from "../graph/types.js";
import type { InvalidationPlan } from "./invalidation-planner.js";
import type { IndexWorkCounters } from "./index-work-counters.js";
import type { RepositoryScanSummary } from "../repository/repository-files.js";
import type { ScipIndexer } from "./scip-indexer.types.js";

export type InvalidationReasonCode =
  | "source_changed"
  | "direct_importer"
  | "resolution_version_changed"
  | "unresolved_import_ownership"
  | "path_moved"
  | "path_renamed"
  | "module_config_changed"
  | "export_ambiguous"
  | "dependency_provenance_incomplete"
  | "scip_fingerprint_changed"
  | "scip_status_changed"
  | "facts_version_changed";

export type ResolutionScopeReason =
  | "changed_source"
  | "direct_importer"
  | "resolution_version"
  | "uncertain_importer"
  | "module_move"
  | "module_rename"
  | "module_config"
  | "export_ambiguity"
  | "incomplete_provenance"
  | "facts_change";

export type ResolutionScope = {
  mode: "bounded" | "repository";
  paths: readonly string[];
  reasons: readonly ResolutionScopeReason[];
};

export type IndexedSourceUnit = {
  relativePath: string;
  source: string;
  facts: ParsedFactsBlob;
};

export type CandidateResolutionInput = {
  allUnits: readonly IndexedSourceUnit[];
  scope: ResolutionScope;
  previousGenerationId?: string;
  previousGraph?: CodeGraph;
};

export function codeChunksFromFacts(unit: IndexedSourceUnit): CodeChunk[] {
  const lines = unit.source.split("\n");

  function sourceSlice(startLine: number, endLine: number, startColumn?: number, endColumn?: number): string {
    const selected = lines.slice(startLine - 1, endLine);
    if (selected.length === 0) return "";
    if (selected.length === 1) return selected[0]?.slice(startColumn ?? 0, endColumn) ?? "";
    const first = selected[0]?.slice(startColumn ?? 0) ?? "";
    const last = selected.at(-1)?.slice(0, endColumn) ?? "";
    return [first, ...selected.slice(1, -1), last].join("\n");
  }

  const symbolChunks = unit.facts.symbols.map((symbol) => ({
    symbolName: symbol.name,
    symbolType: symbol.kind,
    language: unit.facts.language,
    content: sourceSlice(symbol.range.startLine, symbol.range.endLine, symbol.range.startColumn, symbol.range.endColumn),
    startLine: symbol.range.startLine,
    endLine: symbol.range.endLine,
    startColumn: symbol.range.startColumn,
    endColumn: symbol.range.endColumn,
  }));

  // Keep graph symbol identities unchanged. A parser-proven exported variable
  // declarator can still contribute a lexical chunk even when it is not a graph symbol.
  if (unit.facts.language !== "typescript" && unit.facts.language !== "javascript") return symbolChunks;
  const lexicalVariables: CodeChunk[] = [];
  for (const exported of unit.facts.exports) {
    if (exported.kind !== "declaration" || !exported.localName || exported.range.startLine !== exported.range.endLine
      || exported.range.startColumn === undefined || exported.range.endColumn === undefined) continue;
    if (!unit.facts.bindingSeeds.some((seed) => seed.bindingKind === "local" && seed.name === exported.localName
      && seed.range.startLine === exported.range.startLine
      && seed.range.startColumn === exported.range.startColumn)) continue;

    const line = lines[exported.range.startLine - 1];
    if (!line) continue;
    const prefix = line.slice(0, exported.range.startColumn);
    const declaration = /(?:^|;\s*)export\s+(const|let|var)\s+$/.exec(prefix);
    if (!declaration) continue;
    const keywordStart = prefix.lastIndexOf(declaration[1] + " ");
    const suffix = line.slice(exported.range.endColumn);
    if (!suffix.startsWith(";") || keywordStart < 0) continue;
    const startColumn = keywordStart;
    const endColumn = exported.range.endColumn + 1;
    lexicalVariables.push({
      symbolName: exported.localName, symbolType: "variable", language: unit.facts.language,
      content: line.slice(startColumn, endColumn),
      startLine: exported.range.startLine, endLine: exported.range.endLine,
      startColumn, endColumn,
    });
  }
  return [...symbolChunks, ...lexicalVariables];
}

export type ChangeDetectionMode = "git" | "filesystem";

export type IndexCapability = "graph" | "lexical" | "semantic";

export type IndexDiagnosticPhase =
  | "total"
  | "unattributed"
  | "scan"
  | "hash"
  | "parseFacts"
  | "resolutionPreparation"
  | "scipEnrichment"
  | "resolveIndexedUnits"
  | "graphAssembly"
  | "graphPersistence"
  | "frameworkDetection"
  | "frameworkMaterialization"
  | "frameworkPersistence"
  | "lexicalBuild"
  | "lexicalPersistence"
  | "semanticBuild"
  | "publishFinalize"
  | "semanticPersistence"
  | "metadataFileStates"
  | "generationPublish"
  | "transactionCommit";

export type IndexDiagnosticTimings = Partial<Record<IndexDiagnosticPhase, number>>;

export type IndexingChanges = {
  changeDetection: ChangeDetectionMode;
  files: string[];
  relativeFiles: string[];
  scan: RepositoryScanSummary;
  candidateFiles: string[];
  fileHashes: Map<string, string>;
  addedFiles: string[];
  changedFiles: string[];
  deletedFiles: string[];
  moduleConfigChanged?: boolean;
};

export type IndexPipelineOptions = {
  progress?: ProgressRunner;
  signal?: AbortSignal;
  skipGit?: boolean;
  includeSemantic?: boolean;
  semanticProviders?: {
    embeddingProvider: EmbeddingProvider;
    vectorStore: VectorStore;
  };
  scipIndexer?: ScipIndexer;
  diagnosticTimings?: boolean;
  /** Internal staging experiment; no graph activation and no extra work on a reused generation. */
  verifyReactRouterStaging?: boolean;
};

export type IndexFailure = {
  kind: "infrastructure_failure" | "cache_write_failure" | "source_race" | "cancelled";
  message: string;
  activeGenerationId?: string;
};

export type CapabilityDirtyScope = {
  mode: "reuse" | "delta" | "full";
  dirtyPaths: readonly string[];
  reusedPaths: readonly string[];
  reasons: readonly string[];
};

export type IncrementalCapabilityPlan = {
  graph: CapabilityDirtyScope;
  lexical: CapabilityDirtyScope;
  semantic: CapabilityDirtyScope;
  framework: CapabilityDirtyScope;
  scip: { rerun: boolean; fingerprint: string; reasons: readonly string[] };
};

export type PublishedIndexRun = {
  kind: "published";
  repositoryId: string;
  generationId: string;
  plan: InvalidationPlan;
  published: true;
  scan: RepositoryScanSummary;
  counters: Readonly<IndexWorkCounters>;
  incrementalPlan?: IncrementalCapabilityPlan;
  phaseTimingsMs?: Readonly<IndexDiagnosticTimings>;
};

export type FailedIndexRun = {
  kind: "failed";
  repositoryId: string;
  activeGenerationId?: string;
  published: false;
  failure: IndexFailure;
  phaseTimingsMs?: Readonly<IndexDiagnosticTimings>;
};

export type IndexRunOutcome = PublishedIndexRun | FailedIndexRun;
