# Paired code-navigation benchmarks

Use `node scripts/comparison/run.mjs PLAN.json OUTPUT` from the package directory. The runner compares any number of local stdio MCP deployments on the same tasks. It never installs services, refreshes indexes, grants approvals or deploys a winner. Treat manifests, MCP commands and QA programs as trusted executable input. Keep the corpus, credentials and output outside source control.

## Retrieval without an agent

1. Prepare clean disposable Git snapshots of the code **before** each fix. Remove credentials, private configuration, hints and solution artifacts. Use matching copies for all arms. Index each snapshot through the managed MCP workflow before measuring. Pin the source digest from `.ontoindex/meta.json` (`sourceManifest.sourceDigest`) and the exact embedding model and revision. For an explicit no-embedding experiment set `withEmbeddings` to false and use separate indexes without vectors.
2. Select reference paths and pre-change line ranges separately from the query. A pure insertion needs a documented anchor. Label the enclosing method only when known. Reserve new projects or tasks for confirmation. Never put task-specific paths or reference labels into the retrieval algorithm.
3. Put a trusted JSON manifest in a private directory. For optional token counts install `js-tiktoken` there, for example `npm install --prefix /path/to/experiment --ignore-scripts js-tiktoken@1.0.21`. Omit `encoding` to record unknown token costs. Estimates based on byte length are never substituted.
4. Start with a small subset via `--only one,two`. Use the same command without the filter to continue. Every run directory is tied to the exact plan, runner code, Node version, tokenizer version and each declared build's file contents. A build root may be an executable or a directory of regular files. Pin external dependencies separately. Start a new output directory if any of these inputs change.

Example manifest, with paths and the two hashes to replace:

```json
{
  "version": 1,
  "stage": "search",
  "seed": "trial-1",
  "trials": 2,
  "baseline": "reference",
  "policy": {
    "model": "embedding-model@revision",
    "withEmbeddings": true,
    "encoding": "o200k_base",
    "maxPages": 24,
    "initialBytes": 16000,
    "initialTokens": 2000,
    "pageBytes": 40000,
    "pageTokens": 10000,
    "timeoutMs": 300000
  },
  "arms": [
    {
      "id": "reference",
      "buildRoot": "/snapshots/base/dist",
      "command": "/path/to/node",
      "args": ["/snapshots/base/dist/cli/index.js", "mcp", "--project", "{repo}"]
    },
    {
      "id": "candidate",
      "buildRoot": "/snapshots/new/dist",
      "command": "/path/to/node",
      "args": ["/snapshots/new/dist/cli/index.js", "mcp", "--project", "{repo}"],
      "env": { "ONTOINDEX_TASK_DEDUP": "1" }
    }
  ],
  "tasks": [
    {
      "id": "one",
      "repo": "/snapshots/sample",
      "digest": "replace-with-the-indexed-source-digest",
      "query": "Keep the last valid value after a failed refresh.",
      "expected": [
        {"path": "src/cache.ts", "startLine": 12, "endLine": 13, "symbolStartLine": 8, "symbolEndLine": 18}
      ]
    }
  ]
}
```

The runner resolves relative repo and build paths against the manifest. Use absolute command and argument paths. The MCP launch directory is the snapshot. Task and arm `env` settings may provide non-secret variables, with arm settings taking precedence. A task may pin a Git `head`. Set `requireModelLoad: true` only for servers that emit the expected model-loaded marker on stderr. The runner checks the actual clean checkout, indexed identity and vector metadata before each attempt. A model-loaded marker alone cannot prove a particular result came from a vector match.

Add a `lean` object to any arm with its own `buildRoot`, `command`, `args` and optional `env`. The search stage runs an extra local `ctx_compose` for that arm with a new home directory. This is a fixed two-tool strategy. It cannot determine whether a human or model would choose to call the second tool. Check Lean availability, mode, verified excerpt counts and missing evidence for your version. Text output parsing is conservative. A cache placeholder is a failure.

A section heading alone does not confirm that ranking finished. Inspect `leanRankingResults`, `leanRankingDeferred`, `leanPartial` and `leanExcerpts`. Set `policy.requireLeanRanking` to true to reject explicit deferral notices. Set a supported provider's own time budget separately in `lean.env` (for example `LEAN_CTX_COMPOSE_BUDGET_MS` for compatible Lean-ctx builds). The client timeout still applies. Log the settings and keep a separate results directory for each policy.

## Measurements

The initial and repeat requests share the explicit `initialBytes` and `initialTokens` budgets. Continuation requests use `pageBytes` and `pageTokens`. All four should be held fixed across deployments.

- A seeded schedule rotates arm order on each task. One attempt uses a new MCP session, first package, one identical query, then original cursor pages. An optional Lean result contributes to first evidence and cost. File order is OntoIndex then Lean, deduplicated. The controlled repeat covers OntoIndex alone. No labels are sent to the server.
- `top5`, `fileHit`, `excerptHit`, `symbolHit` and `directHit` describe the initial evidence. The symbol denominator excludes missing symbol labels. Lines must match the checkout. The byte fraction outside labeled lines is a proxy, since nearby code, warnings and metadata may be useful.
- `toHit` excludes misses and the controlled repeat. `toHitOrEnd` includes the cost of unsuccessful searches up to the page limit. Both assume the evaluator knows when to stop. `complete: false` marks a truncated investigation. Always compare coverage alongside cost. `pair` includes the control repeat and excludes cursor pages.
- `ms` measures first-call time after preflight plus any Lean call. `elapsedMs` includes preparation and scoring. CPU and peak RSS are sampled for MCP process trees and may miss short-lived children. Run on a quiet machine with repeated trials for speed decisions. Separate cold and warm runs.
- `results.json` records observations without raw retrieval content. `summary.json` includes counts, missing values, means, p50, p95 and paired bootstrap intervals for mean changes. Comparisons average repeated trial deltas within each task. A confidence interval crossing zero leaves the direction uncertain. Correlated tasks from the same project limit generalization.
- A failed attempt remains visible. `--retry-failed` retries search failures explicitly and keeps the preceding record. A limited selection leaves other tasks pending. The CLI returns nonzero on failures or uncompleted cursor chains. `--report` rebuilds summaries from recorded results and the same plan. If interrupted, check the PID in `.lock` and remove that lock only after confirming the runner is gone.

## Navigation and implementation

These stages are opt-in. Read [OpenCode setup and limitations](comparison-opencode.md) before sending code to a provider. Set `stage` to `navigation` or `solve`, configure `policy.opencode`, and pass `--allow-agents`. Use the same model, prompt, tool availability policy and limits across arms. Specify the requested MCP usage in a neutral prompt shared across arms. Unobserved mandatory tool calls are recorded as failures. Model trials are never silently retried.

For `navigation`, ask for the relevant locations, relationships, tests and a plan. For `solve`, prepare distinct clean disposable checkouts of the same revision per arm and trial, for example `/snapshots/{arm}/{trial}/example`. Supply each task with a trusted `qa` command such as `{"command":"/path/to/node","args":["--test"]}`. The command runs locally after the agent exits, outside the agent sandbox. Use isolated machines or containers for untrusted code. QA logs and patches can contain sensitive content. Review skipped tests and warnings. Review the anonymized artifacts in the private `blind/` subdirectory independently of the arm mapping. Pass a JSON object mapping review tickets to boolean verdicts using `--report --reviews verdicts.json`. Zero QA exit by itself cannot produce a pass. Technical failures, missing verdicts and missing telemetry keep corresponding per-success costs unknown. A failed solution's measured costs still count toward the total. Cached, input, output and reasoning tokens are separate provider counters and should not be blindly added.

Choose acceptance criteria before inspecting the holdout. For example, require no loss in independently verified quality, a reproducible drop in uncached input per accepted solution and no material increase in p95 time or memory. A search-only run cannot establish those agent-level outcomes.
