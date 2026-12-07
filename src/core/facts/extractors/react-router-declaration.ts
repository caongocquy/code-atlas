import type Parser from "tree-sitter";

import type { BindingSeedFact, CallSiteFact, ContainmentScopeFact, ImportFact, ReactRouterDeclarationFact } from "../facts.types.js";

import {
  isReactRouterNamedValueFactory, reactRouterChildPathPattern, reactRouterModulePattern, reactRouterParentPathPattern,
} from "../react-router-declaration-fact.js";

type Node = Parser.SyntaxNode;

const children = (node: Node | null | undefined) => node?.children.filter(child => child.type !== "comment") ?? [];

function hasTypes(node: Node | null | undefined, expected: readonly string[]) {
  const actual = children(node);
  return actual.length === expected.length && expected.every((type, i) => actual[i]?.type === type);
}

function onlyElement(node: Node | null | undefined, open: string, element: string, close: string) {
  if (!hasTypes(node, [open, element, close]) && !hasTypes(node, [open, element, ",", close])) return undefined;
  return children(node)[1];
}

function twoProperties<K extends string>(node: Node | undefined, keys: readonly [K, K]) {
  if (node?.type !== "object"
    || (!hasTypes(node, ["{", "pair", ",", "pair", "}"])
      && !hasTypes(node, ["{", "pair", ",", "pair", ",", "}"]))) return undefined;
  const pairs = children(node);
  const result = new Map<string, Node>();
  for (const pair of [pairs[1]!, pairs[3]!]) {
    const key = pair.childForFieldName("key");
    const value = pair.childForFieldName("value");
    if (key?.type !== "property_identifier" || !value || !keys.some(name => name === key.text)
      || result.has(key.text)) return undefined;
    result.set(key.text, value);
  }
  return result;
}

function plainString(node: Node | null | undefined, pattern: RegExp): string | undefined {
  if (node?.type !== "string") return undefined;
  const parts = children(node);
  if (parts.length !== 3 || parts[1]?.type !== "string_fragment"
    || (parts[0]?.type !== '"' && parts[0]?.type !== "'")
    || parts[0].type !== parts[2]?.type) return undefined;
  const value = parts[1].text;
  return pattern.test(value) && value === value.trim() ? value : undefined;
}

const range = (node: Node) => ({
  startLine: node.startPosition.row + 1, startColumn: node.startPosition.column,
  endLine: node.endPosition.row + 1, endColumn: node.endPosition.column,
});

function hasUncontestedFactorySpelling(root: Node, callee: Node, factory: ImportFact): boolean {
  // A recovered/complete CST alone does not enforce ECMAScript early binding
  // errors, and binding seeds omit some declarations (e.g. destructuring).
  // Restrict this slice to the imported token and its exact call token only.
  // Abstain on escaped spelling rather than reconstructing lexical names.
  let sawImport = false;
  let sawCall = false;
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type.includes("identifier")) {
      if (node.text.includes("\\")) return false;
      if (node.text === factory.localName) {
        if (!sawCall && node.startIndex === callee.startIndex && node.endIndex === callee.endIndex) sawCall = true;
        else {
          const actual = range(node);
          const expected = factory.range;
          if (sawImport || node.parent?.type !== "import_specifier"
            || actual.startLine !== expected.startLine || actual.startColumn !== expected.startColumn
            || actual.endLine !== expected.endLine || actual.endColumn !== expected.endColumn) return false;
          sawImport = true;
        }
      }
    }
    for (const child of node.namedChildren) pending.push(child);
  }
  return sawImport && sawCall;
}

/** Attests a deliberately narrow declaration form, not reachability or a Component binding. */
export function readReactRouterDeclaration(
  root: Node,
  facts: { imports: ImportFact[]; bindingSeeds: BindingSeedFact[]; callSites: CallSiteFact[]; containmentScopes: ContainmentScopeFact[] },
): ReactRouterDeclarationFact | undefined {
  if (root.type !== "program" || root.hasError) return undefined;
  const imports = facts.imports.filter(isReactRouterNamedValueFactory);
  const factory = imports.length === 1 ? imports[0] : undefined;
  if (!factory) return undefined;
  const programId = facts.containmentScopes.find(scope => scope.kind === "program")?.localId;
  if (!programId) return undefined;
  const bindings = facts.bindingSeeds.filter(seed => seed.name === factory.localName);
  if (bindings.length !== 1 || bindings[0]?.bindingKind !== "import"
    || bindings[0].ownerId !== programId || bindings[0].sourceModule !== factory.moduleSpecifier) return undefined;
  const calls = facts.callSites.filter(site => site.calleeText === factory.localName && site.scopeId === programId);
  const callRange = calls.length === 1 ? calls[0]?.range : undefined;
  if (!callRange) return undefined;

  for (const statement of root.namedChildren) {
    if (statement.startPosition.row + 1 > callRange.startLine || statement.endPosition.row + 1 < callRange.endLine) continue;
    if (statement.type === "export_statement" && !hasTypes(statement, ["export", "lexical_declaration"])) continue;
    const declaration = statement.type === "export_statement" ? statement.childForFieldName("declaration") : statement;
    if (declaration?.type !== "lexical_declaration"
      || (!hasTypes(declaration, ["const", "variable_declarator"]) && !hasTypes(declaration, ["const", "variable_declarator", ";"]))) continue;
    const declarator = children(declaration)[1];
    if (!declarator || !hasTypes(declarator, ["identifier", "=", "call_expression"])) continue;
    const call = declarator.childForFieldName("value");
    const callee = call?.childForFieldName("function");
    if (!call || !hasTypes(call, ["identifier", "arguments"]) || !callee || callee.text !== factory.localName) continue;
    const exact = range(call);
    if (exact.startLine !== callRange.startLine || exact.startColumn !== callRange.startColumn
      || exact.endLine !== callRange.endLine || exact.endColumn !== callRange.endColumn) continue;

    // Use native punctuation and direct children: flattened observations lose array holes,
    // expression wrappers such as void, and whether an arrow actually returns its import.
    const outerArray = onlyElement(call.childForFieldName("arguments"), "(", "array", ")");
    const outer = twoProperties(onlyElement(outerArray, "[", "object", "]"), ["path", "children"]);
    const parent = plainString(outer?.get("path"), reactRouterParentPathPattern);
    const innerObject = onlyElement(outer?.get("children"), "[", "object", "]");
    const inner = twoProperties(innerObject, ["path", "lazy"]);
    const child = plainString(inner?.get("path"), reactRouterChildPathPattern);
    if (!parent || !child || !innerObject) return undefined;
    const lazy = inner?.get("lazy");
    if (lazy?.type !== "arrow_function" || !hasTypes(lazy, ["formal_parameters", "=>", "call_expression"])
      || !hasTypes(lazy.childForFieldName("parameters"), ["(", ")"])) return undefined;
    const supplier = lazy.childForFieldName("body");
    if (!supplier || !hasTypes(supplier, ["import", "arguments"])) return undefined;
    const moduleSpecifier = plainString(onlyElement(supplier.childForFieldName("arguments"), "(", "string", ")"), reactRouterModulePattern);
    if (!moduleSpecifier || !hasUncontestedFactorySpelling(root, callee, factory)) return undefined;
    return { path: `${parent}/${child}`, moduleSpecifier, factoryImportId: factory.localId,
      routeRange: range(innerObject), lazyImportRange: range(supplier) };
  }
  return undefined;
}
