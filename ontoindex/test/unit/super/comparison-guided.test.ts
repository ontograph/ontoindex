import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyError, createTrace } from '../../../scripts/comparison/comparison-trace.mjs';
import { navigationUsage, safeCalls } from '../../../scripts/comparison/comparison-events.mjs';
import { costPerSuccess } from '../../../scripts/comparison/run.mjs';

it('counts navigation choices and transitions separately from tool availability', () => {
  const tools = [
    'ontoindex_gn_read',
    'grep',
    'read',
    'lean_ctx_search',
    'ontoindex_gn_symbol',
    'edit',
    'glob',
  ];
  const events = tools.map((tool) => ({
    type: 'tool_use',
    part: { tool, state: { status: 'completed' } },
  }));
  expect(navigationUsage(events)).toEqual({
    nativeReads: 3,
    ontoReads: 2,
    leanReads: 1,
    ontoToNative: 1,
    edits: 1,
  });
});
it('charges failed calls and corrections once, leaving unknown costs unknown', () => {
  const pass = { ok: true, passed: true, inputTokens: 110, calls: 3, callErrors: 1 };
  const failed = { ok: false, passed: null, inputTokens: 60, calls: 2, callErrors: 2 };
  expect(costPerSuccess([pass, failed]).costs).toMatchObject({
    inputTokens: 170,
    calls: 5,
    callErrors: 3,
    cachedTokens: null,
  });
  expect(costPerSuccess([pass, { ...failed, ok: true }]).costs.calls).toBeNull();
  expect(costPerSuccess([failed]).costs.calls).toBeNull();
});
it('retains numbered source positions in standard and packed pages without logging source', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'trace-guide-'));
  try {
    const file = path.join(dir, 'events');
    const session = randomUUID();
    const trace = createTrace({ file, session, server: 'ontoindex' });
    trace.listed([{ name: 'gn_read' }, { name: 'private-name' }]);
    const pages = [
      {
        excerpts: [
          {
            path: 'secret.ts',
            startLine: 2,
            endLine: 5,
            content: '2: private-source\n5: body\n7: outside',
          },
        ],
        symbols: [{ path: 'secret.ts', startLine: 1, endLine: 100 }],
      },
      {
        action: 'read',
        results: [{ refs: { path: 0 }, lineRefs: [0], objectRefs: [0] }],
        compactResults: {
          version: 1,
          tables: { path: ['secret.ts'] },
          lines: ['6|private-source'],
          lineObjects: [{ line: 7, text: 'private-source' }],
        },
      },
      {
        action: 'find',
        matches: [
          {
            refs: { path: 0 },
            value: {
              line: 15,
              text: 'private-source',
              context: [
                { line: 14, text: 'private-source' },
                { line: 16, text: '', repeatedSource: { reused: true } },
              ],
            },
          },
          { refs: { path: 0 }, value: { line: 17, text: '', repeatedSource: { reused: true } } },
        ],
        compactResults: { version: 1, tables: { path: ['secret.ts'] } },
      },
      {
        action: 'find',
        matches: [
          {
            path: 'secret.ts',
            line: 20,
            text: '',
            repeatedSource: { reused: true },
            context: [{ line: 21, text: 'private-source' }],
          },
        ],
      },
    ];
    pages.forEach((value, id) => {
      trace.start(
        {
          id,
          method: 'tools/call',
          params: { name: 'gn_read', arguments: { ref: 'confidential' } },
        },
        10,
      );
      trace.finish(id, 'ok', 100, null, {
        content: [{ type: 'text', text: JSON.stringify(value) }],
      });
    });
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toMatch(/secret|private|confidential/);
    const calls = safeCalls(
      raw
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s)),
      session,
    );
    expect(calls.map((c: any) => c.action)).toEqual(['read', 'read', 'read', 'read']);
    expect(
      calls
        .flatMap((c: any) => c.responseLocations.map((p: any) => p.line))
        .sort((a: number, b: number) => a - b),
    ).toEqual([2, 5, 6, 7, 14, 15, 21]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it.each([
  ['expired_ref: retry', 'expired_ref'],
  ['symbol lookup requires one exact symbol', 'missing_symbol_selector'],
  ['Search selectors require action=find.', 'wrong_action'],
  ['action "context" requires query', 'missing_query'],
])('classifies %s without retaining raw errors', (message, reason) => {
  expect(classifyError({ error: { message } })).toBe(reason);
});
