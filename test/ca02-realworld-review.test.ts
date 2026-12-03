import assert from "node:assert/strict";
import test from "node:test";
import { scoreAdjudicatedSites } from "../eval/ca02/score-realworld-review.js";

const target = (to: string) => ({ to, targetFile: "src/index.ts" });
const reviewed = (id: string, status: "resolved" | "unresolved" | "external" | "ambiguous", expectedTargets: ReturnType<typeof target>[], predictedTargets: ReturnType<typeof target>[]) => ({
  id, predictedTargets, predictionsAttributable: true,
  review: { status, expectedTargets, reviewer: "Independent Reviewer", notes: "Checked source and symbol ownership" },
});

test("CA-02 cannot report accuracy from unreviewed real-world predictions", () => {
  const unreviewed = [{
    id: "pending", predictionsAttributable: true, predictedTargets: [target("known")],
    review: { status: "pending" as const, expectedTargets: null, reviewer: null, notes: null },
  }];
  const result = scoreAdjudicatedSites(unreviewed);
  assert.equal(result.status, "review_required");
  assert.equal(result.metrics, null);
});

test("CA-02 scores TP, FP and FN by full file-qualified targets", () => {
  const result = scoreAdjudicatedSites([
    reviewed("one", "resolved", [target("correct"), target("missing")], [target("correct"), target("wrong")]),
    reviewed("two", "unresolved", [], [target("wrong")]),
    reviewed("three", "external", [], [target("external")]),
  ]);
  assert.equal(result.status, "adjudicated");
  if (result.status !== "adjudicated") return;
  assert.deepEqual(result.metrics, { tp: 1, fp: 2, fn: 1, precision: 1 / 3, recall: 1 / 2 });
  assert.equal(result.counts.excluded, 1);
});

test("CA-02 refuses duplicate and unsupported/incomplete adjudications", () => {
  const good = reviewed("dup", "resolved", [target("ok")], [target("ok")]);
  assert.throws(() => scoreAdjudicatedSites([good, good]), /unique ID/);
  assert.throws(() => scoreAdjudicatedSites([{
    ...good, review: { ...good.review, reviewer: "" },
  }]), /named reviewer/);
  assert.throws(() => scoreAdjudicatedSites([{
    ...good, review: { ...good.review, status: "resolved" as const, expectedTargets: [] },
  }]), /expected targets/);
});


test("CA-02 rejects unsupported statuses and malformed file-qualified targets in JSON packets", () => {
  type ReviewSites = Parameters<typeof scoreAdjudicatedSites>[0];
  const good = reviewed("valid", "resolved", [target("ok")], [target("ok")]);
  const scoreJson = (value: unknown) => scoreAdjudicatedSites(JSON.parse(JSON.stringify(value)) as ReviewSites);
  assert.throws(() => scoreJson([{ ...good, review: { ...good.review, status: "typo", expectedTargets: [] } }]), /Unsupported review status/);
  for (const malformed of [{}, { to: "ok" }, { to: "", targetFile: "src/index.ts" },
    { to: "ok", targetFile: " " }, { to: 5, targetFile: "src/index.ts" }, null]) {
    assert.throws(() => scoreJson([{ ...good, predictedTargets: [malformed], review: { ...good.review, expectedTargets: [malformed] } }]), /file-qualified target/);
    assert.throws(() => scoreJson([{ ...good, review: { ...good.review, expectedTargets: [malformed] } }]), /file-qualified target/);
  }
  assert.throws(() => scoreJson([{ ...good, id: " " }]), /unique ID/);
  assert.throws(() => scoreJson([{ ...good, review: { ...good.review, expectedTargets: "ok" } }]), /must be an array/);
  assert.throws(() => scoreJson([]), /contain callsites/);
});

test("CA-02 keeps partial review unscored and rejects inconsistent pending labels", () => {
  const good = reviewed("valid", "resolved", [target("ok")], [target("ok")]);
  const pending = { id: "pending", predictionsAttributable: true, predictedTargets: [],
    review: { status: "pending" as const, expectedTargets: null, reviewer: null, notes: null } };
  assert.deepEqual(scoreAdjudicatedSites([good, pending]), {
    status: "review_required", counts: { total: 2, reviewed: 1, pending: 1 }, metrics: null,
  });
  assert.throws(() => scoreAdjudicatedSites([good, {
    ...pending, review: { ...pending.review, expectedTargets: [target("ok")] },
  }]), /Pending callsite must not claim/);
});

test("CA-02 excludes unattributable predictions without changing the source review", () => {
  const result = scoreAdjudicatedSites([
    { ...reviewed("load", "resolved", [target("load")], []), predictionsAttributable: false },
    { ...reviewed("save", "resolved", [target("save")], []), predictionsAttributable: false },
    { ...reviewed("correct", "resolved", [target("known")], [target("known")]), predictionsAttributable: true },
    { ...reviewed("missing", "resolved", [target("missed")], []), predictionsAttributable: true },
  ]);
  assert.equal(result.status, "adjudicated");
  if (result.status !== "adjudicated") return;
  assert.equal(result.counts.excluded, 2);
  assert.deepEqual(result.metrics, { tp: 1, fp: 0, fn: 1, precision: 1, recall: 0.5 });
});

test("CA-02 rejects missing attribution and predictions assigned to ambiguous lines", () => {
  const good = reviewed("known", "resolved", [target("ok")], [target("ok")]);
  type ReviewSites = Parameters<typeof scoreAdjudicatedSites>[0];
  const legacy = JSON.parse(JSON.stringify([{ ...good, predictionsAttributable: undefined }])) as ReviewSites;
  assert.throws(() => scoreAdjudicatedSites(legacy), /explicit prediction attribution/);
  assert.throws(() => scoreAdjudicatedSites([{ ...good, predictionsAttributable: false }]),
    /Unattributable callsite must not claim predicted targets/);
});
