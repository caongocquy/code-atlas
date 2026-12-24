# Next application roots Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Materialize precise, explicitly mapped nested Next App Router route identities without guessing ownership.
**Architecture:** Typed repository config produces a hash-bound scoped framework input, separate from legacy root conventions. Existing evidence materialization and fail-closed publication remain authoritative.
**Tech Stack:** TypeScript, native tree-sitter JS, SQLite AtlasStore, Node test runner.
**Spec:** [CA03 design](../specs/2026-12-24-ca03-next-app-root-design.md)

## Global constraints
No dependencies, ranking, automatic discovery, Flow fallback, runtime config execution, broad Pages support, global version bump, or historical qualification changes. Preserve default/root semantics and published-generation atomicity. GitNexus impact per changed symbol before editing; CRITICAL warning: config acquisition, rootNextPackage/nextRootConfig and route invalidation (6–11 affected symbols, 26–29 flows). Stop for review if scope needs widening. Do not merge/tag/publish.

## Review focus
- Same URL in two separate roots must not collide; path named root must not reuse legacy scope.
- An intermediate package or excluded/symlink directory must not borrow root dependency evidence.
- App directory existing but containing only nonroute source still takes precedence over src/app.
- Removal of map/config must remove old scoped routes; failed config leaves previous generation intact.
- Exact old no-map snapshot must refresh only when opt-in marker introduced, with no schema/gate waiver.

### Task 1: typed map and safe source evidence
**Files:** modify `src/core/config/codeatlas-config.ts`, `src/core/framework/framework.types.ts`, `src/core/indexing/framework-config-acquisition.ts`, `src/storage/atlas/atlas.store.ts`; create `src/core/framework/next-application-roots.ts`, test `test/ca03-next-app-root-config.test.ts`.
**Interfaces:** `NextApplicationRoot = { path: string; packageJson: string }`; `parseNextApplicationRoots(raw: unknown): readonly NextApplicationRoot[]` validates exact typed shape; `parseMappedLiteralNextConfig(source: string, extension: "js"|"mjs"): Readonly<Record<string, FrameworkConfigValue>>|undefined` static parser; `next-app-root-map` persisted config kind, absent map no fact. Existing readConfigBytes/hash checks and parser registry.
- [ ] Write RED config tests: sample parsed as exact mapping; reject duplicate/case-fold/overlap/unsafe paths/unknown fields/too many; read invalid/changed bytes fail. CJS literal example returns exact three values; ESM {} accepted; computed field/imports/spreads/getters/duplicate keys/evil side effects/multiple exports rejected. Root legacy tests unchanged.
- [ ] Run `node --import tsx/esm --test test/ca03-next-app-root-config.test.ts test/ca03-next-static-config.test.ts` red on missing mapping support.
- [ ] Implement boundaries with stable hashed reads; use direct static AST and bounded input, no eval; preserve root parser. Persist and normalize map fact only when opt-in.
- [ ] Same focused tests green, `pnpm exec tsc --noEmit`. Commit task only after review.

### Task 2: scoped ownership and route evidence
**Files:** modify `src/core/framework/next-application-roots.ts`, `src/core/framework/next-pages-convention.ts`, `src/core/framework/adapters/react-next.ts`, `src/core/indexing/index-pipeline.service.ts`; test `test/ca03-next-app-root-routes.test.ts`.
**Interfaces:** resolve mapped roots from verified config facts and scanner evidence (directory existence/visibility, manifest/config proofs), returning scope, appRoot, routeDirectory, manifest/config/map input keys or explicit incomplete outcome. `scope = "app-root:" + path`. Reuse existing root route logic on scoped path only; refs always full repo-relative paths.
- [ ] RED real index fixture: website/src/app/account/page.tsx + root Next devDependency + static CJS yields one scoped route (map, manifest, config, source refs). Two explicit roots same URL => two scoped logical keys; root app retains old root key; app vs src/app precedence even nonroute app directory. Unmapped nested stays old behavior. Closer package missing next, symlink/ignored directory, multiple configs, unsupported route shapes => incomplete/no guessed output.
- [ ] Run new routes test and existing `test/ca03-next-pages-dynamic.test.ts` red before changes.
- [ ] Thread validated map through framework context. Acquire only mapped static configs with verified root; leave others incomplete. Model presence/absence and conflicts with evidence, use canonicalNextRoute scopes, register scoped detection only for opt-in. No extra root detection changes as part of this slice.
- [ ] Run routes+static+existing dynamic and framework semantic tests, typecheck. Inspect provenance and no runtime execution. Commit task only after review.

### Task 3: scoped refresh / compatibility proof
**Files:** modify `src/core/framework/framework-invalidation.ts`, `src/core/indexing/index-pipeline.service.ts`, `src/core/indexing/filesystem-change-detector.ts` only if needed for verified directory signals; test `test/ca03-next-app-root-incremental.test.ts`, doc README opt-in and rollback.
**Interfaces:** scope-specific dependency keys include config-map hash/input, package/config/absence, route-directory precedence and source path; compare current/prior map snapshot marker before fast no-op reuse; old+new scoped owner inventory on map topology change. No global version constants changed.
- [ ] RED cold-vs-sync fixtures: add mapping to previous published unmapped repo; no map marker forces correct new route; delete map removes route, no stale reuse; map/config/manifest/path and precedence changed => correct reanalysis, unrelated root identities retained; rename/delete removes route; invalid config sync retains old generation; unchanged sync reuses; new no-map snapshot same default; baseline-made snapshot compatibility use exact detached base 0505404 and current candidate against same fixture. Assert no factsVersion or frameworkResolutionVersion bump, no fallback weakening, unchanged graph facts.
- [ ] Run new incremental test red; implement explicit scoped marker/owner migration. If legacy active state cannot be invalidated safely with unchanged versions, stop and report precise boundary; do not modify certification allowlists.
- [ ] Run incremental + phase14c framework reuse/config integrity tests, full build/typecheck/lint and strict test runner (document exact toolchain/CLI launcher/skips); compare cold/no-op/one-route/map-change counters and timings; no performance promise.
- [ ] Inspect GitNexus detect_changes, git diff --check, source refs and no missed stale routes. Review before commit. Update CA03 evidence; no merge/tag/publish.
