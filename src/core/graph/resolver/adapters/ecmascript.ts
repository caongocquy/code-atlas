import type { FactLocalId, ParsedFactsBlob, SourceRangeFact } from "../../../facts/facts.types.js";
import { symbolIdentity, type ExpressionIdentity, type ModuleIdentity, type ScopeIdentity } from "../identities.js";
import type { AdapterContext, LanguageSemanticAdapter, SemanticCapabilities, SemanticEvidenceBatch, TypeRef } from "../types.js";

const capabilities: SemanticCapabilities = {
  moduleImport: "full", localBinding: "full", directCall: "full", declaredType: "full", constructorType: "full",
  receiverMember: "full", assignment: "full", parameterFlow: "full", returnFlow: "full", inheritance: "full",
};
const empty = (): SemanticEvidenceBatch => ({ bindings: [], imports: [], exports: [], typeAnnotations: [], constructors: [], assignments: [], parameters: [], returns: [], members: [], inheritance: [], implementations: [], aliases: [], modules: [], calls: [], diagnostics: [] });

export function normalizeEcmascriptFacts(facts: ParsedFactsBlob, context: AdapterContext): SemanticEvidenceBatch {
  const result = empty();
  const unit = context.sourceUnit;
  const evidenceId = (kind: string, localId: string) => `${unit.relativePath}:${kind}:${localId}` as never;
  const base = (kind: string, localId: string, range: SourceRangeFact) => ({ evidenceId: evidenceId(kind, localId), sourceUnit: unit, range });
  const symbols = new Map(facts.symbols.map((item) => [item.localId, symbolIdentity({ repositoryId: context.repositoryIdentity.id, relativePath: unit.relativePath, language: unit.language, kind: item.kind, qualifiedName: item.declaredQualifiedName ?? item.name, discriminator: item.localId })]));
  const typeOf = (text: string | undefined): TypeRef | undefined => {
    if (!text) return undefined;
    const clean = text.trim().replace(/^[?]+|[?]+$/g, "");
    const candidates = facts.symbols.filter((item) => (item.kind === "class" || item.kind === "interface") && item.name === clean);
    const known = candidates.length === 1 ? symbols.get(candidates[0]!.localId) : undefined;
    return known ? { kind: "known", symbol: known } : { kind: "named", name: clean };
  };
  const scopes = new Map(facts.containmentScopes.map((item) => [item.localId, item]));
  const scopeOf = (localId: string | undefined): ScopeIdentity => {
    const scope = localId ? scopes.get(localId as FactLocalId) : undefined;
    return { sourceUnit: unit, localId: localId ?? "scope:1", parentLocalId: scope?.parentId };
  };
  const bindingById = new Map(facts.bindingSeeds.map((item) => [item.localId, item]));
  const typeByBinding = new Map<string, TypeRef>();
  const typeBySymbol = new Map<string, TypeRef>();
  for (const annotation of facts.declaredTypeAnnotations) {
    const type = typeOf(annotation.text);
    if (!type) continue;
    if (bindingById.has(annotation.ownerId)) typeByBinding.set(annotation.ownerId, type);
    if (symbols.has(annotation.ownerId)) typeBySymbol.set(annotation.ownerId, type);
  }
  for (const constructor of facts.constructors) if (constructor.resultBindingId) typeByBinding.set(constructor.resultBindingId, typeOf(constructor.constructedTypeName) ?? { kind: "named", name: constructor.constructedTypeName });
  const parentScope = (localId: string | undefined): string | undefined => localId ? scopes.get(localId as FactLocalId)?.parentId : undefined;
  const findBinding = (name: string | undefined, localId: string | undefined) => {
    const candidates = facts.bindingSeeds.filter((item) => item.name === name);
    let scope = localId;
    while (scope) {
      const matches = candidates.filter((item) => item.ownerId === scope);
      if (matches.length > 0) return matches.length === 1 ? matches[0] : undefined;
      scope = parentScope(scope);
    }
    return localId === undefined && candidates.length === 1 ? candidates[0] : undefined;
  };
  for (const item of facts.bindingSeeds) result.bindings = [...result.bindings, { ...base("binding", item.localId, item.range), kind: "binding", scope: scopeOf(item.ownerId), name: item.name, bindingId: item.localId }];
  for (const item of facts.declaredTypeAnnotations) {
    const type = typeOf(item.text);
    if (!type) continue;
    result.typeAnnotations = [...result.typeAnnotations, { ...base("type", item.localId, item.range), kind: "type_annotation", subjectLocalId: item.ownerId, type }];
    result.bindings = result.bindings.map((binding) => binding.bindingId === item.ownerId ? { ...binding, declaredType: type } : binding);
  }
  for (const item of facts.imports) result.imports = [...result.imports, { ...base("import", item.localId, item.range), kind: "import", specifier: item.moduleSpecifier, localName: item.localName, importedName: item.importedName, module: { repositoryId: context.repositoryIdentity.id, normalizedName: item.moduleSpecifier } satisfies ModuleIdentity }];
  for (const item of facts.exports) result.exports = [...result.exports, { ...base("export", item.localId, item.range), kind: "export", exportedName: item.exportedName ?? "*", localName: item.localName }];
  for (const item of facts.assignments) {
    const sourceExpression: ExpressionIdentity | undefined = item.sourceExpressionId ? { sourceUnit: unit, localId: item.sourceExpressionId } : undefined;
    const sourceBinding = findBinding(item.sourceName, undefined);
    const sourceType = sourceBinding ? typeByBinding.get(sourceBinding.localId) : undefined;
    // Preserve declared target annotations without blocking inferred alias chains.
    const hasDeclaredTargetType = facts.declaredTypeAnnotations.some((annotation) => annotation.ownerId === item.targetId);
    if (sourceType && !hasDeclaredTargetType) typeByBinding.set(item.targetId, sourceType);
    result.assignments = [...result.assignments, { ...base("assignment", item.localId, item.range), kind: "assignment", targetBindingId: item.targetId, sourceExpression, sourceType }];
  }
  for (const item of facts.constructors) result.constructors = [...result.constructors, { ...base("constructor", item.localId, item.range), kind: "constructor", constructedType: typeOf(item.constructedTypeName) ?? { kind: "named", name: item.constructedTypeName }, resultBindingId: item.resultBindingId }];
  for (const item of facts.parameters) result.parameters = [...result.parameters, { ...base("parameter", item.localId, item.range), kind: "parameter", callable: symbols.get(item.ownerSymbolId)!, index: item.index, bindingId: item.bindingId ?? item.localId, type: typeOf(item.typeText) }];
  for (const item of facts.returns) result.returns = [...result.returns, { ...base("return", item.localId, item.range), kind: "return", callable: symbols.get(item.ownerSymbolId)!, expression: item.expressionId ? { sourceUnit: unit, localId: item.expressionId } : undefined, type: typeBySymbol.get(item.ownerSymbolId) }];
  const expressions = new Map(facts.expressions.map((item) => [item.localId, item]));
  for (const item of facts.members) {
    const receiver = item.receiverId ? expressions.get(item.receiverId) : undefined;
    if (receiver?.text === "this" && item.privateThisMethod && facts.parseStatus === "complete" && facts.parserDiagnostics.length === 0) {
      const proof = item.privateThisMethod;
      const callerScope = receiver.ownerScopeId ? scopes.get(receiver.ownerScopeId) : undefined;
      const ownerScope = scopes.get(proof.ownerScopeId);
      const owners = facts.symbols.filter(symbol => symbol.kind === "class" && symbol.scopeId === proof.ownerScopeId);
      const matches = facts.symbols.filter(symbol => symbol.kind === "method" && symbol.name === item.memberName
        && symbol.scopeId && scopes.get(symbol.scopeId)?.parentId === proof.ownerScopeId);
      const target = matches.length === 1 ? matches[0] : undefined;
      const declaration = proof.declarationRange;
      if (item.access === "instance" && item.memberKind === "method" && item.memberName.startsWith("#")
        && callerScope?.kind === "method_definition" && callerScope.parentId === proof.ownerScopeId
        && ownerScope?.kind === "class_declaration" && owners.length === 1 && target
        && declaration.startColumn !== undefined && declaration.endColumn !== undefined
        && target.range.startLine === declaration.startLine && target.range.endLine === declaration.endLine
        && target.range.startColumn === declaration.startColumn && target.range.endColumn === declaration.endColumn) {
        result.members = [...result.members, { ...base("member", item.localId, item.range), kind: "member",
          ownerType: { kind: "known", symbol: symbols.get(owners[0]!.localId)! },
          memberName: item.memberName, member: symbols.get(target.localId)!, access: item.access }];
        continue;
      }
    }
    const receiverBinding = receiver ? findBinding(receiver.text, receiver.ownerScopeId) : undefined;
    const ownerType = receiverBinding ? typeByBinding.get(receiverBinding.localId) : undefined;
    const ownerSymbol = ownerType?.kind === "known" ? facts.symbols.find((symbol) => symbols.get(symbol.localId) === ownerType.symbol) : undefined;
    const ownerScopeId = ownerSymbol?.scopeId;
    const members = ownerSymbol ? facts.symbols.filter((symbol) => symbol.kind === "method" && symbol.name === item.memberName
      && symbol.scopeId && scopes.get(symbol.scopeId)?.parentId === ownerScopeId) : [];
    const member = members.length === 1 ? members[0] : undefined;
    // Overload declarations introduce multiple possible signatures. The unique
    // implementation alone is insufficient to establish overload selection.
    const overloaded = member && facts.symbols.some((symbol) => symbol.localId !== member.localId
      && symbol.kind === "method" && symbol.name === item.memberName && symbol.scopeId
      && (symbol.scopeId === ownerScopeId || scopes.get(symbol.scopeId)?.parentId === ownerScopeId));
    if (ownerType && member && !overloaded) {
      result.members = [...result.members, { ...base("member", item.localId, item.range), kind: "member", ownerType, memberName: item.memberName, member: symbols.get(member.localId)!, access: item.access }];
    } else {
    result.diagnostics = [...result.diagnostics, { sourceUnit: unit, range: item.range, code: "receiver_type_unknown", message: `Cannot resolve receiver for ${item.memberName}` }];
    }
  }
  for (const item of facts.inheritances) { const subject = symbols.get(item.subjectId); if (subject) result.inheritance = [...result.inheritance, { ...base("inheritance", item.localId, item.range), kind: "inheritance", subject, target: typeOf(item.targetName) ?? { kind: "named", name: item.targetName }, relation: item.relationKind }]; }
  for (const item of facts.implementations) { const subject = symbols.get(item.subjectId); if (subject) result.implementations = [...result.implementations, { ...base("implementation", item.localId, item.range), kind: "implementation", subject, target: typeOf(item.targetName) ?? { kind: "named", name: item.targetName }, relation: item.relationKind }]; }
  for (const item of facts.aliases) result.aliases = [...result.aliases, { ...base("alias", item.localId, item.range), kind: "alias", alias: item.aliasName, targetName: item.targetName, target: typeOf(item.targetName) }];
  for (const item of facts.modules) result.modules = [...result.modules, { ...base("module", item.localId, item.range), kind: "module", module: { repositoryId: context.repositoryIdentity.id, normalizedName: item.name, relativePath: unit.relativePath }, exportedNames: facts.exports.flatMap((entry) => entry.exportedName ? [entry.exportedName] : []) }];
  for (const item of facts.callSites) result.calls = [...result.calls, { ...base("call", item.localId, item.range), kind: "call", site: { sourceUnit: unit, localId: item.localId }, calleeName: item.calleeText, arguments: [] }];
  if (facts.parseStatus !== "complete" || facts.parserDiagnostics.length > 0) {
    const message = facts.parserDiagnostics.join(", ") || "Tree-sitter reported an uncertain parse";
    result.diagnostics = [...result.diagnostics, { sourceUnit: unit, code: "parse_uncertain", message }];
    result.diagnostics = [...result.diagnostics, { sourceUnit: unit, code: "language_capability_unsupported", message: "Partial ECMAScript facts are not authoritative" }];
  }
  return result;
}

export const ecmascriptSemanticAdapter: LanguageSemanticAdapter = {
  adapterId: "ecmascript-phase14b", adapterVersion: 1, languages: ["javascript", "typescript", "tsx"], capabilities: () => capabilities, normalizeFile: normalizeEcmascriptFacts,
};
