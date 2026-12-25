import type Parser from "tree-sitter";

import type { FactLocalId } from "../facts/facts.types.js";
import { parseSource } from "../graph/parsers/code-parser.js";
import type { IndexedSourceUnit } from "../indexing/indexing.types.js";

function staticPropertyName(node: Parser.SyntaxNode): string | undefined {
  const leaf = node.childForFieldName("property");
  let current: Parser.SyntaxNode | null = node;
  while (current?.type === "member_expression") {
    const property = current.childForFieldName("property");
    if (property?.type !== "property_identifier" || property.text.includes("\\")
      || current.children.some((child) => child.type === "optional_chain" || child.type === "?.")) return undefined;
    current = current.childForFieldName("object");
  }
  if (current?.type !== "identifier" && current?.type !== "this") return undefined;
  if (current.text.includes("\\")) return undefined;
  return leaf?.text;
}

/** Lexical evidence only: preserve the existing callable's graph and vector identity. */
export function assignedCallableNames(unit: IndexedSourceUnit): ReadonlyMap<FactLocalId, string> {
  const names = new Map<FactLocalId, string>();
  if (unit.facts.language !== "javascript" || unit.facts.parseStatus !== "complete" || unit.facts.members.length === 0) return names;
  const candidates = new Map(unit.facts.symbols.filter((symbol) => symbol.kind === "function"
    && /^(function_expression|arrow_function)@\d+$/.test(symbol.name)).map((symbol) => [symbol.name, symbol]));
  if (candidates.size === 0) return names;

  // Old cached facts do not record the property-write relation. Reparse only in
  // the lexical projection; do not change fact identities or invalidate vectors.
  const parsed = parseSource(unit.source, unit.relativePath, "javascript");
  if (!parsed || parsed.tree.rootNode.hasError) return names;
  for (const assignment of parsed.tree.rootNode.descendantsOfType("assignment_expression")) {
    const left = assignment.childForFieldName("left");
    const right = assignment.childForFieldName("right");
    if (left?.type !== "member_expression" || !right
      || (right.type !== "function_expression" && right.type !== "arrow_function")
      || !assignment.children.some((child) => child.type === "=")) continue;
    const name = staticPropertyName(left);
    const symbol = candidates.get(`${right.type}@${right.startIndex}`);
    if (!name || !symbol) continue;
    const { range } = symbol;
    if (range.startLine === right.startPosition.row + 1 && range.startColumn === right.startPosition.column
      && range.endLine === right.endPosition.row + 1 && range.endColumn === right.endPosition.column) {
      names.set(symbol.localId, name);
    }
  }
  return names;
}
