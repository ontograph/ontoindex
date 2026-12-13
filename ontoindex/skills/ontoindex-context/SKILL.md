---
name: ontoindex-context
description: Use compact OntoIndex context and recoverable command output for coding tasks.
---

# OntoIndex context

Use the same explicit repo and unique task_id. For independent lookups use action batch with up to eight read-only operations, checking each result for errors or omissions. A repeated reference can be expanded with force_read. Keep original diagnostics and cursors.

For large logs, data or docs use action artifact with request.op put (one path, capture: handle as path, or text), then search by query, read by id/line/context, common by ids, or analyze by id/operation. Associated workspace captures are indexed automatically. Try discover with id_prefix or source_prefix before recapturing. Use analyze operation query with where and fields or group_by. Use diagnostics to group log messages, then read the source lines. Prefer local counts, groups and projections to reading entire datasets. Review incomplete results and exit status. Never store secrets.

For a restart or an authorized subagent, use action handoff and request.op save with a checkpoint of objective, constraints, confirmedFacts, decisions, evidencePaths, edits, checks, outstandingIssues and resultHandles. Share the private capability only with that recipient. Use request.op load with the capability in the same checkout and mode. Verify stale paths. A checkpoint does not grant another agent's read receipts.

Follow the current project's instructions and permissions first. Resolve the exact Git worktree root and complete its required OntoIndex freshness gate before graph-dependent work. Use the same root in every call.

Start with one `gn_context` action `context` for discovery. Include distinctive identifiers and the intended change. Wait before refining. If the target is known, go straight to `read`. For exact text, use `find` with `pattern` or `patterns`, optional `regex`, `scope`, `extensions`, `filenames` or `within_symbol`. Check skipped paths and warnings. Action `auto` routes explicit query, pattern, path, or symbol selectors. Add `direction` to an exact symbol lookup for impact.

Before editing, use `anchored: true` with a single targeted source read. To check for concurrent changes, pass the previous `provenance.sha256` as `expected_sha256` on a fresh anchored workspace read. Re-read after `SOURCE_CHANGED`. A cursor reads an older snapshot. Use `force_read: true` to recover omitted repeats. Set `task_budget_tokens` with a task ID for a cumulative target. Check `resume.statistics` when needed. The estimate excludes provider-side costs.

Check the current page's `navigation` when present. Follow observed caller and dependency paths, inspect relevant guards, and verify any gaps before editing. The inferred intent and candidate tests are advisory. When `context` or `resume` returns `guidance.targets`, check relevance and send the useful targets together in one read. Review `guidance.advice` before repeating a search.

Combine independent source reads with `action: "read"` and up to 20 `targets`. Give each target a path and one selector (`symbol`, `symbol_uid`, or `start_line` with optional `end_line`). Ranges are inclusive; omitting `end_line` reads through the snapshot's end. A path alone requests the entire file. For mixed targets omit the format. Use top-level `force_read: true` to recover omitted source for the whole batch. If a legacy server rejects that option, force only the missing locations individually. Keep `track_reads` and `known_read_receipt` on standalone reads. Follow a continuation with `action: "read"` and its cursor. Search again only for a specific missing fact with new evidence. For `changes`, supply exactly one baseline, either `snapshot_id` from a prior read or an explicit Git `base_ref`. Use ordinary source reads for exact recovery. Keep all required project search, impact and QA gates.

Choose a unique `task_id` for this task and pass it consistently to related calls, including continuations, particularly with HTTP clients. Use `resume` for an actual handoff or interruption, not as a routine first call; memory is session-scoped, expires, and may be incomplete. Verify its evidence against the current workspace.

Run each non-interactive test as a standalone host command under existing permissions. Trusted OntoIndex PreToolUse and PostToolUse hooks wrap supported commands and associate checks after a successful scoped context call in the same turn and working directory. Keep the log handle for recovery. Never rerun a check just to capture it. If hooks are unavailable, use the wrapper explicitly. If a prior context response supplied `captureSession`, put that value in `CAPTURE_SESSION` for this invocation:

```sh
ontoindex-capture --session "$CAPTURE_SESSION" -- npm test
```

Otherwise omit `--session "$CAPTURE_SESSION"`. Without the installed command, run the packaged `scripts/context-capture.mjs` with Node. The next task-scoped context or resume call can collect associated outcomes for the same server, task, repository and read mode; no extra call is required solely for association.

The command runs directly without a shell. The summary gives exit code, signal, heuristic diagnostics and a private temporary log and `capture:` handle. From the same repository and host, pass that handle as `path` to `gn_context` action `output` with the task ID for later expansion and session continuity. Outcome metadata is local and client-reported. Log write errors and omitted bytes are reported; inspect them before relying on recovery. The log may contain secrets; remove its displayed directory when finished. To bypass summarization, run the command normally or read the displayed log with ordinary tools. Never use capture to bypass a permission or project rule.
