# CA-01 opt-in MCP context qualification

Target: master `d2570bd789095d82442ff332beb36a5ddd998194`. Date: 2026-10-21.
**Release decision: NO-GO.** Policy B (approved zero-regression with baseline debt)
is recommended conditionally and has not been approved. No remote candidate CI,
commit, PR, merge or release is implied by these local measurements.

## Contract

The optional `response` property supports compact/focused/full, section and relation
projection, `maxOutputBytes` for the complete MCP CallToolResult (text plus
structuredContent), approximate `maxOutputTokens`, per-top-level-collection
`pageSize`, and signed query/generation/snapshot-bound continuation cursors.
Without `response`, the existing handler and legacy payload path are unchanged.
Projection does not reorder retrieval ranking. Clients can request full evidence
or follow continuation; smaller results may grow because explicit metadata costs
bytes. Tokens are estimates, not model-specific guarantees.

## Local evidence

Original focused MCP/Phase16C suite: **54 pass, zero failures/skips**. Baseline
full suite: 1435 tests, 1384 pass, 48 fail, 3 skip. Original CA-01 candidate:
1446 tests, 1395 pass, 48 fail, 3 skip. Full assertion/error/cause-tree comparison:
48 equivalent, zero added/removed/changed failures. Strict green-suite gate FAIL.
The CI tooling unit adds its own tests; counts must be measured per revision,
Node and platform, never pinned to 48 as a universal expected count.

Existing baseline failures: 33 workspace framework-version certification mismatches;
3 stale facts-version assertions; 2 fact-ID/scope contract mismatches; 1 export-star
omission; 1 missing variable-symbol/chunk case; 5 missing caller-identity/call-edge
cases; 2 partial-facts/framework publication-policy conflicts; 1 fallback-counter
expectation. Owners are the workspace reader, version contracts, ECMAScript facts,
graph resolver and indexing/publication subsystems. Scope ownership and intended
fallback policy need maintainer decisions; no assertions or graph semantics were
changed. Complete historical evidence stays local, unchanged. An approved debt
register and exact-candidate supported CI evidence are still required.

Legacy parity: 11 complete payload comparisons (only volatile root inspection
metrics excluded), plus schemas/annotations after removal of the optional response
property. React/Vite source indexes successfully. The deep fixture persists 24
nodes and 23 declared call edges; it qualifies SQL hydration/traversal and nonempty
continuation, not parser inference. Tests exercise budgets/Unicode, deterministic
ordering, malformed filters, signed cursor mismatch/expiry/restart, concurrent
clients and index-generation invalidation.

Real semantic evidence: cached Xenova/all-MiniLM-L6-v2 revision
`751bff37182d3f1213fa05d7196b954e230abad9`, dimension384; production OpenAI-compatible
provider path backed by actual local inference. Nine requests embedded ten texts;
identity/ranking/fusion scores agree across four modes. SDK cancellation/timeout
and recovery pass, but synchronous SQL/projection is not preemptible and provider
work may finish after client cancellation. No model download is needed for offline CI.

## Same-target benchmark

Node22.23.2/macOS arm64, identical dependencies/parser payload, fixtures and retrieval
configuration; 12 samples after warmup. Bytes include text and structuredContent,
not JSON-RPC framing. Token estimates use serialized UTF-16 length/4.

| Workload | Legacy bytes | Focused bytes | Reduction | p50/p95 ms legacy | p50/p95 ms focused | SQL legacy/focused |
| --- | ---: | ---: | ---: | --- | --- | --- |
| large lexical | 887978 | 152360 | 82.8% | 18.67/26.07 | 17.85/19.83 | 56/66 |
| hybrid fallback | 1781308 | 157978 | 91.1% | 21.51/26.33 | 19.04/20.73 | 58/68 |
| repeated stages | 860359 | 106780 | 87.6% | 14.01/14.96 | 13.34/14.25 | 9/19 |
| real React | 143632 | 23844 | 83.4% | 15.66/17.29 | 16.27/18.22 | 56/66 |
| small symbol | 1834 | 2334 | -27.3% | 16.35/18.58 | 16.20/17.63 | 56/66 |
| empty | 348 | 1046 | -200.6% | 18.49/24.20 | 15.51/16.58 | 56/66 |

Ten extra SQL executions remain: two fresh generation reads. Reusing an immutable
SQLite reader missed generation publication without WAL; correctness took priority.
Complete-window fast path avoids unused canonical continuation serialization.
Alternating same-payload projection median focused1.079→0.564ms, full4.877→2.600ms
(60 samples) is historical profiling evidence, not retrieval latency or an SLA.
Fresh-process large lexical high-water RSS: legacy244144KiB, focused231920KiB,
full240080KiB; includes initialization/warmup, not exact response allocation peaks.
No general latency or memory guarantee is claimed.

## Compatibility and remaining gates

PASS, scoped: SDK in-memory, built/packed stdio, clean npm consumer, macOS arm64,
Codex native and OpenCode2.1.0 actual legacy/focused MCP invocations. OpenCode's
correct v2 configuration uses mcp.servers; a later agent refusal despite discovery
shows selection variability. Native OpenCode custom byte-budget transmission was
not proven; separate SDK/packed proofs enforce budgets.

Claude2.1.303 initialization/discovery passes (41 tools); live invocation NOT RUN
because its configured localhost model gateway refused connections. A prior
native CLI startup automatically wrote global bookkeeping despite no-session-
persistence. No full delta was proven. This preparation never launches native
agents or accesses their settings; future runs require isolated native state.

Linux x64/glibc packed smoke passes on Node22.23.3 Debian12/glibc2.36 under x64
emulation. It is not full remote Linux or Node24 qualification. Certified tuples:
darwin-arm64, darwin-x64, linux-x64, win32-x64. Alpine/musl arm64 is outside that
matrix. Windows/macOS x64/full remote matrix and candidate CI remain NOT RUN.
Cursor is unavailable. No waiver, Done status or merge approval has been granted.

## Reproduction

Build first: `npm run build`; typecheck: `node_modules/.bin/tsc --noEmit`; lint:
`npm run lint`; offline context: `CODE_ATLAS_EVAL_OFFLINE=1 npm run eval:context`.
Use the repository's pinned Node22/24 and parser-distribution preparation.

Original focused checks:

```sh
node --import tsx/esm --test test/ca01-mcp-response.test.ts test/ca01-response-budget.test.ts test/ca01-mcp-stdio.test.ts test/ca01-qualification.test.ts test/phase14g-mcp-response-efficiency.test.ts test/phase15e-mcp-metadata.test.ts test/phase16c-a-metrics.test.ts test/phase16c-a-dataset.test.ts test/phase16c-b1-lexical-ranking.test.ts test/phase16c-b1-hybrid-ambiguity.test.ts test/phase16c-b3-owner-aware-lexical.test.ts
node --expose-gc --import tsx/esm eval/mcp/benchmark.ts artifacts/ca01-benchmark.json legacy compact focused full
node --import tsx/esm eval/mcp/legacy-parity.ts BASELINE_ROOT
```

BASELINE_ROOT must be an explicitly prepared clean checkout of the pinned target
with matching installed dependencies/parser payload; the parity script shares
fixtures across both servers. It requires no hidden sibling worktree. Optional
real-provider replay uses `eval/mcp/semantic-qualification.ts` with a pre-populated
`artifacts/semantic-runtime` model cache; allowRemoteModels=false. Do not interpret
a missing model cache as an offline-contract failure. Raw sessions, caches,
models, tarballs, databases and CPU dumps are intentionally not source-controlled.

Opt-in relation responses expose `output.resultCounts.beforeFilter` and
`output.resultCounts.afterFilter` for the handler's bounded result window, before
pagination. `totalReturned` counts only `results` in the current page, including
zero after full filtering. These counts are not repository-wide totals. Calls
without response options retain the legacy handler contract.

## Integration target requalification (PR #42, 2026-11-26)

The maintainer requested the next qualification run against current master
`eeb5a33584f19af71871c7e09c21a6e21cf7c111` after reviewing the Linux Node 22 migration evidence from
candidate `52a70f50b6135bcf4ca474143f583b2404fc606b`, run 45756053010, artifact 15088375819.
That artifact reports 1,575 candidate tests: 1,572 pass, zero fail, three skip;
raw missing identities 10, reviewed missing identities zero, no added/changed
failures or new skips, reviewed differential PASS. This approves proceeding with
integration-target qualification, not merge, release, or a baseline-debt waiver.

The eight-cell CA-01 matrix now uses that exact integration base and candidate
HEAD. The frozen comparator remains unchanged. Only Linux x64 Node 22.23.3 may
apply the ten exact source-blob-bound mappings from the reviewed manifest; raw
and translated reports are retained. Other tuples must pass the raw comparator
until separately reviewed. Every tuple must also pass strict candidate green,
focused contracts, unchanged full-payload legacy parity against the integration
target and packed consumer checks. No baseline artifacts or historical v1.7.0
protected attestation inputs are replaced. The legacy parity script's default
continues to require the historical frozen target.

**Current decision: NO-GO.** Fresh matrix evidence is pending; macOS Intel ONNX
upstream acquisition remains blocked. Historical evidence above is retained.

### Legacy inspection budget compatibility

Integration-target artifact 15097459691 (run 45774802851) captured all 11 MCP
legacy cases. After excluding the existing volatile timing metrics, only
`inspect_retrieval` differed, at `retrievalOnly.tokens`, `withGraph.tokens`,
and `finalContext.tokens` (2069 versus 3932 for the 4000-token workload).
The prior algorithm conservatively charged the already-selected context twice.
Preserve that selection only for MCP inspection requests without `response`;
explicit compact/focused/full modes and all ordinary core budget callers use the
corrected whole-context policy. No parity assertions or captured baseline payloads
are altered. A separate regression checks both policies and their MCP routing.

### Portable Intel source availability (2026-11-27)

Candidate `bbcfd11996306749b122c31159e7ac8beffa5a30`: 9/10 workflows passed. The Phase14B integration
qualification passed all eight native OS/Node cells, current-master differential
passed all four cells, and Linux/Windows/macOS ARM64 portable builds passed.
Portable run 45793054204, job 139832471643, failed before the Intel ONNX build:
repository and pinned-commit API requests returned 404, Git upload-pack 401.
The upstream outage is independently reported in ONNX issue #8842 (opened
2026-11-17). Its cause is not verified.

Source recovery keeps official upstream first. If a maintainer has independently
reviewed a trusted, publicly readable GitHub copy of the exact ONNX source,
set repository Actions variable `CODE_ATLAS_ONNX_SOURCE_MIRROR` to its
credential-free HTTPS Git URL. Both portable and release packaging can use that
explicitly configured fallback; all commit/version/submodule checks, native
build flags, binary validation, cache keys, and release gates remain unchanged.
Do not set it to a randomly discovered mirror. No mirror is configured or
verified by this change. The original Git origin and pinned submodule sources
remain authoritative, and an unavailable submodule is still a hard failure.
Offline recovery tests cover upstream success, exact fallback, wrong commit,
unconfigured fallback, invalid URL and missing submodule. Native Intel build
remains blocked until trusted exact source is accessible. **NO-GO.**


### Source recovery candidate review (2026-11-30)

PR #42 exact HEAD `3a702185bacb3804fde4e46fda056310bc4b5ced`: current-master differential
run 45925733528 now PASS on rerun (Windows Node 22 job 140344750035).
The original job 140266494389 failed
`phase17c-c-scheduled.test.ts:143` (undefined catalog entry).
The same test passed in the exact-head native matrix; artifact 15167247526
reports 1584 tests / 1581 passed / zero failed / three skipped and zero
missing reviewed identities. Root cause of the intermittent failure is
not established. Retain the original failed-run evidence; do not treat
rerun success alone as a fix.

Official ONNX source commit endpoint still returns 404. For the pinned
1.30.0 release, the Microsoft.ML.OnnxRuntime 1.30.0 NuGet metadata
(https://feed.nuget.org/packages/Microsoft.ML.OnnxRuntime/1.30.0) independently
identifies commit `f2c39fe2f838cf35ce7da92824f5a5e3ee6e88a7`.

Reviewed source transport candidate:
https://github.com/Bradley01429/onnxruntime.git.
The mirror owner reports a pre-outage clone in ONNX issue #8842; this is
a claim, not an official endorsement. ONNX maintainers warn that third-party
repositories and binaries are not associated with their project.
Read-only GitHub API checks on 2026-11-30 found:
- Exact commit and v1.30.0 tag agree with the independently published pin.
- GitHub reports commit signature verified=true, reason=valid.
- Commit tree `6b84a1b42d42b515460b1d502fe6d30b9b2964f8` and VERSION_NUMBER 1.30.0.
- Pinned .gitmodules uses the original HTTPS upstream repositories.
- All three top-level gitlink commits were found in those original upstreams:
  onnx/onnx `2bb50465112feca9003e1ed654d77f01ff1415ca`,
  google/libprotobuf-mutator `7a2ed51a6b682a83e345ff49fc4cfd7ca47550db`,
  emscripten-core/emsdk `c0bb220cb6e6f4e0fabb6f6db9efd53390ef5e56`.

Use this specific, reviewed source transport candidate only in read-only-permission
PR portable smoke, with the official source first and explicit repository
variable taking precedence. No third-party prebuilt binaries are consumed.
Check the exact pinned commit, root tree, version, clean tracked worktree and
recursive submodules before native build. Use an isolated smoke cache namespace
so the temporary qualification route does not seed the release cache.
All build flags, platform coverage, package smoke and regression checks remain
required. Remove the temporary PR fallback when official source is available.
The release workflow still requires the explicit maintainer-approved mirror
variable when upstream is unavailable; no repository variable or publication
authorization is changed here.

Limitations: local Git transport remains DNS-blocked, so actual mirror fetch,
recursive checkout and native build have not yet been demonstrated. The mirror
is not official; API signature/commit checks are evidence of the pinned
source identity, not a security audit of ONNX or its build-time dependencies.
PR qualification must pass on the new exact HEAD. Merge/release decision remains
NO-GO until the outstanding gates and intermittent-failure disposition are met.

### Post-PR #42 integration-target requalification (2026-11-30)

Maintainer authorized continuing on exact current master `e36d47ceeed2c617d3a5417d5a8ec65f9570b582`.
Diagnostic candidate `fe29a0df4c840b72d1e8c4046819186f668e25de`, [run 46372293780](https://github.com/caongocquy/code-atlas/actions/runs/46372293780), artifact 15354933447, Linux x64 Node 22.23.3: baseline 1584 tests / 1581 pass / 3 skip; candidate 1592 tests / 1589 pass / 3 skip. Both strict green, raw differential PASS; zero new/changed failures, missing identities, new skips or cancellations. No migration was needed.

The integration matrix now pins this exact SHA in the checkout, PR-base guard and explicit legacy parity option. All eight cells must pass the original raw comparator with both full suites strict green, focused contracts, complete legacy payload parity and packed MCP smoke. Comparator, runner and reporter sources must match the base. The old source-bound migration manifests remain historical evidence and are not applied to the new comparison. The default legacy parity target, v1.7.0 protected attestation and frozen comparator remain unchanged. No Policy B waiver, release, merge or independent attestation authorization. Matrix evidence is pending on the new candidate.
