import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { extractParsedFacts } from "../src/core/facts/facts-extractor.js";
import type { MaterializedFileFacts } from "../src/core/facts/facts.types.js";
import type { CodeGraph } from "../src/core/graph/types.js";
import { createGraphNodeId } from "../src/core/graph/node-id.js";
import { reactNextAdapter } from "../src/core/framework/adapters/react-next.js";
import { FACTS_SCHEMA_VERSION, FACTS_VERSION, CURRENT_INDEX_VERSION_DOMAINS } from "../src/core/repository/index-version.js";

test("React JSX imported-target lookup traverses the graph and fact universe a bounded number of times", () => {
  const repositoryId = "repo";
  const facts: MaterializedFileFacts[] = [];
  const graph: CodeGraph = { nodes: [], edges: [] };
  const add = (relativePath: string, source: string): void => {
    const result = extractParsedFacts({
      language: relativePath.endsWith(".tsx") ? "tsx" : "typescript", filePath: relativePath, source,
      contentHash: createHash("sha256").update(source).digest("hex"), factsVersion: FACTS_VERSION, factsSchemaVersion: FACTS_SCHEMA_VERSION,
    });
    assert.equal(result.kind, "facts");
    if (result.kind !== "facts") throw result.error;
    facts.push({ relativePath, facts: result.facts });
    const fileId = createGraphNodeId(repositoryId, relativePath, "file", relativePath);
    graph.nodes.push({ id: fileId, type: "file", name: relativePath, file: relativePath });
    for (const symbol of result.facts.symbols) {
      if (symbol.kind !== "function") continue;
      const qualifiedName = symbol.declaredQualifiedName ?? symbol.name;
      const id = createGraphNodeId(repositoryId, relativePath, symbol.kind, qualifiedName);
      graph.nodes.push({ id, type: symbol.kind, name: symbol.name, qualifiedName, file: relativePath, startLine: symbol.range.startLine, endLine: symbol.range.endLine });
      graph.edges.push({ from: fileId, to: id, type: "contains" });
    }
  };
  add("src/shared/Icon.tsx", "export function Icon() { return <div />; }");
  // Canonically equivalent facts are contenders; first-match export resolution
  // must not silently replace the first record with the later one.
  add("src/shared/./Icon.tsx", "function Other() { return <span />; } export { Other as Icon };");
  add("src/shared/index.ts", 'export { Icon } from "./Icon";');
  const count = 50;
  for (let index = 0; index < count; index++) {
    add(`src/Feature${index}.tsx`, `import { Icon } from "./shared"; export function Feature${index}({ Widget }: any) { return <><Icon /><Widget /><Icon /></>; }`);
  }
  // A same-name node without a containment edge is not an export target.
  graph.nodes.push({ id: "uncontained-icon", type: "function", name: "Icon", qualifiedName: "Icon", file: "src/shared/Icon.tsx" });
  // JSX owner lookup is deliberately raw-path exact, not canonical-path matching.
  const feature = graph.nodes.find((node) => node.type === "function" && node.file === "src/Feature0.tsx")!;
  graph.nodes.push({ ...feature, id: "canonical-only-feature", file: "src/./Feature0.tsx" });
  const reads = { nodes: 0, edges: 0, facts: 0 };
  const countReads = <T>(items: T[], key: keyof typeof reads): T[] => new Proxy(items, {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) reads[key]++;
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
  const result = reactNextAdapter.analyze({
    repositoryId, generationId: "candidate", frameworkResolutionVersion: CURRENT_INDEX_VERSION_DOMAINS.frameworkResolutionVersion!,
    facts, lookupFacts: countReads(facts, "facts"), graph: { nodes: countReads(graph.nodes, "nodes"), edges: countReads(graph.edges, "edges") },
    config: [], detections: [], analyzePaths: new Set(facts.map((item) => item.relativePath)), maxObservations: 10_000,
  });
  const iconId = createGraphNodeId(repositoryId, "src/shared/Icon.tsx", "function", "Icon");
  const imported = result.evidence.filter((item) => item.outputKind === "relationship" && item.state === "candidate");
  assert.equal(imported.length, count * 2);
  assert.ok(imported.every((item) => item.outputKind === "relationship" && item.targetCandidates.length === 1
    && item.targetCandidates[0]?.kind === "language" && item.targetCandidates[0].nodeId === iconId));
  assert.ok(imported.every((item) => item.outputKind === "relationship" && item.sourceCandidates.length === 1
    && item.sourceCandidates[0]?.kind === "language" && item.sourceCandidates[0].nodeId !== "canonical-only-feature"));
  assert.equal(result.evidence.filter((item) => item.state === "unsupported").length, count);
  assert.ok(result.dependencies.some((item) => item.inputKeys.includes("facts:src/shared/index.ts") && item.inputKeys.includes("facts:src/shared/Icon.tsx")));
  assert.deepEqual(reads, { nodes: graph.nodes.length, edges: graph.edges.length, facts: facts.length });
});
