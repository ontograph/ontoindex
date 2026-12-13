import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  gnContext,
  validateContextParams,
  type ContextRuntime,
} from '../../../src/mcp/super/context.js';
import { normalizeContextAuto } from '../../../src/mcp/super/context-auto.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it('normalizes search scopes without discarding conflicting selectors', () => {
  expect(
    normalizeContextAuto({ action: 'auto', pattern: 'needle', path: 'src', symbol: 'Widget' }),
  ).toMatchObject({ action: 'find', pattern: 'needle', scope: 'src', within_symbol: 'Widget' });
  expect(() =>
    validateContextParams({ action: 'find', pattern: 'x', path: 'a', scope: 'b' }),
  ).toThrow('disagree');
  expect(() =>
    validateContextParams({ action: 'auto', pattern: 'x', path: 'a', query: 'other' }),
  ).toThrow();
  expect(() =>
    validateContextParams({
      action: 'read',
      targets: [{ path: 'a', start_line: 1, end_line: 2, symbol: 'x' }],
    }),
  ).toThrow('either');
  expect(() =>
    validateContextParams({ action: 'read', targets: [{ path: 'a', start_line: 1 }] }),
  ).toThrow('line range');
});

it('pages mixed file, slice and symbol reads without losing lines', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-mixed-')));
  roots.push(root);
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1} ${'x'.repeat(40)}`);
  await fs.writeFile(path.join(root, 'sample.ts'), lines.join('\n') + '\n');
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: vi.fn(async () => ({
      status: 'found',
      symbol: {
        name: 'selected',
        uid: 'selected',
        filePath: 'sample.ts',
        startLine: 9,
        endLine: 10,
        kind: 'Function',
      },
    })),
  };
  let page = await gnContext(
    'fixture',
    {
      action: 'auto',
      targets: [
        { path: 'sample.ts' },
        { path: 'sample.ts', start_line: 3, end_line: 5 },
        { path: 'sample.ts', symbol: 'selected' },
      ],
      budget_bytes: 1400,
    },
    runtime,
  );
  const collected = new Map<number, number[]>();
  for (;;) {
    for (const result of page.results as Array<{
      targetIndex: number;
      lines?: Array<{ line: number }>;
    }>) {
      const current = collected.get(result.targetIndex) ?? [];
      current.push(...(result.lines ?? []).map((line) => line.line));
      collected.set(result.targetIndex, current);
    }
    if (!page.continuationCursor) break;
    page = await gnContext(
      'fixture',
      { action: 'read', cursor: page.continuationCursor as string, budget_bytes: 1400 },
      runtime,
    );
  }
  expect(collected.get(0)).toEqual(lines.map((_, i) => i + 1));
  expect(collected.get(1)).toEqual([3, 4, 5]);
  expect(collected.get(2)).toEqual([10, 11]);
});
