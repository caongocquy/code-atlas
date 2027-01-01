import type Parser from "tree-sitter";
import { JavaScript, ParserRuntime } from "../../../src/core/graph/parsers/native-runtime.js";

/** Production lexical documents append tokenized symbol names; first token is the fixture symbol. */
export function candidateIdentity(result: { file?: string; symbolName?: string; symbolType?: string }): string {
  const name = result.symbolName?.split(/\s+/, 1)[0];
  return result.file && name && result.symbolType === "function" ? `${result.file}:${name}`
    : result.file && (!name || result.symbolType === "file") ? result.file
      : `<unjudged>:${result.file}:${result.symbolType}:${result.symbolName}`;
}

type Grade = 0 | 1 | 2 | 3;
export type JudgmentRoles = { exact: readonly string[]; supporting: readonly string[]; related: readonly string[] };

export function createJudgments(universe: readonly string[], roles: JudgmentRoles): Map<string, Grade> {
  const grades = new Map<string, Grade>(universe.map((key) => [key, 0]));
  if (grades.size !== universe.length) throw new Error("Duplicate candidate identity in universe");
  if (roles.exact.length < 2) throw new Error("At least two exact implementations required");
  for (const [keys, grade] of [[roles.exact, 3], [roles.supporting, 2], [roles.related, 1]] as const) {
    for (const key of keys) {
      if (!grades.has(key)) throw new Error(`Unknown reviewed identity: ${key}`);
      if (grades.get(key) !== 0) throw new Error(`Duplicate graded identity: ${key}`);
      grades.set(key, grade);
    }
  }
  return grades;
}

function dcg(grades: readonly Grade[]): number {
  return grades.slice(0, 10).reduce<number>((sum, grade, rank) => sum + (2 ** grade - 1) / Math.log2(rank + 2), 0);
}

export function scoreRanking(ranked: readonly string[], judgments: ReadonlyMap<string, Grade>) {
  const ideal = [...judgments.values()].sort((a, b) => b - a);
  const exactCount = ideal.filter((grade) => grade === 3).length;
  if (!exactCount) throw new Error("Ranking requires an exact positive");
  const usefulCount = ideal.filter((grade) => grade >= 2).length;
  const seen = new Set<string>();
  let duplicateAt10 = 0;
  let unjudgedAt10 = 0;
  const grades = ranked.slice(0, 10).map((key): Grade => {
    const grade = judgments.get(key);
    if (grade === undefined) unjudgedAt10 += 1;
    if (seen.has(key)) {
      duplicateAt10 += 1;
      return 0;
    }
    seen.add(key);
    return grade ?? 0;
  });
  const firstExact = grades.indexOf(3);
  // Unknown candidates are not silently scored as irrelevant; do not aggregate these cases as measured quality.
  const valid = unjudgedAt10 === 0;
  return {
    ndcgAt10: valid ? dcg(grades) / dcg(ideal) : null,
    hitAt5: valid ? Number(firstExact >= 0 && firstExact < 5) : null,
    mrrAt10: valid ? firstExact < 0 ? 0 : 1 / (firstExact + 1) : null,
    recallAt10: valid ? grades.filter((grade) => grade >= 2).length / usefulCount : null,
    exactRecallAt10: valid ? grades.filter((grade) => grade === 3).length / exactCount : null,
    duplicateAt10,
    unjudgedAt10,
  };
}

// Compare the complete non-comment tree (including punctuation and leaf positions).
// Comments as extras can change parent ranges; they must never change the non-comment tokens.
function syntaxFingerprint(node: Parser.SyntaxNode): unknown {
  const children = node.children.filter((child) => child.type !== "comment");
  return children.length
    ? [node.type, children.map(syntaxFingerprint)]
    : [node.type, node.startIndex, node.endIndex, node.text];
}

/** Evaluation-only transformation for our own ASCII, marked JS fixture comments. */
export function stripBenchmarkComments(source: string): { source: string; count: number } {
  const parser = new ParserRuntime();
  parser.setLanguage(JavaScript);
  const original = parser.parse(source);
  if (original.rootNode.hasError) throw new Error("Original fixture did not parse");
  const comments = original.rootNode.descendantsOfType("comment");
  let stripped = source;
  for (const comment of [...comments].reverse()) {
    const start = comment.startIndex;
    const end = comment.endIndex;
    if (!/^\/\/ benchmark: [\x20-\x7e]+$/.test(comment.text)) throw new Error("Only ASCII marked benchmark comments may be removed");
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    if (!/^[ \t]*$/.test(source.slice(lineStart, start))) throw new Error("Benchmark comments must be standalone");
    stripped = stripped.slice(0, start) + " ".repeat(end - start) + stripped.slice(end);
  }
  const modified = parser.parse(stripped);
  if (modified.rootNode.hasError || JSON.stringify(syntaxFingerprint(original.rootNode)) !== JSON.stringify(syntaxFingerprint(modified.rootNode))) {
    throw new Error("Comment ablation changed non-comment syntax or positions");
  }
  return { source: stripped, count: comments.length };
}
