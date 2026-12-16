// Compact graph provenance is bounded and line-oriented. Count observations,
// not inferred missing decisions: multiple calls can share a single graph edge.
export type LineSite = { file: string; line: number };
export const lineKey = (site: LineSite) => JSON.stringify([site.file, site.line]);

export function countCallsitesByLine(sites: readonly LineSite[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const site of sites) {
    const key = lineKey(site);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function summarizeLineEvidence(counts: ReadonlyMap<string, number>, evidenceKeys: Iterable<string>) {
  const observed = new Set(evidenceKeys);
  let uniqueLineCallsites = 0;
  let uniqueLineCallsitesWithEvidence = 0;
  let ambiguousLineCallsites = 0;
  let ambiguousLineCallsitesWithEvidence = 0;
  for (const [key, count] of counts) {
    if (count === 1) {
      uniqueLineCallsites++;
      if (observed.has(key)) uniqueLineCallsitesWithEvidence++;
    } else {
      ambiguousLineCallsites += count;
      if (observed.has(key)) ambiguousLineCallsitesWithEvidence += count;
    }
  }
  return {
    uniqueLineCallsites,
    uniqueLineCallsitesWithEvidence,
    uniqueLineCallsitesWithoutEvidence: uniqueLineCallsites - uniqueLineCallsitesWithEvidence,
    ambiguousLineCallsites,
    ambiguousLineCallsitesWithEvidence,
    evidenceLinesMatchingParsedLines: [...observed].filter(key => counts.has(key)).length,
    evidenceLinesWithoutParsedCallsites: [...observed].filter(key => !counts.has(key)).length,
    // The available compact provenance cannot establish a decision-to-edge join.
    resolvedDecisionsWithoutPublishedEdges: null,
  };
}

type Node = { id: string; file: string; name: string; qualifiedName?: string; type: string; startLine?: number; endLine?: number };
type Edge = { from: string; to: string; type: string; resolution?: { evidence: readonly { sourceUnit: string; startLine: number }[] } };
type ExpectedSymbol = { file: string; name: string };

function exactNodes(nodes: readonly Node[], expected: ExpectedSymbol) {
  return nodes.filter(node => node.file === expected.file && (node.qualifiedName ?? node.name) === expected.name);
}

export function inspectTriageEvidence(input: {
  site: LineSite;
  matchingCallsiteCount: number;
  lineCallsiteCount: number;
  caller: ExpectedSymbol;
  target: ExpectedSymbol | null;
  nodes: readonly Node[];
  edges: readonly Edge[];
}) {
  const callerNodes = exactNodes(input.nodes, input.caller);
  const targetNodes = input.target ? exactNodes(input.nodes, input.target) : [];
  const lineEdges = input.edges.filter(edge => edge.type === "calls" && edge.resolution?.evidence.some(evidence =>
    evidence.sourceUnit === input.site.file && evidence.startLine === input.site.line));
  const attributable = input.matchingCallsiteCount === 1 && input.lineCallsiteCount === 1
    && callerNodes.length === 1 && (!input.target || targetNodes.length === 1);
  const matchingPublishedCallEdges = attributable ? lineEdges.filter(edge =>
    edge.from === callerNodes[0]!.id && (!input.target || edge.to === targetNodes[0]!.id)).length : null;
  return {
    callerNodeCount: callerNodes.length,
    targetNodes,
    lineCallsiteCount: input.lineCallsiteCount,
    lineEvidenceEdgeCount: lineEdges.length,
    matchingPublishedCallEdges,
    attribution: attributable ? "unique_line_and_exact_nodes" as const : "unattributable" as const,
  };
}
