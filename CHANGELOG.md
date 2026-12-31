# Changelog

All notable changes to CodeAtlas are documented here.

## [Unreleased]

## [1.11.0] - Unreleased

### Added

- Default to six everyday MCP tools; set `CODE_ATLAS_MCP_MODE=advanced` to expose the complete 41-tool surface. Keep existing tool schemas and annotations for shared tools.
- Apply a configurable 512 KiB source-file scan cap and scoped nested `.gitignore` rules. Report skipped files and exact counts; compact status bounds the sample while full detail remains available.
- Opt in to pinned MiniLM INT8 semantic search with `semantic setup --provider builtin-local --precision q8`; verify model assets and keep precision-specific index identities. FP32 remains the default.
- Provide a source-only experimental Rust ONNX embedding worker for macOS ARM64, Windows x64, and Linux x64 with explicit runner trust, FP32/INT8 support, and cooperative cancellation. Native binaries are not bundled in this release.

### Performance

- Bound concurrent source hashing without changing deterministic result order, cancellation, or error handling.

### Fixed

- Keep interactive indexing progress animated during synchronous work, with a responsive compact CLI wordmark and refreshed terminal-output renders in the README.
- Detect Antigravity Desktop from an existing valid AGY MCP configuration and accurately label connected integrations.
- Sequence GitHub Release creation after successful npm publication and verify the exact registry version and Git commit. Route verified release-tag diffs against their first parent instead of unrelated historical changes.
- Reuse verified trusted-master Intel ONNX artifacts only when the complete pinned recipe and payload match; retain the release-only cache and full source build on a miss.

## [1.10.1] - 2026-12-31

### Added

- Support Antigravity MCP configuration with `code-atlas connect agy` and automatic detection in `connect --all`. Preserve unrelated configuration, support user and project scopes, and allow reconnecting stale or disabled entries. (#72)

### Performance

- Group similarly sized chunks for the built-in local embedding provider to reduce ONNX padding without changing result associations.

### Fixed

- Show actual indexing stage boundaries, bounded file and embedding progress, and elapsed waits in interactive terminals; yield between semantic batches so queued cancellation stops before the next batch.
- Reject unsupported indexing options and extra repository paths before scanning, with a suggestion for `--diagnostic-timing`.
- Compare newly created branch pushes against their verified master merge base rather than unrelated historical commits when routing CA-01 qualification.
- Hide unconfigured reranker status in the human CLI while retaining the JSON and MCP contracts. (#72)
- Avoid scanning a repository during semantic status when the index database does not exist, preserving freshness checks for existing indexes. (#72)

## [1.10.0] - 2026-12-30

### Performance

- Reduce repeated resolver diagnostics and generation-wide lookups, key graph assembly and evidence membership, and avoid repeated canonical serialization. These changes reduce redundant indexing and synchronization work while retaining the existing resolution rules and graph identity. (#70)
- Reuse validated graph and framework evidence for no-op syncs and fact-identical edits; fall back to full resolution when the facts or topology change. (#70)
- Bound React/Next framework lookups and persist framework records without oversize aggregate JSON payloads. (#70)

### Fixed

- Support cancellation of indexing and synchronization with Ctrl+C, surface scoped progress, preserve the last valid generation and release the writer lock so a later retry can succeed. (#70)
- Repair TypeScript and TSX import-type grammar handling with pinned native parser patches; refresh derived evidence when affected parser identities change. Malformed input continues to be reported as partial rather than publishing invalid framework evidence. (#70)

## [1.9.0] - 2026-12-29

### Added

- Discover statically proven JavaScript assigned callable names in lexical search, without changing canonical symbol identities or embedding content. Existing indexes refresh their lexical projection on sync. (#67)
- Add an experimental, opt-in packed semantic vector sidecar (`CODEATLAS_VECTOR_SIDECAR=1`). SQLite remains authoritative; missing, stale, unsupported, or damaged sidecars fall back to existing vector search. Default model, ranking, and storage behavior are unchanged. (#67)

### Fixed

- Correct scoped JavaScript automatic semicolon insertion for bare declarations followed by supported newline expression statements, including array literals, parenthesized expressions, and regex literals. Parser identity changes mark affected JavaScript indexes stale and refresh derived evidence on sync; unchanged languages retain their evidence. This is a targeted parser correction, not universal ASI coverage. (#68)

### Distribution

- Attach only four verified portable platform archives and their SHA-256 checksums to GitHub Releases. (#66)

## [1.8.0] - 2026-12-24

### Added

- Opt in to explicit Next.js application roots through `framework.next.applicationRoots` in `codeatlas.config.json`. Scoped App Router routes use verified package, static configuration, and filesystem evidence; the default root-only behavior is unchanged. See the README for supported opt-in configuration and downgrade guidance. (#63)

### Fixed

- Parse reserved JSX property identifiers in JavaScript (for example, `class`), with a pinned Tree-sitter grammar patch and updated parser identity so cached JavaScript evidence refreshes safely. (#61)

### Security

- Update the MCP SDK, Fastify, Zod, Vite, and locked transitive dependencies. The reviewed production audit reduced critical findings from 2 to 0 and high findings from 19 to 1; one high `body-parser` advisory (GHSA-27r3-jxmh-p828), seven moderate and one low findings remained at that audit snapshot. This is a reduction in exposure, not a vulnerability-free claim. (#62)

### Evaluation and maintenance

- Correct retrieval-evaluation stage labels and report paired graph contribution, including judged coverage and noise, without changing retrieval ranking or frozen correctness data. (#59)
- Add a separate opt-in `pnpm eval:retrieval --performance` report for retrieval latency, estimated context cost, and process high-water RSS; timing data does not alter correctness gates. (#60)
- Consolidate duplicated CA-02 focused regression workflows while retaining existing test coverage and protected qualification/release gates. (#40)
- Document the Notion roadmap and agent workflow. (#58)

## [1.7.0] - 2026-12-23

### MCP

- Add opt-in compact, focused, and full MCP responses with section and relation selection, byte budgets, approximate token estimates, and explicit continuation. Requests without response options keep the legacy behavior.

### Code navigation

- Improve call targets using lexical scopes, named imports and re-exports, and parser-proven method bindings.
- Improve Next.js Pages route discovery using package evidence and statically proven single-segment dynamic routes. Experimental React Router staging is not exposed through MCP or the public graph.

### CLI and distribution

- Allow reconnecting stale integrations from the integration picker.
- Portable archives pin and verify the bundled Node.js 24.24.0 runtime before packaging.

## [1.6.3] - 2026-10-13

### CLI fixes

- Restore the responsive CodeAtlas pixel logo in interactive command startup and root/command help. JSON, quiet, CI, non-TTY and version output retain their existing contracts.

### Upgrade fixes

- Support checks and verified exact-version upgrades for detected global npm/pnpm installations on Windows by invoking known JavaScript entrypoints through Node or standalone executables without a shell or `.cmd` shims.
- Recognize Homebrew installations owned by `caongocquy/showdar`, check the CodeAtlas formula version, refresh Homebrew metadata only on explicit upgrade, and verify the newly installed CLI with its bundled Node runtime.
- Keep local, linked, portable archive, other-tap and ambiguous installation sources fail-closed. Homebrew check-only mode reads local formula metadata; run `brew update` separately to refresh it.

## [1.6.2] - 2026-10-12

### React materialization hotfix

- Accept a trailing comma in statically verified `lazyRouteNamed(() => import("literal"), "NamedExport",)` calls while keeping computed targets, extra arguments and unverified wrappers fail-closed.
- Publish unresolved React JSX as structured diagnostics when every attempted site has persisted syntax evidence and complete accounting, without guessing component relationships. Missing or forged evidence, invalid configuration and stale generation parents still reject publication.
- Report represented, resolved and unresolved JSX site counts separately from unique relationships and overlapping coverage categories; partial framework evidence remains non-authoritative for negative results.

### Release recovery

- Allow manual GitHub Release recovery for an existing immutable tag after its exact npm version becomes visible, without republishing npm or moving the tag.

## [1.6.1] - 2026-10-10

### Security and correctness

- Bind the HTTP inspector to loopback by default; require explicit external binding and validate Host/Origin. Source access is restricted to indexed, non-secret, non-ignored files and rejects symlink traversal/replacement.
- Keep lexical ranking for long owner-context queries without exceeding SQLite parameter limits, including repeated and Unicode terms.
- Enforce generation-parent checks within the publication transaction and respect ignored directories and nested repositories when scanning config.
- Prevent unpublished semantic candidate vectors from leaking through legacy readers during first indexing or migration. Historical generation retention and duplicate vector storage are deferred to v1.6.2.

### Distribution

- Restore and verify pinned Tree-sitter bindings and four-platform native payloads in fresh qualification and publication checkouts, preserving all twelve supported languages.
- Handle npm prepack output and Windows artifact paths, and retain portable CLI/MCP and macOS x64 ONNX embedding checks.

## [1.6.0] - 2026-10-08

### React lazy routes and MCP guidance

- Recognize parser-proven named `export const` bindings and resolve explicitly verified `lazyRouteNamed(() => import("literal"), "NamedExport")` routes through local helpers, TypeScript aliases and re-exports. Keep computed/unverified targets fail-closed and pre-existing dynamic JSX partial rather than inventing relationships.
- Clarify MCP tool discovery: `inspect_change` accepts Git working/staged/commit/range sources; use `compile_task_context` with file anchors for named file lists.
- Facts version `3.1.2` and framework resolution version `1.7.1` invalidate affected older evidence safely. The first post-upgrade sync reparses old fact-cache entries and rematerializes framework relationships; performance may temporarily differ from a no-op sync.

### Improved

- Incremental indexing now reuses a published generation on true no-op `index` and `sync`, without parsing, resolution, or storage writes when source and capability inputs have not changed.
- Bounded source edits reuse unchanged graph, lexical, framework, and semantic evidence; unchanged symbols retain embeddings rather than being re-embedded.
- More precise handling of framework lookups and downstream re-export invalidation, while preserving conservative incomplete-evidence behavior.

### Reliability

- Cross-process index writer locking rejects overlapping operations and recovers from terminated writers.
- Semantic provider identities distinguish otherwise-colliding configurations; legacy stored identities receive a safe semantic refresh.
- Python build/exclude behavior is consistent between scanning and incremental sync.

### Verification and compatibility

- Added Windows CI coverage for native parsers, CLI indexing and delta sync, MCP Inspector, packed npm consumers, and real MiniLM/ONNX embedding on `develop`.
- Verified Windows 11 incremental indexing and semantic reuse on a real TypeScript/React workspace: 512 parsed-source files and 3,147 semantic vectors; a no-change semantic-enabled sync reused the generation without embedding or DB transactions.
- Existing indexes may perform a one-time semantic rebuild after provider identity migration. CPU-only MiniLM embedding can be slow on large workspaces; subsequent no-op syncs reuse existing vectors.
- The known 12 pre-existing full-suite canonical failures remain outside the targeted release verification gate; no claim of a green full suite is made.

## [1.5.0] - 2026-10-07

### Added

- Execution-flow discovery, repository architecture maps, and a framework entry catalog covering HTTP/web routes, declared GraphQL resolvers, scheduled jobs, and messaging consumers.
- Static messaging producer/consumer links within repositories and across explicitly selected workspace members.
- Workspace membership, pinned-generation health, and exact declared JS/TS npm package dependency candidates through read-only MCP queries; `code-atlas workspace map` adds a CLI membership view.

### Improved

- Precision-first JVM and ECMAScript member-call resolution, framework partial-evidence reporting, and snapshot-consistent query projections.
- Strict framework package-config acquisition now rejects duplicate keys and preserves exact byte/hash integrity.

### Compatibility

- Existing CLI commands and MCP inputs remain available. Resolution, facts, and framework evidence versions changed since 1.4.0; refresh existing indexes with `code-atlas sync` (or rebuild with `code-atlas index`) before relying on current evidence.
- Workspace links are static candidates only: they do not prove runtime delivery, package installation, or semver satisfaction. npm aliases, local/workspace protocols, nested package federation, and Phase17D-C2 remain deferred.

## [1.4.0] - 2026-09-29

### Added

- Optional semantic embeddings with a built-in local provider and an OpenAI-compatible provider. The semantic lifecycle supports setup, status, test, upgrade, disable, and clean operations.
- Hybrid lexical and semantic retrieval, plus retrieval inspection for vector, lexical, fused, reranked, and context stages.

### Improved

- SCIP adds TypeScript/JavaScript cross-file binding evidence when a local `scip-typescript` executable is available; parser-based indexing remains the baseline and fallback.
- Lexical relevance ordering now uses qualified owner context where known, while bare-identifier and hybrid ranking preserve ambiguity-safe tie behavior.
- Compact retrieval inspection preserves each retrieval stage independently, including candidates that appear in multiple stages.

### Reliability

- Semantic setup, indexing, and search remain optional and local-first; semantic failures fall back to lexical and graph retrieval without blocking graph or lexical publication.

## [1.3.0] - 2026-09-21

### Added

- Persistent task-context lifecycles through `context-start`, `context-refresh`, and `context-close`, plus matching MCP tools. A durable `taskContextId` ties together session and context generations; lifecycles can expire and be refreshed or closed.
- Opt-in `code-atlas upgrade [--check] [--json]`. Automatic updates install and verify an exact version for unambiguous global npm or pnpm installs on POSIX; local, linked, Homebrew, wrapper-based, or ambiguous installations require a manual update. Windows checks and updates fail closed with manual guidance. Normal commands do not check for updates.

### Improved

- MCP tool descriptions and input schemas now guide tool selection and field use, with standard read-only, destructive, idempotency, and open-world hints for clients.
- Graph indexing now resolves local Python relative, Kotlin, and Rust module imports into cross-file import edges.

### Fixed

- Context source reads reject repository path traversal and symlink escapes.

### Reliability

- Lifecycle refreshes are scoped to repository/workspace identity and reject stale concurrent revisions. Optional TTLs expire old contexts, and delivery results report full, unchanged, delta, or rehydrated content when applicable.
- Added an internal deterministic, offline task-context evaluation gate using synthetic fixtures and frozen repository snapshots. It checks correctness, reconstruction, determinism, evidence authority and uncertainty, lifecycle isolation, and quality policy; baseline updates are explicit. It uses no LLM judge and adds no public `code-atlas eval` command.
- Added an MCP Inspector contract check against the running stdio server, including initialization, `tools/list`, and tool calls.
