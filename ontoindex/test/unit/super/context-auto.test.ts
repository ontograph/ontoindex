import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AutomaticReadBaselines,
  defaultContextTokenBudget,
  gnContext,
  validateContextParams,
  type ContextRuntime,
} from '../../../src/mcp/super/context.js';

const { explore } = vi.hoisted(() => ({ explore: vi.fn() }));
vi.mock('../../../src/mcp/super/explore.js', () => ({ gnExplore: explore }));

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it('retains only complete reads and returns an automatic diff for the matching scope', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-auto-diff-')));
  roots.push(root);
  await fs.writeFile(path.join(root, 'sample.ts'), 'one\ntwo\n');
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: vi.fn(),
  };
  const baselines = new AutomaticReadBaselines();
  const full = await gnContext('fixture', { action: 'read', path: 'sample.ts' }, runtime);
  baselines.record(root, 'task', 'workspace', 'sample.ts', {
    ...full,
    repeatedSource: { ranges: [] },
  });
  expect(baselines.get(root, 'task', 'workspace', 'sample.ts')).toBeUndefined();
  baselines.record(root, 'task', 'workspace', 'sample.ts', {
    ...full,
    continuationCursor: 'partial',
  });
  expect(baselines.get(root, 'task', 'workspace', 'sample.ts')).toBeUndefined();
  baselines.record(root, 'task', 'workspace', 'sample.ts', full);
  const baseline = baselines.get(root, 'task', 'workspace', 'sample.ts');
  expect(baseline).toBe(full.snapshotId);
  expect(baselines.get(root, 'other', 'workspace', 'sample.ts')).toBeUndefined();
  expect(baselines.get(root, 'task', 'committed', 'sample.ts')).toBeUndefined();
  const same = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', format: 'auto' },
    runtime,
    { automaticSnapshotId: baseline },
  );
  expect(same).toMatchObject({ action: 'read', status: 'unchanged' });
  expect(same.repeatRead).toMatchObject({
    instruction: expect.stringContaining('force_read: true'),
  });
  await fs.writeFile(path.join(root, 'sample.ts'), 'one\nchanged\n');
  const diff = await gnContext('fixture', { action: 'read', path: 'sample.ts' }, runtime, {
    automaticSnapshotId: baseline,
  });
  expect(diff).toMatchObject({
    action: 'changes',
    automaticDiff: true,
    changed: true,
    base: { snapshotId: baseline },
    fullSource: { format: 'full', path: 'sample.ts' },
  });
  const smallDiff = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', budget_bytes: 1024 },
    runtime,
    { automaticSnapshotId: baseline },
  );
  expect(smallDiff).toMatchObject({ action: 'changes', automaticDiff: true });
  const forced = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', force_read: true },
    runtime,
    { automaticSnapshotId: baseline },
  );
  expect(forced.format).toBe('full');
  baselines.reset(root, 'task', 'workspace');
  expect(baselines.get(root, 'task', 'workspace', 'sample.ts')).toBeUndefined();
});

it('caps oversized budgets while rejecting malformed and legacy oversized budgets', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-auto-budget-'));
  roots.push(root);
  await fs.writeFile(path.join(root, 'sample.ts'), 'one\n');
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: vi.fn(),
  };
  const result = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', budget_bytes: 50000, token_budget: 12000 },
    runtime,
  );
  expect(result.budget).toMatchObject({
    effectiveBytes: 40000,
    corrections: {
      budget_bytes: { requested: 50000, used: 40000 },
      token_budget: { requested: 12000, used: 10000 },
    },
  });
  expect(() =>
    validateContextParams({ action: 'read', path: 'sample.ts', budget_bytes: 1.5 }),
  ).toThrow();
  expect(() =>
    validateContextParams({ action: 'read', path: 'sample.ts', budget_bytes: 1023 }),
  ).toThrow();
  expect(() =>
    validateContextParams({
      action: 'read',
      path: 'sample.ts',
      api_version: 1,
      budget_bytes: 50000,
    }),
  ).toThrow();
  expect(defaultContextTokenBudget({ action: 'read', literal: 'x' })).toBe(1500);
  expect(defaultContextTokenBudget({ action: 'read', symbol: 'x' })).toBe(4000);
  expect(defaultContextTokenBudget({ action: 'read', literal: 'x', api_version: 1 })).toBe(4000);
});

it('retains a paginated baseline only after an uninterrupted delivered chain', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-auto-pages-')));
  roots.push(root);
  await fs.writeFile(
    path.join(root, 'sample.ts'),
    Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n'),
  );
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: vi.fn(),
  };
  const baselines = new AutomaticReadBaselines();
  let page = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', format: 'full', budget_bytes: 1024 },
    runtime,
  );
  baselines.record(root, 'task', 'workspace', 'sample.ts', page);
  expect(baselines.get(root, 'task', 'workspace', 'sample.ts')).toBeUndefined();
  while (page.continuationCursor) {
    const cursor = page.continuationCursor as string;
    page = await gnContext('fixture', { action: 'read', cursor, budget_bytes: 1024 }, runtime);
    baselines.record(root, 'task', 'workspace', undefined, page, cursor);
  }
  expect(baselines.get(root, 'task', 'workspace', 'sample.ts')).toBe(page.snapshotId);
});

it('chooses bounded reads and preserves explicit v1 and cursors', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-auto-'));
  roots.push(root);
  await fs.writeFile(path.join(root, 'sample.ts'), 'one\ntwo\nthree\n');
  const callTool = vi.fn(async () => ({ symbols: [] }));
  const runtime: ContextRuntime = { resolveRepo: async (id) => ({ id, repoPath: root }), callTool };
  const full = await gnContext('fixture', { action: 'read', path: 'sample.ts' }, runtime);
  expect(full.format).toBe('full');
  expect(callTool).not.toHaveBeenCalled();
  const focus = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', literal: 'two', context_lines: 0 },
    runtime,
  );
  expect(focus).toMatchObject({ format: 'focus', lines: [{ line: 2, text: 'two' }] });
  const slice = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', start_line: 2, end_line: 3 },
    runtime,
  );
  expect(slice.format).toBe('slice');
  expect(callTool).not.toHaveBeenCalled();
  const old = await gnContext(
    'fixture',
    { action: 'read', api_version: 1, path: 'sample.ts' },
    runtime,
  );
  expect(old.format).toBe('outline');
  await fs.writeFile(
    path.join(root, 'sample.ts'),
    Array.from({ length: 200 }, (_, i) => `const item${i} = ${i};`).join('\n'),
  );
  const large = await gnContext('fixture', { action: 'read', path: 'sample.ts' }, runtime);
  expect(large.format).toBe('signatures');
  const forced = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', force_read: true, budget_bytes: 1024 },
    runtime,
  );
  expect(forced.format).toBe('full');
  expect(forced.continuationCursor).toBeTruthy();
  const next = await gnContext(
    'fixture',
    { action: 'read', cursor: forced.continuationCursor as string, budget_bytes: 1024 },
    runtime,
  );
  expect(next.format).toBe('full');
  expect(() =>
    validateContextParams({
      action: 'read',
      path: 'sample.ts',
      literal: 'x',
      start_line: 1,
      end_line: 2,
    }),
  ).toThrow();
  expect(() =>
    validateContextParams({ action: 'read', path: 'sample.ts', start_line: 1 }),
  ).not.toThrow();
  expect(() => validateContextParams({ action: 'read', path: 'sample.ts', end_line: 1 })).toThrow();
  expect(() =>
    validateContextParams({ action: 'read', cursor: 'cursor', task_id: 'task' }),
  ).not.toThrow();
  expect(() =>
    validateContextParams({ action: 'read', cursor: 'cursor', path: 'sample.ts' }),
  ).toThrow('task_id');
});

it('automatically groups at most three exact outgoing calls', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-auto-related-'));
  roots.push(root);
  await fs.writeFile(
    path.join(root, 'sample.ts'),
    ['seed', 'a', 'b', 'c', 'd', 'incoming'].map((name) => `function ${name}() {}`).join('\n'),
  );
  const names = ['seed', 'a', 'b', 'c', 'd', 'incoming'];
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async (_tool, raw) => {
      const { uid, name } = raw as { uid?: string; name?: string };
      const selected = uid ?? name!;
      const index = names.indexOf(selected);
      return {
        status: 'found',
        symbol: {
          uid: selected,
          name: selected,
          kind: 'Function',
          filePath: 'sample.ts',
          startLine: index,
          endLine: index,
        },
        ...(selected === 'seed'
          ? {
              outgoing: {
                CALLS: ['a', 'b', 'c', 'd'].map((item) => ({ uid: item, filePath: 'sample.ts' })),
                OTHER: [{ uid: 'incoming', filePath: 'sample.ts' }],
              },
              incoming: { CALLS: [{ uid: 'incoming', filePath: 'sample.ts' }] },
            }
          : {}),
      };
    },
  };
  let page = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', symbol: 'seed', budget_bytes: 2000 },
    runtime,
  );
  const found: string[] = [];
  do {
    found.push(
      ...(page.results as Array<{ symbol: { uid: string } }>).map((row) => row.symbol.uid),
    );
    if (!page.continuationCursor) break;
    page = await gnContext(
      'fixture',
      { action: 'read', cursor: page.continuationCursor as string, budget_bytes: 2000 },
      runtime,
    );
  } while (true);
  expect(found).toEqual(['seed', 'a', 'b', 'c']);
});

it('includes only verified direct-call source evidence with source provenance', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-auto-context-'));
  roots.push(root);
  await fs.writeFile(
    path.join(root, 'sample.ts'),
    'function seed() {}\nfunction called() {}\nclass Parent {}\nfunction imported(arg: string) {}\nfunction unrelated() {}\n',
  );
  explore.mockResolvedValue({
    topSymbols: [{ nodeId: 'seed', name: 'seed', filePath: 'sample.ts' }],
    topProcesses: [],
    warnings: [],
  });
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async (_tool, raw) => {
      const { uid } = raw as { uid: string };
      if (uid === 'seed')
        return {
          status: 'found',
          symbol: {
            uid,
            name: uid,
            kind: 'Function',
            filePath: 'sample.ts',
            startLine: 0,
            endLine: 0,
          },
          outgoing: {
            CALLS: [
              { uid: 'called', name: 'called', filePath: 'sample.ts' },
              { uid: 'bad', filePath: '../unsafe' },
            ],
            EXTENDS: [{ uid: 'parent', name: 'Parent', filePath: 'sample.ts' }],
            IMPORTS: [{ uid: 'imported', name: 'imported', filePath: 'sample.ts' }],
            OTHER: [{ uid: 'unrelated', filePath: 'sample.ts' }],
          },
        };
      return {
        status: 'found',
        symbol: {
          uid,
          name: uid,
          kind: 'Function',
          filePath: 'sample.ts',
          startLine: uid === 'parent' ? 2 : uid === 'imported' ? 3 : 1,
          endLine: uid === 'parent' ? 2 : uid === 'imported' ? 3 : 1,
        },
      };
    },
  };
  const result = await gnContext('fixture', { action: 'context', query: 'seed' }, runtime);
  expect(result.excerpts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        relatedUid: 'called',
        calledByUid: 'seed',
        path: 'sample.ts',
        source: 'working-tree',
        content: expect.stringContaining('function called()'),
      }),
      expect.objectContaining({
        relatedUid: 'parent',
        content: expect.stringContaining('class Parent'),
      }),
      expect.objectContaining({
        relatedUid: 'imported',
        content: expect.stringContaining('imported(arg: string)'),
      }),
    ]),
  );
  expect(result.excerpts).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ relatedUid: 'unrelated' })]),
  );
});

it('bounds direct-call detail attempts even when graph lookups fail', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-auto-attempts-'));
  roots.push(root);
  await fs.writeFile(path.join(root, 'sample.ts'), 'function seed() {}\n');
  explore.mockResolvedValue({
    topSymbols: [{ nodeId: 'seed', name: 'seed', filePath: 'sample.ts' }],
    topProcesses: [],
    warnings: [],
  });
  const attempted: string[] = [];
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async (_tool, raw) => {
      const { uid } = raw as { uid: string };
      if (uid === 'seed')
        return {
          status: 'found',
          symbol: {
            uid,
            name: uid,
            kind: 'Function',
            filePath: 'sample.ts',
            startLine: 0,
            endLine: 0,
          },
          outgoing: {
            CALLS: Array.from({ length: 10 }, (_, i) => ({
              uid: `call${i}`,
              filePath: 'sample.ts',
            })),
          },
        };
      attempted.push(uid);
      throw new Error('unavailable');
    },
  };
  await gnContext('fixture', { action: 'context', query: 'seed' }, runtime);
  expect(attempted).toEqual(['call0', 'call1', 'call2']);
});
