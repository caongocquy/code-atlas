import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { candidateIdentity, createJudgments, scoreRanking, stripBenchmarkComments } from "../eval/retrieval/robustness/metrics.js";

test("graded metrics preserve rank positions, penalize duplicates and distinguish supporting evidence from exact implementation", () => {
  const grades = new Map([["a", 3], ["b", 3], ["s", 2], ["r", 1], ["no", 0]] as const);
  const ranked = ["s", "a", "a", "no", "r"];
  const score = scoreRanking(ranked, grades);
  const dcg = 3 + 7 / Math.log2(3) + 1 / Math.log2(6);
  const ideal = 7 + 7 / Math.log2(3) + 3 / Math.log2(4) + 1 / Math.log2(5);
  assert.equal(score.hitAt5, 1);
  assert.equal(score.mrrAt10, 0.5);
  assert.equal(score.recallAt10, 2 / 3);
  assert.equal(score.exactRecallAt10, 0.5);
  assert.ok(score.ndcgAt10 !== null && Math.abs(score.ndcgAt10 - dcg / ideal) < 1e-12);
  assert.equal(score.duplicateAt10, 1);
  assert.equal(score.unjudgedAt10, 0);
  assert.equal(scoreRanking(["r", "s"], grades).hitAt5, 0);
  assert.equal(scoreRanking([], grades).ndcgAt10, 0);
  assert.equal(scoreRanking(["unseen"], grades).unjudgedAt10, 1);
  assert.equal(scoreRanking(["unseen"], grades).ndcgAt10, null);
  assert.throws(() => scoreRanking(["a"], new Map([["a", 0]])), /exact/i);
});

test("judgments require multiple exact implementations, unique reviewed roles and a fixed candidate universe", () => {
  const universe = ["a", "b", "c", "d", "e"];
  const cases = { exact: ["a", "b"], supporting: ["c"], related: ["d"] };
  assert.deepEqual([...createJudgments(universe, cases)], [["a", 3], ["b", 3], ["c", 2], ["d", 1], ["e", 0]]);
  assert.throws(() => createJudgments(universe, { ...cases, exact: ["a"] }), /exact/i);
  assert.throws(() => createJudgments(universe, { ...cases, related: ["b"] }), /duplicate/i);
  assert.throws(() => createJudgments(universe, { ...cases, related: ["missing"] }), /unknown/i);
  assert.throws(() => createJudgments([...universe, "a"], cases), /duplicate/i);
});

test("comment ablation removes only marked standalone AST comment nodes while preserving code and positions", () => {
  const source = 'const url = "https://example.com";\r\n  // benchmark: exact query\r\nconst text = `// benchmark: not a comment`;\r\n';
  const stripped = stripBenchmarkComments(source);
  assert.equal(stripped.count, 1);
  assert.equal(stripped.source, source.replace("// benchmark: exact query", " ".repeat("// benchmark: exact query".length)));
  assert.equal(stripped.source.length, source.length);
  assert.throws(() => stripBenchmarkComments("const x = 1; // benchmark: inline\n"), /standalone/i);
  assert.throws(() => stripBenchmarkComments("// unmarked\nconst x = 1;\n"), /marked/i);
  assert.throws(() => stripBenchmarkComments("const = ;\n"), /parse/i);
});

test("lexical identifier expansion maps to its first exact source symbol without guessing unknown candidates", () => {
  assert.equal(candidateIdentity({ file: "a.js", symbolName: "retryPause retry Pause", symbolType: "function" }), "a.js:retryPause");
  assert.equal(candidateIdentity({ file: "a.js", symbolName: "arrow_function@10 arrow function 10", symbolType: "function" }), "a.js:arrow_function@10");
  assert.equal(candidateIdentity({ file: "a.js", symbolName: "retryPause", symbolType: "function" }), "a.js:retryPause");
  assert.equal(candidateIdentity({ file: "a.js", symbolType: "file", symbolName: "a.js" }), "a.js");
  assert.match(candidateIdentity({ file: "a.js", symbolType: "method", symbolName: "retryPause" }), /^<unjudged>/);
});

test("frozen source and reviewed qrels retain their pre-query digest and comment-free syntax", async () => {
  const root = path.resolve("eval/retrieval/robustness");
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const bytes = await readFile(path.join(root, "manifest.json"));
  assert.equal(hash(bytes), "d58c352ffa8d9b121605f098199ae57244d4861c4c938adc642ef558ac1bb043");
  const manifest = JSON.parse(bytes.toString("utf8")) as { files: Record<string, string>; universe: string[] };
  assert.equal(manifest.universe.length, 48);
  let removed = 0;
  for (const [file, digest] of Object.entries(manifest.files)) {
    const data = await readFile(path.join(root, file));
    assert.equal(hash(data), digest);
    if (file.startsWith("fixtures/")) removed += stripBenchmarkComments(data.toString("utf8")).count;
  }
  assert.equal(removed, 6);
});
