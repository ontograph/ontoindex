import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const counts = vi.hoisted(() => new Map<string, number>());
vi.mock('../../../src/mcp/super/context-perf.js', async (original) => ({
  ...(await original<typeof import('../../../src/mcp/super/context-perf.js')>()),
  countContext: (name: string, value = 1) => counts.set(name, (counts.get(name) ?? 0) + value),
}));

let root = '';
afterEach(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
  counts.clear();
});

it('reuses independent snapshots within a page and seeks to sparse line checkpoints', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-sparse-'));
  const lines = Array.from({ length: 20000 }, (_, i) => `line ${i + 1} ☃`);
  const content = `\ufeff${lines.join('\r\n')}`;
  await fs.writeFile(path.join(root, 'sample.txt'), content);
  const { gnContext } = await import('../../../src/mcp/super/context.js');
  const runtime = {
    resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
    callTool: async () => ({}),
  };
  const read = (targets: Array<{ path: string; start_line: number; end_line: number }>) =>
    gnContext('fixture', { action: 'read', targets, budget_bytes: 16000 }, runtime);
  const targets = [
    { path: 'sample.txt', start_line: 19000, end_line: 19001 },
    { path: 'sample.txt', start_line: 19999, end_line: 20000 },
  ];
  const page = await read(targets);
  const results = page.results as Array<Record<string, any>>;
  expect(results).toHaveLength(2);
  expect(results[0].snapshotId).not.toBe(results[1].snapshotId);
  expect(JSON.stringify(results[0])).toContain('line 19000');
  expect(JSON.stringify(results[1])).toContain('line 20000');
  expect(counts.get('snapshots')).toBe(1);
  expect(counts.get('snapshotReuses')).toBe(1);
  expect(counts.get('readBytes')).toBe(Buffer.byteLength(content));
  expect(counts.get('rangeBytes')).toBeLessThan(Buffer.byteLength(content));

  await fs.writeFile(path.join(root, 'sample.txt'), 'new\nlast');
  const fresh = await read([{ path: 'sample.txt', start_line: 1, end_line: 2 }]);
  expect(JSON.stringify(fresh)).toContain('last');
  expect(counts.get('snapshots')).toBe(2);
});

it('preserves long UTF-8 lines, CRLF boundaries, final lines and binary detection', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-boundaries-'));
  const long = 'é'.repeat(40000);
  await fs.writeFile(path.join(root, 'text.txt'), `\ufefffirst\r\n${long}\r\nlast`);
  await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([0x61, 0, 0x0a, 0x62]));
  const { gnContext } = await import('../../../src/mcp/super/context.js');
  const runtime = {
    resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
    callTool: async () => ({}),
  };
  const text = await gnContext(
    'fixture',
    { action: 'read', format: 'slice', path: 'text.txt', start_line: 3, end_line: 3 },
    runtime,
  );
  expect(text.totalLines).toBe(3);
  expect(JSON.stringify(text)).toContain('last');
  const binary = await gnContext(
    'fixture',
    { action: 'read', format: 'slice', path: 'binary.bin', start_line: 1, end_line: 1 },
    runtime,
  );
  expect(binary.binary).toBe(true);
});
