import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { extractParsedFacts } from "../../src/core/facts/facts-extractor.js";
import { getRepositoryIdentity } from "../../src/core/repository/repository-identity.js";
import { AtlasStore } from "../../src/storage/atlas/atlas.store.js";
import type { ParsedFactsBlob } from "../../src/core/facts/facts.types.js";
import { inspectTriageEvidence } from "./evidence-attribution.js";
import { findDeclaredArrow } from "./arrow-binding-evidence.js";
import { normalizeEcmascriptFacts } from "../../src/core/graph/resolver/adapters/ecmascript.js";
import { RESOLUTION_VERSION } from "../../src/config/constants.js";

type TriageCase = {
  id: string;
  file: string;
  line: number;
  sourceNeedle: string;
  calleeName: string;
  callerName: string;
  callerArrowLine?: number;
  targetArrowBinding?: boolean;
  targetLine?: number;
  category: "internal_candidate" | "external_builtin" | "dynamic_callback";
  targetFile?: string;
  targetName?: string;
  explanation: string;
};

/**
 * Source-reviewed candidates only, NOT independent ground truth.
 * Anchors are from p-queue@7f272ab5f; tests guard against drift.
 */
export const pQueueTriageCases: readonly TriageCase[] = [
  { id: "pqueue-imported-lowerbound", callerName: "PriorityQueue.enqueue", targetLine: 3,  file: "source/priority-queue.ts", line: 88, sourceNeedle: "lowerBound(this.#queue", calleeName: "lowerBound", category: "internal_candidate", targetFile: "source/lower-bound.ts", targetName: "lowerBound", explanation: "Default import on source/priority-queue.ts:2 points to the function declaration on source/lower-bound.ts:3." },
  { id: "pqueue-instance-enqueue", callerName: "PriorityQueue.setPriority", targetLine: 58,  file: "source/priority-queue.ts", line: 104, sourceNeedle: "this.enqueue(item!.run", calleeName: "this.enqueue", category: "internal_candidate", targetFile: "source/priority-queue.ts", targetName: "PriorityQueue.enqueue", explanation: "Inside PriorityQueue.setPriority, this refers to PriorityQueue; enqueue is declared at line 58." },
  { id: "pqueue-private-findindex", callerName: "PriorityQueue.setPriority", targetLine: 29,  file: "source/priority-queue.ts", line: 93, sourceNeedle: "this.#findIndex(element", calleeName: "this.#findIndex", category: "internal_candidate", targetFile: "source/priority-queue.ts", targetName: "PriorityQueue.#findIndex", explanation: "PriorityQueue private method declared at line 29 and invoked inside setPriority." },
  { id: "pqueue-private-compact", callerName: "PriorityQueue.#removeFirst", targetLine: 18,  file: "source/priority-queue.ts", line: 52, sourceNeedle: "this.#compact()", calleeName: "this.#compact", category: "internal_candidate", targetFile: "source/priority-queue.ts", targetName: "PriorityQueue.#compact", explanation: "PriorityQueue private method declared at line 18 and called by #removeFirst." },
  { id: "pqueue-private-removefirst", callerName: "PriorityQueue.remove", targetLine: 40,  file: "source/priority-queue.ts", line: 114, sourceNeedle: "this.#removeFirst()", calleeName: "this.#removeFirst", category: "internal_candidate", targetFile: "source/priority-queue.ts", targetName: "PriorityQueue.#removeFirst", explanation: "PriorityQueue private method declared at line 40 and called by remove." },
  { id: "pqueue-validate-limit", callerName: "validateRateLimit", callerArrowLine: 59, targetArrowBinding: true, targetLine: 53,  file: "source/index.ts", line: 60, sourceNeedle: "validateLimit('intervalCap'", calleeName: "validateLimit", category: "internal_candidate", targetFile: "source/index.ts", targetName: "validateLimit", explanation: "File-local const arrow declaration at line 53; may be represented as a variable rather than function graph node." },
  { id: "pqueue-builtin-trunc", callerName: "lowerBound",  file: "source/lower-bound.ts", line: 8, sourceNeedle: "Math.trunc(count / 2)", calleeName: "Math.trunc", category: "external_builtin", explanation: "Math.trunc is a JavaScript built-in with no project-local function target." },
  { id: "pqueue-parameter-comparator", callerName: "lowerBound",  file: "source/lower-bound.ts", line: 11, sourceNeedle: "comparator(array[it]!", calleeName: "comparator", category: "dynamic_callback", explanation: "Function-valued comparator parameter is supplied by the caller; no unique callee declaration can be selected from this call alone." },
];

function flag(name: string): string {
  const at = process.argv.indexOf(name);
  assert.ok(at >= 0 && process.argv[at + 1], "Missing " + name);
  return process.argv[at + 1]!;
}

export async function auditPinnedRepository(root: string, commit: string) {
  assert.match(commit, /^[a-f0-9]{40}$/);
  const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  assert.equal(sha.status, 0, sha.stderr);
  assert.equal(sha.stdout.trim(), commit, "Source tree must be pinned");
  const db = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"), { readOnly: true });
  const repositoryIdentity = getRepositoryIdentity(root);
  let graph;
  try { graph = db.loadGraph(repositoryIdentity.id); }
  finally { db.close(); }
  const files = new Map<string, { lines: string[]; facts: ParsedFactsBlob; normalized: ReturnType<typeof normalizeEcmascriptFacts> }>();
  async function loadFacts(relativePath: string) {
    const cached = files.get(relativePath);
    if (cached) return cached;
    const source = await readFile(path.join(root, relativePath), "utf8");
    const result = extractParsedFacts({ source, filePath: relativePath, language: "typescript",
      contentHash: createHash("sha256").update(source).digest("hex") });
    assert.equal(result.kind, "facts");
    if (result.kind !== "facts") throw new Error("Parser did not return facts");
    const normalized = normalizeEcmascriptFacts(result.facts, {
      generationId: "ca02-source-triage",
      repositoryIdentity,
      sourceUnit: { repositoryId: repositoryIdentity.id, relativePath, language: "typescript" },
      resolutionVersion: RESOLUTION_VERSION,
    });
    const loaded = { lines: source.split("\n"), facts: result.facts, normalized };
    files.set(relativePath, loaded);
    return loaded;
  }
  const rows = [];
  for (const entry of pQueueTriageCases) {
    const file = await loadFacts(entry.file);
    assert.ok(file.lines[entry.line - 1]?.includes(entry.sourceNeedle),
      `${entry.id}: pinned source anchor mismatch`);
    const lineCallsites = file.facts.callSites.filter(site => site.range.startLine === entry.line);
    const matchingCallsites = lineCallsites.filter(site =>
      site.calleeText === entry.calleeName || site.calleeText.replace(/\s/g, "") === entry.calleeName.replace(/\s/g, ""));
    // Keep source declaration facts and nearby graph nodes separate from exact identity matches.
    const target = entry.targetFile && entry.targetName ? { file: entry.targetFile, name: entry.targetName } : null;
    const targetFacts = target ? (await loadFacts(target.file)).facts : null;
    const callerArrow = entry.callerArrowLine !== undefined
      ? findDeclaredArrow(file.facts, entry.callerName, entry.callerArrowLine) : null;
    const targetArrow = entry.targetArrowBinding && targetFacts && target && entry.targetLine !== undefined
      ? findDeclaredArrow(targetFacts, target.name, entry.targetLine) : null;
    // A source binding can name an already-published anonymous function. Require
    // the exact initializer/scope/symbol chain, not a same-line name guess.
    const graphCaller = { file: entry.file, name: callerArrow?.symbol.declaredQualifiedName ?? entry.callerName };
    const graphTarget = target ? { ...target, name: targetArrow?.symbol.declaredQualifiedName ?? target.name } : null;
    const callerIdentityProven = entry.callerArrowLine === undefined
      || (callerArrow !== null && matchingCallsites.length === 1 && matchingCallsites[0]?.callerId === callerArrow.symbol.localId);
    const targetIdentityProven = !entry.targetArrowBinding || targetArrow !== null;
    const evidence = inspectTriageEvidence({
      site: { file: entry.file, line: entry.line },
      matchingCallsiteCount: callerIdentityProven && targetIdentityProven ? matchingCallsites.length : 0,
      lineCallsiteCount: lineCallsites.length,
      caller: graphCaller,
      target: graphTarget,
      nodes: graph.nodes,
      edges: graph.edges,
    });
    const targetDeclarations = targetFacts?.symbols.filter(symbol =>
      (symbol.declaredQualifiedName ?? symbol.name) === entry.targetName || symbol.range.startLine === entry.targetLine) ?? [];
    const nearbyTargetNodes = target ? graph.nodes.filter(node => node.file === target.file &&
      node.startLine === entry.targetLine) : [];
    const sourceMembers = file.facts.members.filter(member => member.range.startLine === entry.line).map(member => ({
      ...member, receiver: file.facts.expressions.find(expression => expression.localId === member.receiverId) ?? null,
    }));
    rows.push({
      id: entry.id, source: { file: entry.file, line: entry.line, text: file.lines[entry.line - 1]!.trim() },
      category: entry.category,
      sourceReviewedTarget: entry.targetFile ? { file: entry.targetFile, symbol: entry.targetName } : null,
      explanation: entry.explanation,
      parserCallsiteCount: matchingCallsites.length,
      sourceReviewedCaller: { file: entry.file, symbol: entry.callerName },
      parserCallsites: matchingCallsites.map(site => ({
        ...site, caller: file.facts.symbols.find(symbol => symbol.localId === site.callerId) ?? null,
      })),
      sourceMemberFacts: sourceMembers,
      // Replay the same production normalizer on the parser facts. These are
      // candidate/evidence observations, not a new resolver or independent labels.
      normalizedMembers: file.normalized.members.filter(member => sourceMembers.some(source =>
        member.evidenceId === `${entry.file}:member:${source.localId}`)),
      receiverDiagnostics: file.normalized.diagnostics.filter(diagnostic =>
        diagnostic.code === "receiver_type_unknown" && diagnostic.range?.startLine === entry.line),
      sourceCallerScopes: matchingCallsites.map(site => {
        const scope = file.facts.containmentScopes.find(item => item.localId === site.scopeId);
        return { scope: scope ?? null, parent: file.facts.containmentScopes.find(item => item.localId === scope?.parentId) ?? null };
      }),
      graphCaller,
      graphTarget,
      callerArrowBindingEvidence: callerArrow,
      targetArrowBindingEvidence: targetArrow,
      callerIdentityProven,
      targetIdentityProven,
      targetDeclarationLine: entry.targetLine ?? null,
      parserTargetDeclarations: targetDeclarations,
      nearbyTargetNodes,
      exactTargetNodes: evidence.targetNodes,
      targetRepresentedAsGraphNode: evidence.targetNodes.length > 0,
      targetGraphNodeTypes: [...new Set(evidence.targetNodes.map((node) => node.type))].sort(),
      callerNodeCount: evidence.callerNodeCount,
      lineCallsiteCount: evidence.lineCallsiteCount,
      lineEvidenceEdgeCount: evidence.lineEvidenceEdgeCount,
      attribution: evidence.attribution,
      matchingPublishedCallEdges: evidence.matchingPublishedCallEdges,
      review: { authorSourceChecked: true, independentReviewer: null, independentlyAdjudicated: false },
    });
  }
  return {
    sourceCommit: commit,
    coverage: {
      cases: rows.length,
      internalCandidates: rows.filter((row) => row.category === "internal_candidate").length,
      externalBuiltins: rows.filter((row) => row.category === "external_builtin").length,
      dynamicCallbacks: rows.filter((row) => row.category === "dynamic_callback").length,
      sourceCallsitesFound: rows.filter((row) => row.parserCallsiteCount > 0).length,
      internalTargetsRepresented: rows.filter((row) => row.category === "internal_candidate" && row.targetRepresentedAsGraphNode).length,
      internalCandidatesWithPublishedEdge: rows.filter((row) => row.category === "internal_candidate" && (row.matchingPublishedCallEdges ?? 0) > 0).length,
      internalCandidatesWithUnattributableEvidence: rows.filter(row => row.category === "internal_candidate" && row.matchingPublishedCallEdges === null).length,
    },
    accuracy: null,
    status: "author_source_review_only",
    rows,
  };
}

if (process.argv[1] && /triage-realworld-source\.(?:ts|js)$/.test(process.argv[1])) {
  const result = await auditPinnedRepository(path.resolve(flag("--repo")), flag("--commit"));
  const destination = path.resolve(flag("--output"));
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, JSON.stringify(result, null, 2) + "\n");
  process.stdout.write("CA02_SOURCE_TRIAGE " + JSON.stringify(result.coverage) + "\n");
}
