# Optional OpenCode adapter

For a model that OpenCode can run without credentials, set only its full catalog ID. This is a fragment to merge into the plan's existing policy. Keep the embedding model in `policy.model`.

```json
{
  "policy": {
    "opencode": {
      "model": "opencode/deepseek-v4.1-flash-free"
    }
  }
}
```

Check the ID with `opencode models` before a trial. Availability can change. No custom endpoint, key file, provider override or proxy is needed. A hosted model still receives the prompt and tool results. Use only approved, secret-free snapshots.

For read-only navigation with a managed OntoIndex generation, also set `policy.opencode.committedSnapshot` to `true`. The runner checks the source digest and HEAD against preflight, copies the generation into a private directory for reader locks, registers only this snapshot and removes the copy after the run. The MCP bridge pins `context`, `read`, `find` and `symbol` to this repository, task and committed revision. Other OntoIndex actions are blocked. Continuation cursors keep the original read mode. This mode requires a clean committed generation with LadybugDB. The runner rejects `ONTOINDEX_VECTOR_BACKEND=auto` and `zvec` because it does not copy the separate Zvec mirror. The sandbox still blocks writes to the original checkout and index. Allow disk space for a copy per simultaneous run.

Run the plan with `node scripts/comparison/run.mjs PLAN.json OUTPUT --allow-agents`. Use a new output directory when changing the plan.

`scripts/comparison/opencode-agent.mjs` exports `runAgent({ repo, query, taskId, arm, policy, stage })`. Calling it starts a real OpenCode session; importing it does not. Do not call it while preparing a benchmark or running fixture tests. It requires macOS and `/usr/bin/sandbox-exec`.

`stage` is `navigation` or `solve`. `arm` contains `id`, `command`, `args` and optional `env`; `{repo}` in an argument expands to the canonical repository root. Optional `arm.lean` has the same command, args and env fields. MCP servers use stdio and run with the repository as their working directory. Server names are always `ontoindex` and `lean`; `arm.id` identifies the comparison arm and never changes the names visible to the model. MCP environment values cannot override HOME, TMPDIR, XDG or OpenCode configuration paths.

`policy.opencode` accepts `command` (default `opencode`), a required `model` in `provider/model` format, `provider`, `baseURL`, `timeoutMs`, and either `envFile` with `keyEnv`, or `authFile`. `envFile` is read as literal dotenv assignments, without shell evaluation or variable interpolation. `authFile` must be an OpenCode JSON auth file with a `key` field for the selected provider. With credentials, `provider` and an HTTPS OpenAI-compatible `baseURL` are required. The model portion must match the model in the provider request. Other authentication types are unsupported. Without either credential option, OpenCode runs with an empty isolated home and a minimal environment; no existing local profile is implicitly copied.

The provider key stays in the parent process. A temporary loopback proxy holds the key and injects it into requests to the configured HTTPS endpoint; it accepts only authenticated POST requests to one path (`apiPath`, default `/chat/completions`; `/responses` and `/messages` may also be selected), requires the selected model, and refuses redirects. The temporary proxy token is available to OpenCode and could be used by its tools during the run, but does not reveal the provider key. The source credential file is denied to the sandboxed process. Only the selected dotenv key is extracted. The adapter does not log prompts, credentials, or raw process output; known secrets are redacted from the returned answer and error.

Each run gets private temporary home, XDG, configuration and cache directories, removed afterward. The process receives a minimal environment plus explicitly configured MCP environment values. Project OpenCode configuration and Claude integration are disabled. Navigation denies filesystem writes outside the temporary directory, including the repository; `/dev/null` and `/dev/tty` are allowed. Solve also permits writes inside the repository. OpenCode permissions deny shell and unlisted tools; navigation allows built-in read/search and only OntoIndex `gn_context` actions `context`, `find`, `read`, `symbol`, `search`, `inspect`, and Lean `ctx_read`, `ctx_search`, `ctx_tree`, `ctx_glob`. The MCP proxy filters `tools/list` and rejects other calls and actions. Solve also allows edit/write and configured MCP tools. MCP commands are trusted code: the sandbox does not prevent network access or reads of other accessible files, and it is not a general security boundary for untrusted servers. A solve run changes the supplied checkout, so use a disposable checkout. A separate caller must review the changes and run tests.

Results contain elapsed `ms`, token totals (`inputTokens`, `cachedTokens`, `outputTokens`, `reasoningTokens`, `cacheWriteTokens`), tool `calls` and `callErrors`, answer text, `mcp.configured`, `mcp.observed`, optional `mcp.lean` with its own configured/observed flags, and `error`. Missing token data is `null`, including when any step omits that field. `mcp.observed` means an emitted tool event had the configured server prefix; false does not prove the server failed to connect. An explicit error or nonzero exit is reported. Actual provider support, model availability, event formats and MCP availability must be established by a separately authorized real run; fixture tests do not establish them.

## Comparing tool choice

For trials with a credentialed `/chat/completions` proxy, merge the following settings into
the plan and set `firstContext: true` only on the arms that require an opening context call.

```json
{
  "policy": { "opencode": { "neutralTools": true, "verifyFirstTools": true } },
  "arms": [
    { "id": "free" },
    { "id": "context-first", "firstContext": true }
  ]
}
```

In this mode each configured MCP server starts under the same sandbox before OpenCode.
The adapter waits for `initialize` and a successful filtered `tools/list` on each session.
OpenCode connects to these sessions through private Unix sockets with `/usr/bin/nc -U`.
Startup counts toward `timeoutMs`. The proxy rejects requests without tools locally,
including auxiliary title requests. Before forwarding the first tool-bearing request,
it checks for `ontoindex_gn_context`, all three shortcuts if enabled and
`lean_ctx_read` if Lean is configured. A missing required tool blocks forwarding and
fails the attempt, even if a later listing succeeds.

`firstRequest.tools` records the incoming names before selection, with unknown names
replaced by `other`. Inspect `toolCount`, `missing` and `error` in the same object.
For `firstContext`, the proxy offers only `ontoindex_gn_context` with `action` set to
`context` and a required query until a tool result enters the history. Subsequent steps
allow free choice. The model supplies the query. `firstRequest.firstContextVerified`
requires a successful first call in both OpenCode and the MCP trace, a matching nonblank
query and no overlapping later tool events. It is null for free choice. A failed
check makes `available` false and disqualifies the attempt. Without `verifyFirstTools`
the ordinary neutral mode checks server listings only and produces no `firstRequest`.

Set `policy.opencode.neutralTools` to `true` for free choice. Use the same task wording in every arm.
For example, ask “Locate the implementation change in this checkout. Report the most likely file, symbol, short line range and a relevant test. Do not edit files.” Keep usage instructions and tool names out of the query. The plan supplies the query verbatim and the runner adds a task ID. Native reads remain available. A successful tool listing for each configured server is required in this mode. See `available` and `listed` for the exposed tools, `observed` for actual use of all configured servers and `navigationUsage` for individual counts. An OntoIndex-to-native transition counts a change of tool family between consecutive navigation events. An edit resets that sequence. A transition alone does not establish a failure.

In the experimental arm set `arms[].env.ONTOINDEX_GUIDED_TOOLS` to `"1"`. This adds three read-only shortcuts to the navigation allowlist when advertised. `gn_find` accepts a pattern, `gn_symbol` accepts an exact name and `gn_read` can expand an excerpt by `ref`. Use the original absolute repo path, task ID and read mode. A reference identifies a location in the current view. It expires on reset, eviction or 30 minutes of task inactivity. Use a fresh context request if the location is no longer valid. The committed adapter pins repo, task and mode for all four tools. Configuration examples for a direct client follow.

```json
[
  {"tool":"gn_context","arguments":{"repo":"/checkout","task_id":"task-1","action":"context","query":"Find the input parser"}},
  {"tool":"gn_read","arguments":{"repo":"/checkout","task_id":"task-1","ref":"<returned ref>"}},
  {"tool":"gn_symbol","arguments":{"repo":"/checkout","task_id":"task-1","symbol":"parseInput"}}
]
```

Label tasks with `cohort` set to `regression` or `holdout` before testing. The summary keeps these groups separate. Cost per accepted result sums recorded usage across the group, including failed attempts and corrective calls, and divides by the number accepted. A missing measurement, a pending verdict or zero accepted results leaves the corresponding cost unknown. Inspect `responseLocations` for numbered source delivered in responses, using session-local path aliases. Declaration ranges alone do not count as delivered code.

## Diagnosing an agent run

Each agent row includes the OpenCode tool events (`toolEvents`) and calls observed at the MCP bridge (`mcpCalls`). Inspect both. A validation failure or a denied tool can stop before it reaches the server. An observed call can also fail at the server. Check `mcpTrace` for incomplete or malformed records. The two sources may describe the same error.

The trace retains allowed argument shapes, safe categories, sizes, timings and keyed aliases scoped to one session. Match path aliases only within the same row. The lists of response paths and locations are best-effort extractions. A new path in a response does not establish that the agent used it. Raw tool output and the random alias key are excluded from the trace. Keep the plan and the private `blind/` evidence local because they can contain queries, source locations, answers and QA details.

`strictOk` preserves the old rule that an OpenCode tool error disqualifies the attempt. `outcome` separately records completed runs, successful retries, unresolved tool errors, missing MCP usage, partial results and technical failures. A matching retry must start after the failed call ends. One successful retry resolves at most one matching failure. An answer following a failure can still be useful, so record its localization accuracy separately. Check `passed` and the QA result before treating an answer or patch as correct. Compare cost on the same completed pairs and report excluded attempts.

- `mcpTrace.busyMs` measures the union of MCP intervals. Unfinished requests are bounded by session end.
- `timing.toolWallMs` includes the OpenCode tool intervals and MCP calls with overlapping time counted once. MCP time is included in this number.
- `timing.estimatedModelWaitMs` estimates waiting from observable step boundaries. It can include startup, network and scheduling. OpenCode does not provide exact provider compute time here.
- `timing.unclassifiedMs` reports the remainder of the observed session. Missing timings stay unknown. `elapsedMs` also includes preflight and local orchestration.

For a file list, use `gn_context` with `{"action":"find","file_glob":"**/*.ts"}`. Add `scope` and `depth` for a tree of Git-visible paths. A continuation uses the returned cursor without repeating the original selectors.

Evaluate search, navigation and solve separately on matched tasks and trials. Freeze an independent holdout before tuning, keep the earlier tasks as regression cases, and report failed, missing and unpaired runs alongside results. Search scores `firstExcerptHit` and `firstPageHit` only against source-verified lines in the expected edit range; the corresponding `firstExcerptSymbolHit` and `firstPageSymbolHit` cover the expected symbol when provided. Search followups count Lean and continuation pages after the first context. Agent followups count traced MCP calls after the first OntoIndex context; incomplete traces or absent initial context produce unknown values. `followupBytes` counts response bytes, including errors; `followupErrors` counts failed calls. These counts do not infer whether an agent used a response. Evaluate navigation localization and solve QA independently, and compare time and cost on the same pairs.
