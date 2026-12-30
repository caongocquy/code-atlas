import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { extractParsedFacts } from "../src/core/facts/facts-extractor.js";
import { parseSource } from "../src/core/graph/parsers/code-parser.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";

const spread = "mock.mock('module', async (load) => ({ ...(await load<typeof import('module')>()), x: { y: 1 } }));";
const annotation = [
  "interface X {",
  " a: import('m').T;",
  " b: 'a' | 'b';",
  " c: boolean;",
  " d: import('m').T[];",
  " e: (x: import('m').T,) => void;",
  " f: (x: string) => void;",
  " g: (x: string, y: string, z: string[]) => void;",
  " h: (x: string, y?: Record<string, unknown>) => string;",
  "}",
].join("\n");
const legal = [
  spread, annotation,
  "const a = f<typeof import('m'), Foo>(); const b = f<import('m').T>();",
  "type A = import('m').T[][]; type B = import('m')[];",
  "const left = a < b; const dynamic = import('m');",
];
for (const language of ["typescript", "tsx"] as const) {
  const filePath = language === "tsx" ? "test.tsx" : "test.ts";
  test(`legal import types preserve complete ${language} AST and facts`, () => {
    for (const source of legal) {
      const parsed = parseSource(source, filePath);
      assert.ok(parsed);
      assert.equal(parsed.tree.rootNode.hasError, false, source);
      const result = extractParsedFacts({ filePath, source, language, contentHash: createHash("sha256").update(source).digest("hex") });
      assert.equal(result.kind, "facts");
      assert.equal(result.facts.parseStatus, "complete");
      assert.equal(result.facts.parserIdentity.grammarVersion, "0.23.2+codeatlas.import-types.1");
      assert.equal(result.facts.frameworkSyntax?.complete, true);
    }
    const spreadTree = parseSource(spread, filePath)!.tree.rootNode.toString();
    assert.match(spreadTree, /\(call_expression function: \(await_expression \(identifier\)\) type_arguments: \(type_arguments \(type_query \(call_expression/);
    const arrayTree = parseSource(annotation, filePath)!.tree.rootNode.toString();
    assert.match(arrayTree, /\(array_type \(member_expression object: \(call_expression function: \(import\)/);
  });
  test(`malformed import types remain fail-closed in ${language}`, () => {
    for (const source of ["const a = f<typeof import('m')>(); const bad = ;", "interface X { d: import('m').T[;", "const x = f<typeof import('m')>(); const y = <;"]) {
      const parsed = parseSource(source, filePath);
      assert.ok(parsed?.tree.rootNode.hasError, source);
      const result = extractParsedFacts({ filePath, source, language, contentHash: createHash("sha256").update(source).digest("hex") });
      assert.equal(result.kind, "facts");
      assert.equal(result.facts.frameworkSyntax?.complete, false);
    }
  });
}

test("React with legal TSX import types publishes and malformed edit preserves active generation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "atlas-tsx-import-types-"));
  const options = { skipGit: true, includeSemantic: false };
  const app = (body: string) => `import React from "react"; import Child from "./Child";\n${body}\nexport function App() { return <Child />; }\n`;
  try {
    await writeFile(path.join(root, "package.json"), '{"dependencies":{"react":"19"}}');
    await writeFile(path.join(root, "Child.tsx"), "export default function Child() { return <div />; }");
    await writeFile(path.join(root, "App.tsx"), app(spread + "\n" + annotation));
    const result = await indexRepository(root, options);
    assert.equal(result.kind, "published", JSON.stringify(result));
    const inspect = () => {
      const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"), { readOnly: true });
      try {
        const id = getRepositoryIdentity(root).id;
        const framework = store.loadFramework(id)!;
        assert.ok(framework.dependencies.every(row => row.complete));
        assert.ok(framework.relationships.some(row => row.relationKind === "component_usage"));
        return store.getActiveGenerationId(id);
      } finally { store.close(); }
    };
    const generation = inspect();
    await writeFile(path.join(root, "App.tsx"), app("interface X { a: import('m').T[;"));
    const malformed = await syncRepository(root, options);
    assert.equal(malformed.kind, "failed", JSON.stringify(malformed));
    assert.equal(inspect(), generation);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }); }
});
