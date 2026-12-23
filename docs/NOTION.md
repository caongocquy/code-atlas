# Notion roadmap workflow

## Sources of truth

- [CodeAtlas project in Notion](https://app.notion.com/p/3ff02b8c13d081cb82c1cf050bd5f04d)
  is the planning, decision, and progress-tracking source.
- [Notion task database](https://app.notion.com/p/fd5ad985ce81450488648696eda4b23b)
  contains roadmap tasks and their acceptance criteria.
- GitHub is authoritative for code, pull requests, CI results, releases, and
  test or implementation evidence. A Notion status does not replace that
  evidence.
- Repository architecture and contribution rules remain in [agent instructions](../AGENTS.md)
  and local `docs/plan.md` and `docs/git-workflow.md` when available.

## Roadmap workstreams

The project roadmap groups work into these six streams:

| ID | Workstream |
| --- | --- |
| CA-01 | MCP response optimization |
| CA-02 | Edge correctness |
| CA-03 | Framework-aware flows |
| CA-04 | Incremental indexing |
| CA-05 | Agent evaluation |
| CA-06 | Advanced graph research |

## Agent workflow

1. Before proposing or implementing roadmap work, inspect the current `HEAD`,
   branch, and working-tree changes. Read relevant repository guidance and
   search the existing implementation to avoid rebuilding functionality that
   is already present.
2. When Notion access is available, open the project and find the relevant
   task in the task database using its `CA-XX` identifier or workstream. Read
   the task description, decisions, dependencies, and every acceptance
   criterion before planning implementation. Reference the `CA-XX` ID in the
   implementation plan and pull request description.
3. If the connector is unavailable, use the repository documentation,
   including `docs/plan.md` and applicable specs or ADRs. Record in the plan or
   PR that Notion could not be checked; do not invent task details or claim a
   Notion update.
4. Keep implementation evidence in GitHub: link the relevant PR, CI run, and
   focused test or other verification results. Update the Notion task with a
   concise progress summary and links to that evidence only when access is
   available and the update is supported by the evidence.
5. Change task status only when actual implementation or verification evidence
   supports the new status. Mark a task Done only after every acceptance
   criterion is satisfied and the supporting evidence is available in GitHub.
6. Do not silently replace or overwrite Notion task content. Preserve existing
   decisions and criteria; make an explicit, attributable update when a change
   is needed, and retain the prior context.
