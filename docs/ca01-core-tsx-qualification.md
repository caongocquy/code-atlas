# CA-01 core/TSX proposed-target qualification (non-release)

This independent, immutable pair binds v1.9.0 baseline
`ec6bfd4decca681a5884d435e74d95cb40990f3b` and the Windows-verified
core/TSX candidate `789c5fa0205a24a7c240bb5b42175d643fc4e680`. Both
trees and reviewed source blobs are pinned in the contract. Only these
product revisions plus the six named control files may select the route.
Other changes retain the historical route, including the independent prior
JS parser-aware pair. Legacy parity and historical CA-01 remain unchanged
and NOT_RUN for this new pair. No merge or release authorization follows.

The stable npm package is pinned by published SHA-512 integrity. The
candidate package comes from the actual all-four-target release smoke run
52667901075, artifact 18207251192 whose repository identity, exact commit,
outer ZIP SHA-256, CRC and inner tarball SHA-256 must match. If unavailable
or expired, the workflow fails closed; a newly reviewed native artifact or
independent builds are needed, not a mutable replacement. Each role's
own exact distribution verifier must check all 12 parser packages and all
four native targets. Reviewed TypeScript parser source and N-API layout
changes are explicit; all other source provenance, non-native inventory,
patches, and native shapes remain equal. No model download is intended.

All eight native runner/Node cells independently build, typecheck and lint
both sources, run the focused existing CA-01 contracts and candidate
cancellation/TSX tests, record both complete suites with the frozen
recorder, preserve the unmodified raw comparator, and exercise the
packed-candidate MCP contract. Both suites must be strict green, with no
new or changed skips, failures or todos. Exactly 15 reviewed location moves
and one exact renamed passing test (legal import types now complete;
malformed syntax still partial) may be translated on a copy, never the raw
evidence. Changes to source, identity, disposition, runtime or inventory
fail closed. The summary requires all eight successful cells; canceled
jobs remain canceled. This scope is not a substitute for portable release
qualification or separate merge/publish approval.
