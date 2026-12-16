import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { gnContext, type ContextRuntime } from '../../../src/mcp/super/context.js';
import { guidedWindow } from '../../../src/mcp/super/context-guided-window.js';

const { explore } = vi.hoisted(() => ({ explore: vi.fn() }));
vi.mock('../../../src/mcp/super/explore.js', () => ({ gnExplore: explore }));
afterEach(() => vi.unstubAllEnvs());

const file = 'lib.ts';
const lines = [
  'import { quota } from "./rules";',
  'export function enforceQuota(amount: number) {',
  ...Array.from({ length: 28 }, (_, i) => '  const value' + i + ' = ' + i + ';'),
  '  if (amount > quota) throw new Error("Слишком много");',
  '  return amount;',
  '}',
  'export function unrelated() { if (quota) throw new Error("quota failure"); }',
];
const symbol = { path: file, name: 'enforceQuota', startLine: 2, endLine: 33 };
const query = 'enforceQuota failure';

it('selects a behavior inside the requested symbol and preserves complete UTF-8 lines', () => {
  const snapshot = [...lines];
  snapshot[29] = '界'.repeat(300);
  const window = guidedWindow(file, snapshot, query, ['enforce', 'quota', 'failure'], [symbol]);
  expect(window).toMatchObject({ startLine: 31, endLine: 33 });
  expect(window?.content).toBe(
    snapshot
      .slice(30, 33)
      .map((text, i) => 31 + i + ': ' + text)
      .join('\n'),
  );
  expect(guidedWindow(file, snapshot, 'quota import', ['quota'], [symbol])).toBeUndefined();
  expect(guidedWindow(file, snapshot.slice(0, 2), query, ['quota'], [])).toBeUndefined();
  expect(guidedWindow(file, snapshot, query, ['quota'], [], snapshot[1])).toBeUndefined();
});

it('keeps named methods independent of each other and their enclosing class', () => {
  const body = [
    'class Ledger {',
    '  clear() { throw new Error("Ledger failure"); }',
    '  getAmount() {',
    '    return this.amount;',
    '  }',
    '  reset() { throw new Error("reset failure"); }',
    '}',
  ];
  const ranges = [
    { path: file, name: 'Ledger', startLine: 1, endLine: 7 },
    { path: file, name: 'getAmount', startLine: 3, endLine: 5 },
    { path: file, name: 'reset', startLine: 6, endLine: 6 },
  ];
  const terms = ['ledger', 'get', 'amount', 'failure'];
  expect(guidedWindow(file, body, 'Ledger.getAmount failure', terms, ranges)).toMatchObject({
    startLine: 3,
    endLine: 5,
  });
  const both = guidedWindow(
    file,
    body,
    'Ledger.getAmount reset failure',
    [...terms, 'reset'],
    ranges,
  );
  expect(both).toMatchObject({ startLine: 6, endLine: 6 });
});

it('distinguishes calculations and failure handling inside the same symbol', () => {
  const body = [
    'function getAmount() {',
    '  if (!items.length) throw new Error("empty");',
    ...Array(15).fill(''),
    '  return items.reduce((x, y) => x + y, 0);',
    '}',
  ];
  const ranges = [{ path: file, name: 'getAmount', startLine: 1, endLine: body.length }];
  const select = (query: string) => guidedWindow(file, body, query, ['amount'], ranges)?.content;
  expect(select('getAmount failure')).toContain('throw new Error');
  expect(select('calculate getAmount')).toContain('items.reduce');
});

it('keeps bounded first evidence and pages every displaced row without changing forced or v1 reads', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'guided-evidence-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await fs.writeFile(path.join(root, file), lines.join('\n'));
    const processes = Array.from({ length: 6 }, (_, index) => ({
      name: 'flow' + index,
      keySymbols: ['enforceQuota'],
      relevanceScore: 1,
    }));
    explore.mockResolvedValue({
      topSymbols: [{ nodeId: 'target', name: symbol.name, filePath: file }],
      topProcesses: processes,
      warnings: ['Partial graph evidence.'],
    });
    const runtime: ContextRuntime = {
      resolveRepo: async (id) => ({ id, repoPath: root }),
      callTool: async () => ({
        symbol: {
          uid: 'target',
          kind: 'Function',
          filePath: file,
          startLine: 1,
          endLine: 32,
          name: symbol.name,
        },
      }),
    };
    const args = {
      action: 'context' as const,
      query: 'enforceQuota',
      task_id: 'case',
      budget_bytes: 8000,
    };
    vi.stubEnv('ONTOINDEX_GUIDED_TOOLS', '0');
    const baseline = await gnContext('fixture', args, runtime);
    const forced = await gnContext('fixture', { ...args, force_read: true }, runtime);
    const legacy = await gnContext('fixture', { ...args, api_version: 1 }, runtime);
    vi.stubEnv('ONTOINDEX_GUIDED_TOOLS', '1');
    expect(await gnContext('fixture', { ...args, force_read: true }, runtime)).toEqual(forced);
    expect(await gnContext('fixture', { ...args, api_version: 1 }, runtime)).toEqual(legacy);
    let page = await gnContext('fixture', args, runtime);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(baseline)),
    );
    expect((page.excerpts as { content: string }[])[0].content).toContain('31: ' + lines[30]);
    expect(page.truncation).toMatchObject({ topProcesses: processes.length });
    expect(page.continuationCursor).toBeTruthy();
    const seen: string[] = [];
    const source: string[] = [];
    for (let i = 0; i < 10; i++) {
      expect(page.warnings).toContain('Partial graph evidence.');
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(args.budget_bytes);
      for (const p of (page.topProcesses ?? []) as { name: string }[]) seen.push(p.name);
      for (const e of (page.excerpts ?? []) as { content: string }[])
        source.push(...e.content.split('\n'));
      if (!page.continuationCursor) break;
      page = await gnContext(
        'fixture',
        { action: args.action, task_id: args.task_id, cursor: String(page.continuationCursor) },
        runtime,
      );
    }
    expect(page.continuationCursor).toBeUndefined();
    expect(seen).toEqual(processes.map((item) => item.name));
    expect(new Set(source).size).toBe(source.length);
    for (const e of baseline.excerpts as { content: string }[])
      expect(source).toEqual(expect.arrayContaining(e.content.split('\n')));

    const tight = await gnContext('fixture', { ...args, budget_bytes: 2400 }, runtime, {
      repackContext: true,
      reserveEvidence: true,
      maxDiscoveryBytes: 2400,
    });
    expect(Buffer.byteLength(JSON.stringify(tight))).toBeLessThanOrEqual(2400);
    expect(tight.warnings).toContain('Partial graph evidence.');
    expect((tight.excerpts as { content: string }[])[0].content).toContain('31: ' + lines[30]);
    expect(tight.continuationCursor).toBeTruthy();

    explore.mockResolvedValue({
      topSymbols: [],
      topProcesses: processes.slice(0, 2),
      warnings: [],
    });
    const small = await gnContext('fixture', { ...args, query: 'unmatchedToken' }, runtime);
    expect(small.continuationCursor).toBeUndefined();
    expect(small.topProcesses).toHaveLength(2);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});
