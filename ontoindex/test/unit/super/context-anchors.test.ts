import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  gnContext,
  validateContextParams,
  type ContextRuntime,
} from '../../../src/mcp/super/context.js';

const digest = (line: string) => createHash('sha256').update(line).digest('hex');

it('anchors whole UTF-8 lines across pages and rejects a different workspace version', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-anchor-'));
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async () => ({}),
  };
  const args = { action: 'read', path: 'a.ts', anchored: true } as const;
  const lines = ['ю'.repeat(700), '', 'é\r', 'last'];
  const source = lines.join('\n');
  try {
    await fs.writeFile(path.join(root, 'a.ts'), source);
    let result = await gnContext('fixture', { ...args, budget_bytes: 1300 }, runtime);
    expect(result.provenance).toMatchObject({ sha256: digest(source) });
    expect(result.continuationCursor).toBeTruthy();
    await gnContext(
      'fixture',
      { ...args, start_line: 2, end_line: 3, expected_sha256: digest(source) },
      runtime,
    );
    await fs.appendFile(path.join(root, 'a.ts'), 'x');
    const hashes: string[] = [];
    for (;;) {
      expect(result.anchored).toBe(true);
      for (const row of result.lines as { hash?: string }[]) if (row.hash) hashes.push(row.hash);
      if (!result.continuationCursor) break;
      result = await gnContext(
        'fixture',
        { action: 'read', budget_bytes: 1300, cursor: result.continuationCursor as string },
        runtime,
      );
    }
    expect(hashes).toEqual(lines.map((line) => digest(line).slice(0, 16)));
    for (const selector of [
      {},
      { literal: 'last' },
      { symbol: 'foo' },
      { start_line: 1, end_line: 2 },
    ])
      await expect(
        gnContext('fixture', { ...args, ...selector, expected_sha256: digest(source) }, runtime),
      ).rejects.toThrow('SOURCE_CHANGED');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('routes explicit symbol direction to impact and leaves prose as a discovery request', async () => {
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: process.cwd() }),
    callTool: async (method, params) => ({ method, params }),
  };
  const result = await gnContext(
    'fixture',
    { action: 'auto', symbol_uid: 'fn-1', direction: 'upstream' },
    runtime,
  );
  expect(result.result).toMatchObject({
    method: 'impact',
    params: { target_uid: 'fn-1', direction: 'upstream' },
  });
  expect(() =>
    validateContextParams({ action: 'auto', query: 'why', direction: 'upstream' }),
  ).toThrow();
});

it('rejects ambiguous edit checks and invalid task budgets', () => {
  const args = { action: 'read', path: 'a.ts' } as const;
  expect(() => validateContextParams({ ...args, expected_sha256: digest('') })).toThrow();
  expect(() => validateContextParams({ ...args, anchored: true, format: 'outline' })).toThrow();
  expect(() =>
    validateContextParams({
      ...args,
      anchored: true,
      read_mode: 'committed',
      expected_sha256: digest(''),
    }),
  ).toThrow();
  for (const task_budget_tokens of [999, 1000.5, 10000001])
    expect(() => validateContextParams({ ...args, task_budget_tokens })).toThrow();
});
