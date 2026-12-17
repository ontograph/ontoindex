# OntoIndex

**Graph-powered code intelligence for AI agents.** Index any codebase into a knowledge graph, then query it via MCP or CLI.

> Important: OntoIndex has no official cryptocurrency, token, or coin. Any token using the OntoIndex name is not affiliated with this project or its maintainers.

Works with **Cursor**, **Claude Code**, **Codex**, **Ontocode**, **Windsurf**, **Cline**, **OpenCode**, and any MCP-compatible tool.

[![npm version](https://img.shields.io/npm/v/ontoindex.svg)](https://www.npmjs.com/package/ontoindex)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue.svg)](https://www.gnu.org/licenses/agpl-3.0.html)
[![GitHub](https://img.shields.io/badge/GitHub-ontograph%2Fontoindex-181717?logo=github)](https://github.com/ontograph/ontoindex)

- [Latest GitHub release](https://github.com/ontograph/ontoindex/releases/latest)
- **Repository:** [github.com/ontograph/ontoindex](https://github.com/ontograph/ontoindex)
- **Web UI:** [ontoindex.vercel.app](https://ontoindex.vercel.app)

---

## Why?

OntoIndex maps callers, dependencies and tests so your coding agent can check a change before editing. With `gn_context` it can start from a task description, read a symbol or a line range and ask for changes since a snapshot. Repeated reads can omit unchanged source. Use `force_read` to recover it.

## Quick Start

**Ask your agent to install OntoIndex** using the copyable prompt in [English](https://github.com/ontograph/ontoindex/blob/master/README.md#install-with-your-coding-agent), [Русский](https://github.com/ontograph/ontoindex/blob/master/README.ru.md#установка-через-агента) or [简体中文](https://github.com/ontograph/ontoindex/blob/master/README.zh-CN.md#让编程助手安装). It covers installation from source, MCP configuration, persistent project instructions and a real source read.

For a packaged release, follow the [installation guide](https://github.com/ontograph/ontoindex#installation). From the root of the project you want to index, run these commands if you want OntoIndex to generate project instructions and configure detected clients.

```bash
ontoindex --version
ontoindex analyze
ontoindex setup
```

Use `ontoindex analyze --skip-ai-context` to manage project instructions yourself. For a single client, you can register `ontoindex mcp --project <absolute-project-root>` in that client instead of using automatic setup. Reconnect MCP and check the tools it advertises. [Automatic capture in Codex](#automatic-capture-in-codex) requires a separate hook configuration.

### Editor Support

| Editor          | MCP | Skills | Hooks (auto-augment) | Support      |
| --------------- | --- | ------ | -------------------- | ------------ |
| **Claude Code** | Yes | Yes    | Yes (PreToolUse)     | **Full**     |
| **Cursor**      | Yes | Yes    | —                    | MCP + Skills |
| **Codex**       | Yes | Yes    | Optional capture     | MCP + Skills |
| **Ontocode**    | Yes | Yes    | —                    | MCP + Skills |
| **Windsurf**    | Yes | —      | —                    | MCP          |
| **OpenCode**    | Yes | Yes    | —                    | MCP + Skills |

> **Claude Code** gets the deepest integration: MCP tools + agent skills + PreToolUse hooks that automatically enrich grep/glob/bash calls with knowledge graph context.

### Community Integrations

| Agent                | Install                       | Source                                                    |
| -------------------- | ----------------------------- | --------------------------------------------------------- |
| [pi](https://pi.dev) | `pi install npm:pi-ontoindex` | [pi-ontoindex](https://github.com/tintinweb/pi-ontoindex) |

## MCP Setup (manual)

If you prefer to configure manually instead of using `ontoindex setup`:

### Claude Code (full support — MCP + skills + hooks)

```bash
# macOS / Linux
claude mcp add ontoindex -- npx -y ontoindex@latest mcp

# Windows
claude mcp add ontoindex -- cmd /c npx -y ontoindex@latest mcp
```

### Codex (full support — MCP + skills)

```bash
codex mcp add ontoindex -- npx -y ontoindex@latest mcp
```

#### Using OntoIndex with Lean-ctx

OntoIndex and [Lean-ctx](https://github.com/yvgude/lean-ctx) can work together. Use OntoIndex for task discovery, graph relationships and impact. Use Lean-ctx for targeted source reads and literal searches. Reuse the results from either tool instead of repeating the same search. If one tool cannot provide the needed evidence, use the other for that gap.

In a local pilot of ten coding tasks with Codex and Terra 6.1 High, explicit role instructions reduced agent actions from 91 to 82 and uncached input tokens from 155,836 to 142,254 compared with OntoIndex alone. Both configurations passed six tasks. Each task had one run per configuration, so these results do not establish savings for every project or model. The pilot used an earlier OntoIndex build, and the complete local experiment artifacts are not included in this repository. Token counts are not subscription charges.

Add project-specific guidance to `AGENTS.md` or to the shared instructions used by your agent. For example:

```markdown
## Code navigation and verification

- Use the exact absolute root of the current Git worktree as the OntoIndex `repo`.
- For an unfamiliar task, start with `gn_context` action `context` and reuse one `task_id` throughout the task. Use `scope` when the relevant directory is known.
- Before relying on graph results, check index freshness with `manage` action `ensure_fresh` and follow any pending analysis job to completion. Use semantic results only when embeddings are available and match the configured model.
- Read only missing methods or line ranges with Lean-ctx `ctx_read`. Use `ctx_search` for new literal patterns. Use OntoIndex for callers, dependencies and impact. If a tool fails or returns incomplete evidence, use the other tool for that gap.
- Reuse earlier results. Repeat a lookup only when evidence is missing, a source has changed, or verification requires it.
- After editing, run the checks appropriate to the project and report failures, warnings and skips. Use the project's review and impact rules. If there are no tests, choose another appropriate way to verify the change.
```

If Codex hooks are enabled, check their registration and trust with `/hooks`. OntoIndex Capture can compact supported checks and large source reads; Lean-ctx also offers command and read hooks. Enable only the hooks you intend to use, check their matchers and test representative commands before relying on them together. Hook behavior depends on the client and configuration. Use the installed capture doctor's diagnostics described below and keep full output available for verification.

The optional `gn_context` `output` and `resume` actions can associate a client-provided Jest or Vitest report with scenarios already delivered in a task. They are supplementary evidence, not proof that all requirements or unreported scenarios passed. A scenario marked `unverified` needs separate verification. See [BEHAVIOR-CHECKS.md](BEHAVIOR-CHECKS.md).

### Ontocode (Codex fork, full support — MCP + skills)

```bash
ontocode mcp add ontoindex -- npx -y ontoindex@latest mcp
```

### Cursor / Windsurf

Add to `~/.cursor/mcp.json` (global — works for all projects):

```json
{
  "mcpServers": {
    "ontoindex": {
      "command": "npx",
      "args": ["-y", "ontoindex@latest", "mcp"]
    }
  }
}
```

### OpenCode

Add to `~/.config/opencode/config.json`:

```json
{
  "mcp": {
    "ontoindex": {
      "command": "npx",
      "args": ["-y", "ontoindex@latest", "mcp"]
    }
  }
}
```

## How It Works

OntoIndex builds a complete knowledge graph of your codebase through a multi-phase indexing pipeline:

1. **Structure** — Walks the file tree and maps folder/file relationships
2. **Parsing** — Extracts functions, classes, methods, and interfaces using Tree-sitter ASTs
3. **Resolution** — Resolves imports and function calls across files with language-aware logic
   - **Field & Property Type Resolution** — Tracks field types across classes and interfaces for deep chain resolution (e.g., `user.address.city.getName()`)
   - **Return-Type-Aware Variable Binding** — Infers variable types from function return types, enabling accurate call-result binding
4. **Clustering** — Groups related symbols into functional communities
5. **Processes** — Traces execution flows from entry points through call chains
6. **Search** — Builds hybrid search indexes for fast retrieval

The result is a **LadybugDB graph database** stored locally in `.ontoindex/` with full-text search and semantic embeddings.

## MCP Tools

Your AI agent gets these tools automatically:

| Tool             | What It Does                                                     | `repo` Param |
| ---------------- | ---------------------------------------------------------------- | ------------ |
| `list_repos`     | Discover all indexed repositories                                | —            |
| `query`          | Process-grouped hybrid search (BM25 + semantic + RRF)            | Optional     |
| `context`        | 360-degree symbol view — categorized refs, process participation | Optional     |
| `impact`         | Blast radius analysis with depth grouping and confidence         | Optional     |
| `detect_changes` | Git-diff impact — maps changed lines to affected processes       | Optional     |
| `rename`         | Multi-file coordinated rename with graph + text search           | Optional     |
| `cypher`         | Raw Cypher graph queries                                         | Optional     |

> With one indexed repo, the `repo` param is optional. With multiple, specify which: `query({query: "auth", repo: "my-app"})`.

### Managed Freshness Recovery

`manage({action: 'ensure_fresh', repo})` is the prerequisite and managed-submission surface. With
`autoAnalyze: true`, it returns a structured submission status and either
queues or reuses work only when repository, target commit, source manifest,
requested graph or embedding capabilities, and analysis options match.

Observe a returned job ID with `manage({action: 'analyze_job', repo, jobId, job_action: 'status'})`. Its recovery disposition is
`REFRESH_RUNNING`, `REFRESHED`, `FAILED`, or `FRESHNESS_UNCONFIRMED`.
`REFRESHED` requires a job-bound publication receipt, the matching active
generation, and a final freshness check using the original capability
requirements. Exit code zero or job completion alone is not success proof.

Analysis locks are analyzer-owned. MCP clients and agents must never remove
`.ontoindex/analyze.lock`; retry the triggering graph operation unchanged only
after the terminal result is `REFRESHED`.

The stdio MCP server selects its project from `--project <path>` when supplied, then `ONTOINDEX_MCP_PROJECT_CWD`, then the git root of its working directory, or the working directory itself when it is outside a git repository. `ONTOINDEX_MCP_REPO` does not select the server project.

```bash
ONTOINDEX_MCP_PROJECT_CWD=/path/to/target/repo ontoindex mcp
ontoindex mcp --project /path/to/target/repo
```

`ontoindex mcp-doctor --repo <label-or-path> --project-cwd <path> --json` reports `READY`, `DEGRADED`, or `MISCONFIGURED`. `READY` means the target is configured; `DEGRADED` means it can run with a capability gap or a runtime/setup warning; `MISCONFIGURED` means the target or setup has a configuration mismatch. Optional `capabilityGaps` entries explain unavailable embeddings or language servers and informational runtime warnings. `processLiveness` reports servers bound by `--project` or by their working directory; several servers for one project are expected when separate client sessions start them. `setupHealth` checks editor setup, including `~/.agents/skills` only when `~/.codex/config.toml` or `~/.codex/hooks.json` exists; `ontoindex setup` creates the expected skills directory. The command exits with code 1 only for `MISCONFIGURED`.

## Environment Variables

- `ONTOINDEX_ROUTE_PROVIDER` is an optional absolute path to a trusted local ES module exporting a default route provider with `apiVersion: 1`, `id`, and an async `collect` function. The module runs with the indexer's permissions. Loading or validation errors fail indexing.
- `ONTOINDEX_EMBEDDING_REVISION` selects a model revision for both indexing and MCP queries. Keep it consistent with `ONTOINDEX_EMBEDDING_MODEL_HASH` and the existing index.
- With a local model pinned to a full commit hash, linked Git worktrees can reuse vectors for identical input text. The private cache in the common Git directory stores hashes and vectors. After an interrupted build, indexing scans the inputs again and reuses completed batches. HTTP providers and mutable revisions skip this cache.
- `ONTOINDEX_MAX_ACTIVE_ANALYZE_JOBS` sets the ceiling for concurrent analysis jobs (1–8, default 2). Admission reserves 512 MiB and estimates 2 GiB per active job, with a minimum of one job. Managed runners sharing an OntoIndex home wait for a free slot, subject to the analysis timeout. On macOS managed, HTTP and direct CLI analyses share a single slot. The HTTP job manager also applies its own admission limit and reports capacity errors for callers to retry.
- `ONTOINDEX_ANALYSIS_TIMEOUT_MS` sets the managed analysis job deadline in milliseconds. The default is `1800000` (30 minutes); values must be positive integers no greater than `2147483647`. Invalid values use the default.
- On macOS, `ONTOINDEX_ANALYSIS_MEMORY_MB` sets a shared budget for managed, HTTP and direct CLI analysis in MiB, from `512` to `65536`. The default is one quarter of physical memory, bounded to 1024–4096 MiB. The controller samples the physical footprints of registered MCP services sharing the same OntoIndex home, its own process and their descendants every 500 ms; the lowest configured service budget applies. Summing footprints can count shared pages more than once. Sampling is not a hard operating-system limit, so a fast allocation can temporarily exceed the budget. Services using another OntoIndex home are outside this budget. If an analyzer exceeds it, the controller stops its process group and retries with CPU, batch size 1 and a 512 MiB database buffer. Compatible cached vectors are reused. An explicit cancellation is not retried.
- Managed analysis requests are recorded on disk. When an MCP service starts or detects a dead runner, it can resume a pending job up to three times, provided the source still matches the submitted snapshot. It verifies an already published generation before reporting completion. A changed source, an explicit cancellation, or an unverifiable publication prevents automatic replay. After a Mac restart, recovery begins when an MCP service starts again. HTTP and direct CLI requests do not persist their job state across a controller or host restart; they must be submitted again and may reuse compatible cached vectors.
- `ONTOINDEX_MAX_INTERNAL_ROWS` raises the ceiling for internal query results from `50000` to at most `200000`. Raising it can increase memory use. Embedding cache and hash limits are configured separately with `ONTOINDEX_MAX_CACHED_EMBEDDINGS` and `ONTOINDEX_MAX_EXISTING_EMBEDDING_HASHES`; each remains below the internal row ceiling.
- Forced rebuilds preserve compatible existing embeddings. If their model identity or restoration cannot be verified, analysis fails before publishing a new index.
- `ONTOINDEX_MCP_STARTUP_PROFILE` controls the advertised MCP tools. The default `core` profile lists the 8 facades (`discover`, `search`, `inspect`, `impact`, `audit`, `refactor`, `manage`, and `docs`) plus `gn_context`, the bounded task context, source read, and change comparison tool. Set it to `public-full` to list all 63 tools. Other hidden legacy `gn_*` tools remain callable aliases.
- `gn_context` accepts `read_mode: "workspace" | "committed"` for context and source reads. Committed excerpts are returned only when graph provenance, pinned generation, and Git source all verify the same commit; otherwise the graph context is marked unverified and source excerpts are omitted. One response-wide `budget_bytes` ceiling (default `16000`, minimum `1024`) includes JSON metadata and warnings. The default `token_budget` is purpose-sized: `2000` for context and output, `1500` for focus or slice reads, `3000` for ordinary unselected reads, and `4000` for other reads and changes. The minimum is `256`. Requests using the default v2 behavior clamp valid values above `40000` bytes or `10000` tokens; `api_version: 1` rejects them. The token ceiling uses the estimate `ceil(serialized UTF-8 response bytes / 4)`; the effective byte ceiling is the smaller of `budget_bytes` and `token_budget × 4`. This estimate is not a tokenizer count. Truncated context/read/changes responses return `continuationCursor`; continue with the same action, cursor, and optional budget values. Generic continuation arrays, source snapshots, and Git changes use private temporary disk spools with capacity admission against currently available temporary-filesystem blocks, including concurrent reservations, block allocation, and directory metadata. If available disk is insufficient, the request returns an explicit capacity error and keeps all retained cursors; an `ENOSPC` during writing removes the partial spool and returns an explicit error. There is no fixed per-file size, cursor count, or total spool-byte cap. Context excerpts, outline reads, symbol reads, and full reads stream workspace or committed Git source with fixed-size buffers; source size and line length do not require a full in-memory copy. Outline previews include at most two UTF-8 parts per source line and mark any omitted parts; use `format: "symbol"` or `format: "full"` to continue reading. Symbol ranges page through the same snapshot cursor as full source reads. `changes(snapshot_id)` compares the retained source snapshot with a streamed workspace snapshot and returns signed pages, including long-line fragments; later worktree edits do not change that cursor's diff. Binary snapshot changes report hashes without a text diff. Read snapshots and continuation packages have a 30-minute idle TTL: each successful use of a snapshot or cursor extends the idle window, active operations are protected until they finish, and no new MCP request is needed for expiry cleanup. On exit, the process removes its own spools on a best-effort basis. After a crash, the first valid MCP request prunes spool directories whose encoded PID and process-start identity are no longer active; active sibling processes keep their spools. Legacy spool directories without verifiable owner identity are left untouched. Restarting the server invalidates cursors. Full text reads split long lines into UTF-8 byte-offset parts; binary reads have `status: "binary"` and return base64 chunks. Git-base changes stream all safe tracked and untracked paths into private temporary spool files, include reconstructible text and binary patches, and return ordered `patchPart` chunks. There is no file-count or patch-size cap. Path filters include descendants when they name a directory. To reduce repeated source, opt in with `track_reads: true` on a full or symbol read, follow every continuation, and retain the final `readReceipt`. Supplying it as `known_read_receipt` explicitly acknowledges that the caller retained all pages; matching source and exact scope return `status: "unchanged"`. Receipts are bearer capabilities, not client identity, and expire with their source snapshot or server restart. An invalid, expired or mismatched receipt returns current source. Use `force_read: true` to request source even when automatic repeat tracking applies. Use `symbol_uid` from an outline or context result to select an exact same-named symbol in a file.
- `ONTOINDEX_ALLOWED_HOSTS` adds trusted HTTP Host authorities for `serve` and `eval-server` (for example `localhost:8080` for a reverse proxy). Use up to 32 comma-separated hostnames or host:port authorities (IPv6 in brackets), each at most 255 characters. Hostnames are case-insensitive; host-only entries accept any port. Wildcards are unsupported; malformed entries are ignored with one stderr warning. Origin policy remains unchanged.
- `ONTOINDEX_MCP_IDLE_EXIT_MS` optionally exits the stdio MCP server after a period without requests or notifications; accepted values are `60000` through `86400000` milliseconds. Clients that do not restart a stopped stdio server will lose access to its tools, so leave this unset for those clients. The server does not exit while a repository connection pool is open; pools close after 5 minutes without a query. `manage({action: 'diagnose', repo})` reports `processMemory` for the running server.
- `ONTOINDEX_MAX_ARG_CHARS` limits string arguments accepted by MCP tools, REST `/api/search` and `/api/query`, and the eval server. It defaults to `2097152` characters and accepts values from `1024` through `67108864`.
- `ONTOINDEX_MAX_ARG_ITEMS` limits array arguments across tools; it defaults to `1024` items and accepts values from `1` through `65536`.
- `ONTOINDEX_MAX_ARG_TOTAL_BYTES` limits the UTF-8 size of serialized arguments; it defaults to the larger of `4194304` bytes or twice the string limit plus `1048576` bytes, and accepts values from `1024` through `134217728`.
- `ONTOINDEX_LBUG_BUFFER_MB` sets the read-only index connection's buffer pool size in MiB; it defaults to `256` and accepts `1` through `16384`. Unset, empty, `0`, or invalid values use the same 256 MiB default for both committed indexes and working-tree graph generations. A valid setting applies to both. Smaller limits reduce memory use but may cause complex graph queries to fail with an explicit buffer-pool error.
- `ONTOINDEX_LBUG_POOL_SIZE` sets the per-repository read connection pool size; it defaults to `2` and accepts `1` through `16`.
- `ONTOINDEX_AUTO_WORKSPACE` controls automatic preparation of current workspace reads. An absent setting or exactly `1` enables it; `0`, an empty setting, or any other value disables it. Supported CLI and MCP reads prepare an immutable workspace generation when eligible source, configuration or base identity changes. Matching clean inputs reuse the committed index without a workspace build. Relationship reads use the full supported workspace graph; fresh lexical search has no new semantic vectors. Graph resources, lazy read tools, docs code facts and group reads share the preparation boundary. Diagnostics and explicit historical references retain their own scope. See [Working with uncommitted code](#working-with-uncommitted-code) for coverage and recovery.
- `ONTOINDEX_WORKSPACE_BUILD_TIMEOUT_MS` limits one supervised workspace build; the default is `120000` ms. Each request gets a preparation deadline equal to that configured build timeout plus a `60000` ms margin for input capture, verification, and lock release, capped at `2147483647` ms. The default request deadline is `180000` ms. Cancelling one waiter does not cancel a shared build still needed by another waiter. Failed preparation returns its typed error; retry only where the response says the error is retryable.
- Indexing and workspace preparation have no application-imposed file-count, per-file size, aggregate input-size, or overlay-storage admission limit. `ONTOINDEX_WORKSPACE_MAX_FILES`, `ONTOINDEX_SCAN_MAX_FILE_KB`, and `ONTOINDEX_OVERLAY_BUDGET_BYTES` do not impose limits. AST node-count and nesting-depth ceilings are disabled by default; set `ONTOINDEX_PARSE_MAX_AST_NODES` or `ONTOINDEX_PARSE_MAX_AST_DEPTH` to a positive value to enable a ceiling. Dirty symbol overlays include all eligible changed source files. Ignore rules, supported languages, input-integrity checks, cancellation, and build deadlines still apply. Host memory, disk space, and runtime allocation limits determine practical capacity. Explicit `ontoindex analyze --workspace-graph` prepares a separate workspace graph while preserving the active index.

## Working with uncommitted code

### Task results and handoff in gn_context

Use the exact worktree root and one unique `task_id` for the whole task. Start with `context`. The first page aims to include a ranked source window with line numbers, subject to availability, provenance and the hard response limit. A lexical window is a lead. Check it before editing. General Russian programming terms expand to English search hints even without embeddings. Use `force_read: true` to see unchanged evidence again. Never treat missing edges as proof of absence when coverage is partial.

When available, `navigation` describes the evidence on the current page. The inferred task intent affects which checks are shown first. Follow directed `CALLS` paths to inspect the caller and the code it invokes. Check each highlighted condition against the indicated file and line. Missing edges, unexamined branches and candidate tests leave gaps. An empty section can also reflect the page budget.

Use one `read` with `targets` for up to 20 files, inclusive line ranges or exact symbols. Omit the format for a mixed list. A bare path requests a full file, so prefer a range or symbol when known. Continue with `action: "read"` and the returned cursor. Use a standalone read for anchors or a receipt. For an exact search, `path` and `symbol` can supply the scope and enclosing symbol. Conflicting selectors produce an error.

The following argument fragments assume the same `repo` and `task_id` on every call.

```json
{"action":"read","targets":[{"path":"src/service.ts","symbol":"validate"},{"path":"src/router.ts","start_line":18,"end_line":36}]}
{"action":"find","pattern":"validate(","scope":"src","within_symbol":"submit"}
{"action":"artifact","request":{"op":"put","path":"logs/build.txt","id":"build"}}
{"action":"artifact","request":{"op":"search","ids":["build"],"query":"failed","limit":5}}
{"action":"artifact","request":{"op":"read","id":"build","line":14,"context":3}}
{"action":"artifact","request":{"op":"common","ids":["first","second"]}}
{"action":"artifact","request":{"op":"put","path":"records.json","id":"records"}}
{"action":"artifact","request":{"op":"analyze","id":"records","operation":"group","field":"status"}}
{"action":"artifact","request":{"op":"analyze","id":"records","operation":"query","where":{"field":"status","value":"failed"},"fields":["name","duration"]}}
{"action":"artifact","request":{"op":"analyze","id":"build","operation":"diagnostics"}}
{"action":"artifact","request":{"op":"discover","id_prefix":"build"}}
{"action":"batch","operations":[{"action":"read","path":"src/index.ts","symbol":"build"},{"action":"symbol","symbol":"build","direction":"upstream"},{"action":"changes","base_ref":"HEAD"},{"action":"artifact","request":{"op":"search","query":"failed"}}]}
{"action":"handoff","request":{"op":"save","checkpoint":{"objective":"Investigate a failing build","evidencePaths":["src/index.ts"],"outstandingIssues":["Verify fix"]}}}
{"action":"handoff","request":{"op":"load","capability":"<private value from save>"}}
```

On Node.js 22.12.x or 23.0–23.3, start the MCP server with `node --experimental-sqlite` to enable artifact storage and automatic indexing of captured output. [Node.js SQLite support](https://nodejs.org/api/sqlite.html#sqlite) is enabled by default from 22.13 and 23.4 in those release lines.

- `artifact` uses private SQLite FTS5 storage in `~/.ontoindex/context-artifacts`. Use `list` to find IDs and `delete` with an ID to remove one. `put` takes one repository-relative text path, a local `capture:` handle as path, or inline `text`. Specifying an existing ID replaces its content. File inputs are limited to 32 MiB. The index covers up to 100,000 lines and 4,096 characters per line. Each task can hold 100 artifacts. Expired records are pruned on access after 24 hours of inactivity. HTTP sessions have separate scopes. Stdio uses the same local user, root and task ID across restarts. Session reset does not delete stored artifacts or original command logs.
- Search terms must occur on the same line. Inspect `complete`, diagnostics and the original source for partial results. Use `analyze` with `schema`, `count`, `filter` (field, value), `sort` (field, descending), `group` (field), `compare` (field, otherField), `project` (fields) or `anomaly` (numeric field, two standard deviations). JSON records, CSV and simple XML rows are supported. No scripts run. Complex XML, DTDs and external references are unsupported.
- Use `discover` with `id_prefix` or `source_prefix` to locate material in the current scope. New entries include a SHA-256 digest of stored text. Check the original file for later edits. Narrow `search` by `ids` or `source_prefix`. Use `read` with the returned ID and line for the original passage.
- For a local `query`, optionally filter by one exact `where` field and value. Select `fields` or aggregate by `group_by`. Omitting both returns counts. Inspect `scanned`, `count` and `complete` before using partial results. The `diagnostics` operation groups lines by severity and message with up to three examples per group. It can miss failures or match an ordinary sentence. Verify the command status separately.
- Associated workspace captures are indexed on the next scoped call, using the UUID part of the handle. Large task-scoped navigation pages are searchable by their page ID. These are historical observations. Set `ONTOINDEX_ARTIFACTS=0` to disable automatic indexing. Keep secrets out of logs, artifacts and checkpoints. Only results routed through this server or supported client hooks are available.
- `batch` accepts up to eight read-only operations within one budget. Follow returned cursors using the original action outside the batch. A `sameAs` index refers to a previous result, starting at zero. Check individual errors, exit codes, skipped tests and omissions before relying on a batch.
- `handoff` snapshots resume evidence plus explicit notes. Keep the capability private. Give it only to an authorized agent in the same checkout and read mode. A load checks HEAD and evidence files again. The receiving agent sees historical facts without inheriting read receipts. If paged, use `request.offset` equal to `nextOffset` and concatenate the text before decoding JSON. Idle expiry renews on load (30 minutes by default, configurable via `ttlMs` up to 24 hours).

For a benchmark run, execute `node scripts/context-agent-usage.mjs --measure resources.json -- COMMAND [ARG...]` on a host with compatible BSD or GNU time. Combine measurements with `node scripts/context-evaluate.mjs observations.json --resource CASE_ID resources.json --usage CASE_ID events.jsonl`. Use one completed Codex JSONL stream per run. CPU and peak RSS include the measurement helper and depend on the host's time utility. They exclude an independently running MCP service. Input, cached input and reasoning are reported separately to avoid double counting. Missing measurements stay unknown.

### MCP context, source, and change examples

```json
{"action":"context","repo":"/path/to/repo","query":"where is request validation handled?","read_mode":"workspace"}
{"action":"context","repo":"/path/to/repo","cursor":"<continuationCursor>"}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"outline"}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"auto"}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"signatures"}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"slice","start_line":20,"end_line":40}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"focus","literal":"validateRequest","context_lines":3}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"related","symbol_uid":"<uid from outline>"}
{"action":"read","repo":"/path/to/repo","format":"symbol","targets":[{"path":"src/handler.ts","symbol_uid":"<uid from outline>"},{"path":"src/validation.ts","symbol":"validateRequest"}]}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"symbol","symbol_uid":"<uid from outline>","track_reads":true}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"symbol","symbol_uid":"<same uid>","known_read_receipt":"<readReceipt from final page>"}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"symbol","symbol_uid":"<same uid>","known_read_receipt":"<readReceipt from final page>","force_read":true}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"full","read_mode":"committed","budget_bytes":16000,"token_budget":4000}
{"action":"read","repo":"/path/to/repo","cursor":"<continuationCursor>","budget_bytes":16000,"token_budget":4000}
{"action":"read","repo":"/path/to/repo","path":"src/handler.ts","format":"symbol","symbol":"handleRequest","read_mode":"workspace","budget_bytes":16000,"token_budget":4000}
{"action":"changes","repo":"/path/to/repo","snapshot_id":"<snapshotId>","budget_bytes":16000,"token_budget":4000}
{"action":"read","repo":"/path/to/repo","format":"diff","snapshot_id":"<snapshotId>"}
{"action":"changes","repo":"/path/to/repo","cursor":"<continuationCursor>","budget_bytes":16000,"token_budget":4000}
{"action":"changes","repo":"/path/to/repo","base_ref":"main","path":"src","budget_bytes":16000,"token_budget":4000}
{"action":"output","repo":"/path/to/repo","path":"test-output.log","exit_code":1}
{"action":"output","repo":"/path/to/repo","cursor":"<continuationCursor>"}
{"action":"resume","repo":"/path/to/repo","task_id":"my-task","decisions":["Keep the existing API"]}
{"action":"reset","repo":"/path/to/repo","task_id":"my-task"}
```

`action: "context"` combines graph and independent lexical candidates into a deduplicated file ranking. Symbol rankings favor exact names and actionable definitions; related tests are deduplicated by path. The response balances excerpts, relationships, files, symbols, and tests within its budget, retaining available category leaders where space permits. A `chain` on a relationship is an ordered sequence of symbol UIDs backed by identified `CALLS` edges. `chainEvidence: "partial"` means it is only the observed segment, not a complete execution trace. Graph and lexical retrieval can both be incomplete; check warnings and follow the continuation before treating the package as complete.

For `read`, omitted format defaults to `auto` (except `api_version: 1`, which preserves `outline`). Auto selects focus for a literal, slice for a line range, related for a symbol, full for a small text file, and signatures otherwise. Automatic related reads include the selected symbol and at most three outgoing CALLS. Explicit formats remain available. `slice` selects inclusive lines. `focus` selects the first literal match and its surrounding lines; later matches are not returned. `signatures` extracts supported callable headers and marks unsupported declarations unavailable. Explicit `related` reads up to 19 directly related indexed symbols. For a batch, omit the format to mix file, range and symbol targets. Explicit `format: "symbol"` accepts up to 20 symbol targets with a path and exactly one of `symbol` or `symbol_uid`; results identify their `targetIndex`, share a budget and use one continuation cursor. `format: "diff"` compares a retained read snapshot against the workspace and returns a `changes` response; continue that response using `action: "changes"`. Use `force_read: true` to recover source after an `unchanged` response or an automatic diff. Explicit receipts and cursors belong to the server process, expire after 30 minutes idle, and do not survive a restart; a receipt is a bearer capability, not a client identity.

Use one context query per discovery step. Read the resulting symbols or paths before refining. Follow the cursor for more candidates from the same search. Concurrent searches can share identical in-flight Git operations within an exact checkout. A completed search never supplies cached working-tree results to a later request.

### Targeted lookup and edit checks

Use the exact checkout root and a stable `task_id` on each request. `action: "auto"` maps a query to discovery, a pattern to `find`, a path to `read` and an exact symbol or UID to graph context. Add `direction: "upstream"` or `"downstream"` to the symbol lookup for impact. Keep any mandatory project impact check.

```json
{"repo":"/path/to/repo","task_id":"edit","action":"auto","query":"parse request headers","task_budget_tokens":12000}
{"repo":"/path/to/repo","task_id":"edit","action":"find","patterns":["parseHeaders","parseHeaderValue"],"scope":"src","extensions":["ts"],"context_lines":1}
{"repo":"/path/to/repo","task_id":"edit","action":"read","path":"src/parser.ts","symbol":"parseHeaders","anchored":true}
{"repo":"/path/to/repo","task_id":"edit","action":"read","path":"src/parser.ts","start_line":10,"end_line":15,"anchored":true,"expected_sha256":"<previous provenance.sha256>"}
```

`find` matches any supplied literal. Set `regex: true` for Git extended regular expressions. Restrict results with exact `filenames` or `within_symbol`. Inspect warnings, `skippedPaths`, `textComplete` and continuation pages. Narrow broad searches with `scope`. For anchored text, the first part of each line carries 16 hex characters of SHA-256 over UTF-8 excluding LF. Before editing, a fresh anchored workspace read with `expected_sha256` checks the **whole file** and rejects changes with `SOURCE_CHANGED`. A continuation still reads the original snapshot. A successful check does not lock the file during a later edit.

### Adaptive context and task memory

The first MCP discovery page aims for about 400 estimated tokens for an exact method, 500 for a path, 750 for ordinary discovery, 1250 for architecture and 3000 for complex dependencies, subject to the response limits. The limits are ceilings. Diagnostics, metadata and the minimum useful response can exceed the target. Compact pages favor up to five ranked file pointers and omit redundant explanations. The initial weights are 30% files, 25% symbols and 15% each for relationships, tests and excerpts. Unused space can move between categories. Ranking uses query intent and available evidence about definitions, callers, dependencies, tests and error handling. These signals are heuristic.

Use the same explicit `task_id` within an MCP session. The default soft target is 20000 estimated tokens per task, repository and read mode. Override it with `task_budget_tokens`. At 40%, 70% and 90% usage, automatic discovery and reads request smaller pages. Explicit response limits bypass this additional task-level reduction. Continuations, diagnostics and explicit source reads remain available. `resume.statistics` shows the mode, response text bytes, estimated tokens (bytes divided by four), remaining allowance and observed repeats.

When available, `resume.guidance` suggests up to three remaining targets, shows the estimated tokens left and flags incomplete evidence or repeated lookups. A related `context` request with the same task ID can also include guidance when space permits. Pass `guidance.targets` to `read` after checking their relevance. Suggestions use current file fingerprints and previously delivered evidence. A missed branch or a changed file can require another read.

Unchanged, previously delivered symbols, relationships and test references can be replaced by pointers marked `repeatedEvidence`. This requires matching workspace fingerprints and graph identity. Use the same query with `force_read: true` to expand the response within its limits, or follow its cursor for omitted results. A fresh query can reflect intervening changes. Explicit `api_version: 1` preserves the legacy page policy.

### Optional feature switches

These are independent switches, enabled only by the exact value `1`. Set each in the environment of the relevant MCP server, hook, or instruction generator before starting that process. All switches are off by default.

| Environment variable | Purpose |
| --- | --- |
| `ONTOINDEX_CAPTURE_SOURCES` | Capture additional supported shell reads and searches. |
| `ONTOINDEX_SHARED_READS` | Share confirmed source ranges between the hook and MCP. |
| `ONTOINDEX_NAVIGATION_V2` | Offer extra navigation and verification suggestions. |
| `ONTOINDEX_TASK_MEMORY_V2` | Save task checkpoints. |
| `ONTOINDEX_ARTIFACTS_V2` | Enable segmented artifacts and artifact handoff. |
| `ONTOINDEX_COMPACT_GUIDANCE` | Shorten generated instructions and tool descriptions. |
| `ONTOINDEX_COMPACT_CHAT` | Request concise replies in generated instructions. |
| `ONTOINDEX_USAGE_V2` | Add usage estimates by source. |
| `ONTOINDEX_CAPTURE_DIAGNOSTICS` | Record hook diagnostics. |

Navigation V2 adds advisory strategies, body windows and suggested checks for changed paths; verify these against source and tests. Compact guidance shortens generated instructions and MCP descriptions while retaining freshness, impact and verification gates. Compact chat adds a concise reply style independently. Usage estimates exclude unverifiable shell output and are not billing figures. Task memory checkpoints are historical and do not restore read receipts; recheck stale evidence. Artifact V2 can rank searches by the task query and suggest heuristic log segments; inspect the original lines. Handoff may include up to eight selected artifacts within a 96 KiB combined limit. Remove secrets and private capabilities before sharing: credential detection is incomplete.

### Measuring retrieval and agent work

Use one completed `codex exec --json` stream per agent run. Supply a JSON array with a distinct ID for each observation. The evaluator accepts optional ranked paths (`files`), relevant paths (`expected`), first-page latency (`ms`), time to the first relevant file (`firstRelevantMs`) and serialized MCP response size (`bytes`). Provide independent QA outcomes, corrections and a normalized quality score only when measured.

```json
[{"id":"run-1","expected":["src/parser.ts"],"files":["src/parser.ts"],"ms":150,"firstRelevantMs":150,"bytes":1800,"qaPassed":true,"qaCorrections":1,"qualityScore":0.9}]
```

```sh
node scripts/context-agent-usage.mjs run-1.jsonl
node scripts/context-evaluate.mjs observations.json --usage run-1 run-1.jsonl
```

The collector reads the specified stream only. It sums completed turn usage, reports cached input separately and counts MCP text bytes and recorded command output bytes. Cached input is a subset of input. Reasoning tokens are part of output. Recorded text can already have been compacted. An edit following a failed command alone establishes neither a QA failure nor its resolution. An incomplete run cannot supply complete token totals. The evaluator reports measured counts and partial sums separately. Missing provider usage and quality assessments remain unknown. Retrieval-only tests measure the response size and its token estimate. None of these metrics determines subscription charges.

### Follow-up reads and navigation replay

Keep one `task_id` for related requests. Overlapping slices may refer to already returned lines with `repeatedSource.ranges`. A changed, complete workspace `full` or `symbol` read can return a smaller replacement block. Match `baseSha256` to the previous file, keep `unchangedPrefix` and `unchangedSuffix` lines of the previous selection and replace the middle with `linesText`. An empty middle can indicate deletion. Use `force_read: true` for fresh source if the base is unavailable. Anchored reads, cursor pages, API v1 and explicit receipts retain their own contracts.

For unversioned reads a complete line range takes precedence over `format: "full"`. For `find`, the redundant `focus` format is ignored and context above ten lines per side is limited with a warning.

```sh
node scripts/context-replay.mjs /absolute/git/root completed.jsonl
```

Use a trusted checkout and a completed single-repository `codex exec --json` log or one JSON object of `gn_context` arguments per line. The runner starts the local build, checks and refreshes the index, and replays navigation against the present checkout. It does not execute recorded commands or reproduce historical edits. Each recorded task gets a new ID. For plain requests a cursor refers to the last page of the same task and action. The report contains timings, response text bytes and status flags without source or prompts. Check skipped requests separately. Exit codes are 0 for successful replay, 1 for an empty or failing run and 2 for setup or input failure. These measurements exclude model usage.

### Automatic capture in Codex

The optional hooks keep full command output in private local logs and return a preview with a `capture:` handle. Inspect the scripts in your installed build before enabling them. Captured logs can contain source or other sensitive data.

Merge the two groups below into the corresponding arrays of `~/.codex/hooks.json` (or the active `CODEX_HOME`). Preserve other hooks. Replace both paths in each command with absolute paths to Node and the installed script. Quote paths containing spaces. Avoid duplicate entries.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^Bash$",
        "hooks": [
          {
            "type": "command",
            "command": "/absolute/path/to/node /absolute/path/to/ontoindex/scripts/context-capture-hook.mjs",
            "timeout": 5
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "^(Bash|mcp__gitnexus__gn_context|mcp__ontoindex__gn_context)$",
        "hooks": [
          {
            "type": "command",
            "command": "/absolute/path/to/node /absolute/path/to/ontoindex/scripts/context-capture-hook.mjs",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

1. In Codex, open `/hooks` and review only these two commands. Verify that both are active and trusted. A separate `CODEX_HOME` needs its own setup and trust review. If your server uses a different name, adjust the MCP matcher to the tool name shown by your client.
2. In a new session, ask the agent to run a standalone `cat` on a non-sensitive UTF-8 source file in the checkout, larger than 8 KiB and at most 32 MiB. Use a single relative path, for example `cat -- src/example.ts` with an existing file. Confirm that the response shows a source preview, log path, handle and exit status. If it prints the full file, check the selected script version, the active profile and hook trust.
3. For more detail, request a symbol or line range with `gn_context` or retrieve the captured output by handle. A preview does not count as a full read or a successful test. A nonempty string response that exactly matches the source bytes can register a read even when the client omits the exit status; it is not a test result.

With `ONTOINDEX_CAPTURE_SOURCES=1` in the hook environment, source capture also accepts `sed -n 'N,Mp' file`; `head file`, `tail file`, or either with `-n N`; and `grep` or `rg` with a pattern and one to eight explicit files. Search accepts only the `-n`, `-i`, `-F` and `-w` options. Search output for multiple files retains the programs' file labels. Commands using a search directory, implicit repository search, other options, shell operators, pipes, redirection or expansion are left unchanged. Only supported system executables are eligible; custom executables and active ripgrep configuration are not rewritten.

Each explicit file must be a regular, non-symlink UTF-8 source file inside the checkout, larger than 8 KiB and no larger than 32 MiB. Common source extensions including `.ts`, `.js`, `.py`, `.php`, `.go` and `.rs`, plus `.md` and `.txt`, are accepted. Sensitive paths, private-key markers and structured data files such as JSON are excluded. This filtering cannot recognize every secret; use only non-sensitive files. For the source commands other than `cat`, stdout up to 8 KiB is returned exactly; larger output is summarized with an omission count, a private log path and a `capture:` handle. Stderr and the exit status are preserved. Read the indicated log for the full stdout or use the handle with `gn_context` `action: "output"`; a preview does not count as a full read. A confirmed `sed` range can register the exact delivered lines and byte digest; truncated or changed responses do not count as delivered.

Immediately before launching a source command, capture checks the working directory, path components and file identity again and stops if they changed. This does not eliminate a concurrent path replacement after that check; use a stable, trusted checkout.

From the checkout directory, run `node /absolute/path/to/ontoindex/scripts/context-capture-doctor.mjs` for a read-only diagnosis of the selected build. It asks Codex app-server for the hook registration and trust status and reports local PreToolUse/PostToolUse observation timestamps when available. Observation markers require `ONTOINDEX_CAPTURE_DIAGNOSTICS=1` in the hook environment; without it doctor cannot establish hook activity from those markers. It does not grant trust or prove that Codex accepted a rewritten command. A missing event means no observation is available; run a harmless Bash command in Codex after reviewing `/hooks`, then check again. The selected installed script and the script being diagnosed must be the same copy.

Capture defaults to standalone operation. To hand `git log` and `git diff` to a trusted Lean-ctx Bash hook for one project, run `node /absolute/path/to/ontoindex/scripts/context-capture-profile.mjs set lean-ctx /absolute/project/root`. The closest configured parent applies to subdirectories, but not across a nested Git checkout. A linked Git worktree inherits its main checkout's profile unless it has an explicit profile. A top-level `shell_hook_disabled = true` in its `.lean-ctx.toml` selects standalone even when a joint profile was configured. This setting controls Capture only; confirm separately that the Lean-ctx hook respects the opt-out. Other projects retain standalone behavior. Run the same command with `standalone` to restore Capture's Git handling, and run it with `show` from a project to inspect the effective profile. Settings are stored outside the installation in `${XDG_CONFIG_HOME:-~/.config}/ontoindex/capture-profiles.json`, so replacing the package does not reset them. The doctor warns when a trusted Lean-ctx hook conflicts with the standalone profile or is absent from the joint profile. These checks cover Codex hook inventory, not other clients. Optional `ONTOINDEX_CAPTURE_SOURCES=1` may overlap with Lean-ctx source commands.

Run supported checks such as `npm test`, `vitest run` or `pytest` as standalone commands. The hook skips explicit capture and recognized watch or machine-readable modes. Use `ONTOINDEX_CAPTURE=0 npm test` to opt out. Check the exit code, warnings and skips before reporting success. PostToolUse associates eligible results with the current task when the MCP response includes a session key. Without a trusted hook, use explicit capture.

For verbose checks, run `ontoindex-capture -- npm test` from the repository root (or `node /path/to/ontoindex/scripts/context-capture.mjs -- npm test`). It executes the supplied argv directly, prints a bounded heuristic summary and the actual exit code or signal, and streams both outputs to a private temporary log. Write errors and omitted bytes are reported; remove the displayed temporary directory when finished. Logs may contain secrets. The process exits with the command's status, or `128 + signal number` when signaled. Pass the displayed `capture:...` handle as `path` to `action: "output"` on the same host and repository, with the task's `task_id`. Outcome metadata is loaded automatically and remains client-reported. The bundled `skills/ontoindex-context/SKILL.md` describes the compact workflow for agents.

When a prior context response supplies `captureSession`, the optional `--session` argument associates the check automatically: `ontoindex-capture --session "$CAPTURE_SESSION" -- npm test`, where `CAPTURE_SESSION` contains that value. A later task-scoped context or resume call collects the outcome for the same server, task, repository and read mode. No extra call is needed solely for association; explicit `output` recovery remains available. Treat the session value as a private capability.

`action: "output"` also accepts an existing repository-relative log. It never executes commands or infers test success. It rejects traversal and symlink components, scans at most 64 KiB per page, and heuristically selects error, warning, skipped and summary lines. Diagnostic previews are limited to 128 bytes around the match. Classification can miss unfamiliar wording or keywords split across scan boundaries. Follow `continuationCursor` for later pages; the response identifies incomplete coverage and omitted text. The cursor is process-local, expires after 30 minutes idle, may be evicted after 1024 retained cursors, and fails if the log changes. Read the displayed log directly for raw details.

Session memory uses `resume` and `reset`, optionally scoped by `task_id` and `read_mode`. `resume` accepts explicit `decisions` and `open_issues`, at most 10 non-empty strings each, up to 256 characters per string. Observations include only the first response page, not continuations; workspace file observations are limited to files up to 1,000,000 bytes, and committed paths are not saved. At most eight observations of each type are retained. Output observations contain the caller-reported exit code or signal and path, never log text. These notes and observations are session-scoped, expire after 30 minutes idle and are lost when the server session ends; they are not a durable record. For HTTP, use a unique explicit `task_id` consistently on related calls, including continuations; local transports can use the default task when it is omitted.

For `read_mode: "committed"`, the graph generation and source path must resolve to the same verified commit. If they do not, `action: "context"` marks source provenance unverified and omits excerpts; `action: "read"` returns a provenance error. `budget_bytes` limits the complete serialized MCP tool result, including metadata, warnings and cursor. `token_budget` is an approximate ceiling, not a model tokenizer measurement; `response_budget_bytes` can impose an additional ceiling. Continue with the same `repo` and `action`, plus the returned `continuationCursor` as `cursor`; repeat the initial budgets when you want to keep the same page size. The cursor preserves the source selection, so do not resend paths, filters, format, or `read_mode`. Including `repo` keeps the continuation on the selected project when the server has multiple repositories. Each use extends the cursor's 30-minute idle lifetime. A server restart invalidates its cursors.

By default, ordinary text lines in read pages use `linesText`: LF-separated `number|text` entries, split on the first `|`. Long-line fragments remain in `lines` with byte offsets. Pass `api_version: 1` for the legacy array of line objects, including on each continuation call.

After a complete delivered workspace read, an automatic read of the same path can return a diff against the retained snapshot, or `status: "unchanged"` if identical. This requires the same task and server session, and no explicit selector, receipt or `force_read`; for HTTP, provide the same explicit `task_id` on the original read, each continuation and the repeated read. Snapshots expire after 30 minutes idle and are lost on restart. Resetting the task clears its tracked reads. Use `force_read: true` to request raw source again, including after an automatic diff.

For an explicit view of the indexed commit, add `read_mode: "committed"` and an
explicit repository to MCP `inspect/explore`, `inspect/context`, `impact/symbol`, or
`search/semantic`. This bypasses workspace preparation and excludes uncommitted
source, manual overlays and live LSP references. Responses include `readContext`
with indexed commit, generation, `sourceProvenance` (`commit`, `working-tree`, or
`unknown`), and `workingTreeIncluded` (`false`, `true`, or `null`). A committed
index analyzed from a dirty tree can include working-tree source, as these fields
report. Live or external enrichment options and repository groups are rejected.
Omission retains automatic workspace reads.
Repeat the same mode when following a pagination cursor.

Freshness `dirtyCoverage` describes symbol-overlay eligibility.
`workspaceReadiness.preparationChecked: false` means graph preparation has not
been checked. Choose committed evidence when current-worktree coverage is
unnecessary. Full workspace builds require host resources proportional to the
eligible source and resulting graph.

Automatic reads capture eligible files from disk and pin one immutable generation
for graph queries and source enrichment. Matching generations are reused. The
capture is verified within finite retries; it is not an atomic filesystem
snapshot. Unsaved editor buffers and dynamic or external resolver inputs are
outside its coverage. Parse failures and unsupported capabilities remain explicit.

The MCP server also watches the repository so saved edits refresh the overlay
early. The watch skips directories excluded by ignore rules. On Linux with
Node.js 22.x, 24.0–24.13 or 25.0–25.4, which cannot skip them, the server does
not watch and logs `Recursive watch skipped`; reads and a 30-second check still
pick up changes.

Logical pagination is bound to the admitted generation and input manifest; restart
the query when that binding changes. Saved response pages replay their original
bytes. Group reads prepare each repository independently and do not promise an
atomic snapshot across repositories. Read preparation preserves existing write
permissions and mutation guards.

Preparation failures return `workspace_busy`, `workspace_timeout`,
`workspace_cancelled`, `workspace_too_large` or `workspace_build_failed`.
Inspect the error and stderr before retrying; retry only when the response marks
the error retryable. A caller that expires before build admission starts no new
build. A build already admitted can finish for another waiter. Failed owned
captures are cleaned up; live readers retain their generation pins.

Set `ONTOINDEX_AUTO_WORKSPACE=0` to use committed/manual-overlay behavior.
`ontoindex analyze --dirty-overlay` and `ontoindex watch [path]` remain available
for manual operation; ordinary automatic reads require neither. Full workspace
graphs above the configured file gate fail explicitly. Adjust that gate only
for the available memory and CPU; the defaults and deadlines are listed above.

## Index Generations

`ontoindex clean --generations` prints a dry-run plan for obsolete index generations. It keeps the active generation and, by default, the two newest other generations, as well as generations with a live reader pin, incomplete generations, or generations while analysis is in progress. Add `--force` to delete eligible generations; `--keep <n>` sets the retained non-active generation count from `0` to `10` (default `2`), and `--all` applies the operation to every registered repository. A run deletes at most 50 generations. This mode never removes the active index or unregisters a repository. Publication also automatically prunes eligible older generations, including complete legacy generations without a retention marker. Readers must acquire a generation pin to preserve its pathname; an open file descriptor alone does not prevent pruning.

## MCP Resources

| Resource                                 | Purpose                                              |
| ---------------------------------------- | ---------------------------------------------------- |
| `ontoindex://repos`                      | List all indexed repositories (read first)           |
| `ontoindex://repo/{name}/context`        | Codebase stats, staleness check, and available tools |
| `ontoindex://repo/{name}/clusters`       | All functional clusters with cohesion scores         |
| `ontoindex://repo/{name}/cluster/{name}` | Cluster members and details                          |
| `ontoindex://repo/{name}/processes`      | All execution flows                                  |
| `ontoindex://repo/{name}/process/{name}` | Full process trace with steps                        |
| `ontoindex://repo/{name}/schema`         | Graph schema for Cypher queries                      |

## MCP Prompts

| Prompt          | What It Does                                                              |
| --------------- | ------------------------------------------------------------------------- |
| `detect_impact` | Pre-commit change analysis — scope, affected processes, risk level        |
| `generate_map`  | Architecture documentation from the knowledge graph with mermaid diagrams |

## CLI Commands

```bash
ontoindex setup                   # Configure MCP for your editors (one-time)
ontoindex analyze [path]          # Index a repository (or update stale index)
ontoindex analyze --force         # Force full re-index
ontoindex analyze --embeddings    # Enable embedding generation (slower, better search)
ontoindex analyze --skip-agents-md  # Preserve custom AGENTS.md/CLAUDE.md ontoindex section edits
ontoindex analyze --verbose       # Log skipped files when parsers are unavailable
ontoindex mcp                     # Start MCP server (stdio) — serves all indexed repos
ontoindex serve                   # Start local HTTP server (multi-repo) for web UI
ontoindex index                   # Register an existing .ontoindex/ folder into the global registry
ontoindex list                    # List all indexed repositories
ontoindex status                  # Show index status for current repo
ontoindex clean                   # Delete index for current repo
ontoindex clean --all --force     # Delete all indexes
ontoindex wiki [path]             # Generate LLM-powered docs from knowledge graph
ontoindex wiki --model <model>    # Wiki with custom LLM model (default: gpt-4o-mini)
ontoindex mcp-doctor --repo <label-or-path> --project-cwd <path> --json  # Diagnose MCP target selection

# Repository groups (multi-repo / monorepo service tracking)
ontoindex group create <name>     # Create a repository group
ontoindex group add <name> <repo> # Add a repo to a group
ontoindex group remove <name> <repo> # Remove a repo from a group
ontoindex group list [name]       # List groups, or show one group's config
ontoindex group sync <name>       # Extract contracts and match across repos/services
ontoindex group contracts <name>  # Inspect extracted contracts and cross-links
ontoindex group query <name> <q>  # Search execution flows across all repos in a group
ontoindex group status <name>     # Check staleness of repos in a group
```

## Remote Embeddings

Set these env vars to use a remote OpenAI-compatible `/v1/embeddings` endpoint instead of the local model:

```bash
export ONTOINDEX_EMBEDDING_URL=http://your-server:8080/v1
export ONTOINDEX_EMBEDDING_MODEL=BAAI/bge-large-en-v1.5
export ONTOINDEX_EMBEDDING_DIMS=1024          # optional, default 384
export ONTOINDEX_EMBEDDING_API_KEY=your-key   # optional, default: "unused"
export ONTOINDEX_EMBEDDING_DOCUMENT_PREFIX="search_document: "  # optional, e.g. nomic-embed
export ONTOINDEX_EMBEDDING_QUERY_PREFIX="search_query: "        # optional
ontoindex analyze . --embeddings
```

Works with Infinity, vLLM, TEI, llama.cpp, Ollama, LM Studio, or OpenAI. When unset, local embeddings are used unchanged.

## Multi-Repo Support

OntoIndex supports indexing multiple repositories. Each `ontoindex analyze` registers the repo in a global registry (`~/.ontoindex/registry.json`). The MCP server serves all indexed repos automatically.

## Supported Languages

TypeScript, JavaScript, Python, Java, C, C++, C#, Go, Rust, PHP, Kotlin, Swift, Ruby

### Language Feature Matrix

| Language   | Imports | Named Bindings | Exports | Heritage | Type Annotations | Constructor Inference | Config | Frameworks | Entry Points |
| ---------- | ------- | -------------- | ------- | -------- | ---------------- | --------------------- | ------ | ---------- | ------------ |
| TypeScript | ✓       | ✓              | ✓       | ✓        | ✓                | ✓                     | ✓      | ✓          | ✓            |
| JavaScript | ✓       | ✓              | ✓       | ✓        | —                | ✓                     | ✓      | ✓          | ✓            |
| Python     | ✓       | ✓              | ✓       | ✓        | ✓                | ✓                     | ✓      | ✓          | ✓            |
| Java       | ✓       | ✓              | ✓       | ✓        | ✓                | ✓                     | —      | ✓          | ✓            |
| Kotlin     | ✓       | ✓              | ✓       | ✓        | ✓                | ✓                     | —      | ✓          | ✓            |
| C#         | ✓       | ✓              | ✓       | ✓        | ✓                | ✓                     | ✓      | ✓          | ✓            |
| Go         | ✓       | —              | ✓       | ✓        | ✓                | ✓                     | ✓      | ✓          | ✓            |
| Rust       | ✓       | ✓              | ✓       | ✓        | ✓                | ✓                     | —      | ✓          | ✓            |
| PHP        | ✓       | ✓              | ✓       | —        | ✓                | ✓                     | ✓      | ✓          | ✓            |
| Ruby       | ✓       | —              | ✓       | ✓        | —                | ✓                     | —      | ✓          | ✓            |
| Swift      | —       | —              | ✓       | ✓        | ✓                | ✓                     | ✓      | ✓          | ✓            |
| C          | —       | —              | ✓       | —        | ✓                | ✓                     | —      | ✓          | ✓            |
| C++        | —       | —              | ✓       | ✓        | ✓                | ✓                     | —      | ✓          | ✓            |

**Imports** — cross-file import resolution · **Named Bindings** — `import { X as Y }` / re-export tracking · **Exports** — public/exported symbol detection · **Heritage** — class inheritance, interfaces, mixins · **Type Annotations** — explicit type extraction for receiver resolution · **Constructor Inference** — infer receiver type from constructor calls (`self`/`this` resolution included for all languages) · **Config** — language toolchain config parsing (tsconfig, go.mod, etc.) · **Frameworks** — AST-based framework pattern detection · **Entry Points** — entry point scoring heuristics

## Agent Skills

OntoIndex ships with skill files that teach AI agents how to use the tools effectively:

- **Exploring** — Navigate unfamiliar code using the knowledge graph
- **Debugging** — Trace bugs through call chains
- **Impact Analysis** — Analyze blast radius before changes
- **Refactoring** — Plan safe refactors using dependency mapping

Installed automatically by both `ontoindex analyze` (per-repo) and `ontoindex setup` (global).

## Requirements

- Node.js >= 20
- Git repository (uses git for commit tracking)

## Release candidates

Stable releases publish to the default `latest` dist-tag. When a pull request
with non-documentation changes merges into `master`, an automated workflow also
publishes a prerelease build under the `rc` dist-tag, so early adopters can
try in-flight fixes without waiting for the next stable cut. (Docs-only
merges are skipped.)

```bash
# Try the latest release candidate (pre-stable — may change at any time)
npm install -g ontoindex@rc
# — or —
npx ontoindex@rc analyze
```

Release-candidate versions follow the standard semver prerelease format
`X.Y.Z-rc.N`, where `X.Y.Z` is the next stable target (bumped from the
current `latest` by patch by default; `minor` or `major` when kicking off a
bigger cycle) and `N` increments per published rc. Example sequence:
`1.9.1-rc.1`, `1.9.1-rc.2`, …, then once `1.9.1` ships stable, the next patch-cycle starts at
`1.9.2-rc.1` (or `1.10.0-rc.1` for a minor/bigger cycle). See the [Releases page](https://github.com/ontograph/ontoindex/releases)
for the full list; stable `latest` is unaffected.

## Troubleshooting

npm 11 blocks dependency install scripts; the installer passes `--allow-scripts=ontoindex,tree-sitter,@ladybugdb/core` for global installs, while project-local installs need an `allowScripts` field in `package.json`.

### `Cannot destructure property 'package' of 'node.target' as it is null`

This crash was caused by a dependency URL format that is incompatible with
certain npm/arborist versions ([npm/cli#8126](https://github.com/npm/cli/issues/8126)).
It is fixed in **ontoindex v1.9.0+**. Upgrade to the latest version:

```bash
npx ontoindex@latest analyze          # always uses the newest release
# — or —
npm install -g ontoindex@latest       # upgrade a global install
```

If you still hit npm install issues after upgrading, these generic workarounds
may help:

```bash
npm install -g npm@latest            # update npm itself
npm cache clean --force              # clear a possibly corrupt cache
```

### Optional native grammar build warnings

Some optional language grammars (Dart, Kotlin, Swift, Proto) require native
compilation. If an optional grammar fails to build, OntoIndex still installs and
continues to work; only that language's parsing support is skipped.

Local native build requirements:

- Node.js 20 LTS or 22 LTS
- npm with install scripts enabled
- Python 3
- `make`
- a C/C++ compiler (`g++` on Linux, Xcode command line tools on macOS)

If optional grammar build warnings appear:

```bash
# Ubuntu/Debian: sudo apt install python3 make g++
# macOS: xcode-select --install

npm install -g ontoindex
```

### Analysis runs out of memory

For very large repositories:

```bash
# Increase Node.js heap size
NODE_OPTIONS="--max-old-space-size=16384" npx ontoindex analyze

# Exclude large directories
echo "vendor/" >> .ontoindexignore
echo "dist/" >> .ontoindexignore
```

`bin/` is ignored by default. To index one source file from the repository-root
`bin/` directory, add an exact opt-in to `.ontoindexignore`:

```gitignore
!bin/
!bin/my-script.py
```

The first rule lets the scanner enter `bin/`; only exact source-file entries
are included. Wildcards, data files, and other built-in ignored directories
remain excluded.

## Privacy

- All processing happens locally on your machine
- No code is sent to any server
- Index stored in `.ontoindex/` inside your repo (gitignored)
- Global registry at `~/.ontoindex/` stores only paths and metadata

## Web UI

OntoIndex also has a browser-based UI at [ontoindex.vercel.app](https://ontoindex.vercel.app) — 100% client-side, your code never leaves the browser.

**Local Backend Mode:** Run `ontoindex serve` and open the web UI locally — it auto-detects the server and shows all your indexed repos, with full AI chat support. No need to re-upload or re-index. The agent's tools (Cypher queries, search, code navigation) route through the backend HTTP API automatically.

## License

[GNU Affero General Public License v3.0 or later](https://www.gnu.org/licenses/agpl-3.0.html)
