# Checking discovered behavior

Start with `gn_context` using `action: "context"`, a query, and a stable `task_id`. The response can include located conditions, caller conditions, and candidate test scenarios in `navigation.checks`. These are leads: inspect their source and relevance before editing. Only checks delivered in the response are recorded, and output budgets can omit evidence.

After editing, run the relevant tests independently and save a Jest or Vitest JSON report inside the repository. Register the report with `gn_context` using `action: "output"`, the same `task_id`, the report's repository-relative `path`, and the actual `exit_code`. Then call `gn_context` with `action: "resume"` and the same `task_id`.

`behaviorChecks` compares the recorded source text with the current source and reports `present`, `moved`, `changed_or_missing`, `ambiguous`, or `unavailable`. Presence alone is not a passing test. A scenario can show `passed`, `failed`, or `skipped` only when an unchanged test file and an unambiguous exact test path and title match a sufficiently recent client-provided report. Other checks remain `unverified`. The report is client-provided evidence, not independent proof of execution or complete coverage. Review changed conditions and any unverified scenarios manually.

The comparison tracks delivered context files, reads, and reported changes within the task. Reports must be newer than the recorded evidence and tracked files. Missing files, incomplete or oversized reports, duplicate matches, and tracking limits prevent a positive result. Reports and source files are bounded in size. Session memory is temporary; repeat discovery if the session expires or is reset. A report does not verify scenarios omitted by retrieval, pagination, or response budgets.
