import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { extractParsedFacts } from "../src/core/facts/facts-extractor.js";
import { factBlobKey } from "../src/core/facts/facts-identity.js";
import { parseSource } from "../src/core/graph/parsers/code-parser.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";

const cases = [
  'const view = <div class="foo" />;',
  'const view = <li class={value} className="foo" data-test="x" />;',
  'const view = <div class="foo">text</div>;',
];

for (const ext of ["js", "jsx"]) {
  test(`valid JSX reserved attribute names in .${ext} produce complete JavaScript facts`, () => {
    for (const source of cases) {
      const filePath = `view.${ext}`;
      const parsed = parseSource(source, filePath);
      assert.ok(parsed);
      assert.equal(parsed.tree.rootNode.hasError, false, source);
      const result = extractParsedFacts({ filePath, source, language: "javascript", contentHash: createHash("sha256").update(source).digest("hex") });
      assert.equal(result.kind, "facts");
      assert.equal(result.facts.parseStatus, "complete");
      assert.equal(result.facts.frameworkSyntax?.complete, true);
      assert.ok(result.facts.frameworkSyntax?.nodes.some((node) => node.kind === "jsx"));
      assert.equal(result.facts.parserIdentity.grammarVersion, "0.25.0+codeatlas.jsx-reserved.1");
      assert.notEqual(factBlobKey(result.facts), factBlobKey({ ...result.facts, parserIdentity: { ...result.facts.parserIdentity, grammarVersion: "0.25.0" } }));
    }
  });
}

for (const source of [
  'const view = <div class= />;',
  'const count: number = 1; const view = <div class="foo" />;',
  'const class = 1;',
]) {
  test(`invalid JavaScript remains invalid: ${source}`, () => {
    const parsed = parseSource(source, "view.jsx");
    assert.ok(parsed);
    assert.equal(parsed.tree.rootNode.hasError, true);
  });
}


test("React JSX reserved attribute publishes cold and incremental generations while malformed JSX stays fail-closed", async () => {
  const warm = await mkdtemp(path.join(tmpdir(), "ca03-jsx-warm-"));
  const cold = await mkdtemp(path.join(tmpdir(), "ca03-jsx-cold-"));
  const options = { skipGit: true, includeSemantic: false };
  try {
    const app = (attribute: string) => `import React from "react"; import Child from "./Child"; export function App() { return <Child ${attribute} />; }`;
    for (const [root, attribute] of [[warm, 'className="first"'], [cold, 'class={"changed"}']]) {
      await writeFile(path.join(root, "package.json"), '{"dependencies":{"react":"19"}}');
      await writeFile(path.join(root, "Child.js"), "export default function Child() { return <div />; }");
      await writeFile(path.join(root, "App.jsx"), app(attribute));
      const first = await indexRepository(root, options);
      assert.equal(first.kind, "published", JSON.stringify(first));
    }
    await writeFile(path.join(warm, "App.jsx"), app('class={"changed"}'));
    const incremental = await syncRepository(warm, options);
    assert.equal(incremental.kind, "published", JSON.stringify(incremental));
    const snapshot = (root: string) => {
      const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"));
      try {
        const id = getRepositoryIdentity(root).id;
        const framework = store.loadFramework(id)!;
        assert.ok(framework.dependencies.every((row) => row.complete));
        return {
          generation: store.getActiveGenerationId(id),
          relations: framework.relationships.map((row) => row.relationKind).sort(),
          coverage: framework.coverage.map(({ attempted, resolved, unknown }) => ({ attempted, resolved, unknown })),
        };
      } finally { store.close(); }
    };
    const after = snapshot(warm);
    const fresh = snapshot(cold);
    assert.ok(after.relations.includes("component_usage"));
    assert.deepEqual(after.relations, fresh.relations);
    assert.deepEqual(after.coverage, fresh.coverage);
    await writeFile(path.join(warm, "App.jsx"), app("class="));
    const malformed = await syncRepository(warm, options);
    assert.equal(malformed.kind, "failed", JSON.stringify(malformed));
    assert.equal(snapshot(warm).generation, after.generation);
  } finally {
    await Promise.all([warm, cold].map((root) => rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })));
  }
});
