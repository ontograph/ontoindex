import fs from 'node:fs/promises';
import path from 'node:path';

const finite = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : null);
const sum = (values) =>
  values.every((v) => v !== null) ? values.reduce((a, b) => a + b, 0) : null;
const tokens = (page, countTokens) => {
  if (!page || typeof page.wire !== 'string' || typeof countTokens !== 'function') return null;
  const n = countTokens(page.wire);
  return Number.isInteger(n) && n >= 0 ? n : null;
};
const range = (a, b) => Number.isInteger(a) && Number.isInteger(b) && a > 0 && b >= a;

export function scoreAgentFollowups(calls, complete) {
  const missing = { followupCalls: null, followupBytes: null, followupErrors: null };
  if (!complete || !Array.isArray(calls)) return missing;
  const first = calls.findIndex(
    (c) => c.server === 'ontoindex' && c.tool === 'gn_context' && c.action === 'context',
  );
  if (first < 0) return missing;
  const rest = calls.slice(first + 1);
  return {
    followupCalls: rest.length,
    followupBytes: sum(rest.map((c) => finite(c.responseBytes))),
    followupErrors: rest.filter((c) => c.status !== 'ok').length,
  };
}

// Lines count only after comparison with the snapshot. Partial fragments are accepted
// only when explicitly marked truncated and their nonempty contents occur in the line.
export async function scoreRetrieval(result, expected, { repo, countTokens } = {}) {
  if (
    !Array.isArray(expected) ||
    !expected.length ||
    expected.some(
      (e) =>
        !e ||
        typeof e.path !== 'string' ||
        !e.path ||
        !range(e.startLine, e.endLine) ||
        ((e.symbolStartLine !== undefined || e.symbolEndLine !== undefined) &&
          !range(e.symbolStartLine, e.symbolEndLine)),
    )
  )
    throw Error('Invalid local context expectations');
  if (!repo || !Array.isArray(result?.pages) || !result.pages.length)
    throw Error('A snapshot and at least one retrieval page are required');
  const root = await fs.realpath(repo);
  const cache = new Map();
  let verificationErrors = 0;
  async function source(file) {
    if (!cache.has(file))
      cache.set(
        file,
        (async () => {
          try {
            const absolute = await fs.realpath(path.resolve(root, file));
            if (absolute !== root && !absolute.startsWith(root + path.sep)) return null;
            const text = await fs.readFile(absolute, 'utf8');
            if (!text) return [];
            const lines = text.split('\n');
            if (text.endsWith('\n')) lines.pop();
            return lines;
          } catch {
            return null;
          }
        })(),
      );
    return cache.get(file);
  }
  async function evidence(page) {
    const records = [];
    for (const [excerptIndex, excerpt] of (page?.body?.excerpts ?? []).entries()) {
      if (
        !excerpt ||
        typeof excerpt.path !== 'string' ||
        typeof excerpt.content !== 'string' ||
        !range(excerpt.startLine, excerpt.endLine)
      ) {
        verificationErrors++;
        continue;
      }
      const lines = await source(excerpt.path);
      if (!lines) {
        verificationErrors++;
        continue;
      }
      if (excerpt.part) {
        const { index, byteOffset, continues } = excerpt.part;
        const match = /^(\d+): ([^\n]*)$/.exec(excerpt.content);
        const line = Number(match?.[1]);
        const original = lines[line - 1];
        if (
          !match ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          !Number.isSafeInteger(byteOffset) ||
          byteOffset < 0 ||
          (index === 0) !== (byteOffset === 0) ||
          typeof continues !== 'boolean' ||
          !Number.isSafeInteger(excerpt.line) ||
          excerpt.line !== line ||
          excerpt.startLine !== line ||
          excerpt.endLine !== line ||
          original === undefined
        ) {
          verificationErrors++;
          continue;
        }
        const sourceBytes = Buffer.from(original, 'utf8');
        const partBytes = Buffer.from(match[2], 'utf8');
        const end = byteOffset + partBytes.length;
        const boundary = (offset) =>
          offset === sourceBytes.length || (sourceBytes[offset] & 0xc0) !== 0x80;
        if (
          !partBytes.length ||
          !Number.isSafeInteger(end) ||
          end > sourceBytes.length ||
          !boundary(byteOffset) ||
          !boundary(end) ||
          !sourceBytes.subarray(byteOffset, end).equals(partBytes) ||
          continues !== end < sourceBytes.length
        ) {
          verificationErrors++;
          continue;
        }
        records.push({ path: excerpt.path, line, text: match[2], partial: true, excerptIndex });
        continue;
      }
      const fragments = new Map();
      for (const text of excerpt.content.split('\n')) {
        const m = /^(\d+): (.*)$/.exec(text);
        if (!m) {
          if (text) verificationErrors++;
          continue;
        }
        const n = Number(m[1]);
        if (n >= excerpt.startLine && n <= excerpt.endLine)
          fragments.set(n, (fragments.get(n) ?? '') + m[2]);
        else verificationErrors++;
      }
      for (const [line, text] of fragments) {
        const original = lines[line - 1];
        if (
          original === undefined ||
          !(original === text || (excerpt.truncated && text.length > 0 && original.includes(text)))
        ) {
          verificationErrors++;
          continue;
        }
        records.push({ path: excerpt.path, line, text, partial: original !== text, excerptIndex });
      }
    }
    return records;
  }
  const first = [result.pages[0], ...(result.lean ? [result.lean] : [])];
  const measured = [...first, ...result.pages.slice(1)];
  const verified = await Promise.all(measured.map(evidence));
  const repeatLines = result.repeat ? await evidence(result.repeat) : [];
  const relevant = (x) =>
    expected.some((e) => e.path === x.path && e.startLine <= x.line && x.line <= e.endLine);
  const symbol = (x) =>
    expected.some(
      (e) =>
        e.path === x.path &&
        e.symbolStartLine !== undefined &&
        e.symbolStartLine <= x.line &&
        x.line <= e.symbolEndLine,
    );
  const firstLines = verified.slice(0, first.length).flat();
  const filePaths = [];
  const seen = new Set();
  for (const page of measured) {
    for (const entry of page?.body?.files ?? []) {
      if (typeof entry?.path === 'string' && !seen.has(entry.path)) {
        seen.add(entry.path);
        filePaths.push(entry.path);
      }
    }
    // Lean can return evidence without a separate files list.
    if (page === result.lean)
      for (const x of verified[measured.indexOf(page)])
        if (!seen.has(x.path)) {
          seen.add(x.path);
          filePaths.push(x.path);
        }
  }
  const firstPaths = new Set();
  for (const page of first)
    for (const f of page?.body?.files ?? [])
      if (typeof f?.path === 'string') firstPaths.add(f.path);
  if (result.lean) for (const x of verified[1]) firstPaths.add(x.path);
  const matches = (p) => expected.some((e) => e.path === p);
  const rank = filePaths.findIndex(matches);
  const directIndex = verified.findIndex((lines) => lines.some(relevant));
  const directPage =
    directIndex < 0 ? null : directIndex < first.length ? 1 : directIndex - first.length + 2;
  const firstTokens = sum(first.map((p) => tokens(p, countTokens)));
  const repeatTokens = tokens(result.repeat, countTokens);
  const pageTokens = measured.map((p) => tokens(p, countTokens));
  const firstMs = sum(first.map((p) => finite(p?.ms)));
  const firstWireBytes = first.every((p) => typeof p?.wire === 'string')
    ? sum(first.map((p) => Buffer.byteLength(p.wire)))
    : null;
  const relevantBytes = firstLines
    .filter(relevant)
    .reduce((n, x) => n + Buffer.byteLength(x.text), 0);
  const firstSourceBytes = firstLines.reduce((n, x) => n + Buffer.byteLength(x.text), 0);
  const repeatedSourceBytes = result.repeat
    ? repeatLines.reduce(
        (n, x) =>
          n +
          (firstLines.some(
            (first) =>
              first.path === x.path && first.line === x.line && first.text.includes(x.text),
          )
            ? Buffer.byteLength(x.text)
            : 0),
        0,
      )
    : null;
  const firstCursor = result.pages[0]?.body?.continuationCursor;
  const repeatCursor = result.repeat?.body?.continuationCursor;
  const followups = [...(result.lean ? [result.lean] : []), ...result.pages.slice(1)];
  const hasSymbols = expected.some((e) => e.symbolStartLine !== undefined);
  return {
    firstExcerptHit: verified[0].some((x) => x.excerptIndex === 0 && relevant(x)),
    firstPageHit: verified[0].some(relevant),
    firstExcerptSymbolHit: hasSymbols
      ? verified[0].some((x) => x.excerptIndex === 0 && symbol(x))
      : null,
    firstPageSymbolHit: hasSymbols ? verified[0].some(symbol) : null,
    followupCalls: followups.length,
    followupBytes: sum(
      followups.map((p) => (typeof p?.wire === 'string' ? Buffer.byteLength(p.wire) : null)),
    ),
    followupErrors: followups.filter((p) => p?.error === true || p?.isError === true).length,
    top5: [...firstPaths].slice(0, 5).some(matches),
    fileHit: [...firstPaths].some(matches),
    fileRank: rank < 0 ? null : rank + 1,
    excerptHit: firstLines.some((x) => matches(x.path)),
    symbolHit: expected.some((e) => e.symbolStartLine !== undefined)
      ? firstLines.some(symbol)
      : null,
    directHit: firstLines.some(relevant),
    partialDirectHit: firstLines.some((x) => x.partial && relevant(x)),
    withPages: directPage !== null,
    complete: !result.pages.at(-1)?.body?.continuationCursor,
    directPage,
    ms: firstMs,
    repeatMs: finite(result.repeat?.ms),
    tokens: firstTokens,
    repeatTokens,
    pair: sum([firstTokens, repeatTokens]),
    toHit:
      directPage === null
        ? null
        : sum(pageTokens.slice(0, directIndex < first.length ? first.length : directIndex + 1)),
    allPages: sum(pageTokens),
    toHitOrEnd: sum(
      pageTokens.slice(
        0,
        directIndex < 0
          ? measured.length
          : directIndex < first.length
            ? first.length
            : directIndex + 1,
      ),
    ),
    callsToHitOrEnd:
      directIndex < 0
        ? measured.length
        : directIndex < first.length
          ? first.length
          : directIndex + 1,
    firstSourceBytes,
    repeatedSourceBytes,
    confirmedRepeat: result.repeat
      ? result.repeat.body?.repeatedEvidence?.noNewEvidence === true
      : null,
    sameCursor: result.repeat
      ? Boolean(firstCursor && repeatCursor && firstCursor === repeatCursor)
      : null,
    verificationErrors,
    peakMiB: finite(result.peakMiB),
    cpuSeconds: finite(result.cpuSeconds),
    relevantBytes,
    wireBytes: firstWireBytes,
    irrelevantByteFraction: firstWireBytes ? Math.max(0, 1 - relevantBytes / firstWireBytes) : null,
    verifiedLines: firstLines.length,
    verifiedPartialLines: firstLines.filter((x) => x.partial).length,
    head: result.head ?? null,
    digest: result.digest ?? null,
    model: result.model ?? null,
    embeddings: result.embeddings ?? null,
    graphStatus: result.pages[0]?.body?.capabilities?.retrievalGraph?.status ?? null,
    graphChanged: result.pages[0]?.body?.capabilities?.retrievalGraph?.mergeRankingChanged ?? null,
  };
}

const percentile = (values, p) => {
  if (!values.length) return null;
  const a = [...values].sort((x, y) => x - y),
    i = (a.length - 1) * p,
    lo = Math.floor(i),
    hi = Math.ceil(i);
  return a[lo] + (a[hi] - a[lo]) * (i - lo);
};
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const metrics = [
  'firstExcerptHit',
  'firstPageHit',
  'firstExcerptSymbolHit',
  'firstPageSymbolHit',
  'followupCalls',
  'followupBytes',
  'followupErrors',
  'top5',
  'fileHit',
  'fileRank',
  'excerptHit',
  'symbolHit',
  'directHit',
  'partialDirectHit',
  'withPages',
  'complete',
  'directPage',
  'graphChanged',
  'ms',
  'repeatMs',
  'tokens',
  'repeatTokens',
  'pair',
  'toHit',
  'allPages',
  'toHitOrEnd',
  'callsToHitOrEnd',
  'firstSourceBytes',
  'repeatedSourceBytes',
  'confirmedRepeat',
  'sameCursor',
  'verificationErrors',
  'peakMiB',
  'cpuSeconds',
  'irrelevantByteFraction',
  'inputTokens',
  'cachedTokens',
  'outputTokens',
  'reasoningTokens',
  'cacheWriteTokens',
  'calls',
  'passed',
];
const numeric = (v) => (typeof v === 'boolean' ? Number(v) : finite(v));
function describe(rows, field) {
  const v = rows.map((r) => numeric(r[field])).filter((n) => n !== null);
  return {
    n: v.length,
    missing: rows.length - v.length,
    mean: v.length ? mean(v) : null,
    p50: percentile(v, 0.5),
    p95: percentile(v, 0.95),
  };
}
function bootstrap(values) {
  if (!values.length) return null;
  let state = 0x7f4a7c15;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const samples = Array.from({ length: 2000 }, () =>
    mean(Array.from({ length: values.length }, () => values[Math.floor(random() * values.length)])),
  );
  return [percentile(samples, 0.025), percentile(samples, 0.975)];
}
export function summarize(rows, { baseline } = {}) {
  if (!Array.isArray(rows)) throw Error('Expected rows array');
  const groups = new Map();
  const identities = new Set();
  for (const row of rows) {
    if (
      !row ||
      typeof row.stage !== 'string' ||
      typeof row.arm !== 'string' ||
      typeof row.task !== 'string' ||
      !Number.isInteger(row.trial)
    )
      throw Error('Invalid run row');
    const identity = JSON.stringify([row.stage, row.arm, row.task, row.trial]);
    if (identities.has(identity)) throw Error('Duplicate run identity');
    identities.add(identity);
    const key = JSON.stringify([row.stage, row.arm]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const configurations = [...groups].map(([key, group]) => {
    const [stage, arm] = JSON.parse(key),
      good = group.filter((r) => r.ok === true);
    return {
      stage,
      arm,
      runs: group.length,
      completed: good.length,
      failed: group.filter((r) => r.ok === false).length,
      incomplete: group.filter((r) => typeof r.ok !== 'boolean').length,
      qaPassed: group.filter((r) => r.passed === true).length,
      qaFailed: group.filter((r) => r.passed === false).length,
      qaUnknown: group.filter((r) => r.passed == null).length,
      tasks: new Set(group.map((r) => r.task)).size,
      metrics: Object.fromEntries(metrics.map((m) => [m, describe(good, m)])),
    };
  });
  const comparisons = [];
  if (baseline != null)
    for (const config of configurations) {
      if (config.arm === baseline) continue;
      const a = groups.get(JSON.stringify([config.stage, config.arm])),
        b = groups.get(JSON.stringify([config.stage, baseline])) ?? [];
      // Repeated trials are paired by task and trial, then averaged per task for bootstrap.
      const base = new Map(b.map((r) => [JSON.stringify([r.task, r.trial]), r]));
      const paired = a
        .map((r) => [r, base.get(JSON.stringify([r.task, r.trial]))])
        .filter(([x, y]) => x.ok === true && y?.ok === true);
      const fields = {};
      for (const m of metrics) {
        const tasks = new Map();
        for (const [x, y] of paired) {
          const xv = numeric(x[m]),
            yv = numeric(y[m]);
          if (xv === null || yv === null) continue;
          if (!tasks.has(x.task)) tasks.set(x.task, []);
          tasks.get(x.task).push(xv - yv);
        }
        const differences = [...tasks.values()].map(mean);
        const positive = differences.filter((v) => v > 0).length,
          negative = differences.filter((v) => v < 0).length;
        const higherIsBetter = [
          'firstExcerptHit',
          'firstPageHit',
          'firstExcerptSymbolHit',
          'firstPageSymbolHit',
          'top5',
          'fileHit',
          'excerptHit',
          'symbolHit',
          'directHit',
          'withPages',
          'complete',
          'passed',
        ].includes(m);
        const lowerIsBetter = [
          'followupCalls',
          'followupBytes',
          'followupErrors',
          'fileRank',
          'directPage',
          'ms',
          'repeatMs',
          'tokens',
          'repeatTokens',
          'pair',
          'toHit',
          'allPages',
          'toHitOrEnd',
          'callsToHitOrEnd',
          'repeatedSourceBytes',
          'verificationErrors',
          'peakMiB',
          'cpuSeconds',
          'irrelevantByteFraction',
          'inputTokens',
          'outputTokens',
          'reasoningTokens',
          'cacheWriteTokens',
          'calls',
        ].includes(m);
        fields[m] = {
          n: differences.length,
          meanDelta: differences.length ? mean(differences) : null,
          ci95: bootstrap(differences),
          positive,
          negative,
          wins: higherIsBetter ? positive : lowerIsBetter ? negative : null,
          losses: higherIsBetter ? negative : lowerIsBetter ? positive : null,
          ties: differences.filter((v) => v === 0).length,
        };
      }
      const pairedTasks = new Set(paired.map(([x]) => x.task));
      const tasksA = new Set(a.map((x) => x.task)),
        tasksB = new Set(b.map((x) => x.task));
      comparisons.push({
        stage: config.stage,
        arm: config.arm,
        baseline,
        matchedRuns: paired.length,
        matchedTasks: pairedTasks.size,
        unpairedTasks: new Set([...tasksA, ...tasksB].filter((task) => !pairedTasks.has(task)))
          .size,
        unmatchedOrFailed: a.length + b.length - 2 * paired.length,
        metrics: fields,
      });
    }
  return { configurations, comparisons };
}
