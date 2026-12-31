# CA-01: exact v1.11.0 unified target qualification

This is a scoped qualification for the pinned v1.10.1 baseline and the exact
unified v1.11.0 product candidate. It does **not** change or repair the
historical CA-01 baseline, parser-aware policy, core/TSX policy, or release
approval. Other changes continue to the historical routing rules.

The policy file pins both source revisions and trees. Only its explicitly
listed control files may differ between the product candidate and the proposed
PR head or the master squash result. The scoped branch, PR, master push, and
verified release tag must satisfy the exact base and ancestry checks.

All eight cells run the frozen full-suite recorder on both roles, with identical
locked dependencies and verified native parser bytes from the SHA-256 pinned
published v1.10.1 archive. Candidate package metadata differs only in version.
The legacy packed MCP smoke differs in exactly one transport option selecting
advanced mode; its pagination, identity, budget, and failure assertions are
unchanged. A separate packed smoke exercises the default six-tool surface.

The unchanged raw comparator is always preserved, including its exit status.
The reviewed identity policy admits only exact source-bound coordinate moves,
one intentional AGY detection-test replacement (valid AGY-only configuration
is now an installation signal, while generic Gemini/malformed/unrelated
configuration remains rejected), and three required new checks on every native cell:
real terminal spinner (ConPTY on Windows, PTY on Darwin/Linux), rejection of
non-local Windows path spellings, and pinned runtime identity plus explicit trust
(or fail-closed unsupported runtime). Both role suites must be strict green; no existing test may
be removed outside the reviewed replacement, get a different outcome, become
skipped, or be replaced by an ambiguous identity. No new failure or todo is
allowed. Every new check must execute, with zero new skips across the entire suite.
The portable comparator and historical policies remain unchanged. No general name-only fallback is used. The raw and reviewed reports
are emitted together with per-cell runtime and provenance.

A passing v1.11.0 cell is independent qualification evidence, never permission
to merge or publish. Hosted cancellations are not passes. No skipped test is counted as executed.
