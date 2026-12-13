import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  gnContext,
  validateContextParams,
  type ContextRuntime,
} from '../../../src/mcp/super/context.js';
import { declarationHeader } from '../../../src/mcp/super/declaration-header.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it('continues a bounded slice with reversible UTF-8 parts and original line numbers', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-slice-'));
  roots.push(root);
  const long = 'ёлка'.repeat(120);
  await fs.writeFile(path.join(root, 'sample.ts'), `before\n${long}\nafter\n`);
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async () => ({}),
  };
  let page = await gnContext(
    'fixture',
    {
      action: 'read',
      path: 'sample.ts',
      format: 'slice',
      start_line: 2,
      end_line: 2,
      budget_bytes: 1024,
    },
    runtime,
  );
  const lines: Array<{ line: number; text: string }> = [];
  do {
    expect(page.format).toBe('slice');
    expect(page.provenance).toMatchObject({ source: 'working-tree' });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024);
    lines.push(...(page.lines as typeof lines));
    if (!page.continuationCursor) break;
    page = await gnContext(
      'fixture',
      { action: 'read', cursor: page.continuationCursor as string, budget_bytes: 1024 },
      runtime,
    );
  } while (true);
  expect(lines.every((line) => line.line === 2)).toBe(true);
  expect(lines.map((line) => line.text).join('')).toBe(long);
});

it('rejects invalid slice selectors', () => {
  expect(() =>
    validateContextParams({
      action: 'read',
      path: 'a',
      format: 'slice',
      start_line: 2,
      end_line: 1,
    }),
  ).toThrow();
  expect(() =>
    validateContextParams({ action: 'read', path: 'a', format: 'full', start_line: 1 }),
  ).toThrow();
  for (const selector of [{ end_line: 2 }, { start_line: 0 }, { start_line: 2, end_line: 0 }]) {
    expect(() => validateContextParams({ action: 'read', path: 'a', ...selector })).toThrow();
    expect(() =>
      validateContextParams({ action: 'read', targets: [{ path: 'a', ...selector }] }),
    ).toThrow();
  }
});

it.each([
  { action: 'read' as const },
  { action: 'auto' as const },
  { action: 'read' as const, format: 'slice' as const },
  { action: 'auto' as const, format: 'slice' as const, force_read: true },
])('continues an open slice through immutable snapshot EOF: %o', async (selector) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-open-slice-'));
  roots.push(root);
  const source = Array.from({ length: 60 }, (_, i) => `${i + 1} ${'ёлка'.repeat(12)}`);
  const file = path.join(root, 'sample.ts');
  await fs.writeFile(file, source.join('\n'));
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async () => ({}),
  };
  let page = await gnContext(
    'fixture',
    { ...selector, path: 'sample.ts', start_line: 3, budget_bytes: 1024 },
    runtime,
  );
  const lines: Array<{ line: number; text: string }> = [];
  await fs.writeFile(file, 'changed\n');
  for (;;) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024);
    lines.push(...(page.lines as typeof lines));
    if (!page.continuationCursor) break;
    page = await gnContext(
      'fixture',
      { action: 'read', cursor: page.continuationCursor as string, budget_bytes: 1024 },
      runtime,
    );
  }
  expect(lines.map((line) => line.line)).toEqual(source.slice(2).map((_, i) => i + 3));
  expect(lines.map((line) => line.text)).toEqual(source.slice(2));
});

it('finds a literal across UTF-8 source parts and reports the first-match limitation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-focus-'));
  roots.push(root);
  await fs.writeFile(path.join(root, 'sample.ts'), `before\n${'x'.repeat(127)}ёлка\nafter\nёлка\n`);
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async () => ({}),
  };
  let page = await gnContext(
    'fixture',
    {
      action: 'read',
      path: 'sample.ts',
      format: 'focus',
      literal: 'xёлка',
      context_lines: 1,
      budget_bytes: 1024,
    },
    runtime,
  );
  const lines: Array<{ line: number; text: string }> = [];
  expect(page.warnings).toContainEqual(expect.stringContaining('Only the first'));
  do {
    lines.push(...(page.lines as typeof lines));
    if (!page.continuationCursor) break;
    page = await gnContext(
      'fixture',
      { action: 'read', cursor: page.continuationCursor as string, budget_bytes: 1024 },
      runtime,
    );
  } while (true);
  expect(lines.map((line) => line.text).join('')).toBe(`before${'x'.repeat(127)}ёлкаafter`);
  expect(lines.at(-1)?.line).toBe(3);
});

it('routes diff to the existing snapshot changes API', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-diff-'));
  roots.push(root);
  await fs.writeFile(path.join(root, 'sample.ts'), 'old\n');
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async () => ({}),
  };
  const source = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', format: 'full' },
    runtime,
  );
  await fs.writeFile(path.join(root, 'sample.ts'), 'new\n');
  const diff = await gnContext(
    'fixture',
    { action: 'read', format: 'diff', snapshot_id: source.snapshotId as string },
    runtime,
  );
  expect(diff.action).toBe('changes');
  expect(JSON.stringify(diff)).toContain('new');
});

it('extracts bounded multiline headers and refuses uncertain object types', () => {
  expect(
    declarationHeader(
      [
        { line: 1, text: 'function run(' },
        { line: 2, text: '  input: string,' },
        { line: 3, text: '): number { return 1; }' },
      ],
      false,
    ),
  ).toEqual([
    { line: 1, text: 'function run(' },
    { line: 2, text: '  input: string,' },
    { line: 3, text: '): number ' },
  ]);
  expect(
    declarationHeader(
      [{ line: 1, text: 'function run(): { value: number } { return x; }' }],
      false,
    ),
  ).toBeUndefined();
  expect(declarationHeader([{ line: 1, text: 'function run(' }], true)).toBeUndefined();
  expect(
    declarationHeader(
      [
        { line: 1, text: 'def greet(name: str) -> str:' },
        { line: 2, text: '    return "hi"' },
      ],
      false,
    ),
  ).toEqual([{ line: 1, text: 'def greet(name: str) -> str:' }]);
  expect(
    declarationHeader([{ line: 1, text: "greet(name: string) { return 'hi'; }" }], false),
  ).toEqual([{ line: 1, text: 'greet(name: string) ' }]);
  expect(
    declarationHeader(
      [
        { line: 1, text: 'def greet(): return 1' },
        { line: 2, text: 'if x:' },
      ],
      false,
    ),
  ).toBeUndefined();
});

it('packs multiple exact symbols and replays batch continuations', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-batch-'));
  roots.push(root);
  const bigLine = 'ёж'.repeat(800);
  await fs.writeFile(
    path.join(root, 'sample.ts'),
    `function one() { return 1; }\nfunction two() { return 2; }\nfunction big() {\n${bigLine}\n}\n`,
  );
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async (_tool, raw) => {
      const { uid } = raw as { uid: string };
      const lines = uid === 'one' ? [0, 0] : uid === 'two' ? [1, 1] : [2, 4];
      return {
        status: 'found',
        symbol: {
          uid,
          name: uid,
          kind: 'Function',
          filePath: 'sample.ts',
          startLine: lines[0],
          endLine: lines[1],
        },
      };
    },
  };
  const targets = ['one', 'two', 'big'].map((symbol_uid) => ({ path: 'sample.ts', symbol_uid }));
  const first = await gnContext(
    'fixture',
    { action: 'read', format: 'symbol', targets, budget_bytes: 2500 },
    runtime,
  );
  expect((first.results as unknown[]).length).toBeGreaterThanOrEqual(2);
  expect(first.continuationCursor).toBeTruthy();
  const params = {
    action: 'read' as const,
    cursor: first.continuationCursor as string,
    budget_bytes: 2500,
  };
  const second = await gnContext('fixture', params, runtime);
  const replay = await gnContext('fixture', params, runtime);
  expect(replay).toEqual(second);
  expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThanOrEqual(2500);
  let page = await gnContext(
    'fixture',
    { action: 'read', format: 'symbol', targets, budget_bytes: 1024 },
    runtime,
  );
  const indexes = new Set<number>();
  const sourceByTarget = new Map<number, Map<number, string>>();
  for (let count = 0; count < 100; count++) {
    expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(1024);
    expect((page.budget as { returnedBytes: number }).returnedBytes).toBe(
      Buffer.byteLength(JSON.stringify(page), 'utf8'),
    );
    for (const item of page.results as Array<{
      targetIndex: number;
      lines: Array<{ line: number; text: string }>;
    }>) {
      indexes.add(item.targetIndex);
      const byLine = sourceByTarget.get(item.targetIndex) ?? new Map<number, string>();
      for (const line of item.lines)
        byLine.set(line.line, (byLine.get(line.line) ?? '') + line.text);
      sourceByTarget.set(item.targetIndex, byLine);
    }
    if (!page.continuationCursor) break;
    page = await gnContext(
      'fixture',
      { action: 'read', cursor: page.continuationCursor as string, budget_bytes: 1024 },
      runtime,
    );
  }
  expect([...indexes]).toEqual([0, 1, 2]);
  expect(page.continuationCursor).toBeUndefined();
  expect([...sourceByTarget.get(0)!.values()]).toEqual(['function one() { return 1; }']);
  expect([...sourceByTarget.get(1)!.values()]).toEqual(['function two() { return 2; }']);
  expect([...sourceByTarget.get(2)!.values()]).toEqual(['function big() {', bigLine, '}']);
});

it('reads the exact seed and directly related symbol, and reports unsafe graph paths', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-related-'));
  roots.push(root);
  await fs.writeFile(path.join(root, 'sample.ts'), 'function seed() {}\nfunction caller() {}\n');
  const calls: string[] = [];
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async (_tool, raw) => {
      const { uid } = raw as { uid: string };
      calls.push(uid);
      return {
        status: 'found',
        symbol: {
          uid,
          name: uid,
          kind: 'Function',
          filePath: 'sample.ts',
          startLine: uid === 'seed' ? 0 : 1,
          endLine: uid === 'seed' ? 0 : 1,
        },
        ...(uid === 'seed'
          ? {
              incoming: {
                calls: [
                  { uid: 'caller', filePath: 'sample.ts' },
                  { uid: 'unsafe', filePath: '../outside' },
                ],
              },
            }
          : {}),
      };
    },
  };
  const result = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', format: 'related', symbol_uid: 'seed' },
    runtime,
  );
  expect(result.format).toBe('related');
  expect(calls).toEqual(['seed', 'caller']);
  expect(result.warnings).toContainEqual(expect.stringContaining('1 related symbols were omitted'));
  expect(result.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        relation: { direction: 'incoming', type: 'calls' },
        symbol: expect.objectContaining({ uid: 'caller' }),
      }),
    ]),
  );
  let page = await gnContext(
    'fixture',
    {
      action: 'read',
      path: 'sample.ts',
      format: 'related',
      symbol_uid: 'seed',
      budget_bytes: 1024,
    },
    runtime,
  );
  const found: string[] = [];
  for (let count = 0; count < 10; count++) {
    expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(1024);
    expect(page.warnings).toContainEqual(expect.stringContaining('1 related symbols were omitted'));
    found.push(
      ...(page.results as Array<{ symbol: { uid: string } }>).map((entry) => entry.symbol.uid),
    );
    if (!page.continuationCursor) break;
    page = await gnContext(
      'fixture',
      { action: 'read', cursor: page.continuationCursor as string, budget_bytes: 1024 },
      runtime,
    );
  }
  expect(found).toEqual(['seed', 'caller']);
  expect(page.continuationCursor).toBeUndefined();
});

it('fits relation metadata with a large source and preserves every source part', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-relation-budget-'));
  roots.push(root);
  const body = Array.from({ length: 200 }, (_, index) => `  line${index} ${'я'.repeat(60)}`);
  await fs.writeFile(
    path.join(root, 'sample.ts'),
    ['function seed() {}', 'function large() {', ...body, '}', ''].join('\n'),
  );
  const relationType = 'long_relation_'.repeat(8);
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async (_tool, raw) => {
      const { uid } = raw as { uid: string };
      return {
        status: 'found',
        symbol: {
          uid,
          name: uid,
          kind: 'Function',
          filePath: 'sample.ts',
          startLine: uid === 'seed' ? 0 : 1,
          endLine: uid === 'seed' ? 0 : 202,
        },
        ...(uid === 'seed'
          ? { outgoing: { [relationType]: [{ uid: 'large', filePath: 'sample.ts' }] } }
          : {}),
      };
    },
  };
  let page = await gnContext(
    'fixture',
    {
      action: 'read',
      path: 'sample.ts',
      format: 'related',
      symbol_uid: 'seed',
      budget_bytes: 16000,
    },
    runtime,
  );
  const lines = new Map<number, string>();
  let seenRelation = false;
  for (let count = 0; count < 100; count++) {
    const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
    expect(bytes).toBeLessThanOrEqual(16000);
    expect((page.budget as { returnedBytes: number }).returnedBytes).toBe(bytes);
    for (const entry of page.results as Array<{
      targetIndex: number;
      relation?: { type: string };
      lines: Array<{ line: number; text: string }>;
    }>) {
      if (entry.targetIndex !== 1) continue;
      expect(entry.relation?.type).toBe(relationType);
      seenRelation = true;
      for (const line of entry.lines)
        lines.set(line.line, (lines.get(line.line) ?? '') + line.text);
    }
    if (!page.continuationCursor) break;
    page = await gnContext(
      'fixture',
      { action: 'read', cursor: page.continuationCursor as string, budget_bytes: 16000 },
      runtime,
    );
  }
  expect(page.continuationCursor).toBeUndefined();
  expect(seenRelation).toBe(true);
  expect([...lines.values()]).toEqual(['function large() {', ...body, '}']);
});

it('extracts a short signature before truncated body lines', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-signature-'));
  roots.push(root);
  const header = 'export function validateContextParams(params: ContextParams): void {';
  await fs.writeFile(path.join(root, 'sample.ts'), `${header}\n${'x'.repeat(1000)}\n}\n`);
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async () => ({
      symbols: [
        { uid: 'f', name: 'validateContextParams', type: 'Function', startLine: 0, endLine: 2 },
      ],
    }),
  };
  const result = await gnContext(
    'fixture',
    { action: 'read', path: 'sample.ts', format: 'signatures' },
    runtime,
  );
  expect(result.symbols).toEqual([
    expect.objectContaining({
      signatureStatus: 'extracted',
      lines: [{ line: 1, text: header.slice(0, -1) }],
    }),
  ]);
});
