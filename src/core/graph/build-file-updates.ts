import fs from "node:fs/promises";
import path from "node:path";

import { parseCodeSymbols } from "./parsers/code-parser.js";
import { extractCalls, hasParserErrors } from "./calls.js";
import { resolveCallResults } from "./call-resolution.js";
import { factsCalls, factsImportBindings, getQualifiedSymbolName } from "./build-graph.js";
import { extractImportBindings } from "./import-bindings.js";
import {
  extractImports,
  isRelativeImport,
  resolveImportCandidates,
} from "./imports.js";
import { createGraphNodeId } from "./node-id.js";
import type {
  CodeGraph,
  GraphEdge,
  GraphNode,
  GraphNodeType,
} from "./types.js";
import { resolveMemberCallResults } from "./member-resolution.js";
import { extractExtendsFactEvidence, resolveExtendsResults } from "./extends.js";
import { emptyResolutionCoverage, mergeResolutionCoverage, type GraphResolutionFile } from "./resolution.types.js";
import type { ProgressReporter } from "../progress/progress.types.js";
import { codeChunksFromFacts, type IndexedSourceUnit } from "../indexing/indexing.types.js";
import { symbolIdentity, symbolIdentityKey, type SymbolIdentity } from "./resolver/identities.js";

export type CandidateSymbolBinding = {
  identity: SymbolIdentity;
  graphNodeId: string;
};

export function buildCandidateSymbolBindings(
  repoId: string,
  units: readonly IndexedSourceUnit[],
  graph: CodeGraph,
): CandidateSymbolBinding[] {
  const nodeKey = (file: string, kind: string, qualifiedName?: string) => JSON.stringify([file, kind, qualifiedName]);
  const nodesByIdentity = new Map<string, GraphNode[]>();
  for (const node of graph.nodes) {
    const key = nodeKey(node.file, node.type, node.qualifiedName);
    const nodes = nodesByIdentity.get(key) ?? [];
    nodes.push(node);
    nodesByIdentity.set(key, nodes);
  }
  const bindings = units.flatMap((unit) => unit.facts.symbols.flatMap((fact) => {
    const identity = symbolIdentity({
      repositoryId: repoId,
      relativePath: unit.relativePath,
      language: unit.facts.language,
      kind: fact.kind,
      qualifiedName: fact.declaredQualifiedName ?? fact.name,
      discriminator: fact.localId,
    });
    const nodes = nodesByIdentity.get(nodeKey(unit.relativePath, fact.kind, identity.qualifiedName));
    return nodes?.length === 1 ? [{ identity, graphNodeId: nodes[0].id }] : [];
  })).sort((left, right) => symbolIdentityKey(left.identity).localeCompare(symbolIdentityKey(right.identity)));
  const identitiesByNode = new Map<string, Set<string>>();
  for (const binding of bindings) {
    const identities = identitiesByNode.get(binding.graphNodeId) ?? new Set<string>();
    identities.add(symbolIdentityKey(binding.identity));
    identitiesByNode.set(binding.graphNodeId, identities);
  }
  return bindings.filter((binding) => identitiesByNode.get(binding.graphNodeId)?.size === 1);
}

export function rebindCandidateEdges(
  previousGraph: CodeGraph,
  candidateSymbols: readonly CandidateSymbolBinding[],
  resolutionVersion: string,
): GraphEdge[] {
  const byIdentity = new Map<string, string>();
  const ambiguousIdentities = new Set<string>();
  for (const { identity, graphNodeId } of candidateSymbols) {
    const key = symbolIdentityKey(identity);
    const existing = byIdentity.get(key);
    if (existing !== undefined && existing !== graphNodeId) ambiguousIdentities.add(key);
    else if (existing === undefined) byIdentity.set(key, graphNodeId);
  }
  return previousGraph.edges.flatMap((edge) => {
    if (edge.type !== "calls" && edge.type !== "references" && edge.type !== "extends" && edge.type !== "implements") return [];
    const resolution = edge.resolution;
    if (!resolution || resolution.resolutionVersion !== resolutionVersion) return [];
    if (ambiguousIdentities.has(resolution.sourceLogicalIdentity) || ambiguousIdentities.has(resolution.targetLogicalIdentity)) return [];
    const from = byIdentity.get(resolution.sourceLogicalIdentity);
    const to = byIdentity.get(resolution.targetLogicalIdentity);
    return from && to ? [{ ...edge, from, to }] : [];
  });
}

export type BuiltFileGraph = {
  file: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  resolution: GraphResolutionFile;
};

function toGraphNodeType(symbolType: string): GraphNodeType | undefined {
  switch (symbolType) {
    case "function":
    case "class":
    case "method":
    case "variable":
    case "interface":
    case "type":
    case "enum":
      return symbolType;

    default:
      return undefined;
  }
}

export async function buildFileGraphs(
  repoPath: string,
  repoId: string,
  files: string[],
  allRepoFiles: Set<string>,
  baseGraph: CodeGraph,
  reporter?: ProgressReporter,
): Promise<BuiltFileGraph[]> {
  return buildFileGraphsInternal(repoPath, repoId, files, allRepoFiles, baseGraph, reporter);
}

async function buildFileGraphsInternal(
  repoPath: string,
  repoId: string,
  files: string[],
  allRepoFiles: Set<string>,
  baseGraph: CodeGraph,
  reporter?: ProgressReporter,
  unitsByFile?: Map<string, IndexedSourceUnit>,
): Promise<BuiltFileGraph[]> {
  const results: BuiltFileGraph[] = [];

  // Persist repository-relative graph keys using POSIX separators on all platforms.
  const toGraphPath = (file: string): string =>
    file ? path.posix.normalize(file.replaceAll("\\", "/")) : file;
  const filePaths = files.map(toGraphPath);
  const repositoryFiles = new Set([...allRepoFiles].map(toGraphPath));
  const factsByFile = unitsByFile
    ? new Map([...unitsByFile].map(([file, unit]) => [toGraphPath(file), unit] as const))
    : undefined;

  //
  // Build all local nodes first so call resolution
  // can see symbols created by other impacted files.
  //

  const localGraphs = new Map<
    string,
    {
      source: string;
      facts?: IndexedSourceUnit;
      nodes: GraphNode[];
      edges: GraphEdge[];
      resolution?: GraphResolutionFile;
    }
  >();

  for (let index = 0; index < filePaths.length; index += 1) {
    const relativePath = filePaths[index];

    if (!relativePath) {
      continue;
    }

    const absolutePath = path.join(repoPath, relativePath);

    const indexedUnit = factsByFile?.get(relativePath);
    const source = indexedUnit?.source ?? await fs.readFile(absolutePath, "utf8");

    const fileNodeId = createGraphNodeId(
      repoId,
      relativePath,
      "file",
      relativePath,
    );

    const fileNode: GraphNode = {
      id: fileNodeId,
      type: "file",
      name: relativePath,
      qualifiedName: relativePath,
      file: relativePath,
    };

    const nodes: GraphNode[] = [fileNode];

    const edges: GraphEdge[] = [];

    const chunks = indexedUnit ? codeChunksFromFacts(indexedUnit) : parseCodeSymbols(source, relativePath);

    for (const chunk of chunks) {
      const nodeType = toGraphNodeType(chunk.symbolType);

      if (!nodeType) {
        continue;
      }

      const qualifiedName = getQualifiedSymbolName(chunk, chunks);

      const symbolNodeId = createGraphNodeId(
        repoId,
        relativePath,
        nodeType,
        qualifiedName,
      );

      nodes.push({
        id: symbolNodeId,
        type: nodeType,
        name: chunk.symbolName,
        qualifiedName,
        file: relativePath,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
      });

      edges.push({
        from: fileNodeId,
        to: symbolNodeId,
        type: "contains",
      });
    }

    localGraphs.set(relativePath, {
      source,
      facts: indexedUnit,
      nodes,
      edges,
    });

    reporter?.setProgress(index + 1, filePaths.length);
  }

  //
  // Create a working graph:
  //
  // persisted unchanged graph
  // +
  // fresh nodes for impacted files.
  //

  const impactedSet = new Set(filePaths);

  const workingGraph: CodeGraph = {
    nodes: baseGraph.nodes.filter((node) => !impactedSet.has(node.file)),
    edges: [],
  };

  workingGraph.nodes.push(
    ...Array.from(localGraphs.values()).flatMap((entry) => entry.nodes),
  );

  //
  // Build imports + calls for each impacted file.
  //

  for (const relativePath of filePaths) {
    const local = localGraphs.get(relativePath);

    if (!local) {
      continue;
    }

    const fileNode = local.nodes.find((node) => node.type === "file");

    if (!fileNode) {
      continue;
    }

    //
    // Imports.
    //

    const imports = local.facts
      ? local.facts.facts.imports.map((entry) => ({ source: entry.moduleSpecifier }))
      : extractImports(local.source);
    const seenImportSources = new Set<string>();

    for (const importReference of imports) {
      if (seenImportSources.has(importReference.source)) continue;
      seenImportSources.add(importReference.source);
      if (!isRelativeImport(importReference.source)) {
        continue;
      }

      const candidates = resolveImportCandidates(
        relativePath,
        importReference.source,
      );

      const targetFile = candidates.find((candidate) =>
        repositoryFiles.has(candidate),
      );

      if (!targetFile) {
        continue;
      }

      const targetNode = workingGraph.nodes.find(
        (node) => node.type === "file" && node.file === targetFile,
      );

      if (!targetNode) {
        continue;
      }

      local.edges.push({
        from: fileNode.id,
        to: targetNode.id,
        type: "imports",
      });
    }

    //
    // Calls.
    //

    const bindings = local.facts
      ? factsImportBindings(local.facts, repositoryFiles)
      : extractImportBindings(local.source, relativePath, repositoryFiles);

    const calls = local.facts
      ? factsCalls(local.facts, codeChunksFromFacts(local.facts))
      : extractCalls(local.source, relativePath);

    const temporaryGraph: CodeGraph = {
      nodes: workingGraph.nodes,
      edges: local.edges,
    };

    const callResults = resolveCallResults(
      temporaryGraph,
      relativePath,
      calls,
      bindings,
    );

    const memberResults = calls.some((call) => call.calleeName.includes("."))
      ? resolveMemberCallResults(temporaryGraph, relativePath, local.source, calls, bindings, true)
      : { edges: [], results: [], coverage: emptyResolutionCoverage() };

    const extendsResults = /\bextends\b/.test(local.source)
      ? resolveExtendsResults(workingGraph, relativePath, local.source, bindings, extractExtendsFactEvidence(local.source))
      : { edges: [], results: [], coverage: emptyResolutionCoverage() };
    local.edges.push(...callResults.edges, ...memberResults.edges, ...extendsResults.edges);
    const coverage = mergeResolutionCoverage(
      mergeResolutionCoverage(callResults.coverage, memberResults.coverage),
      extendsResults.coverage,
    );
    coverage.parserErrors = local.facts
      ? local.facts.facts.parseStatus === "deterministic_partial" ? 1 : 0
      : hasParserErrors(local.source, relativePath) ? 1 : 0;
    coverage.mayBeIncomplete = coverage.parserErrors > 0 || coverage.unsupportedDynamic > 0 || coverage.unresolvedCalls > 0 || coverage.ambiguousCalls > 0 || coverage.unresolvedExtends > 0 || coverage.ambiguousExtends > 0;
    local.resolution = {
      coverage,
      diagnostics: [...callResults.results, ...memberResults.results, ...extendsResults.results]
        .filter((result): result is Exclude<typeof result, { kind: "resolved" }> => result.kind !== "resolved"),
    };

    results.push({
      file: relativePath,
      nodes: local.nodes,
      edges: local.edges,
      resolution: local.resolution ?? { coverage: mergeResolutionCoverage(mergeResolutionCoverage(callResults.coverage, memberResults.coverage), extendsResults.coverage), diagnostics: [] },
    });
  }

  return results;
}

export async function buildFileGraphsFromFacts(
  repoPath: string,
  repoId: string,
  units: IndexedSourceUnit[],
  allRepoFiles: Set<string>,
  baseGraph: CodeGraph,
  reporter?: ProgressReporter,
): Promise<BuiltFileGraph[]> {
  return buildFileGraphsInternal(
    repoPath,
    repoId,
    units.map((unit) => unit.relativePath),
    allRepoFiles,
    baseGraph,
    reporter,
    new Map(units.map((unit) => [unit.relativePath, unit])),
  );
}
