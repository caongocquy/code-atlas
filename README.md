# CodeAtlas

CodeAtlas gives coding agents structured intelligence about a repository: symbols,
calls, imports, execution paths, and change impact. It runs locally, builds a
lightweight graph and lexical index, and exposes the result through MCP and the
CLI.

<p align="center">
  <img src="docs/assets/readme/codeatlas-hero.png" alt="CodeAtlas local-first change intelligence" width="100%" />
</p>

Understand structure and blast radius before making a change—without requiring a
model download.

[![npm version](https://img.shields.io/npm/v/@showdar2112%2Fcode-atlas.svg)](https://www.npmjs.com/package/@showdar2112/code-atlas)
[![Node.js >=22](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-compatible-6f42c1.svg)](https://modelcontextprotocol.io/)

## Quick start

```bash
npm install -g @showdar2112/code-atlas

cd my-project
code-atlas init
code-atlas connect
```

`init` creates the local `.codeatlas/` state, scans the repository, builds the
graph and lexical indexes, and refreshes the managed `AGENTS.md` guidance block.
`connect` detects supported coding-agent installations and opens a selector in
an interactive terminal.

![Actual CodeAtlas init output](docs/assets/readme/cli-init.svg)

The terminal examples on this page are rendered from actual CLI output
captured on macOS ARM64 in a small, isolated TypeScript demo repository.
The graph and change-intelligence examples do not configure semantic search;
the INT8 example below uses a separate small repository.

The normal onboarding path needs no model runtime. To bootstrap without indexing
and build the indexes later, use the advanced opt-out:

```bash
code-atlas init --no-index
code-atlas index
```

The selector is illustrative—an agent appears enabled only when CodeAtlas can
detect it in the current environment:

```text
Connect CodeAtlas

Select integrations:

❯ ◯ Codex
  ◯ OpenCode
  ◯ Claude Code
  ◯ Gemini CLI
  ◯ Cursor
  ◯ Cline
  ◯ Windsurf
  ◯ Zoo Code
  ◯ Antigravity

Space toggle · A select all detected · Enter confirm · Esc cancel
```

For scripts and CI, use an explicit integration or `--all`:

```bash
code-atlas connect codex
code-atlas connect --all
code-atlas disconnect codex
code-atlas disconnect --all
```

## Source scanning

By default CodeAtlas indexes supported source files and Markdown up to 512 KiB
(524288 bytes), inclusive. Larger files are skipped before reading their source.
Root and nested `.gitignore` rules apply to files in their respective directories,
including files already tracked by Git; negation cannot reopen a pruned parent.
CodeAtlas also keeps its hard safety exclusions and does not follow symlinks or
descend into nested Git repositories.

To change the source limit for one repository, add a positive integer in bytes to
its root `codeatlas.config.json` (e.g. 2097152 for 2 MiB):

```json
{
  "version": 1,
  "maxSourceFileBytes": 2097152
}
```

Run `code-atlas status` to see the limit and number of skipped files, or
`code-atlas status --json` for the relative paths and byte sizes. Index and sync
report the same skipped files; run `code-atlas sync` after changing the limit
or ignore rules to add/remove affected index entries. A current index covers
eligible files, not the skipped files. Framework/module configuration discovery
has its own validation and size limits; the source limit does not relax those
limits. A file used as configuration can still be acquired as configuration even
when it is excluded from source indexing by size.

## Optional built-in INT8 semantic search

The default local provider is unchanged. To opt in to the pinned MiniLM INT8
weights without installing Rust, run:

```bash
code-atlas semantic setup --provider builtin-local --precision q8
code-atlas sync
```

This provisions and probes the pinned model, then sync rebuilds semantic vectors
for the new precision rather than mixing incompatible indexes. Setup without
`--precision` followed by sync switches back to the default provider. q8 uses a
separate model-ready marker, a pinned batch policy and verified assets; semantic
upgrade is intentionally disabled while q8 is selected.

![Actual CodeAtlas INT8 semantic status output](docs/assets/readme/cli-semantic-q8.svg)

## Experimental native embedding worker (developer only)

The default semantic provider remains Transformers.js + ONNX Runtime. An
experimental **macOS arm64 / Windows x64 / Linux x64** native worker can be built from source
without changing existing installs or requiring Rust for normal CodeAtlas usage.
It currently supports only the pinned `Xenova/all-MiniLM-L6-v2` model below,
with FP32 or explicitly selected INT8 (q8) weights.

After provisioning the pinned model with normal `code-atlas semantic setup`,
build the worker using an existing Rust toolchain:

```bash
cd native/embedding-worker
cargo build --release --locked
export CODEATLAS_NATIVE_EMBEDDING_RUNNER="$PWD/target/release/codeatlas-native-embedding-worker"
export CODEATLAS_NATIVE_EMBEDDING_RUNNER_SHA256="$(shasum -a 256 "$CODEATLAS_NATIVE_EMBEDDING_RUNNER" | cut -d' ' -f1)"
```

On Windows PowerShell, with an existing working Rust toolchain:

```powershell
cd native/embedding-worker
cargo build --release --locked
$env:CODEATLAS_NATIVE_EMBEDDING_RUNNER = (Resolve-Path target/release/codeatlas-native-embedding-worker.exe).Path
$env:CODEATLAS_NATIVE_EMBEDDING_RUNNER_SHA256 = (Get-FileHash $env:CODEATLAS_NATIVE_EMBEDDING_RUNNER -Algorithm SHA256).Hash.ToLowerInvariant()
```

Only set these environment variables for a worker you have deliberately built and
trust. Repository configuration cannot select another executable; an optional
absolute `runnerPath` must match the environment-approved runner. The worker
uses the exact pinned ONNX Runtime library already installed with CodeAtlas and
verifies the hashes of the runner, model and tokenizer assets before use, with
no remote download by the native provider.

Set the repository semantic configuration manually:

```json
{
  "version": 1,
  "semantic": {
    "enabled": true,
    "provider": {
      "type": "builtin-local",
      "backend": "rust-ort",
      "precision": "fp32",
      "model": "Xenova/all-MiniLM-L6-v2",
      "revision": "751bff37182d3f1213fa05d7196b954e230abad9",
      "dimensions": 384
    }
  }
}
```

Run `code-atlas semantic test`, then `code-atlas sync`. The backend has a
distinct provider identity (backend, precision, batch size and verified asset
hashes), so sync rebuilds semantic vectors instead of mixing
them with existing embeddings. A missing or invalid worker fails closed; there
is no automatic fallback to Transformers.js. Remove the backend, precision and runnerPath
fields and sync to switch back to the default provider. Native setup and
upgrade commands are not supported by this experiment.

For native INT8, first provision the pinned quantized model with the built-in
`code-atlas semantic setup --provider builtin-local --precision q8` command,
then select `"backend": "rust-ort"` and `"precision": "q8"` as above. The
managed cache includes `onnx/model_quantized.onnx` from the pinned revision;
expected SHA-256 is
`afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1`.
The native provider verifies it before running and does not download anything.
FP32 remains the default; q8 is explicit because retrieval rankings can change.

Native binaries are **not shipped in npm or portable releases**. No Linux ARM64 or
Intel Mac support is claimed. A later release would need immutable reviewed
per-platform binaries, ABI/hash and parity tests, distribution and signing
verification, without requiring manual build steps.

## Optional Next.js application roots

For nested Next.js App Router applications, explicitly map each application root
and its owning `package.json` in the repository-root `codeatlas.config.json`:

```json
{
  "version": 1,
  "framework": {
    "next": { "applicationRoots": [{ "path": "website", "packageJson": "package.json" }] }
  }
}
```

Run `code-atlas sync` after changing the mapping. CodeAtlas verifies package and
filesystem evidence and accepts only supported static Next configuration; it never
executes project configuration. Mapped roots use `app/`, or `src/app/` when
`app/` is absent. Unsupported or ambiguous mappings fail closed; this does not
infer all routes or runtime URLs. Without this option, existing root-only behavior
is unchanged. Before downgrading to a release that does not support the mapping,
remove it and rebuild the index with a supporting release; older readers reject
indexes containing the opt-in marker.

## Task context compiler

CodeAtlas separates context selection from context delivery. The current stack
works as follows:

- **Context-aware delivery (Phase15A):** decides how much source/context to
  deliver for an explicit file or symbol request. `context_read` remains the
  explicit delivery surface.
- **Task context compilation (Phase15B):** decides which files and symbols are
  worth reading. It produces a bounded, deterministic, evidence-backed plan;
  it does not return source bodies directly.
- **Durable task context (Phase15C):** gives a task context an explicit
  `taskContextId` and durable start, refresh, and close lifecycle. The
  lifecycle keeps its session and context-generation identities and reports
  delivery metrics such as full, unchanged, delta, and rehydrated results when
  those modes apply.

Compile a bounded task-context plan with the CLI:

```bash
code-atlas context-compile --task "Fix repository status handling"
code-atlas context-compile --task "Fix repository status handling" --json
```

The same capability is available through the MCP `compile_task_context` tool.
The durable lifecycle is available through the CLI commands
`context-start`, `context-refresh`, and `context-close`, and through the MCP
tools `start_task_context`, `refresh_task_context`, and `close_task_context`.
Each lifecycle is isolated by repository and workspace identity. Use
`--ttl <seconds>` on `context-start` to set expiry; stale concurrent refreshes
are rejected.
The compiled plan returns file/symbol references and evidence metadata, not
source bodies; `context_read` remains the explicit delivery step.

## Internal context evaluation gate

Phase15D is an internal contributor and release-verification gate for the
Phase15A/B/C context behavior. It is not a new runtime intelligence feature
and is not a public `code-atlas eval` command.

Run the deterministic, offline evaluator with:

```bash
pnpm run eval:context
```

It uses reviewed synthetic fixtures covering the 12 production languages in
the language registry and frozen real-world snapshots. The gate checks
selection and delivery correctness, exact reconstruction, deterministic
selection/ranking, authority and explicit incomplete-evidence diagnostics,
durable lifecycle behavior, and reviewed quality-regression policy. It emits
human-readable output and a machine-readable report under the transient
`artifacts/` directory. It uses no LLM judge, network access, or runtime
corpus download.

Correctness and determinism failures are hard failures. Incomplete evidence
must remain explicit rather than being treated as authoritative negative
evidence. Versioned golden baselines provide catastrophic per-case regression
protection and aggregate quality limits; performance observations are
non-blocking and are not semantic equality criteria.

Synthetic fixtures provide controlled cross-language coverage. Frozen snapshots
provide realistic repository cases with tracked provenance and license-notice
metadata. The evaluator protects corpus truth from accidental mutation; these
snapshots are evaluation inputs, not third-party source shipped as runtime
content.

## Why CodeAtlas

### Understand before editing

Find symbols, callers, callees, dependencies, and bounded execution paths before
changing unfamiliar code.

### Know the blast radius

Impact analysis follows structural dependencies so shared changes can be checked
before they spread through a repository.

### Built for coding agents

Use MCP, generated repository guidance, direct CLI workflows, and automatic
configuration for supported coding agents.

### Local-first and lightweight

The useful default is graph intelligence plus lexical search. CodeAtlas does not
require model downloads, Transformers, a local LLM, Python, Docker, a GPU, or a
remote indexing service.

### Honest confidence

Incomplete graph evidence is surfaced explicitly. CodeAtlas does not turn an
uncertain negative result into a confident claim.

## Change intelligence

`inspect-change` maps the current Git diff to changed and affected symbols. The
result reports risk and evidence quality, so incomplete graph coverage remains
visible instead of becoming a confident guess. Use `impact` for a focused
dependency walk and `affected-tests` to find structural test evidence and gaps.

![Actual CodeAtlas inspect-change output](docs/assets/readme/cli-inspect-change.svg)

## Core capabilities

| Capability | What it gives an agent |
| --- | --- |
| Code search | Fast lexical search across indexed source and symbols |
| Symbol lookup | Definitions, locations, types, and qualified names |
| Call graph | Callers and callees for a resolved symbol |
| Import graph | Imports and reverse-import relationships |
| Impact analysis | Direct and transitive affected symbols |
| Trace | Bounded paths through repository relationships |
| Incremental sync | Refresh changed, added, and deleted files |
| Repository status | Readiness, freshness, counts, and recovery hints |
| Git hooks | Optional post-commit and post-checkout refresh |
| MCP | The same local intelligence for coding-agent workflows |

## Optional semantic retrieval

Graph and lexical indexing remain the default. To add semantic retrieval with
the built-in local embedding model:

```bash
code-atlas semantic setup --provider builtin-local
code-atlas semantic test
code-atlas semantic status
```

An OpenAI-compatible embedding endpoint can also be configured without storing
the API key in repository configuration:

```bash
code-atlas semantic setup --provider openai-compatible \
  --base-url https://embedding.example/v1 \
  --model your-embedding-model \
  --api-key-env OPENAI_API_KEY
```

The lifecycle also provides `semantic upgrade`, `semantic disable`, and
`semantic clean`. Disable turns off semantic retrieval while retaining its
configuration and vectors; clean removes only the repository's semantic index.
Semantic providers are optional: disabled, unavailable, stale, or failed
semantic retrieval falls back to lexical search, and semantic failures do not
prevent graph or lexical indexing from being published.

MCP `search_code` supports `mode: "hybrid"` to combine lexical and semantic
results. `inspect_retrieval` with `includeSemantic: true` exposes vector,
lexical, fused, and optional reranked stages. Compact and full details preserve
the same stage order; a candidate appearing in multiple stages remains visible
in each stage.

During TypeScript/JavaScript indexing, CodeAtlas uses `scip-typescript` for
additive cross-file binding evidence when its CLI is already available in the
project or on `PATH`. It does not install the tool or invoke `npx`; if the tool
is unavailable or fails, parser-based graph and lexical indexing continues.
Parser facts remain the syntax baseline, while SCIP improves target binding
where its evidence is unambiguous.

Lexical relevance now uses owner-qualified names when parser facts identify a
class or member owner. Bare identifier queries remain ambiguity-safe, and
deterministic ordering is not treated as relevance evidence.

JavaScript direct static property writes such as
`client.prototype.persist = function () { … }` are searchable by their assigned
property name. Lexical results expose optional `assignedName` evidence while
keeping the original callable identity, body range and graph/vector data.
Computed, indirect, compound and malformed assignments are not inferred.
A normal `code-atlas sync` upgrades older lexical indexes once; compatible
facts, graph and semantic vectors are reused without downloading models.

## Agent integrations

CodeAtlas currently supports nine first-class integrations:

`Codex` · `OpenCode` · `Claude Code` · `Gemini CLI` · `Cursor` · `Cline` · `Windsurf` · `Zoo Code` · `Antigravity`

| Integration | Connect |
| --- | --- |
| Codex | `code-atlas connect codex` |
| OpenCode | `code-atlas connect opencode` |
| Claude Code | `code-atlas connect claude` |
| Gemini CLI | `code-atlas connect gemini` |
| Cursor | `code-atlas connect cursor` |
| Cline | `code-atlas connect cline` |
| Windsurf | `code-atlas connect windsurf` |
| Zoo Code | `code-atlas connect zoo` |
| Antigravity | `code-atlas connect agy` |

Antigravity uses the [documented MCP configuration](https://antigravity.google/docs/mcp/):
user scope by default (`~/.gemini/config/mcp_config.json`), or
`--scope project` (`.agents/mcp_config.json`). Automatic detection uses the
`agy` executable on PATH or an existing valid Antigravity MCP config. If neither
is available, use explicit `code-atlas connect agy`. Check with `code-atlas integrations agy`.

Use the registry-driven selector for a terminal workflow:

```bash
code-atlas connect
code-atlas disconnect
```

Use deterministic bulk operations in automation:

```bash
code-atlas connect --all
code-atlas disconnect --all
```

`connect --all` operates on detected and safely configurable integrations.
`disconnect --all` removes recognizable CodeAtlas-managed configuration while
preserving unrelated client settings.

For compatibility with older scripts, these aliases remain available:

```bash
code-atlas integration install codex
code-atlas integration uninstall codex
code-atlas integration list
code-atlas integration status
```

## MCP for any client

First-class adapters are convenient, but they are not required. To obtain the
durable CodeAtlas stdio launch configuration for another MCP client:

```bash
code-atlas integration config --format json
```

The command prints only this JSON shape and does not modify third-party files:

```json
{
  "command": "/absolute/path/to/node",
  "args": [
    "/absolute/path/to/code-atlas/dist/cli.js",
    "mcp"
  ]
}
```

The exported launcher uses absolute paths and does not depend on an interactive
shell PATH. It can be pasted into any compatible stdio MCP client.

## MCP tools

Start CodeAtlas as an MCP server with `code-atlas mcp`, or let a configured agent
start the persisted stdio launcher. **Compact is the default:** only six tools
are advertised to the agent, so the host spends fewer context tokens on tool
schemas.

| Everyday task | Default tool |
| --- | --- |
| Check index freshness | `repository_status` |
| Find relevant code | `search_code` |
| Inspect a known symbol or file | `get_symbol` |
| Assemble bounded task evidence | `compile_task_context` |
| Assess structural blast radius | `impact` |
| Review Git changes | `inspect_change` |

Use the normal file reader on paths returned by these tools. Use the CLI for
index maintenance (`code-atlas index`, `code-atlas sync`) and specialized change
analysis (`code-atlas affected-tests`, `code-atlas explain-incomplete`,
`code-atlas graph-delta`, `code-atlas architecture-drift`, `code-atlas change-gate`).
The server's initialize instructions also describe these fallbacks.

### Advanced MCP surface

All 41 original tools remain available, with their original names, inputs and
responses, when `CODE_ATLAS_MCP_MODE=advanced` is set in the **MCP server's**
environment. Existing launcher commands and arguments stay the same.
If you have scripts or agent instructions that refer to advanced tools, opt in
before restarting the MCP connection; compact mode will not accept hidden tool
calls. To refresh an older managed AGENTS.md block, run `code-atlas init --no-index`.

For a manual launch:

```sh
CODE_ATLAS_MCP_MODE=advanced code-atlas mcp
```

PowerShell:

```powershell
$env:CODE_ATLAS_MCP_MODE = "advanced"
code-atlas mcp
```

For a JSON-based host such as Antigravity, Cursor or Claude Code, add the
following to the existing `code-atlas` server object (retain its installed
`command` and `args`):

```json
{
  "env": { "CODE_ATLAS_MCP_MODE": "advanced" }
}
```

For Codex TOML, add `CODE_ATLAS_MCP_MODE = "advanced"` in
`[mcp_servers.code-atlas.env]`. For OpenCode local MCP server configuration,
use `"environment": { "CODE_ATLAS_MCP_MODE": "advanced" }` instead.
Reconnect or restart the host after changing the server environment. Remove
the variable (or set it to `compact`) to return to the default. A fresh
`code-atlas connect` may regenerate a managed launch entry, so reapply the
host's advanced environment setting if needed.

The advanced surface includes the everyday tools above and specialized tools:

| Task | Tool | When to use |
| --- | --- | --- |
| Check repository state | `repository_status` | Before relying on indexed evidence |
| Build indexes | `index_repository` | First index or deliberate rebuild |
| Refresh changes | `sync_repository` | After source changes |
| Search code | `search_code` | Find relevant files, symbols, or text |
| Inspect a symbol | `get_symbol` | Read a symbol and its source context |
| Task context | `context_read`, `compile_task_context`, `start_task_context`, `refresh_task_context`, `close_task_context` | Compile bounded evidence, deliver a selected file, and manage its lifecycle |
| Find callers | `find_callers` | Assess who depends on a symbol |
| Find callees | `find_callees` | Follow what a symbol invokes |
| Find imports | `find_imports` | Inspect module dependencies |
| Find reverse imports | `find_imported_by` | Find modules depending on a file |
| Assess impact | `impact` | Estimate direct and transitive blast radius |
| Inspect changes | `inspect_change` | Map Git changes to changed symbols and structural impact |
| Find affected tests | `affected_tests` | Select structural test evidence and identify test gaps |
| Explain incomplete evidence | `explain_incomplete` | Explain coverage gaps and direct-verification targets |
| Compare structural changes | `graph_delta` | Compare structural relationships before and after Git changes |
| Detect architecture drift | `architecture_drift` | Detect introduced/resolved policy violations and import cycles |
| Evaluate change policy | `change_gate` | Evaluate a Git change against deterministic repository policy |
| Trace a path | `trace` | Follow a bounded relationship path |
| Inspect retrieval | `inspect_retrieval` | Understand search and context stages |

MCP `tools/list` publishes a description and input schema for each advertised tool. The
descriptions guide tool choice: use `search_code` for matching-code lookup,
`get_symbol` when the symbol is known, `compile_task_context` to assemble bounded
task evidence, and (advanced mode) `context_read` to deliver a selected file within
a task lifecycle. Schemas
include field guidance and constraints. Each tool also publishes the standard
`readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`
annotations. These are hints for MCP clients, not access controls. Current tool
handlers work with local repositories and state and make no network calls.

### Optional MCP response controls (CA-01)

Calls **without `response` keep their existing behavior**, including each tool's
existing `detail: "compact" | "full"` defaults and safety caps. To reduce navigation
output, opt in on `search_code`, `get_symbol`, `find_callers`, `find_callees`,
`find_imports`, `find_imported_by`, `impact`, `trace`, `execution_flow`,
`inspect_retrieval`, `get_community`, `list_communities`, `important_symbols`,
`architectural_bridges`, `find_cycles`, `repository_map`, `list_entries`, or
`message_links`:

```json
{
  "query": "AuthService",
  "limit": 80,
  "response": {
    "mode": "focused",
    "maxOutputBytes": 16000,
    "pageSize": 20
  }
}
```

`compact` omits source/provenance and retains relationship identity; `focused`
keeps source prefixes up to 600 UTF-16 units and provenance; `full` keeps the
existing full handler depth. Existing upstream result/source caps still apply.
Focused and compact omit repeated retrieval stage/context representations.
`inspect_retrieval` exposes its primary fused ranking as `results` when `stages`
is omitted; selecting `stages` retains the existing stage field names. Explicit
source inclusion in compact mode uses prefixes up to 160 UTF-16 units.
Use a direct source read (or advanced `context_read` in a task lifecycle) to deliver source and `get_symbol` to resolve indexed identity.

| `response` option | Contract |
| --- | --- |
| `mode` | Required: `compact`, `focused`, or `full` |
| `sections` | Optional explicit selection of `source`, `relationships`, `provenance`, `stages`; `[]` omits these sections. Unselected evidence is intentional omission, not evidence that it does not exist. |
| `relationKinds` | Optional array of `calls`, `imports`, `extends`, `implements`, `references`, `contains`; filters returned relation records, not traversal or ranking. |
| `maxOutputBytes` | 512–1,000,000; default 64,000. Bounds UTF-8 bytes of the complete successful MCP CallToolResult, including both text and structuredContent. JSON-RPC framing is excluded. |
| `maxOutputTokens` | 128–250,000; approximate allowance of 4 bytes per requested token, combined with the byte limit using the smaller allowance. **Not an exact tokenizer/model guarantee.** |
| `pageSize` | 1–100; default 100 per top-level collection. Existing `limit` still bounds retrieval, at most 1,000 where supported. |
| `cursor` | Opaque continuation from `output.nextCursor`; repeat the same tool, arguments and response options, adding only this field. |

`output.hasMore` and `remainingItems` describe pagination of the retrieved window,
**not all matches in the repository**. `projectionComplete` describes projection
of that window, not graph completeness. `truncated`, `omittedFields`,
`filteredRelations`, and the original `mayBeIncomplete`/reliability evidence
distinguish reduced output from missing index coverage. Source prefixes are not
whole symbols; original line ranges identify the complete symbol. Full mode can
still require continuation when a byte/page budget applies.

Cursors preserve returned ordering, bind query/filter/options/result snapshot and
active index generation, expire after 15 minutes, and become invalid on server
restart. Repeating a cursor is safe. Index changes during retrieval fail closed;
incremental publication invalidates old cursors. Restart without cursor on
`invalid_cursor`, `expired_cursor`, or `stale_cursor`. There is no persistent
per-client pagination state. Pagination applies to top-level collections; a
nested object remains one whole item. `output_budget_too_small` means essential
metadata or the next whole item cannot fit: increase the byte budget, choose
compact, or use the legacy detailed call. No JSON or UTF-8 sequence is sliced.
Unknown controls are rejected by the existing strict-schema policy.

The adapter projects before MCP serialization. Shared retrieval still hydrates
SQLite source rows; it does not change lexical/hybrid ranking, embeddings, graph
resolution, or context-delivery receipts. Small/empty results can grow due to
explicit projection metadata; use legacy calls when reduction is unnecessary.
Workspace, durable task-context and change-policy tools retain their existing
independent contracts. See [CA-01 qualification and reproducible evidence](docs/ca01-qualification.md).

## Trustworthy evidence

Graph readiness is not the same as graph completeness.

`mayBeIncomplete=true` means the available graph evidence does not cover a query
confidently enough for an authoritative negative conclusion. `risk=unknown` means
CodeAtlas cannot safely classify a change from that incomplete evidence.

In particular:

```text
No callers found + mayBeIncomplete=true ≠ no callers exist
```

CodeAtlas does not infer architecture from folders. With an optional tracked
`codeatlas.config.json`, `architecture_drift` compares baseline and target
relationships, reports newly introduced or resolved dependency-policy violations,
and detects newly introduced import cycles even without policy configuration. The
analysis versions the policy with the Git source being inspected, so findings can
be attributed to `code_change`, `policy_change`, or `both`; formatting and
presentation-only policy edits do not create drift.

<details>
<summary>Architecture policy example</summary>

```json
{
  "version": 1,
  "architecture": {
    "groups": [
      { "id": "ui", "include": ["src/ui/**"] },
      { "id": "domain", "include": ["src/domain/**"] },
      { "id": "data", "include": ["src/data/**"] }
    ],
    "defaultCrossGroupAction": "allow",
    "rules": [
      {
        "id": "ui-no-data",
        "from": "ui",
        "to": "data",
        "action": "deny",
        "edgeKinds": ["imports", "calls"],
        "severity": "high"
      }
    ],
    "cycles": { "enabled": true, "severity": "medium" }
  }
}
```

Groups use repository-relative include/exclude globs. Ambiguous membership is
reported as incomplete evidence rather than resolved by rule order.
</details>

An optional `gate` section turns the same structured evidence into deterministic
CI policy. Gate policy is always read from the repository-root `codeatlas.config.json`
so a change cannot select another policy file to bypass the committed Gate. For example:
`{ "gate": { "risk": { "maxAllowed": "medium" } } }`.
Gate evaluates the trusted baseline policy first; a newly added policy is checked
as a target bootstrap, so a change cannot weaken its own enforcement.

When coverage is incomplete, agents are guided to verify important negative
findings directly in the source. This keeps CodeAtlas useful without pretending
that a partial index is complete.

For test intelligence, “no indexed structural test evidence” means no indexed
relationship was found; it does not prove that no test exists.

## Agent reporting

Generated `AGENTS.md` guidance teaches supported coding agents to report material
CodeAtlas findings, limitations, and fallbacks concisely.

Successful analysis might be summarized as:

```text
CodeAtlas impact analysis identified 5 affected symbols across 3 files.
```

When the index is unavailable:

```text
CodeAtlas impact analysis was unavailable because the repository was not indexed;
direct source inspection was used instead.
```

Trivial tasks do not need CodeAtlas boilerplate.

## How it works

Repository → Parsed Facts → Resolver + Graph → Queries → Coding Agent

![CodeAtlas architecture and intelligence flow](docs/assets/readme/codeatlas-architecture.png)

The graph and lexical indexes are shared core services. CLI, MCP, UI, and agent
integration workflows consume those services rather than maintaining separate
analysis paths.

## Repository status / reliability

`status` shows the repository path, indexed counts, capability readiness, and
optional services that are not configured. It is the quickest way to check
whether a result is ready to trust before asking for deeper analysis.

![Actual CodeAtlas status output](docs/assets/readme/cli-status.svg)

## Affected tests

`affected-tests` uses indexed structural evidence to identify tests connected to
changed production symbols. It also calls out potential test gaps when the
available graph evidence is incomplete.

![Actual CodeAtlas affected-tests output](docs/assets/readme/cli-affected-tests.svg)

## CLI reference

Run `code-atlas --help` for the live command surface.

| Area | Commands |
| --- | --- |
| Repository | `init`, `index`, `sync`, `status` |
| Change intelligence | `inspect-change` |
| Test intelligence | `affected-tests` |
| Structural graph delta | `graph-delta` |
| Coverage diagnostics | `explain-incomplete` |
| Architecture drift | `architecture-drift` |
| Change Gate | `gate` |
| Integrations | `connect`, `disconnect`, `integrations`, `integration ...` |
| Hooks | `hook install`, `hook uninstall`, `hook status` |
| Task context | `context-compile`, `context-start`, `context-refresh`, `context-close` |
| Runtime | `mcp`, `serve` |
| Semantic retrieval | `semantic setup`, `status`, `test`, `upgrade`, `disable`, `clean` |
| Updates | `upgrade` |

## CLI self-upgrade

Updates are opt-in. Ordinary commands do not check the registry.
`code-atlas upgrade --check` performs a read-only version check; add `--json` for
stable fields: `currentVersion`, `latestVersion`, `updateAvailable`, `manager`,
`upgraded`, and `verifiedVersion`. `manager` is `null` when no unique supported
global install is found. `code-atlas upgrade` installs an available update, and
successful `code-atlas upgrade --json` runs return the same fields.

Automatic updates support unambiguous global npm/pnpm installations on POSIX and
Windows. Windows invokes known JavaScript entrypoints through Node or standalone
executables, without a shell or `.cmd` shims. CodeAtlas installs the exact registry
version and runs the installed CLI to verify it.

Homebrew installations from `caongocquy/showdar` use the CodeAtlas formula instead
of npm. Check-only mode reads the current local formula metadata without running
`brew update`; run that command separately to refresh it. An explicit upgrade
runs `brew update`, upgrades only the CodeAtlas formula, and verifies the installed
CLI with its bundled Node runtime. Local, linked, portable archive, other-tap,
wrapper-based, or ambiguous installations still fail closed without an automatic
install; check-only mode can check npm when a supported npm entrypoint is available.

Common workflows:

```bash
# Initialize and index a repository
code-atlas init

# Refresh changed files
code-atlas sync

# Rebuild the full graph and lexical indexes
code-atlas index

# Inspect readiness and freshness
code-atlas status

# Start the MCP server over stdio
code-atlas mcp

# Start the HTTP adapter for a repository
code-atlas serve [path]
```

The HTTP Inspector binds to `127.0.0.1` by default. Remote binding requires an
explicit `CODE_ATLAS_HTTP_HOST` (for example, `0.0.0.0`) and a comma-separated
`CODE_ATLAS_HTTP_ALLOWED_HOSTS` allowlist. Requests with other Host values or a
cross-origin Origin are rejected; `/api/source` only reads indexed, non-ignored
source files.

## Repository lifecycle

```text
First time       code-atlas init
After changes    code-atlas sync
Full rebuild     code-atlas index
Check readiness  code-atlas status
```

Optional Git hooks can keep the local state refreshed after commits and
checkouts:

```bash
code-atlas hook install --post-commit --post-checkout
```

## Local-first by default

CodeAtlas requires Node.js 22 or newer and its regular Node package dependencies.
It does not require:

- model downloads
- Transformers or an ONNX semantic runtime
- a local LLM
- Python
- Docker
- a GPU
- a remote indexing service

Semantic providers remain optional. The default experience is useful with graph,
lexical, and change/impact intelligence alone.

## Development

```bash
pnpm install
pnpm build
pnpm test
pnpm lint
pnpm run ui:typecheck
pnpm run eval:context
```

Focused Phase15E checks:

```bash
node --import tsx/esm --test \
  test/phase15e-mcp-metadata.test.ts \
  test/phase15e-upgrade-check.test.ts \
  test/phase15e-upgrade-install.test.ts
pnpm run test:mcp:inspector
```

The Inspector check launches the actual stdio server and verifies protocol
initialization, `tools/list`, and tool calls. MCP Inspector is pinned to 2.7.0.
Its verifier skips on Node versions below 22.19; CodeAtlas itself still supports
Node.js 22 and newer. The full contributor test suite is `pnpm test` above.

The evaluation baseline is updated only as an explicit reviewed maintenance
operation, after correctness and determinism are verified:

```bash
pnpm run eval:context:update-baseline -- --write
```

The normal `pnpm run eval:context` command never writes the golden baseline.

The npm package is `@showdar2112/code-atlas`; it installs the `code-atlas`
command. The package can also be installed globally with pnpm:

```bash
pnpm add -g @showdar2112/code-atlas
```

## Roadmap

The [Notion roadmap](https://app.notion.com/p/3ff02b8c13d081cb82c1cf050bd5f04d)
tracks project planning and progress. See [docs/NOTION.md](docs/NOTION.md) for
how contributors and agents use it alongside repository evidence.

Deferred work includes:

- VS Code / GitHub Copilot integration
- richer visual exploration
- further change-intelligence workflows

These are independent of the lightweight graph and lexical core.

## License

ISC. See `package.json` for the package metadata.

Opt-in relation responses expose `output.resultCounts.beforeFilter` and
`output.resultCounts.afterFilter` for the handler's bounded result window, before
pagination. `totalReturned` counts only `results` in the current page, including
zero after full filtering. These counts are not repository-wide totals. Calls
without response options retain the legacy handler contract.

### Experimental opt-in vector sidecar

For existing semantic indexes, set `CODEATLAS_VECTOR_SIDECAR=1` for both
`code-atlas sync` (writer) and the CLI/MCP process (reader). This creates a
verified packed vector file beside the local Atlas database after successful
index publication. SQLite remains authoritative; absent, stale, unsupported,
or damaged caches fall back to the ordinary vector search. No model or
ranking changes, and no extra read-only connection or writes are introduced.
This is disabled by default. Cache builds skip source snapshots over 256 MiB
(including vector bytes and payload text) before loading rows. Turning it off
does not remove existing local cache files or the additive invalidation metadata.
Unreferenced `atlas.db.*.vectors`
files can remain after an older writer invalidates a descriptor; do not remove
files while indexing is running. The cache only covers supported SQL writers,
not direct edits to database files or schema tampering.
