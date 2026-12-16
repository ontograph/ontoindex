import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  scoreAgentFollowups,
  scoreRetrieval,
  summarize,
} from '../../../scripts/comparison/metrics.mjs';

it('counts agent followups only with a complete trace and initial context', () => {
  const calls = [
    { server: 'ontoindex', tool: 'gn_context', action: 'context', status: 'ok', responseBytes: 10 },
    { server: 'ontoindex', tool: 'gn_context', action: 'read', status: 'error', responseBytes: 4 },
    { server: 'lean', tool: 'ctx_read', status: 'ok', responseBytes: 5 },
  ];
  expect(scoreAgentFollowups(calls, true)).toEqual({
    followupCalls: 2,
    followupBytes: 9,
    followupErrors: 1,
  });
  expect(scoreAgentFollowups(calls, false).followupCalls).toBeNull();
  expect(scoreAgentFollowups(calls.slice(1), true).followupBytes).toBeNull();
  expect(
    scoreAgentFollowups([calls[0], { ...calls[1], responseBytes: null }], true).followupBytes,
  ).toBeNull();
});

it('verifies Unicode line parts against actual byte boundaries and metadata', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'metrics-parts-'));
  try {
    await writeFile(join(repo, 'long.ts'), `${'a'.repeat(127)}😀${'b'.repeat(130)}\n`);
    const expected = [{ path: 'long.ts', startLine: 1, endLine: 1 }];
    const part = { index: 1, byteOffset: 127, continues: true };
    const response = (metadata: object, text: string, line = 1) => ({
      pages: [
        {
          body: {
            excerpts: [
              {
                path: 'long.ts',
                startLine: line,
                endLine: line,
                line,
                part: metadata,
                content: `${line}: ${text}`,
              },
            ],
          },
          wire: 'wire',
          ms: 1,
        },
      ],
    });
    const chunk = `😀${'b'.repeat(124)}`;
    const valid = await scoreRetrieval(response(part, chunk), expected, { repo });
    expect(valid).toMatchObject({
      directHit: true,
      partialDirectHit: true,
      verifiedPartialLines: 1,
      verificationErrors: 0,
    });
    for (const candidate of [
      response({ index: 0, byteOffset: 0, continues: true }, 'a'),
      response({ index: 9, byteOffset: 127, continues: true }, '😀'),
      response({ index: 2, byteOffset: 131, continues: false }, 'b'.repeat(130)),
    ]) {
      expect(await scoreRetrieval(candidate, expected, { repo })).toMatchObject({
        directHit: true,
        partialDirectHit: true,
        verificationErrors: 0,
      });
    }
    for (const bad of [
      response({ ...part, byteOffset: 128 }, chunk),
      response({ ...part, index: 0 }, chunk),
      response({ ...part, continues: false }, chunk),
      response(part, 'invented'),
      response(part, chunk, 2),
      response({ index: 1, byteOffset: 0, continues: true }, 'a'),
      response({ index: 0, byteOffset: 0, continues: true }, ''),
      response({ index: 1, byteOffset: 128, continues: true }, '😀'),
      response({ index: 1, byteOffset: 999, continues: false }, 'b'),
    ]) {
      const score = await scoreRetrieval(bad, expected, { repo });
      expect(score).toMatchObject({
        directHit: false,
        partialDirectHit: false,
        verifiedPartialLines: 0,
        verificationErrors: 1,
      });
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

it('binds evidence to the current snapshot and requires numbered real lines', async () => {
  const first = await mkdtemp(join(tmpdir(), 'metrics-first-'));
  const second = await mkdtemp(join(tmpdir(), 'metrics-second-'));
  try {
    await writeFile(join(first, 'same.ts'), 'actual source\n');
    await writeFile(join(second, 'same.ts'), 'different source\n');
    const expected = [{ path: 'same.ts', startLine: 1, endLine: 1 }];
    const response = (content: string) => ({
      pages: [
        {
          body: { excerpts: [{ path: 'same.ts', startLine: 1, endLine: 1, content }] },
          wire: '',
          ms: 1,
        },
      ],
    });
    expect(
      (await scoreRetrieval(response('1: actual source'), expected, { repo: first })).directHit,
    ).toBe(true);
    expect(
      (await scoreRetrieval(response('1: actual source'), expected, { repo: second })).directHit,
    ).toBe(false);
    expect(
      (await scoreRetrieval(response('actual source'), expected, { repo: first })).directHit,
    ).toBe(false);
    expect(
      (await scoreRetrieval(response('2: actual source'), expected, { repo: first })).directHit,
    ).toBe(false);
    await writeFile(join(second, 'same.ts'), '');
    expect((await scoreRetrieval(response('1: '), expected, { repo: second })).directHit).toBe(
      false,
    );
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});

it('verifies partial and full evidence, includes Lean costs, and ignores forged lines', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'comparison-metrics-'));
  try {
    await writeFile(join(repo, 'a.ts'), 'first line\nactual target text\nthird line\n');
    const page = (body: object, wire: string, ms: number) => ({
      body,
      wire,
      ms,
    });
    const result = await scoreRetrieval(
      {
        pages: [
          page(
            {
              files: [{ path: 'wrong.ts' }],
              excerpts: [
                {
                  path: 'a.ts',
                  startLine: 2,
                  endLine: 2,
                  content: '2: forged target',
                },
              ],
              continuationCursor: 'next',
              capabilities: {
                retrievalGraph: { status: 'ok', mergeRankingChanged: false },
              },
            },
            '12345',
            4,
          ),
          page(
            {
              files: [{ path: 'a.ts' }],
              excerpts: [
                {
                  path: 'a.ts',
                  startLine: 2,
                  endLine: 2,
                  content: '2: actual target text',
                },
              ],
            },
            '123',
            3,
          ),
        ],
        lean: page(
          {
            files: [{ path: 'a.ts' }],
            excerpts: [
              {
                path: 'a.ts',
                startLine: 2,
                endLine: 2,
                content: '2: target',
                truncated: true,
              },
            ],
          },
          '12',
          6,
        ),
        repeat: page(
          {
            excerpts: [
              {
                path: 'a.ts',
                startLine: 2,
                endLine: 2,
                content: '2: target',
                truncated: true,
              },
            ],
          },
          '1234',
          2,
        ),
      },
      [
        {
          path: 'a.ts',
          startLine: 2,
          endLine: 2,
          symbolStartLine: 1,
          symbolEndLine: 3,
        },
      ],
      { repo, countTokens: (s: string) => s.length },
    );
    expect(result).toMatchObject({
      firstExcerptHit: false,
      firstPageHit: false,
      firstExcerptSymbolHit: false,
      firstPageSymbolHit: false,
      followupCalls: 2,
      followupBytes: 5,
      followupErrors: 0,
      top5: true,
      fileRank: 2,
      excerptHit: true,
      symbolHit: true,
      directHit: true,
      directPage: 1,
      withPages: true,
      complete: true,
      verifiedLines: 1,
      firstSourceBytes: 6,
      repeatedSourceBytes: 6,
      tokens: 7,
      repeatTokens: 4,
      pair: 11,
      allPages: 10,
      toHit: 7,
      toHitOrEnd: 7,
      callsToHitOrEnd: 2,
      verificationErrors: 1,
      ms: 10,
      graphStatus: 'ok',
      graphChanged: false,
    });
    expect(result.irrelevantByteFraction).toBeGreaterThanOrEqual(0);
    const forged = await scoreRetrieval(
      {
        pages: [
          page(
            {
              files: [{ path: 'a.ts' }],
              excerpts: [
                {
                  path: 'a.ts',
                  startLine: 2,
                  endLine: 2,
                  content: '2: forged target',
                  truncated: true,
                },
              ],
            },
            'abc',
            1,
          ),
        ],
      },
      [{ path: 'a.ts', startLine: 2, endLine: 2 }],
      { repo },
    );
    expect(forged).toMatchObject({
      top5: true,
      directHit: false,
      symbolHit: null,
      tokens: null,
      repeatTokens: null,
      pair: null,
      toHit: null,
      toHitOrEnd: null,
      callsToHitOrEnd: 1,
      verificationErrors: 1,
    });
    const miss = await scoreRetrieval(
      {
        pages: [page({ continuationCursor: 'next' }, 'abc', 1)],
        repeat: page(
          {
            continuationCursor: 'next',
            repeatedEvidence: { noNewEvidence: true },
          },
          'xx',
          1,
        ),
        lean: page({}, 'de', 2),
      },
      [{ path: 'a.ts', startLine: 2, endLine: 2 }],
      { repo, countTokens: (s: string) => s.length },
    );
    expect(miss).toMatchObject({
      directPage: null,
      complete: false,
      toHit: null,
      toHitOrEnd: 5,
      callsToHitOrEnd: 2,
      confirmedRepeat: true,
      sameCursor: true,
    });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

it('reports missing values, failed runs, and task-paired seeded intervals', () => {
  const rows = [
    {
      stage: 'search',
      task: 'a',
      trial: 1,
      arm: 'base',
      ok: true,
      ms: 10,
      directHit: false,
    },
    {
      stage: 'search',
      task: 'a',
      trial: 1,
      arm: 'new',
      ok: true,
      ms: 5,
      directHit: true,
      passed: false,
    },
    { stage: 'search', task: 'b', trial: 1, arm: 'base', ok: true, ms: 20 },
    {
      stage: 'search',
      task: 'b',
      trial: 1,
      arm: 'new',
      ok: false,
      error: 'failed',
    },
  ];
  const summary = summarize(rows, { baseline: 'base' });
  expect(summary.configurations.find((x: any) => x.arm === 'new')).toMatchObject({
    runs: 2,
    completed: 1,
    failed: 1,
    qaFailed: 1,
  });
  expect(summary.comparisons[0]).toMatchObject({
    matchedRuns: 1,
    matchedTasks: 1,
    unpairedTasks: 1,
    unmatchedOrFailed: 2,
    metrics: {
      ms: { n: 1, meanDelta: -5, ci95: [-5, -5] },
      directHit: { positive: 1 },
    },
  });
  expect(summarize(rows, { baseline: 'base' })).toEqual(summary);
});
