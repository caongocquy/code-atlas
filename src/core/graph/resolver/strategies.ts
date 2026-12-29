import type { FactLocalId } from "../../facts/facts.types.js";
import { symbolIdentityKey, type ResolutionSiteIdentity, type SymbolIdentity } from "./identities.js";
import type { ResolutionCandidate, ResolverInput, ScopedEvidenceMembership } from "./decision.js";
import type {
  BindingEvidence,
  CapabilityLevel,
  LanguageSemanticAdapter,
  ResolutionStrategyId,
  SemanticCapability,
  TypeRef,
} from "./types.js";
import type { LookupResult } from "./type-environment.js";
import { scipBindingKey } from "./scip-evidence.js";

export const ORDERED_STRATEGIES: readonly ResolutionStrategyId[] = [
  "lexical-local", "imports-exports", "explicit-type", "constructor", "assignment", "parameter",
  "return", "alias", "inheritance", "receiver-member", "chained-call", "bounded-interprocedural",
];

const requiredCapability: Readonly<Record<ResolutionStrategyId, SemanticCapability>> = {
  scip: "directCall",
  "lexical-local": "localBinding",
  "imports-exports": "moduleImport",
  "explicit-type": "declaredType",
  constructor: "constructorType",
  assignment: "assignment",
  parameter: "parameterFlow",
  return: "returnFlow",
  alias: "localBinding",
  inheritance: "inheritance",
  "receiver-member": "receiverMember",
  "chained-call": "directCall",
  "bounded-interprocedural": "returnFlow",
};

function sameSourceUnit(left: { repositoryId: string; relativePath: string; language: string }, right: ResolutionSiteIdentity["sourceUnit"]): boolean {
  return left.repositoryId === right.repositoryId && left.relativePath === right.relativePath && left.language === right.language;
}

function known(type: TypeRef | undefined): SymbolIdentity | undefined {
  return type?.kind === "known" ? type.symbol : undefined;
}

export function createScopedEvidenceMembership(evidence: ResolverInput["evidence"], sourceUnit: ResolutionSiteIdentity["sourceUnit"]): ScopedEvidenceMembership {
  const available = new Set(Object.values(evidence).flatMap((values) => Array.isArray(values)
    ? values.filter((value): value is { evidenceId: string; sourceUnit: { repositoryId: string; relativePath: string; language: string } } => Boolean(value && typeof value === "object" && "evidenceId" in value && "sourceUnit" in value && sameSourceUnit(value.sourceUnit, sourceUnit))).map((value) => value.evidenceId)
    : []));
  return { evidence, sourceUnit, has: (id) => available.has(id) };
}

function scopedEvidenceIds(input: ResolverInput, site: ResolutionSiteIdentity, ids: readonly string[]): readonly string[] {
  const prepared = input.scopedEvidenceMembership;
  const available = prepared?.evidence === input.evidence && sameSourceUnit(prepared.sourceUnit, site.sourceUnit)
    ? prepared
    : createScopedEvidenceMembership(input.evidence, site.sourceUnit);
  return ids.filter((id) => available.has(id));
}

function typeEnvironmentResult(input: ResolverInput, site: ResolutionSiteIdentity, result: LookupResult<TypeRef>, strategy: ResolutionStrategyId, evidenceIds: readonly string[]): readonly ResolutionCandidate[] {
  if (result.status !== "found") return [];
  const supportingEvidenceIds = scopedEvidenceIds(input, site, [...evidenceIds, ...result.evidenceIds]);
  return result.values.flatMap((type) => {
    const target = known(type);
    return target ? [{ target, strategy, confidence: strategy === "explicit-type" ? "exact" as const : "strong" as const, evidenceIds: [...supportingEvidenceIds].sort() as never }] : [];
  });
}

function bindingCandidate(input: ResolverInput, site: ResolutionSiteIdentity, result: LookupResult<BindingEvidence>, strategy: ResolutionStrategyId, evidenceIds: readonly string[]): readonly ResolutionCandidate[] {
  if (result.status !== "found") return [];
  const supportingEvidenceIds = scopedEvidenceIds(input, site, [...evidenceIds, ...result.evidenceIds]);
  return result.values.flatMap((binding) => {
    const target = known(binding.declaredType);
    return target ? [{ target, strategy, confidence: "strong" as const, evidenceIds: [...supportingEvidenceIds].sort() as never }] : [];
  });
}

function mergeCandidates(values: readonly ResolutionCandidate[]): readonly ResolutionCandidate[] {
  const merged = new Map<string, ResolutionCandidate>();
  for (const candidate of values) {
    const key = symbolIdentityKey(candidate.target);
    const current = merged.get(key);
    if (!current) {
      merged.set(key, { ...candidate, evidenceIds: [...new Set(candidate.evidenceIds)].sort() });
      continue;
    }
    const confidence = current.confidence === "exact" || candidate.confidence === "exact"
      ? "exact"
      : current.confidence === "strong" || candidate.confidence === "strong" ? "strong" : "weak";
    merged.set(key, {
      ...current,
      confidence,
      evidenceIds: [...new Set([...current.evidenceIds, ...candidate.evidenceIds])].sort(),
    });
  }
  return [...merged.values()].sort((left, right) => symbolIdentityKey(left.target).localeCompare(symbolIdentityKey(right.target)));
}

function adapterFor(input: ResolverInput): LanguageSemanticAdapter | undefined {
  return input.context.languageRegistry.find((adapter) => adapter.languages.includes(input.facts.language));
}

function capabilityAvailable(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId): boolean {
  const adapter = adapterFor(input);
  if (!adapter) return true;
  const capability = requiredCapability[strategy];
  const level: CapabilityLevel | undefined = adapter.capabilities(input.facts.language)[capability];
  if (level === "full" || level === "partial") return true;
  input.context.diagnostics.add({ site, status: "unsupported", strategy, reason: `capability:${capability}` });
  return false;
}

function memoKey(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId): string {
  return `resolution:${input.context.generationId}:${JSON.stringify([site.sourceUnit.repositoryId, site.sourceUnit.relativePath, site.sourceUnit.language, site.localId, strategy])}`;
}

function cached(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId): readonly ResolutionCandidate[] | undefined {
  const entry = input.context.memo.get(memoKey(input, site, strategy));
  if (!entry || entry.kind !== "symbols") return undefined;
  const values = entry.values
    .filter((target) => target.repositoryId === site.sourceUnit.repositoryId)
    .map((target) => ({ target, strategy, confidence: strategy === "explicit-type" ? "exact" as const : "strong" as const, evidenceIds: entry.evidenceIds }));
  return values.length > 0 ? values : undefined;
}

function cache(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId, candidates: readonly ResolutionCandidate[]): void {
  const merged = mergeCandidates(candidates);
  if (merged.length === 0) return;
  input.context.memo.set(memoKey(input, site, strategy), {
    kind: "symbols",
    values: merged.map((candidate) => candidate.target),
    evidenceIds: [...new Set(merged.flatMap((candidate) => candidate.evidenceIds))].sort(),
  });
}

function siteNames(input: ResolverInput, site: ResolutionSiteIdentity): readonly string[] {
  return [
    ...input.facts.references.filter((fact) => fact.localId === site.localId).map((fact) => fact.name),
    ...input.facts.callSites.filter((fact) => fact.localId === site.localId).map((fact) => fact.calleeText),
  ];
}

// The parser proves const initialization, lexical visibility and execution order.
// Revalidate the exact binding -> declaration assignment -> expression -> arrow
// symbol identity; never synthesize an arrow target from a name or line alone.
function resolveImmutableArrowCall(input: ResolverInput, site: ResolutionSiteIdentity): readonly ResolutionCandidate[] {
  const facts = input.facts;
  if (facts.parseStatus !== "complete" || facts.parserDiagnostics.length > 0) return [];
  const call = facts.callSites.find(item => item.localId === site.localId);
  if (!call?.immutableArrowBindingId || !call.scopeId) return [];
  const binding = facts.bindingSeeds.find(item => item.localId === call.immutableArrowBindingId);
  if (!binding?.ownerId || binding.bindingKind !== "local" || binding.name !== call.calleeText) return [];
  const scopes = new Map(facts.containmentScopes.map(scope => [scope.localId, scope]));
  const ownerScope = scopes.get(binding.ownerId);
  const callerScope = scopes.get(call.scopeId);
  if (!ownerScope || !callerScope || (callerScope.localId !== ownerScope.localId
    && (callerScope.kind !== "arrow_function" || callerScope.parentId !== ownerScope.localId))) return [];
  if (facts.bindingSeeds.filter(item => item.ownerId === binding.ownerId && item.name === binding.name).length !== 1
    || (callerScope.localId !== ownerScope.localId && facts.bindingSeeds.some(item => item.ownerId === callerScope.localId && item.name === binding.name))) return [];
  const assignments = facts.assignments.filter(item => item.targetId === binding.localId);
  if (assignments.length !== 1 || assignments[0]!.assignmentKind !== "declaration") return [];
  const assignment = assignments[0]!;
  const expression = facts.expressions.find(item => item.localId === assignment.sourceExpressionId && item.ownerScopeId === binding.ownerId);
  if (!expression) return [];
  const before = callerScope.localId === ownerScope.localId ? call.range : callerScope.range;
  if (assignment.range.endColumn === undefined || before.startColumn === undefined
    || assignment.range.endLine > before.startLine
    || (assignment.range.endLine === before.startLine && assignment.range.endColumn > before.startColumn)) return [];
  const sameRange = (a: typeof expression.range, b: typeof expression.range) =>
    a.startLine === b.startLine && a.endLine === b.endLine && a.startColumn !== undefined && a.endColumn !== undefined
    && a.startColumn === b.startColumn && a.endColumn === b.endColumn;
  const arrows = facts.containmentScopes.filter(scope => scope.kind === "arrow_function" && scope.parentId === binding.ownerId
    && sameRange(scope.range, expression.range));
  if (arrows.length !== 1) return [];
  const targets = facts.symbols.filter(symbol => symbol.kind === "function" && symbol.scopeId === arrows[0]!.localId
    && sameRange(symbol.range, expression.range) && !!symbol.declaredQualifiedName);
  if (targets.length !== 1) return [];
  const target = targets[0]!;
  const callEvidence = input.evidence.calls.filter(item => sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.site.localId === site.localId);
  const bindingEvidence = input.evidence.bindings.filter(item => sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.bindingId === binding.localId);
  const assignmentEvidence = input.evidence.assignments.filter(item => sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.targetBindingId === binding.localId
    && item.sourceExpression?.localId === expression.localId);
  if (callEvidence.length !== 1 || bindingEvidence.length !== 1 || assignmentEvidence.length !== 1) return [];
  // Preserve callsite-only graph provenance: declaration ranges are not calls.
  // The binding and assignment evidence above certify the persisted fact chain.
  return [{ target: { repositoryId: site.sourceUnit.repositoryId, relativePath: site.sourceUnit.relativePath,
    language: site.sourceUnit.language, kind: target.kind, qualifiedName: target.declaredQualifiedName!, discriminator: target.localId },
    strategy: "lexical-local", confidence: "strong", evidenceIds: [callEvidence[0]!.evidenceId] }];
}

function resolveScopedBareCall(input: ResolverInput, site: ResolutionSiteIdentity): readonly ResolutionCandidate[] {
  if (!["javascript", "typescript", "tsx"].includes(input.facts.language)) return [];
  const call = input.facts.callSites.find((item) => item.localId === site.localId);
  if (!call?.scopeId || !/^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u.test(call.calleeText)) return [];
  if (call.immutableArrowBindingId) return resolveImmutableArrowCall(input, site);

  const scopes = new Map(input.facts.containmentScopes.map((scope) => [scope.localId, scope]));
  const callEvidence = input.evidence.calls.filter((item) =>
    sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.site.localId === site.localId);
  const seen = new Set<string>();
  let current: FactLocalId | undefined = call.scopeId;
  while (current && !seen.has(current)) {
    seen.add(current);
    // A shadowing variable, parameter or import blocks resolution to an outer function.
    const bindings = input.facts.bindingSeeds.filter((item) => item.ownerId === current && item.name === call.calleeText);
    if (bindings.length > 0) return [];

    const declarations = input.facts.symbols.filter((symbol) => {
      if (symbol.kind !== "function" || symbol.name !== call.calleeText || !symbol.scopeId) return false;
      return scopes.get(symbol.scopeId)?.parentId === current;
    });
    if (declarations.length > 0) {
      return mergeCandidates(declarations.map((symbol) => ({
        target: {
          repositoryId: site.sourceUnit.repositoryId,
          relativePath: site.sourceUnit.relativePath,
          language: site.sourceUnit.language,
          kind: symbol.kind,
          qualifiedName: symbol.declaredQualifiedName ?? symbol.name,
          discriminator: symbol.localId,
        },
        strategy: "lexical-local" as const,
        confidence: "strong" as const,
        evidenceIds: callEvidence.map((item) => item.evidenceId).sort(),
      })));
    }
    current = scopes.get(current)?.parentId;
  }
  return [];
}

function resolveLexical(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId): readonly ResolutionCandidate[] {
  const scopedCalls = resolveScopedBareCall(input, site);
  if (scopedCalls.length > 0) return scopedCalls;
  const names = siteNames(input, site);
  const bindings = input.evidence.bindings.filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit) && (
    item.bindingId === site.localId || item.scope.localId === site.localId || names.includes(item.name)
  ));
  return mergeCandidates(bindings.flatMap((binding) => bindingCandidate(
    input, site, input.environment.lookupBinding(binding.scope, binding.name), strategy, [binding.evidenceId],
  )));
}

function resolveTypes(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId, ids: readonly string[]): readonly ResolutionCandidate[] {
  if (ids.length === 0) return [];
  const result = input.environment.inferType({ sourceUnit: site.sourceUnit, localId: site.localId });
  return mergeCandidates(typeEnvironmentResult(input, site, result, strategy, ids));
}

function resolveMembers(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId): readonly ResolutionCandidate[] {
  const call = input.facts.callSites.find((item) => item.localId === site.localId);
  const ecmascript = ["typescript", "javascript", "tsx"].includes(input.facts.language);
  const expressions = new Map(input.facts.expressions.map((item) => [item.localId, item]));
  const facts = input.facts.members.filter((item) => {
    if (item.localId === site.localId) return true;
    if (!call || item.memberKind !== "method" || item.range.startLine !== call.range.startLine || item.range.startColumn !== call.range.startColumn) return false;
    if (input.facts.language === "java") return item.range.endLine === call.range.endLine && item.range.endColumn === call.range.endColumn;
    const receiver = item.receiverId ? expressions.get(item.receiverId) : undefined;
    // ECMAScript member ranges exclude the call's argument list.
    return ecmascript && receiver?.ownerScopeId === call.scopeId && !!receiver?.text
      && call.calleeText.replace(/\s/g, "") === `${receiver.text}.${item.memberName}`.replace(/\s/g, "")
      && (item.range.endLine < call.range.endLine || (item.range.endLine === call.range.endLine
        && item.range.endColumn !== undefined && call.range.endColumn !== undefined && item.range.endColumn < call.range.endColumn));
  });
  const names = new Set(facts.map((item) => item.memberName));
  const members = input.evidence.members.filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit)
    && names.has(item.memberName)
    && facts.some((fact) => item.evidenceId.endsWith(`member:${fact.localId}`))
    // Persisted ECMAScript method nodes cannot distinguish duplicate qualified names.
    && (!ecmascript || !call || input.facts.symbols.filter((symbol) => symbol.kind === item.member.kind
      && (symbol.declaredQualifiedName ?? symbol.name) === item.member.qualifiedName).length === 1));
  return mergeCandidates(members.flatMap((item) => {
    const result = input.environment.resolveMember(item.ownerType, item.memberName);
    if (result.status !== "found") return [];
    return result.values.map((target) => ({ target, strategy, confidence: "strong" as const, evidenceIds: [...scopedEvidenceIds(input, site, [item.evidenceId, ...result.evidenceIds])].sort() as never }));
  }));
}

function resolveImports(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId): readonly ResolutionCandidate[] {
  const importedTargets = input.context.importedCallTargets?.get(JSON.stringify([site.sourceUnit.relativePath, site.localId]));
  if (importedTargets?.length) {
    const call = input.evidence.calls.filter((item) => item.site.localId === site.localId
      && sameSourceUnit(item.sourceUnit, site.sourceUnit));
    const name = input.facts.callSites.find((item) => item.localId === site.localId)?.calleeText;
    const imported = input.evidence.imports.filter((item) => name && item.localName === name
      && sameSourceUnit(item.sourceUnit, site.sourceUnit));
    const ids = [...new Set([...call, ...imported].map((item) => item.evidenceId))].sort();
    return importedTargets.map((target) => ({ target, strategy, confidence: "strong", evidenceIds: ids }));
  }
  const fact = input.facts.imports.find((item) => item.localId === site.localId);
  if (!fact) return [];
  const imports = input.evidence.imports.filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.specifier === fact.moduleSpecifier);
  return mergeCandidates(imports.flatMap((item) => item.module ? (() => {
    const result = input.environment.resolveImport(item.module);
    return result.status === "found" ? result.values.map((target) => ({ target, strategy, confidence: "strong" as const, evidenceIds: [...scopedEvidenceIds(input, site, [item.evidenceId, ...result.evidenceIds])].sort() as never })) : [];
  })() : []));
}

function resolveReturns(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId): readonly ResolutionCandidate[] {
  const returnFact = input.facts.returns.find((fact) => fact.localId === site.localId);
  const callFacts = input.facts.callSites.filter((fact) => fact.localId === site.localId);
  const callEvidence = input.evidence.calls.filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.site.localId === site.localId);
  const calleeNames = new Set([
    ...callFacts.map((fact) => fact.calleeText),
    ...callEvidence.map((item) => item.calleeName),
  ]);
  const returns = input.evidence.returns.filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit) && (
    returnFact?.ownerSymbolId === item.callable.discriminator
    || calleeNames.has(item.callable.qualifiedName)
    || [...calleeNames].some((name) => item.callable.qualifiedName.endsWith(`.${name}`))
  ));
  const callEvidenceIds = callEvidence.map((item) => item.evidenceId);
  return mergeCandidates(returns.flatMap((item) => typeEnvironmentResult(
    input,
    site,
    input.environment.resolveReturn(item.callable),
    strategy,
    [item.evidenceId, ...callEvidenceIds],
  )));
}

function resolveInheritance(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId): readonly ResolutionCandidate[] {
  const fact = [...input.facts.inheritances, ...input.facts.implementations].find((item) => item.localId === site.localId);
  if (!fact) return [];
  const items = [...input.evidence.inheritance, ...input.evidence.implementations].filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.relation === fact.relationKind && ((item.target.kind === "named" && item.target.name === fact.targetName) || (item.target.kind === "known" && item.target.symbol.qualifiedName === fact.targetName)));
  return mergeCandidates(items.flatMap((item) => {
    if (item.target.kind === "known") return [{ target: item.target.symbol, strategy, confidence: "strong" as const, evidenceIds: [item.evidenceId] as never }];
    const result = input.environment.resolveInheritance({ kind: "known", symbol: item.subject });
    return typeEnvironmentResult(input, site, result, strategy, [item.evidenceId]);
  }));
}

function candidates(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId): readonly ResolutionCandidate[] {
  if (strategy === "scip") {
    return (input.context.scipEvidenceBySite?.get(scipBindingKey(site.sourceUnit, site.localId)) ?? [])
      .map((binding) => ({ target: binding.target, strategy, confidence: "exact", evidenceIds: [binding.evidenceId] }));
  }
  if (!capabilityAvailable(input, site, strategy)) return [];
  const memoized = cached(input, site, strategy);
  if (memoized) return memoized;
  if (!input.context.budget.consume("candidateExpansions")) return [];

  let result: readonly ResolutionCandidate[];
  switch (strategy) {
    case "lexical-local": result = resolveLexical(input, site, strategy); break;
    case "imports-exports": result = resolveImports(input, site, strategy); break;
    case "explicit-type": result = resolveTypes(input, site, strategy, input.evidence.typeAnnotations.filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.subjectLocalId === site.localId).map((item) => item.evidenceId)); break;
    case "constructor": result = resolveTypes(input, site, strategy, input.evidence.constructors.filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.resultBindingId === site.localId).map((item) => item.evidenceId)); break;
    case "assignment": result = resolveTypes(input, site, strategy, input.evidence.assignments.filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.targetBindingId === site.localId).map((item) => item.evidenceId)); break;
    case "parameter": result = resolveTypes(input, site, strategy, input.evidence.parameters.filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit) && item.bindingId === site.localId).map((item) => item.evidenceId)); break;
    case "return": result = resolveReturns(input, site, strategy); break;
    case "alias": result = resolveTypes(input, site, strategy, input.evidence.aliases.filter((item) => sameSourceUnit(item.sourceUnit, site.sourceUnit) && input.facts.aliases.some((fact) => fact.localId === site.localId && fact.aliasName === item.alias)).map((item) => item.evidenceId)); break;
    case "inheritance": result = resolveInheritance(input, site, strategy); break;
    case "receiver-member": result = resolveMembers(input, site, strategy); break;
    case "chained-call":
    case "bounded-interprocedural": result = []; break;
  }
  const scoped = mergeCandidates(result).filter((candidate) => candidate.target.repositoryId === site.sourceUnit.repositoryId);
  cache(input, site, strategy, scoped);
  return scoped;
}

export function resolveStrategy(input: ResolverInput, site: ResolutionSiteIdentity, strategy: ResolutionStrategyId): readonly ResolutionCandidate[] {
  return candidates(input, site, strategy);
}
