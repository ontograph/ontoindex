// Compare recorded gn_context responses without executing a replay.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { contextQuality, duplicateEvidence } from './context-replay.mjs';

const configs = ['A', 'B', 'C', 'D', 'E', 'F'];
const flags = [
  'ONTOINDEX_GRAPH_RERANK',
  'ONTOINDEX_BLOCK_RANKING',
  'ONTOINDEX_ADAPTIVE_BUDGET',
  'ONTOINDEX_TASK_DEDUP',
];
const finite = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const sum = (items) => items.reduce((a, b) => a + b, 0);
const measuredTotal = (requests, key) =>
  requests.every((r) => finite(r[key])) ? sum(requests.map((r) => r[key])) : null;
const expectationKey = (values) =>
  JSON.stringify(
    (values ?? [])
      .map((e) => [
        e.path,
        e.startLine,
        e.endLine,
        e.symbolStartLine ?? null,
        e.symbolEndLine ?? null,
      ])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  );
const failedRequest = (request) =>
  !request?.response ||
  request.failed ||
  request.response.error ||
  request.response.status === 'error' ||
  request.response.results?.some?.((item) => item?.error || item?.status === 'error');

// Only the continuation chain of the initial context proves its completeness.
function completeInitialContext(requests) {
  const first = requests[0];
  if (
    failedRequest(first) ||
    first.cursor ||
    (first.response.action && first.response.action !== 'context')
  )
    return false;
  let cursor = first.response.continuationCursor;
  const visited = new Set();
  let nextIndex = 1;
  while (cursor !== undefined && cursor !== null) {
    if (typeof cursor !== 'string' || !cursor || visited.has(cursor)) return false;
    visited.add(cursor);
    const index = requests.findIndex((request, i) => i >= nextIndex && request?.cursor === cursor);
    if (index < 0 || failedRequest(requests[index])) return false;
    const response = requests[index].response;
    if (response.action && response.action !== 'context') return false;
    cursor = response.continuationCursor;
    nextIndex = index + 1;
  }
  return true;
}

export function compareConfigurations(input) {
  if (!input || !Array.isArray(input.runs) || input.runs.length !== configs.length)
    throw Error('Expected exactly six runs A through F.');
  const runs = new Map(input.runs.map((r) => [r.config, r]));
  if (runs.size !== configs.length || configs.some((c) => !runs.has(c)))
    throw Error('Expected exactly six distinct configurations A through F.');
  const reference = runs.get('A');
  if (typeof reference.indexId !== 'string' || !reference.indexId)
    throw Error('An indexId is required.');
  const taskMap = (run) => {
    if (!Array.isArray(run.tasks) || !run.tasks.length) throw Error('Each run needs tasks.');
    const tasks = new Map(run.tasks.map((t) => [t.id, t]));
    if (
      tasks.size !== run.tasks.length ||
      [...tasks.keys()].some((id) => typeof id !== 'string' || !id)
    )
      throw Error('Task IDs must be unique nonempty strings.');
    return tasks;
  };
  const expectedTasks = taskMap(reference);
  const summaries = {};
  for (const [index, config] of configs.entries()) {
    const run = runs.get(config);
    if (run.indexId !== reference.indexId) throw Error('Runs must use the same indexId.');
    // A and B have no experimental flags; C through F add one at a time.
    if (!run.flags || flags.some((flag, i) => run.flags[flag] !== i < Math.max(0, index - 1)))
      throw Error(`Invalid experimental flags for ${config}.`);
    const tasks = taskMap(run);
    if (tasks.size !== expectedTasks.size || [...expectedTasks.keys()].some((id) => !tasks.has(id)))
      throw Error('Runs must contain identical task IDs.');
    const cases = [];
    for (const [id, baseline] of expectedTasks) {
      const task = tasks.get(id);
      if (expectationKey(task.expected) !== expectationKey(baseline.expected))
        throw Error(`Expectations differ for task ${id}.`);
      if (!Array.isArray(task.requests) || task.requests.length === 0)
        throw Error(`Requests missing for task ${id}.`);
      const seen = new Set();
      let firstHit = null;
      let repeatedBytes = 0;
      let sourceBytes = 0;
      for (const [requestIndex, request] of task.requests.entries()) {
        if (failedRequest(request)) continue;
        const duplicate = duplicateEvidence(request.response, seen);
        repeatedBytes += duplicate.repeatedBytes;
        sourceBytes += duplicate.sourceBytes;
        if (firstHit === null && contextQuality([request.response], task.expected).directHit)
          firstHit = requestIndex;
      }
      const first = task.requests[0];
      const initial = !failedRequest(first)
        ? contextQuality([first.response], task.expected)
        : contextQuality([{}], task.expected);
      const until = firstHit === null ? [] : task.requests.slice(0, firstHit + 1);
      const firstAndRepeat = task.requests.slice(0, 2);
      cases.push({
        id,
        top5File: initial.fileRank !== null && initial.fileRank <= 5,
        symbolHit: initial.symbolHit,
        lineHit: initial.directHit,
        requestsToHit: firstHit === null ? null : firstHit + 1,
        measuredTokensToHit: firstHit === null ? null : measuredTotal(until, 'measuredTokens'),
        firstMs: finite(first?.ms) ? first.ms : null,
        firstCost: finite(first?.measuredCost) ? first.measuredCost : null,
        firstAndRepeatMs: firstAndRepeat.length === 2 ? measuredTotal(firstAndRepeat, 'ms') : null,
        firstAndRepeatCost:
          firstAndRepeat.length === 2 ? measuredTotal(firstAndRepeat, 'measuredCost') : null,
        sourceBytes,
        repeatedBytes,
        complete:
          completeInitialContext(task.requests) && task.requests.every((r) => !failedRequest(r)),
        failedRequests: task.requests.filter(failedRequest).length,
      });
    }
    const hits = (key) => cases.filter((row) => row[key] === true).length;
    const measurements = (key) => {
      const values = cases.map((row) => row[key]).filter(finite);
      return { count: values.length, total: values.length ? sum(values) : null };
    };
    summaries[config] = {
      taskCount: cases.length,
      top5FileHits: hits('top5File'),
      symbolHits: hits('symbolHit'),
      symbolEligible: cases.filter((row) => row.symbolHit !== null).length,
      lineHits: hits('lineHit'),
      requestsToHit: measurements('requestsToHit'),
      measuredTokensToHit: measurements('measuredTokensToHit'),
      firstMs: measurements('firstMs'),
      firstAndRepeatMs: measurements('firstAndRepeatMs'),
      firstCost: measurements('firstCost'),
      firstAndRepeatCost: measurements('firstAndRepeatCost'),
      cases,
    };
  }
  return { indexId: reference.indexId, configurations: summaries };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3)
      throw Error('Usage: node scripts/context-compare.mjs <recorded-runs.json>');
    const input = JSON.parse(await readFile(process.argv[2], 'utf8'));
    process.stdout.write(JSON.stringify(compareConfigurations(input), null, 2) + '\n');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
