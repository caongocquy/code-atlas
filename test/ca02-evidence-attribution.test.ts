import assert from "node:assert/strict";
import test from "node:test";
import { countCallsitesByLine, inspectTriageEvidence, lineKey, summarizeLineEvidence } from "../eval/ca02/evidence-attribution.js";

const file = "src/queue.ts";
const site = (line: number) => ({ file, line });
const nodes = [
  { id: "caller", type: "method", file, name: "run", qualifiedName: "Queue.run" },
  { id: "correct", type: "method", file, name: "work", qualifiedName: "Queue.work" },
  { id: "decoy", type: "method", file, name: "work", qualifiedName: "Other.work" },
  { id: "otherCaller", type: "method", file, name: "run", qualifiedName: "Other.run" },
];
const edge = (from: string, to: string, lines: number[]) => ({ from, to, type: "calls", resolution: {
  evidence: lines.map(startLine => ({ sourceUnit: file, startLine })),
} });
const input = {
  site: site(10), matchingCallsiteCount: 1, lineCallsiteCount: 1,
  caller: { file, name: "Queue.run" }, target: { file, name: "Queue.work" }, nodes,
  edges: [edge("caller", "correct", [10, 11, 12])],
};

test("CA-02 counts evidence-bearing lines without subtracting edges from call decisions", () => {
  const counts = countCallsitesByLine([site(10), site(11), site(12), site(13), site(13), site(14)]);
  const summary = summarizeLineEvidence(counts, [10, 11, 12, 13, 99, 10].map(line => lineKey(site(line))));
  assert.deepEqual(summary, {
    uniqueLineCallsites: 4, uniqueLineCallsitesWithEvidence: 3, uniqueLineCallsitesWithoutEvidence: 1,
    ambiguousLineCallsites: 2, ambiguousLineCallsitesWithEvidence: 2,
    evidenceLinesMatchingParsedLines: 4, evidenceLinesWithoutParsedCallsites: 1,
    resolvedDecisionsWithoutPublishedEdges: null,
  });
  // One edge with three retained callsite lines is not a two-decision loss.
  assert.equal(inspectTriageEvidence(input).matchingPublishedCallEdges, 1);
});

test("CA-02 refuses wrong owner, wrong caller and duplicate target attribution", () => {
  const wrong = inspectTriageEvidence({ ...input, edges: [edge("caller", "decoy", [10]), edge("otherCaller", "correct", [10])] });
  assert.equal(wrong.targetNodes.length, 1);
  assert.equal(wrong.matchingPublishedCallEdges, 0);
  assert.equal(wrong.lineEvidenceEdgeCount, 2);
  const missing = inspectTriageEvidence({ ...input, nodes: nodes.filter(node => node.id !== "correct") });
  assert.deepEqual(missing.targetNodes, []);
  assert.equal(missing.matchingPublishedCallEdges, null);
  const duplicate = inspectTriageEvidence({ ...input, nodes: [...nodes, { ...nodes[1]!, id: "duplicate" }] });
  assert.equal(duplicate.targetNodes.length, 2);
  assert.equal(duplicate.matchingPublishedCallEdges, null);
});

test("CA-02 does not assign ambiguous same-line evidence or missing parser calls", () => {
  for (const override of [{ lineCallsiteCount: 2 }, { matchingCallsiteCount: 0 }, { matchingCallsiteCount: 2 }]) {
    const result = inspectTriageEvidence({ ...input, ...override });
    assert.equal(result.matchingPublishedCallEdges, null);
    assert.equal(result.attribution, "unattributable");
  }
  const external = inspectTriageEvidence({ ...input, target: null });
  assert.equal(external.matchingPublishedCallEdges, 1);
  assert.equal(inspectTriageEvidence({ ...input, target: null, edges: [] }).matchingPublishedCallEdges, 0);
});
