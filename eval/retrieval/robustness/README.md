# CA-05 / CA-09: retrieval robustness diagnostic

This is a new opt-in retrieval benchmark, not a replacement or promotion of
the frozen Phase16C datasets, acceptance policy or CI gates. [CA-05](https://app.notion.com/p/3ff02b8c13d0819da36af478fc8a499b)
requires reproducible evaluation, task-level evidence and careful held-out
comparisons; [CA-09](https://app.notion.com/p/40102b8c13d0810baa14c52693b584f5)
requires measuring semantic profiles before promotion. This diagnostic covers
retrieval only, not agent task success, real-repo scale or all their criteria.

## Protocol (frozen before ranking)

- Three synthetic fixture families, nine JavaScript files and six task
  intents. Each intent has a named-symbol hint, a natural-language paraphrase,
  and a query with no complete source identifier. All three versions ask for
  the same operation, not necessarily the exact named declaration.
- Source-reviewed exhaustive universe: 48 identities (nine file entries,
  30 exported functions, nine parser-visible arrow expressions).
  Each intent has two direct implementations (grade 3), supporting code (2),
  general related context (1) and all other declared identities (0). File
  entries never count as exact implementation. Nested useful callbacks are
  supporting, not separate direct implementations. No source or labels
  imported from the existing frozen suites.
- Freeze manifest SHA-256
  `d58c352ffa8d9b121605f098199ae57244d4861c4c938adc642ef558ac1bb043`.
  Before **any ranking** the first graph-inventory preflight revealed nine
  existing anonymous callback nodes, which were source-reviewed and included
  in the final manifest. The benchmark then found that lexical results expose
  expanded symbol names; normalization uses the first token, matching the
  existing retrieval evaluator. No grade or corpus was changed after the
  first query results. The manifest and candidate universe are checked on
  every run, and its digest is pinned by a focused test. This is public,
  same-author development data with candidate-blind labeling, not an
  independently held private test set.
- In original source exactly six marked standalone comments contain the
  identifier-free prompts. For the controlled ablation only these comments
  are replaced with same-width spaces via JavaScript parser comment ranges.
  The complete non-comment token/tree fingerprint, including leaf positions,
  must match before and after. Index graph identities, ranges and typed edge
  fingerprint must also match all conditions. No production source/comments
  are changed. Do not extend the transform to arbitrary comments/languages.
- Actual repository index and SQLite vector store; MiniLM-L6-v2 pinned
  revision `751bff37182d3f1213fa05d7196b954e230abad9`, dimensions 384, local
  FP32 and q8 model files verified by SHA-256 before inference. Index each
  source/precision independently; no vector reuse across conditions, no
  fabricated embedding vectors, no remote retrieval/LLM judge, no SCIP.
- Graph entity lookup (an identifier lookup, **not** natural-language graph
  search), lexical, semantic, hybrid RRF and bounded hybrid + graph context.
  Evaluate the actual returned rank order, not a rewritten evaluator ranking.
  TopK=20, graph depth=2, max nodes=8, context budget=4000 estimated tokens.
  Three serial repeats after warm-up per source/precision, preserving ranking
  order in raw samples. All repeats must have identical ranks; report quality
  once per intent (six distinct per variant), not three inflated samples.

## Run

Install locked project dependencies and prepare/verify native parser artifacts
via the project's existing tooling. This diagnostic **requires already prepared
local model assets** and their installed version markers. The runtime path
should be a disposable copy of an existing `~/.code-atlas/runtime/semantic`
cache (or a cache explicitly provisioned through semantic setup in an isolated
home). If only FP32 is installed, pass `--precision=fp32`; q8 is opt-in and
requires its exact pinned asset. Missing/wrong assets fail closed, with no
network download or fallback during evaluation.

```sh
node --import tsx/esm eval/retrieval/robustness/run.ts \
  --runtime-dir=/tmp/atlas-isolated-semantic \
  --precision=both --output=/tmp/atlas-robustness-new.json
```

`--precision=fp32|q8|both` (default both); output must not exist. The runner
creates and cleans its own temporary fixture repositories; the source fixtures
are read-only. Reports include production git revision/tree, evaluator/model/
dataset hashes, runtime, index counters/timings, full ordered candidates and
metrics/latencies. An unknown top-10 candidate yields unjudged/null quality
instead of an assumed negative, or omitted denominator; incomplete judgments
and unstable rankings exit nonzero. Report remains available for diagnostic
review. Run focused tests without models:

```sh
node --import tsx/esm --test test/retrieval-robustness.test.ts
```

## Metrics and interpretation

- nDCG@10 uses exponential gain `2^grade - 1`, logarithmic rank discount,
  divided by the complete reviewed universe's ideal top 10.
- Hit@5 and MRR@10 require a grade-3 implementation. Recall@10 uses grade
  2 or 3. ExactRecall@10 separately counts grade 3. Duplicate canonical
  candidates contribute no second gain and still occupy their rank.
- P95 is nearest-rank over 18 timed observations per source/precision/variant/
  stage (six intents × three repeats). Graph lookup is separately timed on a
  loaded graph; lexical/vector stages are internal durations in the same
  production hybrid request (may overlap). Hybrid is inspector search time;
  hybridGraph is full inspector wall time including context assembly. Do not
  sum these stages or treat each as standalone CLI/MCP latency. RSS is process
  high-water for the entire harness, including model hash checks and both
  models, not per-profile RSS.
- More direct implementations or supporting results in a query are not
  necessarily better for edit tasks; ambiguity and correctness gates remain
  separate. Report original and stripped results rather than treating
  documentation as intrinsically harmful.

## Initial v1.11.0 development baseline (2027-01-01)

Exact production revision `c5bdd3f3b0e8af52bee8bd25004303fbf3274414`,
tree `0255a5d3428605b8ebdd42e01bbf8bc8821fb67f`, Apple M1 Pro ARM64,
Node 24.21.0, locked dependencies, parser package verification all targets.
All four independent actual indexes contained 39 vectors and identical graph
fingerprints. 1,080 stage observations; all within-run repeats deterministic;
every top-10 result judged. A separate fresh run produced identical top-10
orders and quality; one lexical query swapped positions 16/17 outside the
scoring cutoff, so full cross-run rank determinism is not claimed. JSON report SHA-256
`125af77ad8b71e656a94fd63fc9db48246f94af8b4aea5d13a205cf53f51079b`
(raw report preserved separately). Initial report had an evaluator identity
normalization error, not a ranking change; final report has complete coverage.

Identifier-free queries, means over six intents:

| Precision / source | Stage | nDCG@10 | Hit@5 | Recall@10 | MRR@10 | P95 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| FP32 original | Lexical | .410 | .833 | .475 | .467 | 2.30 |
| FP32 original | Semantic | .755 | 1.000 | .817 | .889 | 5.25 |
| FP32 original | Hybrid | .663 | 1.000 | .719 | .806 | 5.30 |
| FP32 comment-free | Lexical | .285 | .333 | .336 | .357 | 2.25 |
| FP32 comment-free | Semantic | .655 | 1.000 | .850 | .569 | 4.93 |
| FP32 comment-free | Hybrid | .602 | .667 | .831 | .520 | 4.98 |
| q8 original | Semantic | .754 | 1.000 | .817 | .889 | 4.23 |
| q8 original | Hybrid | .662 | 1.000 | .719 | .806 | 4.28 |
| q8 comment-free | Semantic | .654 | 1.000 | .808 | .597 | 4.42 |
| q8 comment-free | Hybrid | .605 | .667 | .831 | .524 | 4.46 |

The identifier-control graph lookup found an exact relevant symbol within
five on every case, but no paraphrase/identifier-free results (expected for
this API). On this fixture graph-expanded context had no top-10 quality
gain over hybrid while adding wall time. On identifier-free prompts, removing
comments reduced lexical and semantic ranking quality; semantic still found
an exact implementation within five on all six intents, and hybrid was
worse than semantic alone on this sample. Q8 was similar but not uniformly
better: stripped semantic Recall@10 fell .850 → .808; its p95 was 4.93 →
4.42 ms. No general speed or quality win, automatic model/reranker change,
graph engine replacement, or tighter gate is justified. Re-run across
independently labeled, genuinely held-out repos before proposing those changes.

Research motivation:
[Hidden Positives](https://arxiv.org/abs/2612.33656);
[Beyond Single Positives](https://arxiv.org/abs/2612.12460).
