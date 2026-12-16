import assert from "node:assert/strict";
import test from "node:test";
import type { FactLocalId } from "../src/core/facts/facts.types.js";
import { findDeclaredArrow } from "../eval/ca02/arrow-binding-evidence.js";

const id = (value: string) => value as FactLocalId;
const range = { startLine: 53, endLine: 57, startColumn: 22, endColumn: 1 };
const facts = {
  bindingSeeds: [{ localId: id("binding:1"), ownerId: id("scope:1"), name: "validateLimit", bindingKind: "local", range: { startLine: 53, endLine: 53, startColumn: 6, endColumn: 19 } }],
  assignments: [{ localId: id("assignment:2"), targetId: id("binding:1"), sourceExpressionId: id("expression:3"), assignmentKind: "declaration" as const, range }],
  expressions: [{ localId: id("expression:3"), ownerScopeId: id("scope:1"), kind: "other" as const, range }],
  containmentScopes: [{ localId: id("scope:4"), parentId: id("scope:1"), kind: "arrow_function", range }],
  symbols: [{ localId: id("symbol:5"), scopeId: id("scope:4"), name: "arrow_function@2659", declaredQualifiedName: "arrow_function@2659", kind: "function" as const, range }],
};

test("CA-02 links a source binding to an anonymous arrow through exact fact IDs and ranges", () => {
  const result = findDeclaredArrow(facts, "validateLimit", 53);
  assert.equal(result?.symbol.localId, "symbol:5");
  assert.equal(result?.symbol.declaredQualifiedName, "arrow_function@2659");
  assert.equal(findDeclaredArrow(facts, "validateLimit", 54), null);
  assert.equal(findDeclaredArrow(facts, "unrelated", 53), null);
});

test("CA-02 refuses ambiguous bindings, reassigned bindings and unrelated expressions", () => {
  for (const change of [
    { bindingSeeds: [...facts.bindingSeeds, { ...facts.bindingSeeds[0]!, localId: id("binding:6") }] },
    { assignments: [...facts.assignments, { ...facts.assignments[0]!, localId: id("assignment:6"), assignmentKind: "reassignment" as const }] },
    { expressions: [{ ...facts.expressions[0]!, localId: id("expression:6") }] },
    { expressions: [{ ...facts.expressions[0]!, ownerScopeId: id("scope:6") }] },
    { containmentScopes: [{ ...facts.containmentScopes[0]!, parentId: id("scope:6") }] },
  ]) assert.equal(findDeclaredArrow({ ...facts, ...change }, "validateLimit", 53), null);
});

test("CA-02 refuses same-line decoys, missing columns and non-arrow callables", () => {
  for (const change of [
    { symbols: [{ ...facts.symbols[0]!, range: { ...range, startColumn: 24 } }] },
    { symbols: [...facts.symbols, { ...facts.symbols[0]!, localId: id("symbol:6") }] },
    { containmentScopes: [{ ...facts.containmentScopes[0]!, kind: "function_expression" }] },
    { expressions: [{ ...facts.expressions[0]!, range: { startLine: 53, endLine: 57 } }] },
  ]) assert.equal(findDeclaredArrow({ ...facts, ...change }, "validateLimit", 53), null);
});
