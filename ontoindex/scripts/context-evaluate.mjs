// Metrics describe the supplied observations only; absent measurements remain unknown.
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { collectAgentUsage } from './context-agent-usage.mjs';

const count = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const mean = (values) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
// A total is complete only when every case has a valid observation. The
// measured subtotal is labelled separately and must not be read as that total.
const aggregate = (values, cases) => ({
  total: cases && values.length === cases ? values.reduce((sum, value) => sum + value, 0) : null,
  observedTotal: values.length ? values.reduce((sum, value) => sum + value, 0) : null,
  measured: values.length,
  cases,
});
const usageFields = [
  'inputTokens',
  'cachedInputTokens',
  'uncachedInputTokens',
  'cacheWriteInputTokens',
  'outputTokens',
  'reasoningOutputTokens',
  'completedTurns',
  'failedTurns',
  'mcpCalls',
  'mcpErrors',
  'mcpTextBytes',
  'mcpErrorBytes',
  'commandCalls',
  'commandErrors',
  'commandUnknownExit',
  'commandOutputBytes',
  'searches',
  'repeatedSearches',
  'editsAfterFailedCommand',
  'captureMeasurements',
  'capturedRawBytes',
  'capturedReturnedBytes',
];

/** Evaluate one retrieved page per case. Latency to a hit is the page latency, not a per-file measurement. */
export function evaluateContext(rows) {
  let hits = 0,
    hits1 = 0,
    hits3 = 0,
    recall = 0,
    reciprocalRank = 0,
    evaluated = 0;
  const allMs = [],
    hitMs = [];
  let duplicateLines = 0,
    sourceLines = 0,
    duplicateMeasurements = 0;
  let completedCount = 0,
    completionObservations = 0;
  for (const row of rows) {
    if (count(row.ms)) allMs.push(row.ms);
    if (count(row.duplicateLines) && count(row.sourceLines)) {
      duplicateLines += row.duplicateLines;
      sourceLines += row.sourceLines;
      duplicateMeasurements++;
    }
    if (typeof row.completed === 'boolean') {
      completionObservations++;
      if (row.completed) completedCount++;
    }
    const expected = new Set(Array.isArray(row.expected) ? row.expected : []);
    if (!expected.size || !Array.isArray(row.files)) continue;
    const first = row.files.slice(0, 5);
    const matched = new Set(first.filter((file) => expected.has(file)));
    const rank = first.findIndex((file) => expected.has(file));
    evaluated++;
    recall += matched.size / expected.size;
    if (rank !== -1) {
      hits++;
      if (rank === 0) hits1++;
      if (rank < 3) hits3++;
      reciprocalRank += 1 / (rank + 1);
      if (count(row.ms)) hitMs.push(row.ms);
    }
  }
  const bytes = rows.map((row) => row.bytes).filter(count);
  const firstRelevant = rows.map((row) => row.firstRelevantMs).filter(count);
  const firstUseful = rows.map((row) => row.firstUsefulMs).filter(count);
  const qa = rows.map((row) => row.qaPassed).filter((value) => typeof value === 'boolean');
  const corrections = rows.map((row) => row.qaCorrections).filter(count);
  const quality = rows.map((row) => row.qualityScore).filter((value) => count(value) && value <= 1);
  const byteTotals = aggregate(bytes, rows.length);
  const rawReadTotals = aggregate(rows.map((row) => row.rawReads).filter(count), rows.length);
  const refinementTotals = aggregate(rows.map((row) => row.refinements).filter(count), rows.length);
  const agentUsage = Object.fromEntries(
    usageFields.map((field) => {
      const values = rows
        .map((row) => row.agentUsage)
        .filter((usage) => usage?.complete === true)
        .map((usage) => usage[field])
        .filter(count);
      return [field, aggregate(values, rows.length)];
    }),
  );
  const resources = Object.fromEntries(
    ['wallMs', 'userCpuMs', 'systemCpuMs', 'peakRssBytes'].map((field) => {
      const values = rows.map((row) => row.resource?.[field]).filter(count);
      return [
        field,
        field === 'peakRssBytes'
          ? {
              measured: values.length,
              cases: rows.length,
              median: median(values),
              max: values.length ? Math.max(...values) : null,
            }
          : {
              ...aggregate(values, rows.length),
              median: median(values),
              max: values.length ? Math.max(...values) : null,
            },
      ];
    }),
  );
  return {
    cases: rows.length,
    errors: rows.filter((row) => typeof row.error === 'string' && row.error.length > 0).length,
    evaluatedCases: evaluated,
    hitAt1: evaluated ? hits1 / evaluated : null,
    hitAt3: evaluated ? hits3 / evaluated : null,
    hitAt5: evaluated ? hits / evaluated : null,
    macroRecallAt5: evaluated ? recall / evaluated : null,
    mrrAt5: evaluated ? reciprocalRank / evaluated : null,
    medianMs: median(allMs),
    latencyMeasurements: allMs.length,
    medianHitPageMs: median(hitMs),
    hitPageLatencyMeasurements: hitMs.length,
    totalBytes: byteTotals.total,
    byteTotals,
    duplicateLineRatio: sourceLines ? duplicateLines / sourceLines : null,
    duplicateLineMeasurements: duplicateMeasurements,
    rawReads: rawReadTotals.total,
    rawReadTotals,
    refinements: refinementTotals.total,
    refinementTotals,
    completions: completionObservations ? completedCount : null,
    completionRate: completionObservations ? completedCount / completionObservations : null,
    completionObservations,
    meanEstimatedResponseTokens: mean(bytes.map((value) => value / 4)),
    responseTokenMeasurements: bytes.length,
    medianFirstRelevantMs: median(firstRelevant),
    meanFirstRelevantMs: mean(firstRelevant),
    firstRelevantMeasurements: firstRelevant.length,
    medianFirstUsefulMs: median(firstUseful),
    firstUsefulMeasurements: firstUseful.length,
    qaPassed: qa.length ? qa.filter(Boolean).length : null,
    qaPassRate: qa.length ? qa.filter(Boolean).length / qa.length : null,
    qaMeasurements: qa.length,
    qaCorrections: aggregate(corrections, rows.length),
    meanQualityScore: mean(quality),
    qualityMeasurements: quality.length,
    agentUsage,
    resources,
    resourceScopes: [
      ...new Set(
        rows.map((row) => row.resource?.scope).filter((scope) => typeof scope === 'string'),
      ),
    ],
  };
}

/** CLI: observations.json [--usage CASE_ID events.jsonl]... [--resource CASE_ID sidecar.json]... */
async function main(args) {
  if (!args.length || args[0].startsWith('--'))
    throw Error('Expected observations JSON and optional --usage CASE_ID events.jsonl pairs.');
  const rows = JSON.parse(await readFile(args[0], 'utf8'));
  if (
    !Array.isArray(rows) ||
    rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))
  )
    throw Error('Observations must be a JSON array of objects.');
  const assigned = new Set();
  for (let index = 1; index < args.length; index += 3) {
    if (!['--usage', '--resource'].includes(args[index]) || !args[index + 1] || !args[index + 2])
      throw Error('Expected --usage or --resource CASE_ID FILE.');
    const id = args[index + 1];
    const field = args[index] === '--usage' ? 'agentUsage' : 'resource';
    const assignment = `${field}:${id}`;
    const matches = rows.filter(
      (row) => (typeof row.id === 'string' || typeof row.id === 'number') && String(row.id) === id,
    );
    if (matches.length !== 1 || assigned.has(assignment) || matches[0][field] != null)
      throw Error(`Measurement case must identify exactly one unassigned observation: ${id}`);
    assigned.add(assignment);
    matches[0][field] =
      field === 'agentUsage'
        ? await collectAgentUsage(
            createInterface({ input: createReadStream(args[index + 2]), crlfDelay: Infinity }),
          )
        : JSON.parse(await readFile(args[index + 2], 'utf8'));
  }
  console.log(JSON.stringify(evaluateContext(rows), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
