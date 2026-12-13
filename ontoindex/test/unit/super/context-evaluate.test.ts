import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateContext } from '../../../scripts/context-evaluate.mjs';

describe('context evaluation', () => {
  it('calculates top-five retrieval, page latency and observed totals', () => {
    const result = evaluateContext([
      {
        id: 'a',
        expected: ['a', 'b'],
        files: ['x', 'a', 'a', 'b', 'z'],
        ms: 100,
        bytes: 200,
        duplicateLines: 2,
        sourceLines: 10,
        refinements: 1,
        rawReads: 2,
        completed: true,
      },
      {
        id: 'b',
        expected: ['c'],
        files: ['q', 'r', 's', 't', 'u', 'c'],
        ms: 300,
        bytes: 400,
        duplicateLines: 1,
        sourceLines: 5,
        refinements: 0,
        rawReads: 0,
        completed: false,
        error: 'failed',
      },
      { id: 'c', expected: ['d'], files: ['d'], ms: 200, bytes: 50 },
    ]);
    expect(result).toMatchObject({
      cases: 3,
      errors: 1,
      evaluatedCases: 3,
      hitAt5: 2 / 3,
      macroRecallAt5: 2 / 3,
      mrrAt5: 0.5,
      medianMs: 200,
      medianHitPageMs: 150,
      totalBytes: 650,
      duplicateLineRatio: 0.2,
      hitAt1: 1 / 3,
      hitAt3: 2 / 3,
      refinements: null,
      rawReads: null,
      refinementTotals: { observedTotal: 1, measured: 2 },
      rawReadTotals: { observedTotal: 2, measured: 2 },
      completions: 1,
      completionRate: 0.5,
      completionObservations: 2,
    });
  });

  it('reports absent measurements as null and excludes cases without expected files from relevance metrics', () => {
    expect(evaluateContext([])).toMatchObject({
      cases: 0,
      errors: 0,
      evaluatedCases: 0,
      hitAt5: null,
      macroRecallAt5: null,
      mrrAt5: null,
      medianMs: null,
      medianHitPageMs: null,
      totalBytes: null,
      duplicateLineRatio: null,
      rawReads: null,
      refinements: null,
      completions: null,
      completionRate: null,
    });
    expect(
      evaluateContext([
        {
          id: 'x',
          expected: [],
          files: ['a'],
          ms: 20,
          bytes: 0,
          sourceLines: 0,
          duplicateLines: 0,
          completed: false,
        },
      ]),
    ).toMatchObject({
      hitAt5: null,
      medianMs: 20,
      medianHitPageMs: null,
      totalBytes: 0,
      duplicateLineRatio: null,
      completions: 0,
      completionRate: 0,
    });
  });

  it('deduplicates expectations and matches without moving the original rank', () => {
    const result = evaluateContext([
      { id: 'x', expected: ['a', 'a', 'b'], files: ['x', 'x', 'a', 'a'], ms: 7, bytes: 1 },
    ]);
    expect(result).toMatchObject({
      hitAt5: 1,
      macroRecallAt5: 0.5,
      mrrAt5: 1 / 3,
      medianHitPageMs: 7,
    });
  });

  it('distinguishes measured subtotals from complete totals and external QA', () => {
    const result = evaluateContext([
      {
        expected: ['a'],
        files: ['a'],
        bytes: 120,
        firstRelevantMs: 42,
        completed: true,
        qaPassed: false,
        qaCorrections: 2,
        qualityScore: 0.6,
        agentUsage: {
          complete: true,
          inputTokens: 100,
          cachedInputTokens: 40,
          uncachedInputTokens: 60,
          outputTokens: 20,
          reasoningOutputTokens: 8,
          mcpCalls: 2,
          mcpTextBytes: 300,
          commandCalls: 1,
          commandOutputBytes: 50,
          searches: 2,
          repeatedSearches: 1,
        },
      },
      {
        expected: ['b'],
        files: [],
        qaPassed: true,
        qualityScore: 2,
        agentUsage: { complete: false, inputTokens: 50, mcpCalls: 9 },
      },
    ]);
    expect(result).toMatchObject({
      hitAt1: 0.5,
      hitAt3: 0.5,
      totalBytes: null,
      meanEstimatedResponseTokens: 30,
      responseTokenMeasurements: 1,
      medianFirstRelevantMs: 42,
      firstRelevantMeasurements: 1,
      qaPassed: 1,
      qaPassRate: 0.5,
      qaMeasurements: 2,
      qaCorrections: { total: null, observedTotal: 2, measured: 1, cases: 2 },
      meanQualityScore: 0.6,
      qualityMeasurements: 1,
      agentUsage: {
        inputTokens: { total: null, observedTotal: 100, measured: 1, cases: 2 },
        uncachedInputTokens: { observedTotal: 60 },
        reasoningOutputTokens: { observedTotal: 8 },
        mcpTextBytes: { observedTotal: 300 },
        commandOutputBytes: { observedTotal: 50 },
        repeatedSearches: { observedTotal: 1 },
      },
    });
    expect(
      evaluateContext([{ agentUsage: { complete: true, inputTokens: 0 } }]).agentUsage.inputTokens,
    ).toEqual({ total: 0, observedTotal: 0, measured: 1, cases: 1 });
    expect(evaluateContext([{ expected: ['a'] }])).toMatchObject({
      evaluatedCases: 0,
      hitAt1: null,
    });
  });

  it('loads only explicitly assigned usage streams in the CLI', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'context-evaluate-'));
    try {
      const observations = path.join(dir, 'observations.json');
      const events = path.join(dir, 'events.jsonl');
      writeFileSync(observations, JSON.stringify([{ id: 'one', expected: ['a'], files: ['a'] }]));
      writeFileSync(
        events,
        [
          { type: 'thread.started' },
          { type: 'turn.started' },
          {
            type: 'turn.completed',
            usage: {
              input_tokens: 10,
              cached_input_tokens: 4,
              output_tokens: 3,
              reasoning_output_tokens: 1,
            },
          },
        ]
          .map((event) => JSON.stringify(event))
          .join('\n'),
      );
      const script = path.resolve('scripts/context-evaluate.mjs');
      const result = JSON.parse(
        execFileSync(process.execPath, [script, observations, '--usage', 'one', events], {
          encoding: 'utf8',
        }),
      );
      expect(result.agentUsage.inputTokens).toMatchObject({ total: 10, measured: 1 });
      expect(result.agentUsage.uncachedInputTokens.total).toBe(6);
      expect(() =>
        execFileSync(process.execPath, [script, observations, '--usage', 'missing', events], {
          stdio: 'pipe',
        }),
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aggregates observed resource and first useful latency without inventing missing values', () => {
    const result = evaluateContext([
      {
        firstUsefulMs: 120,
        qaCorrections: 2,
        qaPassed: true,
        resource: { scope: 'process tree', wallMs: 500, userCpuMs: 100, peakRssBytes: 1024 },
      },
      { resource: { scope: 'process tree', wallMs: 700, systemCpuMs: 50 } },
    ]);
    expect(result).toMatchObject({
      medianFirstUsefulMs: 120,
      firstUsefulMeasurements: 1,
      qaPassed: 1,
      qaCorrections: { total: null, observedTotal: 2 },
      resourceScopes: ['process tree'],
      resources: {
        wallMs: { total: 1200, median: 600, max: 700 },
        userCpuMs: { total: null, observedTotal: 100 },
        peakRssBytes: { measured: 1, max: 1024 },
      },
    });
  });

  it('loads resource sidecars separately from usage streams', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'context-resource-'));
    try {
      const observations = path.join(dir, 'rows.json');
      const resource = path.join(dir, 'resource.json');
      writeFileSync(observations, JSON.stringify([{ id: 'one' }]));
      writeFileSync(
        resource,
        JSON.stringify({ scope: 'process tree', wallMs: 12, peakRssBytes: null }),
      );
      const result = JSON.parse(
        execFileSync(
          process.execPath,
          [
            path.resolve('scripts/context-evaluate.mjs'),
            observations,
            '--resource',
            'one',
            resource,
          ],
          { encoding: 'utf8' },
        ),
      );
      expect(result.resources.wallMs.total).toBe(12);
      expect(result.resources.peakRssBytes.max).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
