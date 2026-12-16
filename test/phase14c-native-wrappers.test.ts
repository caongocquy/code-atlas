import assert from "node:assert/strict";
import test from "node:test";

import { extractParsedFacts } from "../src/core/facts/facts-extractor.js";
import { ParserRuntime as Parser } from "../src/core/graph/parsers/native-runtime.js";
import { FACTS_SCHEMA_VERSION, FACTS_VERSION } from "../src/core/repository/index-version.js";

function withoutWrapperCache(run: () => void): void {
  const parseDescriptor = Object.getOwnPropertyDescriptor(Parser.prototype, "parse");
  assert.ok(parseDescriptor);
  const parse = Parser.prototype.parse;
  Object.defineProperty(Parser.prototype, "parse", {
    ...parseDescriptor,
    value(this: Parser, ...args: Parameters<Parser["parse"]>) {
      const tree = parse.apply(this, args);
      // Keep native AST data and navigation intact, but force cache misses to
      // return fresh JavaScript wrappers, as when weak cache entries expire.
      Object.defineProperties(tree, {
        _cacheNode: { value() {} },
        _cacheNodes: { value() {} },
      });
      const first = tree.rootNode.firstNamedChild;
      assert.ok(first);
      const reread = first.parent?.firstNamedChild;
      assert.ok(reread);
      assert.notEqual(first, reread);
      assert.equal(first.id, reread.id);
      return tree;
    },
  });
  try {
    run();
  } finally {
    Object.defineProperty(Parser.prototype, "parse", parseDescriptor);
  }
}

function extract(language: "tsx" | "typescript" | "dart", filePath: string, source: string) {
  const result = extractParsedFacts({ language, filePath, source, contentHash: "fresh-native-wrappers", factsVersion: FACTS_VERSION, factsSchemaVersion: FACTS_SCHEMA_VERSION });
  assert.equal(result.kind, "facts");
  if (result.kind !== "facts") throw result.error;
  assert.equal(result.facts.parseStatus, "complete");
  assert.ok(result.facts.frameworkSyntax);
  return { ...result.facts, frameworkSyntax: result.facts.frameworkSyntax };
}

test("fresh native wrappers retain only leading string directives", () => {
  withoutWrapperCache(() => {
    const { frameworkSyntax: syntax } = extract("tsx", "src/Widget.tsx", '"use client";\nexport function Widget() { return null; }\n');
    assert.deepEqual(syntax.nodes.filter((node) => node.kind === "directive").map((node) => node.name), ["use client"]);
    const { frameworkSyntax: ordered } = extract("tsx", "src/Ordered.tsx", '"use strict";\n"use client";\nconst after = 1;\n"use server";\n');
    assert.deepEqual(ordered.nodes.filter((node) => node.kind === "directive").map((node) => node.name), ["use strict", "use client"]);
  });
});

test("fresh native wrappers link decorators to their immediate declaration", () => {
  withoutWrapperCache(() => {
    const { frameworkSyntax: syntax, symbols } = extract("typescript", "src/users.ts", '@Controller("users") export class Users { @Get() list() {} }');
    for (const [annotationName, symbolName] of [["Controller", "Users"], ["Get", "list"]] as const) {
      const annotation = syntax.nodes.find((node) => node.kind === "annotation" && node.name === annotationName);
      assert.ok(annotation?.ownerSymbolId, annotationName);
      assert.equal(symbols.find((symbol) => symbol.localId === annotation.ownerSymbolId)?.name, symbolName);
    }
    const ordered = extract("typescript", "src/ordered.ts", '@First() @Second() export class A { @Before() run() {} after() {} } export class B {}');
    assert.deepEqual(ordered.frameworkSyntax.nodes.filter((node) => node.kind === "annotation").map((node) =>
      [node.name, ordered.symbols.find((symbol) => symbol.localId === node.ownerSymbolId)?.name]),
    [["First", "A"], ["Second", "A"], ["Before", "run"]]);
  });
});

test("fresh native wrappers preserve Dart selector names and receiver links", () => {
  withoutWrapperCache(() => {
    const { frameworkSyntax: syntax } = extract("dart", "lib/navigation.dart", "void navigate(BuildContext context, Route route) { Navigator.push(context, route); }");
    const member = syntax.nodes.find((node) => node.kind === "property" && node.name === "push");
    assert.ok(member?.receiverId);
    assert.equal(syntax.nodes.find((node) => node.id === member.receiverId)?.name, "Navigator");
    const call = syntax.nodes.find((node) => node.kind === "call" && node.name === "push");
    assert.equal(call?.receiverId, member.id);
  });
});
