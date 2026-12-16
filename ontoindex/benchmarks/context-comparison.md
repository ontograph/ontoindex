# Comparing recorded context responses

## Experimental compact results

`ONTOINDEX_COMPACT_RESULTS=1` opts the launching client into an experimental wire format for `find` and multi-target `read`, only when it reduces JSON size. It is off by default. It does not apply to API v1, forced, anchored or cursor reads, explicit full reads or path-only full targets. The response retains warnings, errors and cursors. The flag must be set on the MCP server process; set it only on the candidate arms of a comparison and record it with the results.

When `compactResults` is present, each item in `matches` or `results` contains `value` and `refs`. Restore each referenced property with `tables[key][index]`. If `readRef` is present, merge `tables.readTemplate[readRef]` into the item's `read`; its remaining fields, including range boundaries, are in `value.read`. For reads, map `objectRefs` through `lineObjects` to restore `lines`; map `lineRefs` through `lines` and join with a newline to restore `linesText`. All indexes are zero-based. Other fields remain in `value`. This is a reversible representation, not a token measurement; compare model accuracy, extra calls and cost on the same tasks before adopting it.

`node scripts/context-compare.mjs recorded-runs.json` prints a JSON report. It reads recorded responses; it does not start a server or replay requests. Responses are ordinary decoded `gn_context` result objects. Record timings and provider measurements while running the same tasks separately; replay's byte-based `estimatedTokens` is not a measured token count.

Input is an object with `runs`, one each for `A` through `F`. Each run has the same nonempty `indexId` (a caller-supplied identity for the exact indexed dataset and revision), the same task IDs and expectations, and a `flags` object containing four booleans. A is the stable baseline, B is the candidate before experiments; both have all four flags false. C adds `ONTOINDEX_GRAPH_RERANK`, D adds `ONTOINDEX_BLOCK_RANKING`, E adds `ONTOINDEX_ADAPTIVE_BUDGET`, and F adds `ONTOINDEX_TASK_DEDUP`. Record the actual binary/revision separately when collecting runs: the tool checks the declared index identity and cannot prove that a recorded response came from it. All configurations must use compatible responses and identical source/index snapshots. Explicitly record missing or failed requests; do not omit tasks.

Each runtime flag is enabled by setting its environment variable to `1`; it is disabled when unset. The input's booleans describe the observed run, not environment values to be applied by this tool. A baseline predating a flag is represented as `false` for that flag.

Each task has `id`, `expected` in the same format as `contextQuality` (`path`, `startLine`, `endLine`, and optional `symbolStartLine`, `symbolEndLine`), and ordered `requests`. Each request contains `response`, optional `cursor`, `failed`, `ms`, `measuredTokens`, and `measuredCost`. For a continuation, record the exact incoming cursor in `request.cursor`. Use the same currency and pricing basis for every measured cost. Only provide token and cost fields when actually measured; values must be nonnegative numbers. For failed requests without a response use `{ "failed": true }`. The first request is the initial response and the second is the repeat; later requests may continue the investigation. Do not mix independent task sessions in one task's requests.

```json
{
  "config": "C",
  "indexId": "same-index-snapshot",
  "flags": {
    "ONTOINDEX_GRAPH_RERANK": true,
    "ONTOINDEX_BLOCK_RANKING": false,
    "ONTOINDEX_ADAPTIVE_BUDGET": false,
    "ONTOINDEX_TASK_DEDUP": false
  },
  "tasks": [{
    "id": "task-1",
    "expected": [{ "path": "src/example.ts", "startLine": 10, "endLine": 12 }],
    "requests": [{ "response": { "files": [], "excerpts": [] }, "ms": 30 }]
  }]
}
```

The example is one element of `runs`; all six are required. The report counts first-response top-five file, symbol-range and exact-line hits, including misses and failed requests in the task count. Symbol eligibility is reported separately. Requests and measured tokens to the first exact-line hit are `null` when no hit occurs; tokens are also `null` if any measurement on that path is missing. Time and cost for the first response and first plus repeat are separate; an incomplete measurement is `null`. `sourceBytes` and `repeatedBytes` use `duplicateEvidence` and are not token estimates. `complete` is true only when the initial context has no continuation or its recorded cursor chain reaches a response without one, and no requests failed. Missing, mismatched, cyclic or failed continuation chains yield false; independent reads and repeats do not complete the chain. This is not proof that the source corpus was exhaustively searched.
