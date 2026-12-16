import type { ParsedFactsBlob, SourceRangeFact } from "../../src/core/facts/facts.types.js";

type BindingFacts = Pick<ParsedFactsBlob, "bindingSeeds" | "assignments" | "expressions" | "containmentScopes" | "symbols">;

function sameRange(left: SourceRangeFact, right: SourceRangeFact): boolean {
  return left.startLine === right.startLine && left.endLine === right.endLine
    && left.startColumn !== undefined && left.endColumn !== undefined
    && left.startColumn === right.startColumn && left.endColumn === right.endColumn;
}

/** Link a source-reviewed declaration to an existing anonymous arrow identity.
 * Diagnostic only: this is not proof of runtime binding immutability or a call target.
 */
export function findDeclaredArrow(facts: BindingFacts, name: string, line: number) {
  const bindings = facts.bindingSeeds.filter(item => item.name === name && item.bindingKind === "local"
    && item.range.startLine === line && item.ownerId !== undefined);
  if (bindings.length !== 1) return null;
  const binding = bindings[0]!;
  const assignments = facts.assignments.filter(item => item.targetId === binding.localId);
  if (assignments.length !== 1 || assignments[0]!.assignmentKind !== "declaration") return null;
  const assignment = assignments[0]!;
  const expressions = facts.expressions.filter(item => item.localId === assignment.sourceExpressionId
    && item.ownerScopeId === binding.ownerId);
  if (expressions.length !== 1) return null;
  const expression = expressions[0]!;
  const scopes = facts.containmentScopes.filter(scope => scope.kind === "arrow_function"
    && scope.parentId === binding.ownerId && sameRange(scope.range, expression.range));
  if (scopes.length !== 1) return null;
  const scope = scopes[0]!;
  const symbols = facts.symbols.filter(symbol => symbol.kind === "function" && symbol.scopeId === scope.localId
    && sameRange(symbol.range, expression.range) && !!symbol.declaredQualifiedName);
  if (symbols.length !== 1) return null;
  return { binding, assignment, expression, scope, symbol: symbols[0]! };
}
