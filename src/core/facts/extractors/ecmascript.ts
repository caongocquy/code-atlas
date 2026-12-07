import type Parser from "tree-sitter";

import { parseSource, type ParsedSource } from "../../graph/parsers/code-parser.js";
import type {
  AliasFact, AssignmentFact, BindingSeedFact, CallSiteFact, ConstructorFact, ContainmentScopeFact,
  DeclaredTypeAnnotationFact, ExportFact, ExpressionFact, FactLocalId, ImportFact, ImplementationFact,
  InheritanceFact, MemberFact, ModuleFact, NamespaceFact, ParameterFact, ParsedFactsBlob, ParsedSymbolFact,
  ReferenceFact, ReturnFact, SourceRangeFact,
} from "../facts.types.js";
import type { FactExtractionOutcome } from "../facts-extractor.js";
import type { LanguageFactExtractor, LanguageFactExtractorInput } from "../language-fact-extractor.js";
import { readReactRouterDeclaration } from "./react-router-declaration.js";
import { createObjectiveSyntaxCollector } from "../objective-syntax.types.js";

const id = (kind: string, number: number) => `${kind}:${number}` as FactLocalId;
const range = (node: Parser.SyntaxNode): SourceRangeFact => ({
  startLine: node.startPosition.row + 1,
  endLine: node.endPosition.row + 1,
  startColumn: node.startPosition.column,
  endColumn: node.endPosition.column,
});
const nameOf = (node: Parser.SyntaxNode | null | undefined): string | undefined =>
  node?.childForFieldName("name")?.text
  ?? node?.namedChildren.find((child) => ["identifier", "type_identifier", "property_identifier"].includes(child.type))?.text;
const unquote = (text: string): string => text.length >= 2 ? text.slice(1, -1) : text;
const typeText = (node: Parser.SyntaxNode | null | undefined): string | undefined =>
  node?.childForFieldName("type")?.text?.replace(/^:\s*/, "")
  ?? node?.childForFieldName("return_type")?.text?.replace(/^:\s*/, "");

function isKnownTypeQueryParseGap(node: Parser.SyntaxNode): boolean {
  if (node.type !== "ERROR") return false;
  let declaration = node.parent;
  while (declaration && declaration.type !== "lexical_declaration") declaration = declaration.parent;
  if (!declaration || !/<\s*typeof\s+import\s*\(\s*(["'])[^"']+\1\s*\)\s*>/u.test(declaration.text)) return false;
  if (node.text === ">()") return />\s*\(\s*\)\s*;?\s*$/u.test(declaration.text);
  if (node.text !== "," || node.parent?.type !== "parenthesized_expression") return false;
  const args = node.parent.namedChildren;
  return args.length === 2 && args[0]?.type === "string" && args[1]?.type === "ERROR"
    && /,\s*\)$/u.test(node.parent.text.trim())
    && /<\s*typeof\s+import\s*\(\s*(["'])[^"']+\1\s*\)\s*>\s*\(/u.test(declaration.text);
}

function objectiveSyntaxIsComplete(root: Parser.SyntaxNode): boolean {
  let complete = true;
  const visit = (node: Parser.SyntaxNode): void => {
    if ((node.type === "ERROR" || node.isMissing) && !isKnownTypeQueryParseGap(node)) complete = false;
    for (const child of node.children) visit(child);
  };
  visit(root);
  return complete;
}

// Only direct this.#name() calls within a class declaration's ordinary instance
// method body are in scope. Private fields, accessors, static and decorated
// methods, and nested callable/class boundaries are deliberately excluded.
function privateThisMethodDeclaration(node: Parser.SyntaxNode, object: Parser.SyntaxNode, property: Parser.SyntaxNode) {
  if (object.type !== "this" || property.type !== "private_property_identifier") return undefined;
  const call = node.parent;
  const callee = call?.childForFieldName("function");
  if (call?.type !== "call_expression" || callee?.startIndex !== node.startIndex || callee.endIndex !== node.endIndex) return undefined;
  if (node.children.some(child => child.type === "optional_chain") || call.children.some(child => child.type === "optional_chain")) return undefined;
  let method: Parser.SyntaxNode | undefined;
  for (let ancestor = call.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.type === "method_definition") { method = ancestor; break; }
    if (ancestor.type.includes("function") || ancestor.type.includes("class") || ancestor.type === "static_block") return undefined;
  }
  const classBody = method?.parent;
  const owner = classBody?.parent;
  if (!method || classBody?.type !== "class_body" || owner?.type !== "class_declaration") return undefined;
  const ordinary = (candidate: Parser.SyntaxNode) => candidate.type === "method_definition"
    && !!candidate.childForFieldName("body")
    && !candidate.children.some(child => ["static", "get", "set", "decorator"].includes(child.type));
  const methodBody = method.childForFieldName("body");
  if (!ordinary(method) || !methodBody || node.startIndex < methodBody.startIndex || node.endIndex > methodBody.endIndex) return undefined;
  // A decorator can replace an ordinary private method. Avoid decorated class bodies.
  if (classBody.namedChildren.some(child => child.type === "decorator" || child.children.some(part => part.type === "decorator"))) return undefined;
  const matches = classBody.namedChildren.filter(child =>
    (child.childForFieldName("name") ?? child.childForFieldName("property"))?.text === property.text);
  if (matches.length !== 1 || !ordinary(matches[0]!)) return undefined;
  return { owner, method, declaration: matches[0]! };
}

function sameSourceRange(left: SourceRangeFact, right: SourceRangeFact): boolean {
  return left.startLine === right.startLine && left.endLine === right.endLine
    && left.startColumn !== undefined && left.endColumn !== undefined
    && left.startColumn === right.startColumn && left.endColumn === right.endColumn;
}

// Restrict proof to sequential statements in a program or direct callable body.
// A sibling const arrow is created only after the target declaration executes.
function sameNode(a: Parser.SyntaxNode | null | undefined, b: Parser.SyntaxNode | null | undefined): boolean {
  return !!a && !!b && a.type === b.type && a.startIndex === b.startIndex && a.endIndex === b.endIndex;
}
function sequentialContainer(node: Parser.SyntaxNode | null | undefined): node is Parser.SyntaxNode {
  if (!node) return false;
  if (node.type === "program") return true;
  const parent = node.parent;
  return node.type === "statement_block" && !!parent
    && ["function_declaration", "function_expression", "arrow_function", "method_definition"].includes(parent.type)
    && sameNode(parent.childForFieldName("body"), node);
}
function directConstArrow(node: Parser.SyntaxNode) {
  const declaration = node.parent;
  const name = node.childForFieldName("name"), value = node.childForFieldName("value");
  if (node.type !== "variable_declarator" || declaration?.type !== "lexical_declaration"
    || !declaration.children.some(child => child.type === "const")
    || name?.type !== "identifier" || name.text.includes("\\") || value?.type !== "arrow_function") return undefined;
  const statement = declaration.parent?.type === "export_statement" ? declaration.parent : declaration;
  const container = statement.parent;
  return sequentialContainer(container) ? { name: name.text, statement, container, value } : undefined;
}
const containerKey = (node: Parser.SyntaxNode) => `${node.type}:${node.startIndex}:${node.endIndex}`;
type ConstArrowDeclaration = { bindingId: FactLocalId; statementEnd: number };

// A whole-arrow scan conservatively rejects any possible shadowing (including
// destructuring, parameters and hoisted var), escaped identifiers or direct eval.
// Ordinary references other than direct calls are also deliberately excluded.
function arrowHasUncertainBinding(arrow: Parser.SyntaxNode, name: string): boolean {
  const pending = [arrow];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "with_statement") return true;
    if (node.type.includes("identifier")) {
      if (node.text.includes("\\") || node.text === "eval") return true;
      if (node.text === name && !(node.parent?.type === "call_expression"
        && sameNode(node.parent.childForFieldName("function"), node))) return true;
    }
    pending.push(...node.namedChildren);
  }
  return false;
}

function immutableArrowCallBinding(
  call: Parser.SyntaxNode,
  declarations: ReadonlyMap<string, ReadonlyMap<string, readonly ConstArrowDeclaration[]>>,
  shadowCache: Map<string, boolean>,
): FactLocalId | undefined {
  const callee = call.childForFieldName("function");
  if (callee?.type !== "identifier" || callee.text.includes("\\")
    || call.children.some(child => child.type === "optional_chain" || child.type === "?.")) return undefined;
  const parent = call.parent;
  // Only direct expression/return statements or a concise arrow body are eligible.
  const statement = parent && ["expression_statement", "return_statement"].includes(parent.type) ? parent : undefined;
  if (statement && !sameNode(statement.namedChildren.find(child => child.type !== "comment"), call)) return undefined;
  const body = statement?.parent;
  const arrow = body?.type === "statement_block" && body.parent?.type === "arrow_function"
    && sameNode(body.parent.childForFieldName("body"), body) ? body.parent
    : parent?.type === "arrow_function" && sameNode(parent.childForFieldName("body"), call) ? parent : undefined;
  const lookup = (container: Parser.SyntaxNode, before: number) => {
    const matches = declarations.get(containerKey(container))?.get(callee.text) ?? [];
    return matches.length === 1 && matches[0]!.statementEnd <= before ? matches[0]!.bindingId : undefined;
  };
  if (statement && sequentialContainer(body)) {
    const direct = lookup(body, statement.startIndex);
    if (direct) return direct;
  }
  if (!arrow) return undefined;
  const outer = arrow.parent && directConstArrow(arrow.parent);
  if (!outer || !sameNode(outer.value, arrow)) return undefined;
  const target = lookup(outer.container, outer.statement.startIndex);
  if (!target) return undefined;
  const key = `${containerKey(arrow)}:${callee.text}`;
  let uncertain = shadowCache.get(key);
  if (uncertain === undefined) {
    uncertain = arrowHasUncertainBinding(arrow, callee.text);
    shadowCache.set(key, uncertain);
  }
  return uncertain ? undefined : target;
}

function extractEcmascriptTreeFacts(parsed: ParsedSource | undefined, input: LanguageFactExtractorInput): FactExtractionOutcome {
  try {
    if (!parsed) return { kind: "infrastructure_failure", error: new Error(`Unable to parse ${input.language} source`) };
    const symbols: ParsedSymbolFact[] = [], containmentScopes: ContainmentScopeFact[] = [];
    const imports: ImportFact[] = [], exports: ExportFact[] = [], references: ReferenceFact[] = [], callSites: CallSiteFact[] = [];
    const bindingSeeds: BindingSeedFact[] = [], declaredTypeAnnotations: DeclaredTypeAnnotationFact[] = [];
    const expressions: ExpressionFact[] = [], members: MemberFact[] = [], assignments: AssignmentFact[] = [];
    const parameters: ParameterFact[] = [], returns: ReturnFact[] = [], constructors: ConstructorFact[] = [];
    const inheritances: InheritanceFact[] = [], implementations: ImplementationFact[] = [], aliases: AliasFact[] = [];
    const modules: ModuleFact[] = [], namespaces: NamespaceFact[] = [];
    const scopeStack: FactLocalId[] = [], callableStack: ParsedSymbolFact[] = [];
    const syntax = createObjectiveSyntaxCollector();
    const expressionIds = new WeakMap<Parser.SyntaxNode, FactLocalId>();
    const constArrows = new Map<string, Map<string, ConstArrowDeclaration[]>>();
    const arrowShadowCache = new Map<string, boolean>();
    const handledAnnotations = new Set<string>();
    const annotationKey = (node: Parser.SyntaxNode) => `${node.type}:${node.startIndex}:${node.endIndex}`;
    let sequence = 0;
    const next = (kind: string) => id(kind, ++sequence);
    const qualifiedFunctionName = (name: string): string => {
      const byId = new Map(containmentScopes.map((scope) => [scope.localId, scope]));
      const current = scopeStack.at(-1);
      const ancestors: string[] = [];
      const visited = new Set<FactLocalId>();
      let parent = current ? byId.get(current)?.parentId : undefined;
      while (parent && !visited.has(parent)) {
        visited.add(parent);
        const scope = byId.get(parent);
        if (!scope) break;
        if (["class_declaration", "function_declaration", "method_definition"].includes(scope.kind) && scope.name) {
          ancestors.unshift(scope.name);
        }
        parent = scope.parentId;
      }
      return [...ancestors, name].join(".");
    };
    const symbolFor = (node: Parser.SyntaxNode, kind: ParsedSymbolFact["kind"], name: string): ParsedSymbolFact => {
      // Keep public top-level identities unchanged; distinguish only nested function declarations.
      // Method graph identities must include their owning class to distinguish same-name methods.
      const declaredQualifiedName = (kind === "function" && node.type === "function_declaration") || (kind === "method" && node.type === "method_definition")
        ? qualifiedFunctionName(name) : name;
      const symbol = { localId: next("symbol"), name, kind, range: range(node), scopeId: scopeStack.at(-1), declaredQualifiedName };
      symbols.push(symbol);
      return symbol;
    };
    const expressionFor = (node: Parser.SyntaxNode, kind: ExpressionFact["kind"]): ExpressionFact => {
      const previous = expressionIds.get(node);
      if (previous) return expressions.find((item) => item.localId === previous)!;
      const expression = { localId: next("expression"), kind, text: node.text, ownerScopeId: scopeStack.at(-1), range: range(node) };
      expressions.push(expression);
      expressionIds.set(node, expression.localId);
      syntax.linkFact(node, expression.localId);
      return expression;
    };
    const processImport = (node: Parser.SyntaxNode): void => {
      const specifier = node.namedChildren.find((child) => child.type === "string");
      const moduleSpecifier = specifier ? unquote(specifier.text) : undefined;
      if (!moduleSpecifier) return;
      const clause = node.namedChildren.find((child) => child.type === "import_clause");
      const named = clause?.namedChildren.find((child) => child.type === "named_imports");
      const namedSpecifiers = named?.namedChildren.filter((child) => child.type === "import_specifier") ?? [];
      const typeOnlyStatement = node.children.some((child) => child.type === "type" && !child.isNamed);
      for (const item of namedSpecifiers) {
        const names = item.namedChildren.map((child) => child.text);
        const importedName = names[0], localName = names.at(-1);
        if (!importedName || !localName) continue;
        const phase = node.hasError ? {} : { isTypeOnly: typeOnlyStatement || item.children.some((child) => child.type === "type" && !child.isNamed) };
        imports.push({ localId: next("import"), moduleSpecifier, importedName, localName, ...phase, kind: "named", range: range(item) });
        bindingSeeds.push({ localId: next("binding"), name: localName, bindingKind: "import", sourceModule: moduleSpecifier, importedName, ownerId: scopeStack.at(-1), range: range(item) });
      }
      const namespace = clause?.namedChildren.find((child) => child.type === "namespace_import");
      const namespaceName = namespace?.namedChildren[0]?.text;
      if (namespaceName) {
        imports.push({ localId: next("import"), moduleSpecifier, importedName: "*", localName: namespaceName, kind: "namespace", range: range(namespace) });
        bindingSeeds.push({ localId: next("binding"), name: namespaceName, bindingKind: "import", sourceModule: moduleSpecifier, importedName: "*", ownerId: scopeStack.at(-1), range: range(namespace) });
      }
      const defaultName = clause?.namedChildren.find((child) => child.type === "identifier")?.text;
      if (defaultName) {
        imports.push({ localId: next("import"), moduleSpecifier, importedName: "default", localName: defaultName, kind: "default", range: range(clause!) });
        bindingSeeds.push({ localId: next("binding"), name: defaultName, bindingKind: "import", sourceModule: moduleSpecifier, importedName: "default", ownerId: scopeStack.at(-1), range: range(clause!) });
      }
      if (namedSpecifiers.length === 0 && !namespaceName && !defaultName) imports.push({ localId: next("import"), moduleSpecifier, kind: "side-effect", range: range(node) });
    };
    const processExport = (node: Parser.SyntaxNode): void => {
      const moduleSpecifier = node.namedChildren.find((child) => child.type === "string");
      const clause = node.namedChildren.find((child) => child.type === "export_clause");
      const specifiers = clause?.namedChildren.filter((child) => child.type === "export_specifier") ?? [];
      for (const item of specifiers) {
        const names = item.namedChildren.map((child) => child.text);
        const localName = names[0], exportedName = names.at(-1);
        if (localName && exportedName) exports.push({ localId: next("export"), exportedName, localName, moduleSpecifier: moduleSpecifier ? unquote(moduleSpecifier.text) : undefined, kind: "named", range: range(item) });
      }
      if (specifiers.length > 0) return;
      const namespace = node.namedChildren.find((child) => child.type === "namespace_export");
      if (namespace) { exports.push({ localId: next("export"), exportedName: "*", moduleSpecifier: moduleSpecifier ? unquote(moduleSpecifier.text) : undefined, kind: "star", range: range(namespace) }); return; }
      // Bare "export * from" has a '*' token but no namespace_export child.
      // Require a parser-proven source string so local exports cannot become star re-exports.
      if (moduleSpecifier && node.children.some((child) => child.type === "*")) {
        exports.push({ localId: next("export"), exportedName: "*", moduleSpecifier: unquote(moduleSpecifier.text), kind: "star", range: range(node) });
        return;
      }
      const declaration = node.childForFieldName("declaration");
      // A variable declaration can export several named bindings; the declaration
      // itself has no name field. Preserve each parser-proven simple identifier.
      if (declaration && ["lexical_declaration", "variable_declaration"].includes(declaration.type)) {
        for (const declarator of declaration.namedChildren.filter((item) => item.type === "variable_declarator")) {
          const declared = declarator.childForFieldName("name");
          if (declared?.type !== "identifier") continue;
          exports.push({ localId: next("export"), exportedName: declared.text, localName: declared.text, kind: "declaration", range: range(declarator) });
        }
        return;
      }
      const declaredName = nameOf(declaration);
      if (declaredName) {
        const isDefault = node.children.some((child) => child.type === "default" && child.text === "default");
        exports.push({ localId: next("export"), exportedName: isDefault ? "default" : declaredName, localName: declaredName, kind: "declaration", range: range(node) });
      } else if (node.children.some((child) => child.type === "default" && child.text === "default")) {
        const defaultBinding = node.childForFieldName("value");
        if (defaultBinding?.type === "identifier") exports.push({ localId: next("export"), exportedName: "default", localName: defaultBinding.text, kind: "declaration", range: range(node) });
      }
    };
    const visit = (node: Parser.SyntaxNode): void => {
      const isCallable = ["function_declaration", "function_expression", "arrow_function", "method_definition"].includes(node.type);
      const isScope = ["program", "class_declaration", "function_declaration", "function_expression", "arrow_function", "method_definition"].includes(node.type);
      syntax.observe(node, callableStack.at(-1)?.localId, scopeStack.at(-1));
      if (isScope) {
        const scope = { localId: next("scope"), kind: node.type, name: nameOf(node), parentId: scopeStack.at(-1), range: range(node) };
        containmentScopes.push(scope); scopeStack.push(scope.localId);
      }
      let callable: ParsedSymbolFact | undefined;
      const nodeName = nameOf(node);
      if (["class_declaration", "function_declaration", "method_definition", "interface_declaration", "type_alias_declaration", "enum_declaration"].includes(node.type) && nodeName) {
        const kind = node.type === "class_declaration" ? "class" : node.type === "function_declaration" ? "function" : node.type === "method_definition" ? "method" : node.type === "interface_declaration" ? "interface" : "type";
        callable = symbolFor(node, kind, nodeName);
        if (node.type === "type_alias_declaration") {
          const target = node.childForFieldName("value")?.text;
          if (target) aliases.push({ localId: next("alias"), aliasName: nodeName, targetName: target, aliasKind: "type", range: range(node) });
        }
        const returnAnnotation = node.childForFieldName("return_type");
        const returnType = returnAnnotation?.text?.replace(/^:\s*/, "");
        if (returnAnnotation && returnType) {
          declaredTypeAnnotations.push({ localId: next("type"), ownerId: callable.localId, text: returnType, range: range(returnAnnotation) });
          handledAnnotations.add(annotationKey(returnAnnotation));
        }
        const heritage = node.namedChildren.find((child) => child.type === "class_heritage");
        if (heritage) for (const clause of heritage.namedChildren) {
          const target = clause.namedChildren.at(-1)?.text;
          if (!target) continue;
          if (clause.type === "implements_clause") implementations.push({ localId: next("implementation"), subjectId: callable.localId, targetName: target, relationKind: "implements", range: range(clause) });
          else inheritances.push({ localId: next("inheritance"), subjectId: callable.localId, targetName: target, relationKind: "extends", range: range(clause) });
        }
      }
      if (node.type === "method_signature" && nodeName) symbolFor(node, "method", nodeName);
      if (isCallable && !callable) {
        const localId = next("symbol");
        callable = { localId, name: `${node.type}@${node.startIndex}`, kind: "function", range: range(node), scopeId: scopeStack.at(-1), declaredQualifiedName: `${node.type}@${node.startIndex}` };
        symbols.push(callable);
      }
      if (callable) {
        syntax.linkOwner(node, callable.localId);
        if (node.type === "class_declaration" || node.type === "method_definition") {
          for (let sibling = node.previousNamedSibling; sibling?.type === "decorator"; sibling = sibling.previousNamedSibling) {
            syntax.linkOwner(sibling, callable.localId);
          }
        }
      }
      if (isCallable && callable) callableStack.push(callable);
      if (node.type === "import_statement") processImport(node);
      if (node.type === "export_statement") processExport(node);
      if (node.type === "type_annotation" && !node.parent?.type.includes("parameter")) {
        // Reserve the original allocation slot so subsequent fact and symbol identities stay stable.
        const localId = next("type");
        if (!handledAnnotations.has(annotationKey(node))) {
          declaredTypeAnnotations.push({ localId, ownerId: callableStack.at(-1)?.localId ?? scopeStack.at(-1) ?? id("scope", 1), text: node.text.replace(/^:\s*/, ""), range: range(node) });
        }
      }
      if (["lexical_declaration", "variable_declaration"].includes(node.type)) for (const declarator of node.namedChildren.filter((child) => child.type === "variable_declarator")) {
        const target = declarator.childForFieldName("name"), value = declarator.childForFieldName("value");
        if (!target) continue;
        const binding = { localId: next("binding"), name: target.text, bindingKind: "local", ownerId: scopeStack.at(-1), range: range(target) };
        bindingSeeds.push(binding);
        const immutable = directConstArrow(declarator);
        if (immutable) {
          const key = containerKey(immutable.container);
          let byName = constArrows.get(key);
          if (!byName) { byName = new Map(); constArrows.set(key, byName); }
          const candidates = byName.get(immutable.name) ?? [];
          candidates.push({ bindingId: binding.localId, statementEnd: immutable.statement.endIndex });
          byName.set(immutable.name, candidates);
        }
        const annotation = declarator.namedChildren.find((child) => child.type === "type_annotation");
        if (annotation) {
          declaredTypeAnnotations.push({ localId: next("type"), ownerId: binding.localId, text: annotation.text.replace(/^:\s*/, ""), range: range(annotation) });
          handledAnnotations.add(annotationKey(annotation));
        }
        if (value) {
          const expression = expressionFor(value, value.type === "new_expression" ? "construct" : value.type === "call_expression" ? "call" : value.type === "member_expression" ? "member" : value.type === "identifier" ? "identifier" : "other");
          assignments.push({ localId: next("assignment"), targetId: binding.localId, sourceExpressionId: expression.localId, sourceName: value.type === "identifier" ? value.text : undefined, assignmentKind: value.type === "identifier" ? "alias" : "declaration", range: range(declarator) });
          if (value.type === "new_expression") {
            const constructor = value.childForFieldName("constructor") ?? value.namedChildren.find((child) => ["identifier", "type_identifier"].includes(child.type));
            if (constructor) constructors.push({ localId: next("constructor"), constructedTypeName: constructor.text, callExpressionId: expression.localId, resultBindingId: binding.localId, range: range(value) });
          }
        }
      }
      if (["required_parameter", "optional_parameter", "formal_parameter", "parameter"].includes(node.type)) {
        const parameterName = node.childForFieldName("pattern")?.text ?? node.childForFieldName("name")?.text ?? node.namedChildren.find((child) => child.type === "identifier")?.text;
        const owner = callableStack.at(-1);
        if (parameterName && owner) {
          const bindingId = next("binding");
          const parameterId = next("parameter");
          parameters.push({ localId: parameterId, ownerSymbolId: owner.localId, name: parameterName, bindingId, typeText: typeText(node), index: parameters.filter((item) => item.ownerSymbolId === owner.localId).length, range: range(node) });
          bindingSeeds.push({ localId: bindingId, name: parameterName, bindingKind: "parameter", ownerId: scopeStack.at(-1), range: range(node) });
          syntax.linkFact(node, parameterId);
          if (typeText(node)) declaredTypeAnnotations.push({ localId: next("type"), ownerId: bindingId, text: typeText(node)!, range: range(node) });
        }
      }
      if (node.type === "member_expression") {
        const object = node.childForFieldName("object"), property = node.childForFieldName("property");
        if (object && property) {
          const receiver = expressionFor(object, object.type === "call_expression" ? "call" : object.type === "member_expression" ? "member" : object.type === "identifier" ? "identifier" : "other");
          const privateTarget = privateThisMethodDeclaration(node, object, property);
          const callerScope = privateTarget && containmentScopes.find(scope => scope.localId === scopeStack.at(-1));
          const ownerScope = callerScope && containmentScopes.find(scope => scope.localId === callerScope.parentId);
          const privateThisMethod = privateTarget && callerScope?.kind === "method_definition" && ownerScope?.kind === "class_declaration"
            && sameSourceRange(callerScope.range, range(privateTarget.method))
            && sameSourceRange(ownerScope.range, range(privateTarget.owner))
            ? { ownerScopeId: ownerScope.localId, declarationRange: range(privateTarget.declaration) } : undefined;
          members.push({ localId: next("member"), receiverId: receiver.localId, memberName: property.text, memberKind: "method", access: "instance", range: range(node),
            ...(privateThisMethod ? { privateThisMethod } : {}) });
          expressionFor(node, "member");
        }
      }
      if (node.type === "call_expression") {
        const callee = node.childForFieldName("function");
        const immutableArrowBindingId = immutableArrowCallBinding(node, constArrows, arrowShadowCache);
        callSites.push({ localId: next("call"), calleeText: callee?.text ?? node.text, callerId: callableStack.at(-1)?.localId, scopeId: scopeStack.at(-1), range: range(node),
          ...(immutableArrowBindingId ? { immutableArrowBindingId } : {}) });
        expressionFor(node, "call");
      }
      if (node.type === "return_statement") {
        const value = node.namedChildren[0];
        const owner = callableStack.at(-1);
        if (owner) returns.push({ localId: next("return"), ownerSymbolId: owner.localId, expressionId: value ? expressionFor(value, value.type === "member_expression" ? "member" : "identifier").localId : undefined, range: range(node) });
      }
      if (node.type === "arrow_function") {
        const body = node.childForFieldName("body");
        const owner = callableStack.at(-1);
        if (body && body.type !== "statement_block" && owner) returns.push({ localId: next("return"), ownerSymbolId: owner.localId, expressionId: expressionFor(body, body.type === "member_expression" ? "member" : "identifier").localId, range: range(body) });
      }
      if (node.type === "identifier" && node.parent && !["variable_declarator", "required_parameter", "optional_parameter", "formal_parameter", "type_annotation", "type_identifier", "import_specifier", "export_specifier"].includes(node.parent.type)) {
        const localId = next("reference");
        const declarationName = ["function_declaration", "function_expression", "generator_function_declaration", "generator_function", "class_declaration", "class", "interface_declaration", "type_alias_declaration", "enum_declaration"].includes(node.parent.type)
          ? node.parent.childForFieldName("name") : undefined;
        // Declaration names are not references. Keep the allocation slot for downstream identities.
        if (!declarationName || declarationName.startIndex !== node.startIndex || declarationName.endIndex !== node.endIndex) {
          const reference = { localId, name: node.text, ownerId: callableStack.at(-1)?.localId, scopeId: scopeStack.at(-1), range: range(node) };
          references.push(reference);
          syntax.linkFact(node, reference.localId);
        }
      }
      for (const child of node.namedChildren) visit(child);
      if (isCallable && callable) callableStack.pop();
      if (isScope) scopeStack.pop();
    };
    visit(parsed.tree.rootNode);
    const parserDiagnostics: string[] = [];
    const collectDiagnostics = (node: Parser.SyntaxNode): void => { if (node.type === "ERROR" || node.isMissing) parserDiagnostics.push(`${node.type}@${node.startPosition.row + 1}:${node.startPosition.column}`); for (const child of node.children) collectDiagnostics(child); };
    collectDiagnostics(parsed.tree.rootNode);
    const uniqueDiagnostics = [...new Set(parserDiagnostics)];
    modules.push({ localId: next("module"), name: "", moduleKind: "file", exported: exports.length > 0, range: range(parsed.tree.rootNode) });
    const reactRouterDeclaration = uniqueDiagnostics.length === 0
      ? readReactRouterDeclaration(parsed.tree.rootNode, { imports, bindingSeeds, callSites, containmentScopes })
      : undefined;
    const facts: ParsedFactsBlob = {
      factsSchemaVersion: input.factsSchemaVersion, factsVersion: input.factsVersion, contentHash: input.contentHash, language: input.language,
      parserIdentity: { language: parsed.adapter.language, ...parsed.adapter.metadata }, parseStatus: parsed.tree.rootNode.hasError || uniqueDiagnostics.length > 0 ? "deterministic_partial" : "complete", parserDiagnostics: uniqueDiagnostics,
      symbols, containmentScopes, imports, exports, references, callSites, bindingSeeds, declaredTypeAnnotations, expressions, members, assignments,
      parameters, returns, constructors, inheritances, implementations, aliases, modules, namespaces,
      ...(reactRouterDeclaration ? { reactRouterDeclaration } : {}),
      frameworkSyntax: syntax.finish(objectiveSyntaxIsComplete(parsed.tree.rootNode), parsed.tree.rootNode),
    };
    return { kind: "facts", facts };
  } catch (error) { return { kind: "infrastructure_failure", error: error instanceof Error ? error : new Error(String(error)) }; }
}

export function extractEcmascriptFacts(input: LanguageFactExtractorInput): FactExtractionOutcome {
  return extractEcmascriptTreeFacts(parseSource(input.source, input.filePath, input.language), input);
}

function exactExtractor(language: "javascript" | "typescript" | "tsx"): LanguageFactExtractor {
  return { language, extract: (input) => input.language === language ? extractEcmascriptFacts(input) : { kind: "infrastructure_failure", error: new Error(`Extractor ${language} received ${input.language} input`) } };
}

export const javascriptFactExtractor = exactExtractor("javascript");
export const typescriptFactExtractor = exactExtractor("typescript");
export const tsxFactExtractor = exactExtractor("tsx");
