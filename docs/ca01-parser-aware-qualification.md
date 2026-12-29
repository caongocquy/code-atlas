# CA-01 parser-aware proposed-target qualification (non-release)

The approved local design binds **only** baseline `f964edad4bec4b6eee8c6979c47c89f5a4ca8f92` and parser candidate `743fe5299d40de8b2f649c1c947f292e58fd3a77`. These are immutable tested product revisions; the workflow/control commit is separate. The existing same-target CA-01 qualification and its historical legacy parity target `c2aba29...` remain unchanged and are **not satisfied** by this workflow. No historical repin, policy waiver, merge or release authorization is implied. Historical legacy payload parity is NOT_RUN here; the new scope is explicitly role-specific parser source/payload equality and existing focused/packed MCP contracts.

The approved routing disposition (2026-12-28) makes the parser-aware workflow the
CA-01 integration path for this exact pair only. Phase 14B retains its existing
CA-01 path matcher; matching PRs select the reusable parser-aware workflow only
if their base and current remote master equal the pinned baseline, the pinned
candidate is an ancestor, and the tree differs from reviewed control revision
`9cd91aacbafa7b44c96a0849dfe6e5411a0f8202` only in the five routing/controller
files. A master push is eligible only if its before revision is the pinned
baseline, its head is current remote master, baseline is an ancestor, and the
same exact tree constraint holds (including squash merge). Manual dispatch
still requires pinned current master and candidate ancestry, with the same
control constraint. All other matching changes retain the historical path,
including ordinary feature-branch pushes. Missing anchor or unreviewed paths
cannot select parser-aware qualification. The preflight repeats the routing
check rather than relying on the caller. There is no duplicate standalone PR
run. Manual dispatch requires the workflow to be registered in GitHub first. No tag, publish, or release trigger. New product revisions require a new reviewed target, not a hidden ref change. The historical v1.7.0 workflow regression test is an allowed control-only path because its CRLF proof reads the immutable historical candidate lockfile instead of the current PR checkout; historical commit, lockfile digest and comparison policy are unchanged.

Two calls to the existing native/assembly workflow independently build all four native targets for each exact role; artifact namespaces are `ca01-pa-baseline-` and `ca01-pa-candidate-`. Existing callers use the empty default namespace, so their resolved artifact names, scripts, target pins and all gate behavior are identical. Each of eight native platform × Node cells checks exact source revisions, unchanged lock/comparator/recorder bytes and role-specific universal parser manifests and binary/checksum/machine validation before restoring/building. All source tarball provenance, library source manifests, non-native hashes and native target/file format inventories must match, except the reviewed JS scanner and package grammar identity changes. Independently compiled binaries need not be bit-identical; their own respective manifest checksums and provenance are mandatory. A mismatched role cannot be used. No model weights are downloaded for this offline qualification.

Each cell must pass locked installs, build, typecheck, lint, focused contracts for both roles, both full strict recorded product suites, and freshly installed packed-candidate MCP smoke. Raw frozen comparator result and exit are preserved without edits; current exact candidate raw result must be red only for eight observed location shifts: four in `ca03-jsx-reserved-keywords.test.ts` (+6) and four in `phase14a-indexing.test.ts` (+70). Registry binds both exact source git blobs, exact names/nesting/old/new locations and pair digests. The existing audited migration helpers operate on a copy, never change errors or dispositions, and the original comparator runs again. Extra missing identities, removed/duplicate/ambiguous tests, new/changed failures, skips or todos, changed source or runtime, incomplete inventory/evidence, signal/nonzero suite exit all reject. Original raw records remain independent. The eight cell result is a new parser-aware qualification only; the historical gate remains unchanged, and explicit merge/release approval is still required.

Local controller tests: `node --test test/ca01-parser-aware-qualification.test.mjs`. The controller has no added dependencies. Local evidence replay from the independently recorded exact Node24.21.0 suites demonstrates the eight exact moves; genuine Node22.23.3 failure evidence rejects. Neither replay is a fresh hosted matrix run. The original legacy parity contract intentionally still rejects this baseline. The new workflow adds 8 native builds, 2 universal assemblies, 8 paired test cells (16 full suite executions), plus preflight/summary. Actual runtime and availability depend on native runners and dependency CDNs; each native build limit is 120m, each assembly/cell 180m. Both native and test matrices use fail-fast false; no retries outside existing locked dependency install retry rules. Raw artifacts retained per cell; any incomplete cell leaves summary unqualified.

## Observed qualification evidence (separate from hosted status)

For exact control revision `9cd91aa`, GitHub Actions run
[52252137559, attempt 2](https://github.com/caongocquy/code-atlas/actions/runs/52252137559/attempts/2)
has seven successful cells and a canceled darwin-arm64 Node 22.23.3 job
(161626845552, no steps). Its hosted summary did not pass.

The owner separately approved a physical Apple Silicon Mac run of the missing
cell. On macOS 27.2.1, Node 22.23.3 and pnpm 11.22.0, both exact builds,
typechecks, lints and 62 focused tests passed per role. Baseline full suite:
1,700 pass, 0 fail, 3 skip; candidate: 1,705 pass, 0 fail, 3 skip. The raw
comparator rejected exactly eight reviewed identity moves; translated comparison
passed with no added, changed, equivalent, or removed failures and no changed
or new skips/todos. Both actual CI role packages were checksum-verified;
candidate packed MCP compact/focused/full passed, including invalid budget
rejection. Raw compact physical proof SHA-256:
`db824efc0083a6463b94a146b553b7278e0ca3aa4a8e9d6e1f0cafc2b9bfda78`.
Seven-hosted-cell raw proof SHA-256:
`32ffddb55808a357c3033a3e54abdd1b4306729a09e33ec0a28d36356f0c7f01`.
The evidence is retained separately, not embedded into source control. It
does not mark a hosted job green or grant release authority. The new routing
still requires fresh hosted cells and its summary retains the original
all-eight success requirement; historical qualification and legacy parity
remain independently unchanged and NOT_RUN for the new product pair.
