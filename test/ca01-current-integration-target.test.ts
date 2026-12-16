import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

test("CA-01 current integration target pins checkout, PR guard and opt-in parity without changing frozen parity", () => {
  const workflow = readFileSync(".github/workflows/tree-sitter-installation.yml", "utf8");
  const parity = readFileSync("eval/mcp/legacy-parity.ts", "utf8");
  const frozen = readFileSync(".github/workflows/v170-native-qualification.yml", "utf8");
  const target = workflow.match(/CA01_BASE: ([a-f0-9]{40})/)?.[1];
  assert.ok(target);
  assert.ok(workflow.includes("ref: " + target));
  assert.ok(workflow.includes('$CA01_PR_BASE" != "$CA01_BASE"'));
  assert.ok(parity.includes('integrationTarget ? "' + target + '" : "d2570bd789095d82442ff332beb36a5ddd998194"'));
  assert.ok(frozen.includes("CA01_FROZEN_SHA: d2570bd789095d82442ff332beb36a5ddd998194"));
});

test("CA-01 new target requires unmodified raw comparator and both strict-green suites", () => {
  const workflow = readFileSync(".github/workflows/tree-sitter-installation.yml", "utf8");
  const comparison = workflow.split("      - name: Compare full assertion trees against approved integration target")[1]?.split("      - name: Record independent test identity evidence")[0];
  assert.ok(comparison);
  assert.match(comparison, /node \.release-base\/scripts\/compare-ca01-tests\.mjs/);
  assert.match(comparison, /!r\.strictGreen\.baseline\|\|!r\.strictGreen\.candidate\|\|!r\.differentialPass/);
  assert.doesNotMatch(comparison, /reviewed-identity-migration/);
  assert.match(workflow, /scripts\/compare-ca01-tests\.mjs scripts\/run-ca01-suite\.mjs scripts\/ca01-test-reporter\.mjs/);
  assert.match(workflow, /legacy-parity\.ts \.release-base --integration-target/);
});
