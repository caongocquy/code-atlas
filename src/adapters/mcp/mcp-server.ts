import { queryWorkspacePackageLinks } from "../../core/workspace/workspace-package-links.service.js";
import { DEPENDENCY_KINDS, type WorkspacePackageLinksInput } from "../../core/workspace/workspace-package-links.types.js";
import { queryWorkspaceMessageLinks } from "../../core/workspace/workspace-message-links.service.js";
import type { WorkspaceMessageLinksInput } from "../../core/workspace/workspace-message-links.types.js";
import path from "node:path";
import fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { McpResponseError, optimizeResponse, optimizedTools, readResponseGeneration, responseOptionsSchema } from "./response-options.js";

import { getRepositoryStatus, getRepositoryStatusReadOnly } from "../../core/repository/repository-status.service.js";
import { canonicalRepositoryPath } from "../../core/repository/repository-identity.js";
import { loadIndexedGraphReadOnly, type IndexedGraph } from "../../core/graph/indexed-graph.service.js";
import { searchLexical } from "../../core/lexical/lexical-search.service.js";
import { inspectHybridSearch } from "../../core/retrieval/hybrid-search.service.js";
import {
  indexRepository,
  syncRepository,
} from "../../core/indexing/index-pipeline.service.js";
import {
  inspectRetrieval,
  type InspectorChunk,
  type RetrievalInspection,
} from "../../core/retrieval/retrieval-inspector.service.js";
import { resolveGraphEntity } from "../../core/graph/query/graph-query-entity-resolver.js";
import {
  findCallers,
  findCallees,
  findImports,
  findImportedBy,
} from "../../core/graph/query/graph-query.service.js";
import { analyzeImpact } from "../../core/graph/query/impact.service.js";
import { traceGraph } from "../../core/graph/query/trace.service.js";
import { discoverExecutionFlow } from "../../core/graph/query/execution-flow.service.js";
import { loadArchitecturePolicy } from "../../core/architecture/architecture-policy.js";
import { queryMessageLinks, MessageLinksError, type MessageLinksInput } from "../../core/graph/intelligence/message-links.service.js";
import { queryWorkspaceMap, WorkspaceMapError } from "../../core/workspace/workspace-map.service.js";
import { WORKSPACE_BOUNDS, type WorkspaceMapInput } from "../../core/workspace/workspace.types.js";
import { buildRepositoryMap } from "../../core/graph/intelligence/repository-map.service.js";
import type { RepositoryMap } from "../../core/graph/intelligence/repository-map.types.js";
import { buildRepositoryEntryCatalog, filterRepositoryEntries } from "../../core/graph/intelligence/repository-entry-catalog.service.js";
import type { RepositoryEntryCatalog, RepositoryEntryFilters } from "../../core/graph/intelligence/repository-entry-catalog.types.js";
import { exactProjectionCount, projectKnownCollection } from "../../core/projection/known-collection.js";
import { calculateImportance } from "../../core/graph/intelligence/importance.service.js";
import {
  detectArchitecturalBridges,
} from "../../core/graph/intelligence/bridges.service.js";
import {
  detectCommunities,
  getCommunityById,
} from "../../core/graph/intelligence/communities.service.js";
import { detectStructuralCycles } from "../../core/graph/intelligence/cycles.service.js";
import { inspectChange } from "../../core/change/inspect-change.service.js";
import type { InspectChangeInput } from "../../core/change/change.types.js";
import { affectedTests } from "../../core/change/affected-tests.service.js";
import type { DefaultProviderSet } from "../../infrastructure/provider-defaults.js";
import { createConfiguredProviders, closeConfiguredProviders } from "../../infrastructure/semantic/repository-providers.js";
import {
  cleanSemanticIndex,
  disableSemanticProvider,
  getSemanticStatus,
  setupSemanticProvider,
  testSemanticProvider,
  upgradeSemanticProvider,
} from "../../infrastructure/semantic/semantic-lifecycle.service.js";
import { explainIncomplete } from "../../core/diagnostics/explain-incomplete.service.js";
import { graphDelta } from "../../core/change/graph-delta.service.js";
import type { GraphDeltaInput } from "../../core/change/graph-delta.types.js";
import { architectureDrift } from "../../core/architecture/architecture-drift.service.js";
import type { ArchitectureDriftInput } from "../../core/architecture/architecture-drift.types.js";
import { changeGate } from "../../core/gate/change-gate.service.js";
import type { ChangeGateInput } from "../../core/gate/change-gate.types.js";
import { readContextAware } from "../../core/context/context-aware-read.service.js";
import { CONTEXT_AWARE_SOURCE_PROJECTION } from "../../core/context/context-delivery-preparation.js";
import { compileTaskContextForRepository, TaskContextRepositoryCompilerError } from "../../core/context/task-context-repository-compiler.js";
import { closeTaskContext, refreshTaskContext, startTaskContext } from "../../core/context/task-context-lifecycle.service.js";
import { TaskContextLifecycleDomainError } from "../../core/context/task-context-lifecycle.types.js";
import { SemanticProviderError } from "../../core/semantic/semantic-provider-error.js";

const MAX_LIMIT = 1_000;
const MAX_CANDIDATES = 20;
const MAX_COMMUNITIES = 10_000;
const MAX_TEXT = 2_000;
const DEFAULT_LIMIT = 20;
const DEFAULT_DETAIL_LIMIT = 20;
const packageJson = createRequire(import.meta.url)("../../../package.json") as { version: string };

const repoInput = z.string().min(1).describe("Local repository path; defaults to the server working directory.").optional();
const limitInput = z.number().int().min(1).max(MAX_LIMIT).optional();
const queryInput = z.string().min(1);
const commonInput = {
  repoPath: repoInput,
  limit: limitInput,
  detail: z.enum(["compact", "full"]).describe("compact returns bounded output; full returns all available details.").optional().default("compact"),
};

type JsonObject = Record<string, unknown>;
export type McpDetail = "compact" | "full";

type McpToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

const readOnlyAnnotations: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const localWriteAnnotations: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const toolAnnotations: Record<string, McpToolAnnotations> = {
  repository_status: localWriteAnnotations,
  search_code: localWriteAnnotations,
  get_symbol: readOnlyAnnotations,
  context_read: localWriteAnnotations,
  compile_task_context: localWriteAnnotations,
  start_task_context: localWriteAnnotations,
  refresh_task_context: localWriteAnnotations,
  close_task_context: { ...localWriteAnnotations, idempotentHint: true },
  find_callers: readOnlyAnnotations,
  find_callees: readOnlyAnnotations,
  find_imports: readOnlyAnnotations,
  find_imported_by: readOnlyAnnotations,
  impact: readOnlyAnnotations,
  inspect_change: readOnlyAnnotations,
  affected_tests: readOnlyAnnotations,
  explain_incomplete: readOnlyAnnotations,
  graph_delta: readOnlyAnnotations,
  architecture_drift: readOnlyAnnotations,
  change_gate: readOnlyAnnotations,
  trace: readOnlyAnnotations,
  execution_flow: readOnlyAnnotations,
  inspect_retrieval: localWriteAnnotations,
  list_communities: readOnlyAnnotations,
  repository_map: readOnlyAnnotations,
  workspace_map: readOnlyAnnotations,
  workspace_message_links: readOnlyAnnotations,
  workspace_package_links: readOnlyAnnotations,
  list_entries: readOnlyAnnotations,
  message_links: readOnlyAnnotations,
  get_community: readOnlyAnnotations,
  important_symbols: readOnlyAnnotations,
  architectural_bridges: readOnlyAnnotations,
  find_cycles: readOnlyAnnotations,
  index_repository: localWriteAnnotations,
  sync_repository: localWriteAnnotations,
  semantic_setup: { ...localWriteAnnotations, openWorldHint: true },
  semantic_status: readOnlyAnnotations,
  semantic_test: { ...readOnlyAnnotations, openWorldHint: true },
  semantic_upgrade: { ...localWriteAnnotations, openWorldHint: true },
  semantic_disable: localWriteAnnotations,
  semantic_clean: localWriteAnnotations,
};

class McpToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: JsonObject,
  ) {
    super(message);
  }
}

function resolveRepo(repoPath?: string): string {
  return canonicalRepositoryPath(path.resolve(repoPath ?? process.cwd()));
}

function errorResult(error: unknown): CallToolResult {
  const failure = error instanceof TaskContextLifecycleDomainError
    ? { code: error.operationError.code, message: error.operationError.message, details: error.operationError }
    : error instanceof SemanticProviderError
    ? { code: error.code, message: error.message, ...(error.env ? { env: error.env } : {}) }
    : error instanceof McpResponseError
    ? { code: error.code, message: error.message }
    : error instanceof McpToolError
    ? { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }
    : { code: "internal_error", message: error instanceof Error ? error.message : String(error) };
  const value = { error: failure };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

function jsonResult(value: unknown): CallToolResult {
  const structuredContent = typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : { value };
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent,
  };
}

const responseKeys = new WeakMap<McpServer, Buffer>();

function registerJsonTool(
  server: McpServer,
  name: string,
  description: string,
  schema: z.ZodType,
  handler: (args: JsonObject) => Promise<unknown>,
  surface: McpToolSurface,
): void {
  const inputSchema = optimizedTools.has(name) && schema instanceof z.ZodObject
    ? schema.safeExtend({ response: responseOptionsSchema.optional() }) : schema;
  if (!responseKeys.has(server)) responseKeys.set(server, randomBytes(32));
  server.registerTool(name, { description, inputSchema, annotations: toolAnnotations[name] }, async (args) => {
    try {
      const input = args as JsonObject;
      if (!input.response) return jsonResult(await handler(input));
      const repoPath = resolveRepo(input.repoPath as string | undefined);
      const generation = readResponseGeneration(repoPath);
      const mode = (input.response as { mode: string }).mode;
      const value = await handler({ ...input, detail: mode === "full" ? "full" : input.detail });
      if (readResponseGeneration(repoPath) !== generation) throw new McpResponseError("stale_cursor", "Index changed during retrieval; restart without cursor.");
      return jsonResult(optimizeResponse(name, input, value as JsonObject, generation, responseKeys.get(server)!));
    } catch (error) {
      if (surface === "compact" && error instanceof McpToolError && error.code === "index_required") {
        return errorResult(new McpToolError(error.code, error.message, {
          ...error.details, next: "Run code-atlas index or code-atlas sync in the repository first.",
        }));
      }
      return errorResult(error);
    }
  });
}

async function lexicalStatus(repoPath: string) {
  const status = await getRepositoryStatus(repoPath);
  if (status.capabilities.lexical.state === "not_configured" || status.capabilities.lexical.state === "not_indexed") {
    throw new McpToolError("index_required", "Repository lexical index is not ready.", {
      repositoryPath: repoPath,
      next: "Call index_repository or sync_repository first.",
    });
  }
  return status;
}

async function withGraph<T>(
  repoPath: string,
  callback: (context: IndexedGraph) => Promise<T>,
): Promise<T> {
  let graph: IndexedGraph;
  try {
    graph = await loadIndexedGraphReadOnly(repoPath);
  } catch (error) {
    if (error instanceof Error && error.message === "Repository graph is not indexed.") {
      throw new McpToolError("index_required", error.message, {
        repositoryPath: repoPath,
        next: "Call index_repository or sync_repository first.",
      });
    }
    throw error;
  }
  return callback(graph);
}

function bounded(value: string | undefined, max = MAX_TEXT): string | undefined {
  if (value === undefined || value.length <= max) return value;
  return `${value.slice(0, max)}\n…[truncated]`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as JsonObject).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sortedBounded<T>(items: T[], limit: number, key: (item: T) => unknown): { items: T[]; omitted: number } {
  const sorted = [...items].sort((a, b) => stableJson(key(a)).localeCompare(stableJson(key(b))));
  return { items: sorted.slice(0, limit), omitted: Math.max(0, sorted.length - limit) };
}

function withOmissions<T extends JsonObject>(value: T, omitted: Record<string, number>): T & { truncated?: true; omitted?: Record<string, number>; detailsAvailable?: true } {
  const actual = Object.fromEntries(Object.entries(omitted).filter(([, count]) => count > 0));
  return Object.keys(actual).length === 0
    ? value
    : { ...value, truncated: true, omitted: actual, detailsAvailable: true };
}

function projectDiagnostics(diagnostics: JsonObject, limit: number): JsonObject {
  const gaps = Array.isArray(diagnostics.gaps) ? sortedBounded(diagnostics.gaps, limit, (item) => stableJson(item)).items.map((gap) => {
    if (!gap || typeof gap !== "object") return gap;
    const projected = { ...(gap as JsonObject) };
    const nestedOmitted: Record<string, number> = {};
    for (const field of ["files", "symbols", "details"] as const) {
      if (!Array.isArray(projected[field])) continue;
      const nested = sortedBounded(projected[field] as unknown[], limit, (item) => item);
      projected[field] = nested.items;
      if (nested.omitted > 0) nestedOmitted[field] = nested.omitted;
    }
    return Object.keys(nestedOmitted).length === 0 ? projected : { ...projected, truncated: true, omitted: nestedOmitted, detailsAvailable: true };
  }) : diagnostics.gaps;
  const verificationTargets = Array.isArray(diagnostics.verificationTargets)
    ? sortedBounded(diagnostics.verificationTargets, limit, (item) => stableJson(item)).items
    : diagnostics.verificationTargets;
  const reasons = Array.isArray(diagnostics.reasons)
    ? sortedBounded(diagnostics.reasons, limit, (item) => item).items
    : diagnostics.reasons;
  const omitted: Record<string, number> = {};
  if (Array.isArray(diagnostics.gaps)) omitted.gaps = (diagnostics.gaps as unknown[]).length - (gaps as unknown[]).length;
  if (Array.isArray(diagnostics.verificationTargets)) omitted.verificationTargets = (diagnostics.verificationTargets as unknown[]).length - (verificationTargets as unknown[]).length;
  if (Array.isArray(diagnostics.reasons)) omitted.reasons = (diagnostics.reasons as unknown[]).length - (reasons as unknown[]).length;
  return withOmissions({ ...diagnostics, gaps, verificationTargets, reasons }, omitted);
}

function projectNestedArray(value: unknown, field: string, limit: number): unknown {
  if (!Array.isArray(value)) return value;
  const boundedItems = sortedBounded(value, limit, (item) => item);
  return boundedItems.omitted > 0
    ? { items: boundedItems.items, truncated: true, omitted: { [field]: boundedItems.omitted }, detailsAvailable: true }
    : boundedItems.items;
}

export function projectInspectChangeResponse<T extends JsonObject>(result: T, detail: McpDetail = "compact", limit = DEFAULT_DETAIL_LIMIT): T & JsonObject {
  if (detail === "full") return result;
  const omitted: Record<string, number> = {};
  const output = { ...result } as JsonObject;
  for (const field of ["files", "changedSymbols", "affectedSymbols", "affectedFiles"] as const) {
    const items = result[field];
    if (Array.isArray(items)) {
      const boundedItems = sortedBounded(items, limit, (item) => item);
      output[field] = boundedItems.items;
      omitted[field] = boundedItems.omitted;
    }
  }
  if (Array.isArray(output.files)) {
    output.files = output.files.map((file) => {
      if (!file || typeof file !== "object") return file;
      const projected = { ...(file as JsonObject) };
      projected.hunks = projectNestedArray(projected.hunks, "hunks", limit);
      return projected;
    });
  }
  if (result.diagnostics && typeof result.diagnostics === "object") {
    output.diagnostics = projectDiagnostics(result.diagnostics as JsonObject, limit);
  }
  return withOmissions(output, omitted) as T & JsonObject;
}

export function projectAffectedTestsResponse<T extends JsonObject>(result: T, detail: McpDetail = "compact", limit = DEFAULT_DETAIL_LIMIT): T & JsonObject {
  if (detail === "full") return result;
  const omitted: Record<string, number> = {};
  const output = { ...result } as JsonObject;
  for (const field of ["tests", "changedTests", "uncoveredAffectedSymbols", "uncoveredAffectedFiles"] as const) {
    const items = result[field];
    if (Array.isArray(items)) {
      const boundedItems = sortedBounded(items, limit, (item) => item);
      output[field] = boundedItems.items;
      omitted[field] = boundedItems.omitted;
    }
  }
  if (Array.isArray(output.tests)) {
    output.tests = output.tests.map((item) => {
      if (!item || typeof item !== "object") return item;
      const test = { ...(item as JsonObject) };
      test.testSymbols = projectNestedArray(test.testSymbols, "testSymbols", limit);
      test.reasons = projectNestedArray(test.reasons, "reasons", limit);
      return test;
    });
  }
  if (result.diagnostics && typeof result.diagnostics === "object") {
    output.diagnostics = projectDiagnostics(result.diagnostics as JsonObject, limit);
  }
  return withOmissions(output, omitted) as T & JsonObject;
}

export function projectMcpResponse<T extends JsonObject>(result: T, detail: McpDetail = "compact", limit = DEFAULT_DETAIL_LIMIT): T & JsonObject {
  if (detail === "full") return result;
  const output = { ...result } as JsonObject;
  const omitted: Record<string, number> = {};
  for (const field of [
    "addedEdges", "removedEdges", "introduced", "resolved", "checks", "verificationTargets",
    "communities", "coupling", "bridges", "cycles", "items", "results",
  ]) {
    const items = result[field];
    if (!Array.isArray(items)) continue;
    const boundedItems = sortedBounded(items, limit, (item) => item);
    output[field] = boundedItems.items;
    omitted[field] = boundedItems.omitted;
  }
  if (result.diagnostics && typeof result.diagnostics === "object") {
    output.diagnostics = projectDiagnostics(result.diagnostics as JsonObject, limit);
  }
  if (result.scan && typeof result.scan === "object" && !Array.isArray(result.scan)) {
    const scan = result.scan as JsonObject;
    if (Array.isArray(scan.skippedLargeFiles)) {
      const items = scan.skippedLargeFiles.slice(0, limit);
      output.scan = withOmissions({ ...scan, skippedLargeFiles: items }, {
        skippedLargeFiles: scan.skippedLargeFiles.length - items.length,
      });
    }
  }
  return withOmissions(output, omitted) as T & JsonObject;
}

export function projectRepositoryMapResponse(
  map: RepositoryMap,
  detail: McpDetail = "compact",
  limits: { maxAreas?: number; maxFilesPerArea?: number; maxRelations?: number } = {},
): JsonObject {
  const maxAreas = Math.max(1, Math.min(100, Math.floor(limits.maxAreas ?? 20)));
  const maxFiles = Math.max(1, Math.min(100, Math.floor(limits.maxFilesPerArea ?? 10)));
  const maxRelations = Math.max(1, Math.min(100, Math.floor(limits.maxRelations ?? 30)));
  const maxDiagnosticPaths = detail === "full" ? 100 : 20;
  const maxFrameworkDiagnostics = detail === "full" ? 100 : 20;
  const fileLimit = detail === "full" ? maxFiles : Math.min(maxFiles, 5);
  const areaProjection = projectKnownCollection(map.areas, maxAreas, { kind: "preserve" });
  const selectedAreas = areaProjection.items;
  const selectedAreaIds = new Set(selectedAreas.map((area) => area.id));
  const eligibleRelations = map.relations.filter((relation) => selectedAreaIds.has(relation.sourceAreaId) && selectedAreaIds.has(relation.targetAreaId));
  const selectedRelations = projectKnownCollection(eligibleRelations, maxRelations, { kind: "preserve" }).items;
  const relationProjection = exactProjectionCount(map.relations.length, selectedRelations.length);
  const ambiguousFiles = map.diagnostics.ambiguousFiles.paths.slice(0, maxDiagnosticPaths);
  const unclassifiedFiles = map.diagnostics.unclassifiedFiles.paths.slice(0, maxDiagnosticPaths);
  const frameworkDiagnostics = map.diagnostics.frameworkDiagnostics.slice(0, maxFrameworkDiagnostics);
  const ambiguousFileProjection = exactProjectionCount(map.diagnostics.ambiguousFiles.count, ambiguousFiles.length);
  const unclassifiedFileProjection = exactProjectionCount(map.diagnostics.unclassifiedFiles.count, unclassifiedFiles.length);
  const frameworkDiagnosticProjection = exactProjectionCount(map.diagnostics.frameworkDiagnostics.length, frameworkDiagnostics.length);
  const filesTruncated = selectedAreas.some((area) => area.files.length > fileLimit);
  const pathsTruncated = ambiguousFileProjection.truncated || unclassifiedFileProjection.truncated;
  const areasTruncated = areaProjection.count.truncated;
  const relationsTruncated = relationProjection.truncated;
  const representativeEdgesTruncated = detail !== "full" && selectedRelations.some((relation) => relation.representativeEdges.length > 1);
  const frameworkDiagnosticsTruncated = frameworkDiagnosticProjection.truncated;
  const truncated = map.diagnostics.truncation.diagnosticPaths || pathsTruncated || areasTruncated || filesTruncated || relationsTruncated || representativeEdgesTruncated || frameworkDiagnosticsTruncated;
  const areas = selectedAreas.map((area) => {
    const files = projectKnownCollection(area.files, fileLimit, { kind: "preserve" });
    return {
      id: area.id,
      label: area.label,
      boundarySource: area.boundarySource,
      identityStability: area.identityStability,
      identitySemantics: area.identitySemantics,
      fileCount: area.fileCount,
      symbolCount: area.symbolCount,
      files: files.items,
      projection: { files: files.count },
      ...(detail === "full" ? { directories: area.directories } : {}),
      representativeSymbols: area.representativeSymbols,
      internalEdgeCount: area.internalEdgeCount,
      externalEdgeCount: area.externalEdgeCount,
      cohesion: area.cohesion,
      coupling: area.coupling,
      frameworkIds: area.frameworkIds,
      executionEntryBindingCount: area.executionEntryBindingCount,
    };
  });
  const relations = selectedRelations.map((relation) => {
    const representativeEdges = projectKnownCollection(relation.representativeEdges, detail === "full" ? 5 : 1, { kind: "preserve" });
    return {
      sourceAreaId: relation.sourceAreaId,
      targetAreaId: relation.targetAreaId,
      edgeCount: relation.edgeCount,
      relationCounts: relation.relationCounts,
      representativeEdges: representativeEdges.items,
      projection: { representativeEdges: representativeEdges.count },
    };
  });
  return {
    boundarySource: map.boundarySource,
    identityStability: map.identityStability,
    totalAreaCount: map.areas.length,
    totalRelationCount: map.relations.length,
    projection: { areas: areaProjection.count, relations: relationProjection, frameworkDiagnostics: frameworkDiagnosticProjection },
    areas,
    relations,
    diagnostics: {
      ...map.diagnostics,
      ambiguousFiles: { count: map.diagnostics.ambiguousFiles.count, paths: ambiguousFiles, projection: ambiguousFileProjection },
      unclassifiedFiles: { count: map.diagnostics.unclassifiedFiles.count, paths: unclassifiedFiles, projection: unclassifiedFileProjection },
      frameworkDiagnostics,
      truncation: {
        ...map.diagnostics.truncation,
        diagnosticPaths: map.diagnostics.truncation.diagnosticPaths || pathsTruncated,
        areas: areasTruncated,
        files: filesTruncated,
        relations: relationsTruncated,
        representativeEdges: representativeEdgesTruncated,
        frameworkDiagnostics: frameworkDiagnosticsTruncated,
      },
    },
    coverage: { ...map.coverage, mayBeIncomplete: map.coverage.mayBeIncomplete || truncated },
    mayBeIncomplete: map.mayBeIncomplete || truncated,
    ...(map.frameworkReliability ? { frameworkReliability: map.frameworkReliability } : {}),
  };
}

export function projectRepositoryEntryCatalogResponse(
  catalog: RepositoryEntryCatalog,
  filters: RepositoryEntryFilters = {},
  detail: McpDetail = "compact",
  limit = detail === "full" ? MAX_LIMIT : DEFAULT_LIMIT,
): JsonObject {
  const entries = projectKnownCollection(filterRepositoryEntries(catalog.entries, filters), limit, { kind: "preserve" });
  const diagnostics = projectKnownCollection(catalog.diagnostics, detail === "full" ? 100 : 20, { kind: "preserve" });
  const frameworkDiagnostics = projectKnownCollection(catalog.frameworkDiagnostics, detail === "full" ? 100 : 20, { kind: "preserve" });
  return {
    entries: entries.items,
    diagnostics: diagnostics.items,
    frameworkDiagnostics: frameworkDiagnostics.items,
    projection: { entries: entries.count, diagnostics: diagnostics.count, frameworkDiagnostics: frameworkDiagnostics.count },
    mayBeIncomplete: catalog.mayBeIncomplete || entries.count.truncated || diagnostics.count.truncated || frameworkDiagnostics.count.truncated,
    ...(catalog.frameworkReliability ? { frameworkReliability: catalog.frameworkReliability } : {}),
  };
}

function compactChunk(chunk: InspectorChunk): JsonObject {
  return {
    key: chunk.key,
    source: chunk.source,
    file: chunk.file,
    symbolName: chunk.symbolName,
    symbolType: chunk.symbolType,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    content: bounded(chunk.content),
    score: chunk.score,
    vectorScore: chunk.vectorScore,
    lexicalScore: chunk.lexicalScore,
    fusionScore: chunk.fusionScore,
    rerankScore: chunk.rerankScore,
    vectorRank: chunk.vectorRank,
    lexicalRank: chunk.lexicalRank,
    fusionRank: chunk.fusionRank,
    rerankRank: chunk.rerankRank,
    provenance: chunk.provenance,
  };
}

export function projectRetrievalInspectionResponse(inspection: RetrievalInspection, detail: McpDetail = "compact", limit = DEFAULT_DETAIL_LIMIT): JsonObject {
  if (detail === "full") return compactInspection(inspection);
  const omitted: Record<string, number> = {};
  const seen = new Set<string>();
  const stage = (name: string, items: InspectorChunk[]) => {
    const stageSeen = new Set<string>();
    const unique = items.filter((item) => {
      if (stageSeen.has(item.key)) { omitted.duplicateChunks = (omitted.duplicateChunks ?? 0) + 1; return false; }
      stageSeen.add(item.key);
      seen.add(item.key);
      return true;
    });
    const boundedItems = unique.slice(0, limit);
    omitted[name] = (omitted[name] ?? 0) + Math.max(0, unique.length - boundedItems.length);
    return boundedItems.map(compactChunk);
  };
  const contextStage = (name: string, items: InspectorChunk[]) => {
    const unique = items.filter((item) => {
      if (seen.has(item.key)) { omitted.duplicateChunks = (omitted.duplicateChunks ?? 0) + 1; return false; }
      seen.add(item.key);
      return true;
    });
    const boundedItems = sortedBounded(unique, limit, (item) => item.key);
    omitted[name] = (omitted[name] ?? 0) + boundedItems.omitted;
    return boundedItems.items.map(compactChunk);
  };
  const compactContext = (context: RetrievalInspection["retrievalOnly"]) => ({
    chunks: contextStage("contextChunks", context.chunks),
    dropped: contextStage("dropped", context.dropped),
    tokens: context.tokens,
    budget: context.budget,
    rendered: bounded(context.rendered, 20_000),
  });
  const graphDetails = inspection.graphExpansion.details.filter((detail) => {
    if (seen.has(detail.node.key)) { omitted.duplicateChunks = (omitted.duplicateChunks ?? 0) + 1; return false; }
    seen.add(detail.node.key);
    return true;
  });
  const boundedGraphDetails = sortedBounded(graphDetails, limit, (detail) => detail.node.key);
  omitted.graphDetails = boundedGraphDetails.omitted;
  return withOmissions({
    query: inspection.query,
    repoId: inspection.repoId,
    options: inspection.options,
    vectorResults: stage("vectorResults", inspection.vectorResults),
    lexicalResults: stage("lexicalResults", inspection.lexicalResults),
    fusedResults: stage("fusedResults", inspection.fusedResults),
    rerankedResults: stage("rerankedResults", inspection.rerankedResults),
    graphExpansion: {
      ...inspection.graphExpansion,
      details: boundedGraphDetails.items.map((detail) => ({ ...detail, node: compactChunk(detail.node) })),
    },
    retrievalOnly: compactContext(inspection.retrievalOnly),
    withGraph: compactContext(inspection.withGraph),
    finalContext: compactContext(inspection.finalContext),
    metrics: inspection.metrics,
    capabilities: inspection.capabilities,
  }, omitted);
}

function compactInspection(inspection: RetrievalInspection): JsonObject {
  const compactContext = (context: RetrievalInspection["retrievalOnly"]) => ({
    chunks: context.chunks.map(compactChunk),
    dropped: context.dropped.map(compactChunk),
    tokens: context.tokens,
    budget: context.budget,
    rendered: bounded(context.rendered, 20_000),
  });
  return {
    query: inspection.query,
    repoId: inspection.repoId,
    options: inspection.options,
    vectorResults: inspection.vectorResults.map(compactChunk),
    lexicalResults: inspection.lexicalResults.map(compactChunk),
    fusedResults: inspection.fusedResults.map(compactChunk),
    rerankedResults: inspection.rerankedResults.map(compactChunk),
    graphExpansion: {
      ...inspection.graphExpansion,
      details: inspection.graphExpansion.details.map((detail) => ({
        ...detail,
        node: compactChunk(detail.node),
      })),
    },
    retrievalOnly: compactContext(inspection.retrievalOnly),
    withGraph: compactContext(inspection.withGraph),
    finalContext: compactContext(inspection.finalContext),
    metrics: inspection.metrics,
    capabilities: inspection.capabilities,
  };
}

function relationResult(
  context: IndexedGraph,
  resolution: ReturnType<typeof resolveGraphEntity>,
  relations: ReturnType<typeof findCallers>,
  limit: number,
): JsonObject {
  if (resolution.status !== "resolved") {
    return {
      status: resolution.status,
      query: resolution.query,
      candidates: resolution.candidates.slice(0, MAX_CANDIDATES),
      capabilityState: context.capabilityState,
      mayBeIncomplete: context.mayBeIncomplete,
    };
  }
  const items = relations.slice(0, limit);
  return {
    status: "resolved",
    target: resolution.entity,
    results: items,
    totalReturned: items.length,
    truncated: relations.length > limit,
    limit,
    capabilityState: context.capabilityState,
    mayBeIncomplete: context.mayBeIncomplete,
    ...(context.framework?.reliability ? { reliability: context.framework.reliability } : {}),
  };
}

const locks = new Map<string, Promise<void>>();

async function withWriteLock<T>(repoPath: string, callback: () => Promise<T>): Promise<T> {
  const previous = locks.get(repoPath) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(repoPath, current);
  await previous;
  try {
    return await callback();
  } finally {
    release();
    if (locks.get(repoPath) === current) locks.delete(repoPath);
  }
}

async function optionalProviders(repoPath: string, enabled: boolean, readOnly = true): Promise<DefaultProviderSet | undefined> {
  if (!enabled) return undefined;
  if (readOnly) {
    try { await fs.access(path.join(repoPath, ".codeatlas", "atlas.db")); }
    catch { return undefined; }
  }
  return createConfiguredProviders(repoPath, { readOnly });
}

async function closeProviders(providers: DefaultProviderSet | undefined): Promise<void> {
  await closeConfiguredProviders(providers);
}

export type McpToolSurface = "compact" | "advanced";

// Keep the programmatic factory's historical full contract; the stdio entry
// point explicitly selects the compact surface unless the host opts in.
const compactToolNames = new Set(["repository_status", "search_code", "get_symbol", "compile_task_context", "impact", "inspect_change"]);
const compactInstructions = "Use repository_status before relying on indexed evidence. If the index is missing or stale, run code-atlas index or code-atlas sync in the repository. For source, directly read the files identified by search_code, get_symbol or compile_task_context. For affected tests, incomplete evidence, structural delta, architecture drift or change policy, use the corresponding code-atlas CLI command (affected-tests, explain-incomplete, graph-delta, architecture-drift, change-gate). All 41 MCP tools are available by setting CODE_ATLAS_MCP_MODE=advanced in the server environment and restarting the client connection. Do not interpret incomplete evidence as proof of absence.";

export function createMcpServer(surface: McpToolSurface = "advanced"): McpServer {
  const server = new McpServer({
    name: "code-atlas",
    version: packageJson.version,
  }, surface === "compact" ? { instructions: compactInstructions } : undefined);

  const register = (
    name: string,
    description: string,
    schema: z.ZodType,
    handler: (args: JsonObject) => Promise<unknown>,
  ): void => {
    if (surface === "compact" && !compactToolNames.has(name)) return;
    const compactDescription = name === "compile_task_context"
      ? "Assemble bounded task evidence for explicit file/symbol anchors or known changedPaths. Use search_code to find anchors, then read selected source files directly. Use inspect_change for Git revisions, not file lists."
      : name === "impact"
        ? "Analyze a structural blast radius across callers, importers, and inheritance."
        : description;
    registerJsonTool(server, name, surface === "compact" ? compactDescription : description, schema, handler, surface);
  };

  register("repository_status", "Check repository index and capability readiness when availability or freshness is unknown.", z.object({
    repoPath: repoInput,
    detail: z.enum(["compact", "full"]).describe("compact returns bounded output; full returns all available details.").optional().default("compact"),
    includeOptionalCapabilities: z.boolean().describe("Initialize only currently configured local optional capabilities before reporting status.").optional().default(false),
  }).strict(), async (args) => {
    const repoPath = resolveRepo(args.repoPath as string | undefined);
    const providers = await optionalProviders(repoPath, args.includeOptionalCapabilities === true);
    try {
      const result = await getRepositoryStatus(repoPath, providers ? {
        embeddingProvider: providers.embeddingProvider,
        vectorStore: providers.vectorStore,
        rerankerProvider: providers.rerankerProvider,
      } : {});
      return projectMcpResponse(result as unknown as JsonObject, args.detail as McpDetail | undefined);
    } finally {
      await closeProviders(providers);
    }
  });

  register("search_code", "Find matching code in the indexed repository; use get_symbol when the symbol is already known.", z.object({
    ...commonInput,
    query: queryInput,
    mode: z.enum(["lexical", "hybrid"]).describe("lexical uses FTS5; hybrid combines semantic and lexical results when the configured provider and index are compatible, and otherwise returns lexical-only results for semantic states such as not_configured or stale.").optional().default("lexical"),
    filePrefix: z.string().min(1).optional(),
  }).strict(), async (args) => {
    const repoPath = resolveRepo(args.repoPath as string | undefined);
    const limit = (args.limit as number | undefined) ?? DEFAULT_LIMIT;
    const query = args.query as string;
    if (args.mode !== "hybrid") {
      const status = await lexicalStatus(repoPath);
      const results = await searchLexical(query, limit + 1, repoPath, args.filePrefix as string | undefined);
      return {
        mode: "lexical",
        query,
        results: results.slice(0, limit),
        truncated: results.length > limit,
        limit,
        capabilityState: status.capabilities.lexical.state,
        mayBeIncomplete: status.capabilities.lexical.state === "stale",
      };
    }

    const providers = await optionalProviders(repoPath, true);
    try {
      const status = await getRepositoryStatusReadOnly(repoPath, providers ? {
        embeddingProvider: providers.embeddingProvider,
        vectorStore: providers.vectorStore,
      } : {});
      const { inspectHybridSearch } = await import("../../core/retrieval/hybrid-search.service.js");
      const stages = await inspectHybridSearch(query, limit, repoPath, {
        embeddingProvider: providers?.embeddingProvider,
        vectorStore: providers?.vectorStore,
        semanticState: status.capabilities.semantic.state,
      });
      return {
        mode: "hybrid",
        query,
        results: stages.fusedResults,
        vectorResults: stages.vectorResults,
        lexicalResults: stages.lexicalResults,
        semanticState: stages.semanticState,
        limit,
        capabilityState: status.capabilities.lexical.state,
        mayBeIncomplete: status.capabilities.lexical.state === "stale",
      };
    } finally {
      await closeProviders(providers);
    }
  });

  register("get_symbol", "Retrieve one known symbol or file from the indexed graph.", z.object({
    ...commonInput,
    query: queryInput,
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => {
    const resolution = resolveGraphEntity(context.graph, args.query as string);
    return {
      ...resolution,
      candidates: resolution.candidates.slice(0, MAX_CANDIDATES),
      candidateCount: resolution.candidates.length,
      candidatesTruncated: resolution.candidates.length > MAX_CANDIDATES,
      capabilityState: context.capabilityState,
      mayBeIncomplete: context.mayBeIncomplete,
      ...(context.framework?.reliability ? { reliability: context.framework.reliability } : {}),
    };
  }));

  register("context_read", "Safely read and deliver a selected file while recording the context delivery.", z.object({
    repoPath: repoInput,
    file: z.string().min(1),
    sessionId: z.string().min(1).describe("Lifecycle session identifier for the exact context state."),
    contextGeneration: z.string().min(1).describe("Published context generation to read from the lifecycle state."),
  }).strict(), async (args) => readContextAware(resolveRepo(args.repoPath as string | undefined), {
    sessionId: args.sessionId as string,
    contextGeneration: args.contextGeneration as string,
    subject: { kind: "file", path: args.file as string },
    projection: CONTEXT_AWARE_SOURCE_PROJECTION,
  }));

  register("compile_task_context", "Assemble bounded task evidence for explicit file/symbol anchors. Example: {task: 'Audit lazy routes', anchors: [{kind: 'file', path: 'src/app/router/routes.tsx'}]}. Use changedPaths for known changed files; inspect_change instead analyzes Git revisions, not file lists. Use search_code for matching-code lookup and context_read to deliver a selected file.", z.object({
    task: z.string().min(1),
    repoPath: repoInput,
    anchors: z.array(z.union([
      z.object({ kind: z.literal("file"), path: z.string().min(1) }).strict(),
      z.object({ kind: z.literal("symbol"), path: z.string().min(1).optional(), name: z.string().min(1) }).strict(),
    ])).describe("Known file or symbol anchors that seed task evidence, e.g. [{kind: 'file', path: 'src/app/router/routes.tsx'}]. Use this instead of paths on inspect_change.").optional(),
    changedPaths: z.array(z.string().min(1)).describe("Known changed paths to include as task evidence, e.g. ['src/app/router/routes.tsx']. inspect_change does not accept this argument.").optional(),
    budget: z.object({ maxItems: z.number().int().positive().optional(), maxEstimatedTokens: z.number().int().positive().optional() }).strict().optional(),
    detail: z.enum(["compact", "full"]).describe("compact returns bounded output; full returns all available details.").optional(),
  }).strict(), async (args) => {
    const repoPath = resolveRepo(args.repoPath as string | undefined);
    try {
      return await compileTaskContextForRepository(repoPath, {
      task: args.task as string,
      repoPath,
      anchors: args.anchors as never,
      changedPaths: args.changedPaths as string[] | undefined,
      budget: args.budget as { maxItems?: number; maxEstimatedTokens?: number } | undefined,
      detail: args.detail as "compact" | "full" | undefined,
      });
    } catch (error) {
      if (error instanceof TaskContextRepositoryCompilerError && error.code === "index_required") throw new McpToolError("index_required", error.message, { repositoryPath: repoPath, next: "Call index_repository or sync_repository first." });
      throw error;
    }
  });

  const lifecycleAnchor = z.union([
    z.object({ kind: z.literal("file"), path: z.string().min(1) }).strict(),
    z.object({ kind: z.literal("symbol"), path: z.string().min(1).optional(), name: z.string().min(1) }).strict(),
  ]);
  register("start_task_context", "Create a durable task context lifecycle and publish initial evidence for a task.", z.object({
    repoPath: repoInput,
    task: z.string().min(1),
    anchors: z.array(lifecycleAnchor).describe("Known file or symbol anchors that seed the lifecycle evidence.").optional(),
    budget: z.object({ maxItems: z.number().int().positive().optional(), maxEstimatedTokens: z.number().int().positive().optional() }).strict().optional(),
    ttlSeconds: z.number().int().positive().optional(),
    detail: z.enum(["compact", "full"]).describe("compact returns bounded output; full returns all available details.").optional(),
  }).strict(), async (args) => {
    try { return await startTaskContext({ task: args.task as string, anchors: args.anchors as never, budget: args.budget as never, ttlSeconds: args.ttlSeconds as number | undefined, detail: args.detail as "compact" | "full" | undefined }, { repositoryPath: resolveRepo(args.repoPath as string | undefined) }); }
    catch (error) { if (error instanceof TaskContextLifecycleDomainError && error.operationError.code === "compiler_validation_failed" && error.operationError.message === "Repository graph is not indexed.") throw new McpToolError("index_required", error.operationError.message, { repositoryPath: resolveRepo(args.repoPath as string | undefined), next: "Call index_repository or sync_repository first." }); throw error; }
  });
  register("refresh_task_context", "Refresh a known task context lifecycle and publish a new generation.", z.object({ repoPath: repoInput, taskContextId: z.string().min(1).describe("Task context lifecycle identifier to refresh."), budget: z.object({ maxItems: z.number().int().positive().optional(), maxEstimatedTokens: z.number().int().positive().optional() }).strict().optional(), detail: z.enum(["compact", "full"]).describe("compact returns bounded output; full returns all available details.").optional() }).strict(), async (args) => refreshTaskContext({ taskContextId: args.taskContextId as string, budget: args.budget as never, detail: args.detail as "compact" | "full" | undefined }, { repositoryPath: resolveRepo(args.repoPath as string | undefined) }));
  register("close_task_context", "Close a known task context lifecycle; repeated close requests have no further effect.", z.object({ repoPath: repoInput, taskContextId: z.string().min(1).describe("Task context lifecycle identifier to close.") }).strict(), async (args) => closeTaskContext({ taskContextId: args.taskContextId as string }, { repositoryPath: resolveRepo(args.repoPath as string | undefined) }));

  const relationTools = [
    ["find_callers", findCallers, "Find symbols that call into a known target; use impact for the wider structural blast radius."],
    ["find_callees", findCallees, "Find symbols called from a known source; use impact for the wider structural blast radius."],
    ["find_imports", findImports, "Find files a target imports from; use find_imported_by for the reverse import direction."],
    ["find_imported_by", findImportedBy, "Find files whose imports reference the target; use find_imports for the reverse direction."],
  ] as const;
  for (const [name, relation, description] of relationTools) {
    register(name, description, z.object({
      ...commonInput,
      query: queryInput,
    }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => {
      const limit = (args.limit as number | undefined) ?? DEFAULT_LIMIT;
      const resolution = resolveGraphEntity(context.graph, args.query as string);
      const relations = resolution.status === "resolved" ? relation(context.graph, resolution.entity, limit + 1) : [];
      return relationResult(context, resolution, relations, limit);
    }));
  }

  register("impact", "Analyze a structural blast radius across callers, importers, and inheritance; use a find_* tool for one single relation.", z.object({
    ...commonInput,
    query: queryInput,
    maxDepth: z.number().int().min(0).max(10).describe("Bound structural traversal depth for the blast-radius analysis.").optional(),
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => ({
    ...analyzeImpact(context.graph, args.query as string, {
      maxDepth: args.maxDepth as number | undefined,
      maxResults: (args.limit as number | undefined) ?? DEFAULT_LIMIT,
      coverage: { mayBeIncomplete: context.mayBeIncomplete },
    }),
    capabilityState: context.capabilityState,
    ...(context.framework?.reliability ? { reliability: context.framework.reliability } : {}),
  })));

  const changeSourceShape = {
    repoPath: repoInput,
    detail: z.enum(["compact", "full"]).describe("compact returns bounded output; full returns all available details.").optional().default("compact"),
    mode: z.enum(["working", "staged", "commit", "range"]).describe("working and staged inspect local snapshots; commit requires commit; range requires base and head.").optional().default("working"),
    commit: z.string().min(1).describe("Commit revision required when mode is commit.").optional(),
    base: z.string().min(1).describe("Base revision required when mode is range.").optional(),
    head: z.string().min(1).describe("Head revision required when mode is range.").optional(),
  };
  function validateChangeSource(value: { mode?: string; commit?: string; base?: string; head?: string }, context: { addIssue(issue: { code: "custom"; path: string[]; message: string }): void }): void {
    const mode = value.mode ?? "working";
    const has = (name: "commit" | "base" | "head") => value[name] !== undefined;
    if (mode === "commit" && !has("commit")) context.addIssue({ code: "custom", path: ["commit"], message: "commit is required for commit mode" });
    if (mode === "range" && (!has("base") || !has("head"))) context.addIssue({ code: "custom", path: ["base"], message: "base and head are required for range mode" });
    if (mode !== "commit" && has("commit")) context.addIssue({ code: "custom", path: ["commit"], message: "commit is only valid in commit mode" });
    if (mode !== "range" && (has("base") || has("head"))) context.addIssue({ code: "custom", path: ["base"], message: "base and head are only valid in range mode" });
  }
  const inspectChangeSchema = z.object({
    ...changeSourceShape,
    maxDepth: z.number().int().min(0).max(10).describe("Bound structural traversal depth while mapping changed-symbol impact.").optional(),
  }).strict().superRefine(validateChangeSource);
  register("inspect_change", "Inspect Git working/staged/commit/range changes and map changed symbols to their structural blast radius. No paths field: for explicit files use compile_task_context({task: 'Audit router', anchors: [{kind: 'file', path: 'src/app/router/routes.tsx'}]}); for Git changes use inspect_change({mode: 'working'}) or inspect_change({mode: 'range', base: 'main', head: 'HEAD'}).", inspectChangeSchema, async (args) => {
    const detail = args.detail as McpDetail | undefined;
    const mode = (args.mode as InspectChangeInput["mode"] | undefined) ?? "working";
    const result = mode === "commit"
      ? await inspectChange(resolveRepo(args.repoPath as string | undefined), { mode, commit: args.commit as string, maxDepth: args.maxDepth as number | undefined })
      : mode === "range"
        ? await inspectChange(resolveRepo(args.repoPath as string | undefined), { mode, base: args.base as string, head: args.head as string, maxDepth: args.maxDepth as number | undefined })
        : await inspectChange(resolveRepo(args.repoPath as string | undefined), { mode, maxDepth: args.maxDepth as number | undefined });
    return projectInspectChangeResponse(result as unknown as JsonObject, detail);
  });

  const affectedTestsSchema = inspectChangeSchema.extend({
    maxTests: z.number().int().min(1).max(1_000).optional(),
  });
  register("affected_tests", "Find tests structurally affected by Git changes and identify affected code with no indexed test evidence.", affectedTestsSchema, async (args) => {
    const detail = args.detail as McpDetail | undefined;
    const mode = (args.mode as InspectChangeInput["mode"] | undefined) ?? "working";
    const options = { maxDepth: args.maxDepth as number | undefined, maxTests: args.maxTests as number | undefined };
    const result = mode === "commit"
      ? await affectedTests(resolveRepo(args.repoPath as string | undefined), { mode, commit: args.commit as string, ...options })
      : mode === "range"
        ? await affectedTests(resolveRepo(args.repoPath as string | undefined), { mode, base: args.base as string, head: args.head as string, ...options })
        : await affectedTests(resolveRepo(args.repoPath as string | undefined), { mode, ...options });
    return projectAffectedTestsResponse(result as unknown as JsonObject, detail);
  });

  const explainIncompleteSchema = z.object({
    repoPath: repoInput,
    detail: z.enum(["compact", "full"]).describe("compact returns bounded output; full returns all available details.").optional().default("compact"),
    scope: z.enum(["repository", "change", "tests"]).describe("Explain repository-wide evidence, one change, or affected tests; change-source fields apply only to change or tests scope.").optional().default("repository"),
    mode: z.enum(["working", "staged", "commit", "range"]).describe("Choose working-tree or staged changes, one commit, or a revision range; commit requires commit, and range requires base and head.").optional(),
    commit: z.string().min(1).describe("Commit revision required for commit mode; valid only with change or tests scope.").optional(),
    base: z.string().min(1).describe("Base revision required for range mode; range mode also requires head and is valid only with change or tests scope.").optional(),
    head: z.string().min(1).describe("Head revision required for range mode; range mode also requires base and is valid only with change or tests scope.").optional(),
    maxDepth: z.number().int().min(0).max(10).describe("Bound change or test traversal when the selected scope uses a change source.").optional(),
  }).strict().superRefine((value, context) => {
    const mode = value.mode ?? "working";
    const has = (name: "commit" | "base" | "head") => value[name] !== undefined;
    if (value.scope === "repository" && (value.mode || has("commit") || has("base") || has("head") || value.maxDepth !== undefined)) {
      context.addIssue({ code: "custom", path: ["scope"], message: "change source options require change or tests scope" });
    }
    if (value.scope !== "repository" && mode === "commit" && !has("commit")) context.addIssue({ code: "custom", path: ["commit"], message: "commit is required for commit mode" });
    if (value.scope !== "repository" && mode === "range" && (!has("base") || !has("head"))) context.addIssue({ code: "custom", path: ["base"], message: "base and head are required for range mode" });
    if (value.scope !== "repository" && mode !== "commit" && has("commit")) context.addIssue({ code: "custom", path: ["commit"], message: "commit is only valid in commit mode" });
    if (value.scope !== "repository" && mode !== "range" && (has("base") || has("head"))) context.addIssue({ code: "custom", path: ["base"], message: "base and head are only valid in range mode" });
  });
  register("explain_incomplete", "Explain why CodeAtlas evidence may be incomplete and what should be verified directly.", explainIncompleteSchema, async (args) => projectMcpResponse(await explainIncomplete(resolveRepo(args.repoPath as string | undefined), {
    scope: args.scope as "repository" | "change" | "tests" | undefined,
    mode: args.mode as "working" | "staged" | "commit" | "range" | undefined,
    commit: args.commit as string | undefined,
    base: args.base as string | undefined,
    head: args.head as string | undefined,
    maxDepth: args.maxDepth as number | undefined,
  }), args.detail as McpDetail | undefined));

  const graphDeltaSchema = z.object(changeSourceShape).strict().superRefine(validateChangeSource).extend({
    maxEdges: z.number().int().min(1).max(10_000).optional(),
  });
  register("graph_delta", "Compare structural relationships before and after Git changes.", graphDeltaSchema, async (args) => {
    const mode = (args.mode as GraphDeltaInput["mode"] | undefined) ?? "working";
    const options = { maxEdges: args.maxEdges as number | undefined };
    const result = mode === "commit"
      ? await graphDelta(resolveRepo(args.repoPath as string | undefined), { mode, commit: args.commit as string, ...options })
      : mode === "range"
        ? await graphDelta(resolveRepo(args.repoPath as string | undefined), { mode, base: args.base as string, head: args.head as string, ...options })
        : await graphDelta(resolveRepo(args.repoPath as string | undefined), { mode, ...options });
    return projectMcpResponse(result as unknown as JsonObject, args.detail as McpDetail | undefined);
  });

  const architectureDriftSchema = z.object({
    ...changeSourceShape,
    maxEdges: z.number().int().min(1).max(10_000).optional(),
    configPath: z.string().min(1).optional(),
  }).strict().superRefine(validateChangeSource);
  register("architecture_drift", "Detect architectural violations and dependency cycles introduced or resolved by Git changes.", architectureDriftSchema, async (args) => {
    const mode = (args.mode as ArchitectureDriftInput["mode"] | undefined) ?? "working";
    const options = { maxEdges: args.maxEdges as number | undefined, configPath: args.configPath as string | undefined };
    const result = mode === "commit"
      ? await architectureDrift(resolveRepo(args.repoPath as string | undefined), { mode, commit: args.commit as string, ...options })
      : mode === "range"
        ? await architectureDrift(resolveRepo(args.repoPath as string | undefined), { mode, base: args.base as string, head: args.head as string, ...options })
        : await architectureDrift(resolveRepo(args.repoPath as string | undefined), { mode, ...options });
    return projectMcpResponse(result as unknown as JsonObject, args.detail as McpDetail | undefined);
  });

  const changeGateSchema = z.object({
    ...changeSourceShape,
    maxDepth: z.number().int().min(0).max(10).optional(),
    maxTests: z.number().int().min(1).max(1_000).optional(),
    maxEdges: z.number().int().min(1).max(10_000).optional(),
  }).strict().superRefine(validateChangeSource);
  register("change_gate", "Evaluate Git changes against the repository's deterministic CodeAtlas Change Gate policy.", changeGateSchema, async (args) => {
    const mode = (args.mode as ChangeGateInput["mode"] | undefined) ?? "working";
    const options = {
      maxDepth: args.maxDepth as number | undefined,
      maxTests: args.maxTests as number | undefined,
      maxEdges: args.maxEdges as number | undefined,
    };
    const result = mode === "commit"
      ? await changeGate(resolveRepo(args.repoPath as string | undefined), { mode, commit: args.commit as string, ...options })
      : mode === "range"
        ? await changeGate(resolveRepo(args.repoPath as string | undefined), { mode, base: args.base as string, head: args.head as string, ...options })
        : await changeGate(resolveRepo(args.repoPath as string | undefined), { mode, ...options });
    return projectMcpResponse(result as unknown as JsonObject, args.detail as McpDetail | undefined);
  });

  register("trace", "Follow a graph path between two known endpoints; use impact to inspect a broader blast radius.", z.object({
    ...commonInput,
    from: queryInput,
    to: queryInput,
    maxDepth: z.number().int().min(0).max(32).describe("Bound graph path traversal depth.").optional(),
    mode: z.enum(["directed", "explanatory"]).describe("directed follows edge direction; explanatory may traverse inverse edges to explain a relation.").optional(),
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => ({
    ...traceGraph(context.graph, args.from as string, args.to as string, {
      maxDepth: args.maxDepth as number | undefined,
      mode: args.mode as "directed" | "explanatory" | undefined,
      coverage: { mayBeIncomplete: context.mayBeIncomplete },
    }),
    capabilityState: context.capabilityState,
    ...(context.framework?.reliability ? { reliability: context.framework.reliability } : {}),
  })));

  const executionFlowRoute = z.object({
    kind: z.literal("route"),
    framework: z.enum(["nestjs", "spring", "next"]),
    path: z.string().min(1),
    method: z.string().min(1).nullable().optional(),
    scope: z.string().min(1).optional(),
    router: z.string().min(1).optional(),
    owner: z.string().min(1).nullable().optional(),
    conditions: z.array(z.string()).optional(),
  }).strict();
  const executionFlowMessage = z.object({ kind: z.literal("message_consumer"), id: z.string().min(1) }).strict();
  const executionFlowScheduled = z.object({ kind: z.literal("scheduled"), id: z.string().min(1) }).strict();
  const executionFlowGraphql = z.object({ kind: z.literal("graphql"), id: z.string().min(1) }).strict();
  register("execution_flow", "Discover bounded downstream calls from a symbol or framework route, or an exact GraphQL root operation or nested field mapping; unlike trace, this does not require a target endpoint. Exact scheduled and message consumer IDs select declared callable mappings with unverified runtime registration.", z.object({
    ...commonInput,
    entry: z.union([queryInput, executionFlowRoute, executionFlowGraphql, executionFlowScheduled, executionFlowMessage]).describe("A symbol query, exact framework route selector, GraphQL entity ID, scheduled entity ID, or message consumer entity ID. list_entries returns roots only; nested graphql_field IDs are available in framework intelligence."),
    maxDepth: z.number().int().min(0).max(32).describe("Bound call traversal depth.").optional(),
    maxNodes: z.number().int().min(1).max(MAX_LIMIT).describe("Bound flow nodes, including a framework entry when present; limit is accepted as an alias.").optional(),
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => {
    const rawEntry = args.entry as string | { kind: "route"; framework: "nestjs" | "spring" | "next"; path: string; method?: string | null; scope?: string; router?: string; owner?: string | null; conditions?: string[] } | { kind: "graphql" | "scheduled" | "message_consumer"; id: string };
    const entry = typeof rawEntry === "string" ? { kind: "symbol" as const, query: rawEntry } : rawEntry;
    const detail = args.detail as McpDetail | undefined;
    const result = discoverExecutionFlow(context.graph, context.framework, entry, {
      maxDepth: args.maxDepth as number | undefined,
      maxNodes: (args.maxNodes as number | undefined) ?? (args.limit as number | undefined) ?? (detail === "full" ? MAX_LIMIT : DEFAULT_DETAIL_LIMIT),
      coverage: { mayBeIncomplete: context.mayBeIncomplete },
    });
    // The core traversal already applies deterministic depth/node bounds. Keep its
    // graph order in compact output; generic MCP array projection sorts alphabetically.
    return { ...result, evidenceState: context.evidenceState };
  }));

  register("inspect_retrieval", "Diagnose retrieval stages and ranking; use search_code for default matching-code retrieval.", z.object({
    ...commonInput,
    query: queryInput,
    includeSemantic: z.boolean().describe("Request semantic-stage diagnostics; the embedding provider loads from repository configuration when available. With no embedding provider configured, semantic retrieval is not_configured.").optional().default(false),
    includeReranker: z.boolean().describe("Request reranker-stage diagnostics; this MCP server has no reranker provider wired, so reranking is unavailable.").optional().default(false),
    graphEnabled: z.boolean().describe("Enable or disable graph expansion during retrieval inspection.").optional(),
    tokenBudget: z.number().int().min(100).max(20_000).describe("Cap the estimated context tokens returned by inspection.").optional(),
  }).strict(), async (args) => {
    const repoPath = resolveRepo(args.repoPath as string | undefined);
    const providers = await optionalProviders(repoPath, args.includeSemantic === true || args.includeReranker === true);
    try {
      const inspection = await inspectRetrieval(args.query as string, {
        repoPath,
        topK: (args.limit as number | undefined) ?? DEFAULT_LIMIT,
        graphEnabled: args.graphEnabled as boolean | undefined,
        tokenBudget: args.tokenBudget as number | undefined,
        // Preserve the versionless legacy MCP payload. Explicit response modes
        // opt into the corrected whole-context budget used by core retrieval.
        contextBudgetPolicy: args.response ? "whole-context" : "legacy-inspection",
        providers: providers ? {
          embeddingProvider: args.includeSemantic === true ? providers.embeddingProvider : undefined,
          vectorStore: args.includeSemantic === true ? providers.vectorStore : undefined,
          rerankerProvider: args.includeReranker === true ? providers.rerankerProvider : undefined,
        } : undefined,
      });
      return projectRetrievalInspectionResponse(inspection, args.detail as McpDetail | undefined, (args.limit as number | undefined) ?? DEFAULT_LIMIT);
    } finally {
      await closeProviders(providers);
    }
  });

  register("workspace_map", "Read repository membership, pinned generations and health from explicitly selected local indexes. No source scan, automatic discovery or cross-repository semantic links; source freshness is unknown. Per-repository snapshots are consistent; the workspace is not atomic across repositories.", z.object({
    repositories: z.array(z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength)).min(1).max(WORKSPACE_BOUNDS.maxRepositories).describe("Explicit repository roots; relative paths use the server working directory.").optional(),
    workspacePath: z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength).describe("Explicit workspace config v1; members resolve relative to the config directory.").optional(),
    limit: z.number().int().min(1).max(WORKSPACE_BOUNDS.maxDetailLimit).describe("One global returned detail budget; defaults to 100.").optional(),
    detail: z.enum(["compact", "full"]).describe("compact keeps member health; full adds bounded namespaced evidence details.").optional(),
  }).strict().refine(args => (args.repositories !== undefined) !== (args.workspacePath !== undefined), { message: "Choose exactly one of repositories or workspacePath." }), async args => {
    try { return await queryWorkspaceMap(args as WorkspaceMapInput); }
    catch (error) { if (error instanceof WorkspaceMapError) throw new McpToolError(error.code, error.message); throw error; }
  });

  register("workspace_message_links", "Read statically compatible declared producer/consumer mappings across explicit workspace repositories. Cross-repository only; freshness, delivery, broker/cluster, transport and deployment connectivity are unverified. Compare target generation with a later execution_flow response.", z.object({
    repositories: z.array(z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength)).min(1).max(WORKSPACE_BOUNDS.maxRepositories).optional(),
    workspacePath: z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength).optional(),
    sourceRepositoryId: z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength).optional(),
    targetRepositoryId: z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength).optional(),
    producerSymbol: queryInput.optional(), consumerId: queryInput.optional(),
    protocolKind: z.enum(["unspecified", "kafka"]).optional(),
    destination: z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength).optional(),
    limit: z.number().int().min(1).max(WORKSPACE_BOUNDS.maxDetailLimit).optional(),
    detail: z.enum(["compact", "full"]).optional(),
  }).strict(), async args => {
    try { return await queryWorkspaceMessageLinks(args as WorkspaceMessageLinksInput); }
    catch (error) {
      if (error instanceof WorkspaceMapError || error instanceof MessageLinksError) throw new McpToolError(error.code, error.message);
      throw error;
    }
  });

  register("workspace_package_links", "Read exact declared npm package dependency candidates across explicit workspace repositories. Certified indexed root manifests only; no installation, semver satisfaction or runtime resolution proof.", z.object({
    repositories: z.array(z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength)).min(1).max(WORKSPACE_BOUNDS.maxRepositories).optional(),
    workspacePath: z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength).optional(),
    sourceRepositoryId: z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength).optional(),
    targetRepositoryId: z.string().min(1).max(WORKSPACE_BOUNDS.maxPathLength).optional(),
    packageName: z.string().min(1).max(214).optional(), dependencyKind: z.enum(DEPENDENCY_KINDS).optional(),
    limit: z.number().int().min(1).max(WORKSPACE_BOUNDS.maxDetailLimit).optional(), detail: z.enum(["compact", "full"]).optional(),
  }).strict(), async args => {
    try { return await queryWorkspacePackageLinks(args as WorkspacePackageLinksInput); }
    catch (error) { if (error instanceof WorkspaceMapError) throw new McpToolError(error.code, error.message); throw error; }
  });

  register("repository_map", "Summarize configured architecture areas or inferred graph communities, directed dependencies, framework entry facets, and incomplete evidence.", z.object({
    ...commonInput,
    maxAreas: z.number().int().min(1).max(100).describe("Maximum areas to return; limit is an alias.").optional(),
    maxFilesPerArea: z.number().int().min(1).max(100).describe("Maximum file paths shown for each area.").optional(),
    maxRelations: z.number().int().min(1).max(100).describe("Maximum directed area relations to return.").optional(),
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => {
    const architecturePolicy = await loadArchitecturePolicy(context.repoPath);
    const map = buildRepositoryMap(context.graph, architecturePolicy, context.framework, { graphMayBeIncomplete: context.mayBeIncomplete });
    const projected = projectRepositoryMapResponse(map, args.detail as McpDetail | undefined, {
      maxAreas: (args.maxAreas as number | undefined) ?? Math.min((args.limit as number | undefined) ?? DEFAULT_LIMIT, 100),
      maxFilesPerArea: args.maxFilesPerArea as number | undefined,
      maxRelations: args.maxRelations as number | undefined,
    });
    return { ...projected, evidenceState: context.evidenceState };
  }));

  register("list_entries", "List framework entries. NestJS and Spring HTTP routes have callable bindings; Next web routes are file boundaries; GraphQL query/mutation/subscription roots are declared resolver mappings with unverified schema exposure. Nested fields are not external entries. Scheduled jobs are declared mappings; scheduler registration and runtime execution are unverified. Message consumers are statically declared inbound mappings; broker destinations, listener registration, group membership and delivery are unverified.", z.object({
    ...commonInput,
    triggerKind: z.enum(["cron", "interval", "timeout", "fixed_rate", "fixed_delay"]).describe("Exact scheduled trigger kind.").optional(),
    protocolKind: z.enum(["unspecified", "kafka", "rabbit"]).describe("Exact declared consumer protocol; Nest transport is unspecified.").optional(),
    consumerKind: z.enum(["request_response", "event"]).describe("Exact inbound consumer semantics.").optional(),
    destinationKind: z.enum(["pattern", "topic", "queue"]).describe("Exact destination kind.").optional(),
    destination: z.string().min(1).describe("Exact declared pattern/topic/queue.").optional(),
    declaredName: z.string().describe("Exact declared schedule name.").optional(),
    kind: z.enum(["http", "web_route", "graphql", "scheduled", "message_consumer"]).describe("Exact entry kind.").optional(),
    framework: z.enum(["nestjs", "spring", "next"]).describe("Exact framework.").optional(),
    path: z.string().min(1).describe("Exact route path.").optional(),
    method: z.string().min(1).describe("Exact HTTP method, normalized to uppercase; Next file boundaries have no method.").optional(),
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => {
    const catalog = buildRepositoryEntryCatalog(context.framework);
    const projected = projectRepositoryEntryCatalogResponse(catalog, {
      protocolKind: args.protocolKind as RepositoryEntryFilters["protocolKind"],
      consumerKind: args.consumerKind as RepositoryEntryFilters["consumerKind"],
      destinationKind: args.destinationKind as RepositoryEntryFilters["destinationKind"],
      destination: args.destination as string | undefined,
      triggerKind: args.triggerKind as RepositoryEntryFilters["triggerKind"],
      declaredName: args.declaredName as string | undefined,
      kind: args.kind as RepositoryEntryFilters["kind"],
      framework: args.framework as RepositoryEntryFilters["framework"],
      path: args.path as string | undefined,
      method: args.method as string | undefined,
    }, args.detail as McpDetail | undefined, args.limit as number | undefined);
    return { ...projected, evidenceState: context.evidenceState };
  }));

  register("message_links", "Inspect outbound messaging calls and declared consumers using static compatibility only; runtime dispatch, transport, broker and delivery are unverified. Producer calls are generation-scoped evidence, not execution entries. Use returned consumer IDs independently with execution_flow.", z.object({
    ...commonInput,
    producerSymbol: queryInput.describe("Exact callable identity/name; mutually exclusive with consumerId.").optional(),
    consumerId: queryInput.describe("Existing message_consumer entity ID; selects compatible incoming producer calls.").optional(),
    protocolKind: z.enum(["unspecified", "kafka"]).describe("Exact proven producer protocol; Nest transport remains unknown.").optional(),
    destination: z.string().describe("Exact literal pattern/topic metadata filter; does not prove producer behavior.").optional(),
  }).strict().refine(args => args.producerSymbol === undefined || args.consumerId === undefined, {
    message: "producerSymbol and consumerId are mutually exclusive.",
  }), async (args) => {
    try {
      return await queryMessageLinks(resolveRepo(args.repoPath as string | undefined), args as MessageLinksInput);
    } catch (error) {
      if (error instanceof MessageLinksError) throw new McpToolError(error.code, error.message);
      if (error instanceof Error && error.message === "Repository graph is not indexed.") throw new McpToolError("index_required", error.message);
      throw error;
    }
  });

  register("list_communities", "Discover graph communities and coupling metadata; use get_community to expand one known community.", z.object({
    ...commonInput,
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => {
    const result = detectCommunities(context.graph, {
      maxResults: (args.limit as number | undefined) ?? DEFAULT_LIMIT,
      includeSingletons: true,
      coverage: { mayBeIncomplete: context.mayBeIncomplete },
    });
    return {
      communities: result.communities,
      coupling: result.coupling.slice(0, (args.limit as number | undefined) ?? DEFAULT_LIMIT),
      couplingTruncated: result.coupling.length > ((args.limit as number | undefined) ?? DEFAULT_LIMIT),
      totalCommunities: result.totalCommunities,
      largestCommunitySize: result.largestCommunitySize,
      crossCommunityEdgeCount: result.crossCommunityEdgeCount,
      truncated: result.truncated,
      mayBeIncomplete: result.mayBeIncomplete,
    };
  }));

  register("get_community", "Expand one known graph community by stable identifier; use list_communities to discover identifiers.", z.object({
    repoPath: repoInput,
    id: queryInput,
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => {
    const result = detectCommunities(context.graph, { maxResults: MAX_COMMUNITIES, includeSingletons: true, coverage: { mayBeIncomplete: context.mayBeIncomplete } });
    const community = getCommunityById(result, args.id as string);
    if (!community) throw new McpToolError("not_found", `Community not found: ${args.id}`);
    return { community, mayBeIncomplete: result.mayBeIncomplete };
  }));

  register("important_symbols", "Rank structurally important symbols; use get_symbol to retrieve one known symbol.", z.object({
    ...commonInput,
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => calculateImportance(context.graph, {
    limit: (args.limit as number | undefined) ?? DEFAULT_LIMIT,
    coverage: { mayBeIncomplete: context.mayBeIncomplete },
  })));

  register("architectural_bridges", "Find sparse links between graph communities; use list_communities to discover the groups.", z.object({
    ...commonInput,
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => {
    const communities = detectCommunities(context.graph, { maxResults: MAX_COMMUNITIES, includeSingletons: true, coverage: { mayBeIncomplete: context.mayBeIncomplete } });
    return detectArchitecturalBridges(context.graph, communities, {
      limit: (args.limit as number | undefined) ?? DEFAULT_LIMIT,
      coverage: { mayBeIncomplete: context.mayBeIncomplete },
    });
  }));

  register("find_cycles", "Report bounded structural call, import, and inheritance cycles.", z.object({
    ...commonInput,
  }).strict(), async (args) => withGraph(resolveRepo(args.repoPath as string | undefined), async (context) => detectStructuralCycles(context.graph, {
    maxResults: (args.limit as number | undefined) ?? DEFAULT_LIMIT,
    coverage: { mayBeIncomplete: context.mayBeIncomplete },
  })));

  for (const [name, operation] of [["index_repository", indexRepository], ["sync_repository", syncRepository]] as const) {
    register(name, `${name === "index_repository" ? "Build" : "Synchronize"} the local generated index state; this does not modify source files or Git data.`, z.object({
      repoPath: repoInput,
      skipGit: z.boolean().describe("Skip read-only Git candidate discovery during indexing.").optional().default(false),
      includeSemantic: z.boolean().describe("Request semantic indexing; when omitted, semantic runs if an enabled provider is configured. With no embedding provider wired, semantic is not-configured only when no active semantic capability exists; an active semantic capability must fail closed while graph and lexical publication continue.").optional(),
    }).strict(), async (args) => {
      const repoPath = resolveRepo(args.repoPath as string | undefined);
      return withWriteLock(repoPath, async () => {
        const providers = await optionalProviders(repoPath, true, false);
        const includeSemantic = args.includeSemantic === true || (args.includeSemantic === undefined && providers?.embeddingProvider !== undefined);
        try {
          const outcome = await operation(repoPath, {
            skipGit: args.skipGit === true,
            includeSemantic,
            semanticProviders: includeSemantic && providers?.embeddingProvider ? {
              embeddingProvider: providers.embeddingProvider,
              vectorStore: providers.vectorStore,
            } : undefined,
          });
          if (outcome.kind === "failed") {
            throw new McpToolError("index_failed", outcome.failure.message, {
              activeGenerationId: outcome.activeGenerationId,
              failure: outcome.failure,
            });
          }
          return outcome;
        } finally {
          await closeProviders(providers);
        }
      });
    });
  }

  const semanticProviderInput = z.discriminatedUnion("type", [
    z.object({ type: z.literal("builtin-local"), model: z.string().min(1).optional(), revision: z.string().min(1).optional(), dimensions: z.number().int().positive().optional() }).strict(),
    z.object({ type: z.literal("openai-compatible"), baseUrl: z.string().min(1), model: z.string().min(1), apiKeyEnv: z.string().min(1).optional(), dimensions: z.number().int().positive().optional() }).strict(),
  ]);
  register("semantic_setup", "Configure and probe a semantic provider without indexing. API keys are read from the named process environment variable.", z.object({ repoPath: repoInput, provider: semanticProviderInput }).strict(), async (args) =>
    setupSemanticProvider(resolveRepo(args.repoPath as string | undefined), args.provider));
  register("semantic_status", "Inspect semantic provider and index readiness without network requests or runtime loading.", z.object({ repoPath: repoInput }).strict(), async (args) =>
    getSemanticStatus(resolveRepo(args.repoPath as string | undefined)));
  register("semantic_test", "Actively probe the configured semantic provider without changing config or index state.", z.object({ repoPath: repoInput }).strict(), async (args) =>
    testSemanticProvider(resolveRepo(args.repoPath as string | undefined)));
  register("semantic_upgrade", "Provision and probe the latest built-in local model revision, or report that an OpenAI-compatible provider is externally managed.", z.object({ repoPath: repoInput }).strict(), async (args) =>
    upgradeSemanticProvider(resolveRepo(args.repoPath as string | undefined)));
  register("semantic_disable", "Disable semantic retrieval while retaining provider configuration and vectors.", z.object({ repoPath: repoInput }).strict(), async (args) =>
    disableSemanticProvider(resolveRepo(args.repoPath as string | undefined)));
  register("semantic_clean", "Remove only semantic vectors and metadata for this repository.", z.object({ repoPath: repoInput }).strict(), async (args) =>
    cleanSemanticIndex(resolveRepo(args.repoPath as string | undefined)));

  return server;
}

export async function runMcpServer(): Promise<void> {
  const surface = process.env.CODE_ATLAS_MCP_MODE ?? "compact";
  if (surface !== "compact" && surface !== "advanced") {
    throw new Error("CODE_ATLAS_MCP_MODE must be compact or advanced.");
  }
  if (isInteractiveMcpSession()) {
    process.stderr.write(`${MCP_INTERACTIVE_NOTICE}\n`);
    await waitForInteractiveStop();
    return;
  }

  const server = createMcpServer(surface);
  const transport = new StdioServerTransport();
  transport.onerror = (error) => {
    process.stderr.write(`CodeAtlas MCP transport error: ${error.message}\n`);
  };
  await server.connect(transport);
}

export function isInteractiveMcpSession(
  stdin: { isTTY?: boolean } = process.stdin,
  stdout: { isTTY?: boolean } = process.stdout,
): boolean {
  return stdin.isTTY === true && stdout.isTTY === true;
}

export const MCP_INTERACTIVE_NOTICE = [
  "CodeAtlas MCP Server",
  "✓ Ready",
  "",
  "Transport   stdio",
  "",
  "This command is intended to be launched by an MCP client",
  "such as Codex, OpenCode, or Claude Code.",
  "",
  "For manual testing use an MCP inspector.",
  "Press Ctrl+C to stop.",
].join("\n");

async function waitForInteractiveStop(): Promise<void> {
  await new Promise<void>((resolve) => {
    const keepAlive = setInterval(() => undefined, 60_000);
    const onSigint = () => {
      clearInterval(keepAlive);
      process.exitCode = 130;
      resolve();
    };
    process.once("SIGINT", onSigint);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runMcpServer().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
