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
