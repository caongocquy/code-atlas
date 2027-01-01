# Indexing performance baseline (CA-08)

Run against an already built CLI or an isolated installation of the exact npm tarball (no reinstallation of the user's global CLI needed):

```sh
node eval/indexing/run.mjs --cli /path/to/code-atlas/dist/cli.js --output /tmp/atlas-index-perf.json --modules 64 --cold 3 --sync 20 --profiles graph,fp32,q8
node --test test/indexing-performance.test.mjs
```

## What is controlled

- A deterministic synthetic TypeScript/TSX fixture with two source files per module, an export barrel and a React package manifest. At 64 modules there are 129 graph source files. The report records fixture/source-edit hashes, runtime, CPU, RAM and CLI entrypoint SHA-256. Capture source commit and package integrity separately. `--modules` permits a larger/smaller fixed workload (1–500).
- A new temporary repository for each cold repetition; all three workloads invoke the actual CLI with `--json --skip-git --diagnostic-timings`. Each cold repetition allocates its share of the requested sync repetitions. Each pair starts with a no-op, then changes exactly one TSX body literal to unique, same-size bytes. Reverting to previously seen bytes would hit the facts cache and confound the uncached one-file edit.
- `graph` means graph + lexical, no semantic; `fp32` and `q8` use separate built-in local provider setup on separate scratch repositories. Model provisioning/probe runs *outside* timed indexing. The report records setup identity/configuration separately. Cold means no index/database and a fresh CLI process, **not** a cold OS or model-download cache. A shared temporary HOME within the invocation permits normal cached model reuse, and no existing user cache/config is changed. The child PATH is restricted to the Node executable directory; no project-installed SCIP package or external tool is intended. Do not treat a model switch on an already indexed repository as a no-op.
- The harness validates actual published generation IDs, source file count, change set and work counters before accepting a measurement. No-op must retain its generation, parse/embed nothing and issue zero storage transactions; a changed file must publish a different generation. Semantic cold/edit must actually embed, not silently fall back; semantic no-op must reuse. Diagnostics in the JSON output and stderr must agree. Failures stop the run rather than entering a percentile sample.
- Releases and candidates can be compared using the same fixture sizes, profiles, runtime, dependency versions (capture `npm ls --all --json` or the frozen lockfile), package provenance, machine and harness. Use an idle machine; do not run competing benchmarks concurrently. The harness deliberately does not set OS caching policy or modify the CodeAtlas index implementation.

## Metrics and limits

Raw samples include end-to-end process wall time, CPU user/system time and process high-water RSS (`process.resourceUsage().maxRSS`, KiB, includes Node's in-process threads, **not** separate child processes), diagnostics and full work counters. `diskBytes` measures the logical bytes of the generated `.codeatlas` directory after each command exits; not physical allocation, I/O bytes or a peak during publication. The report includes all stage timings, including `unattributed`; stage timings can overlap, and wall time also includes CLI startup, serialization and shutdown.

Summaries use nearest-rank p50/p95/max, without suppressing outliers. A phase present in only some samples lists its observed count; missing phases are not filled with artificial zeros. With three cold samples, p95 is the maximum, not a stable tail estimate. Twenty warm samples per workload is a preliminary tail estimate, not a statistical SLA. The graph fixture and same-size body edit are representative of a narrowly controlled indexing scenario, not a claim about a private app, all language/framework stacks, large real repositories, SCIP/Git-driven paths, GPU, or concurrent agents. The experimental external Rust runner is not used by these profiles; its child RSS, provisioning and correctness must be measured separately.

For correctness and CI, keep the existing frozen graph/lexical/retrieval gates unchanged. This opt-in benchmark is evidence, not a host-dependent timing threshold in CI. CA-08's broader acceptance (real small/medium/large repos, rename/delete/branch and post-commit catch-up, actual disk I/O, resource guardrails, cross-platform measurements, quality/clean-rebuild equivalence) remains open. Target improvements are hypotheses until paired measured evidence supports them.

This command creates and cleans only its own scratch repositories, temporary model/cache home and temporary files. The specified output file must be new (exclusive write); do not put the report inside an indexed repository. Semantic setup requires network for uncached pinned model assets. The default profile is graph-only, for no download.

## Measured Windows baseline and incremental experiment (2027-01-01)

Physical Windows x64 (10.0.26300), i5-14400F (16 logical CPUs), 32 GiB RAM,
Node 24.18.0, published CLI 1.11.0 at
`c5bdd3f3b0e8af52bee8bd25004303fbf3274414`. These are controlled synthetic
measurements, not results from a private application repository. Raw reports
were preserved on the test host; transfer of those reports is pending.

### Released CLI: 129-source fixture

Three cold runs and twenty no-op/edit runs per profile; fixture SHA-256
`1f7192bce5b94ce68edb278e124d30f256ad4628f2e0b558593ff40ffd7233ce`.
Both semantic profiles verified pinned MiniLM revision
`751bff37182d3f1213fa05d7196b954e230abad9`, 384 dimensions.

| Profile | Workload | Wall p50/p95 (s) | CPU p50 (s) | Peak process RSS max (MiB) |
|---|---|---:|---:|---:|
| Graph + lexical | Cold | 2.27 / 2.30 | 1.92 | 116.4 |
| Graph + lexical | No-op | 0.89 / 1.10 | 0.72 | 79.1 |
| Graph + lexical | Edit | 1.37 / 1.57 | 1.14 | 111.6 |
| FP32 | Cold | 12.19 / 12.63 | 29.48 | 408.7 |
| FP32 | No-op | 0.94 / 1.07 | 0.73 | 79.5 |
| FP32 | Edit | 4.06 / 5.07 | 7.98 | 281.2 |
| q8 | Cold | 10.72 / 11.16 | 25.98 | 288.0 |
| q8 | No-op | 0.99 / 1.31 | 0.84 | 106.4 |
| q8 | Edit | 3.78 / 4.34 | 7.70 | 205.9 |

Each semantic cold run embedded 256 units, each semantic edit embedded one.
All 60 no-ops reused their generation with zero parsing, embedding or storage
transactions (scan/hash still ran). Semantic-build p50 was 8.95 vs 7.48 s for
cold and 1.20 vs 1.01 s for edit. Setup excluded; one FP32 cold measured
approximately 2.97 s, showing substantial host variability. Rust was not
measured on this host. No general q8 acceleration or default change is claimed.

Raw `baseline-all.json` SHA-256:
`22f3b427abdfae4d7b39126147db51ad063ab32f062ef67006383ac19bb79298`.

### Candidate: bounded source rereads only on changed sync

The all-path prototype was rejected because cold results were mixed/slower.
The narrower candidate preserves the cold, no-op, reindex and config-only
paths and overlaps at most eight reads on a compatible, source-changed sync.
It drains started reads before cancellation or error handling, preserves
input order, and retains the existing source-hash guards.

Graph-only paired A/B: 513 sources, fixture SHA-256
`42731f6cfb079733ffdb84f1f25828afde66067b678b2e038846db4630ed9f3d`;
three cold and twenty no-op/edit samples each, alternating pairs. Only the
compiled indexing-pipeline module was substituted in the same isolated npm
runtime; the released module was restored afterward. Release module SHA-256
`918ce9e42fa77835d3b98eb8d70384b9c575fe8f868f7d3aa26d6a2550758e19`,
candidate module SHA-256
`b8911e0b8480e2e81cea8794feae9e20b64ad0944119ed4ef05ba4a5c35744ba`
from source `da5be4118cdaa89484f4990372f3100f29f9e687`.

| Workload | Released wall p50/p95 (s) | Candidate wall p50/p95 (s) | RSS max, released → candidate (MiB) |
|---|---:|---:|---:|
| Cold | 7.23 / 7.26 | 6.76 / 6.78 | 243.9 → 256.1 |
| No-op | 1.35 / 1.50 | 1.34 / 1.44 | 100.4 → 100.2 |
| Edit | 2.81 / 3.06 | 2.44 / 2.53 | 177.8 → 177.2 |

Edit p50 improved 13.0% and p95 17.4%; internal p95 2.167 → 1.683 s
(-22.3%). The `parseFacts` phase p50/p95 fell from 776.5/844.0 to
452.0/489.9 ms (-41.8%/-42.0%). All paired counters, change lists and graph
counts matched. The source regression test compares the full canonical graph
and graph/lexical capability states against a clean reindex (not the full
lexical payload). Cold/no-op code paths are unchanged; observed elapsed/RSS
differences are variability rather than an acceleration claim. The proposed
20% cold/30% edit targets have not been established.

Raw `conditional-read-pair.json` SHA-256:
`01473e019f4480bfe21c8923fbc77f92119f0c96083678bbdfe68b370f313465`.
Discarded all-path prototype `bounded-read-pair.json` SHA-256:
`afa813fc903623194688d7b862ab54939d113f4217c14341dac605b5e46d3f89`.

### No-op profiling follow-up

Separate 1,001-source graph-only fixture: four uninstrumented no-ops took
1.58–1.69 s wall, 0.82–0.92 s pipeline, with 0.47–0.50 s unattributed. Three
method-instrumented observations measured active graph loading at 44.7–47.2 ms
and inclusive framework validation at 22.5–26.5 ms. Neither dominates the
unattributed time; do not weaken provenance and snapshot guards to reduce it.
Raw `profile-noop.json` SHA-256:
`a8250ddfa728b07170fa41f0a71e55d5370350ac5ca7b8c910377eced25073a4`.

### Independent macOS ARM64 paired check

Apple M1 Pro/32 GiB, Node 24.21.0, same 513-source graph fixture and same
compiled module SHA-256 pins above. The combined built CLI ran serial
alternating A/B pairs (3 cold and 20 no-op/edit samples per variant); only
the indexing module was swapped and the candidate module restored afterward.
Independent raw comparisons confirmed identical work counters, change lists,
and graph counts for every paired sample.

| Workload | Released wall p50/p95 (ms) | Candidate wall p50/p95 (ms) | RSS max, released → candidate (MiB) |
|---|---:|---:|---:|
| Cold | 1383 / 1405 | 1391 / 1399 | 272.7 → 272.0 |
| No-op | 254 / 262 | 253 / 260 | 101.1 → 100.3 |
| Edit | 683 / 705 | 670 / 684 | 195.2 → 200.9 |

On this host the edit wall p95 improvement was approximately 3.0%, much
smaller than on Windows; `parseFacts` p95 fell from 153.2 to 136.2 ms
(11.1%). The edit RSS maximum increased approximately 2.9%; the target
of no RSS increase has not been demonstrated. This is an I/O overlap
optimization, not a general engine speedup. Cold/no-op are unchanged code
paths and small timing differences are not interpreted as gains.

Raw summary `mac-pair-summary.json` SHA-256:
`46173341b7066bb832d1e0a48b33982d2ea4c9cf5cb5d4756b6e8662e882eea2`.
