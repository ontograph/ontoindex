import { expect, it } from 'vitest';
import { compactResults } from '../../src/mcp/shared/compact-results.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../src/mcp/server.js';

it.each(['find', 'read'])('round trips compact %s entries without losing metadata', (action) => {
  const field = action === 'find' ? 'matches' : 'results';
  const original = {
    action,
    warnings: ['warning'],
    continuationCursor: 'cursor',
    [field]: Array.from({ length: 10 }, (_, i) =>
      action === 'find'
        ? {
            path: 'long/path/to/shared/file.ts',
            read: { action: 'read', path: 'long/path/to/shared/file.ts', start_line: 1 },
            line: i,
          }
        : {
            path: 'long/path/to/shared/file.ts',
            provenance: { source: 'workspace', sha256: 'a'.repeat(64) },
            linesText: `${i}|${'x'.repeat(100)}\nshared|${'y'.repeat(100)}`,
          },
    ),
  };
  const compact = compactResults(original) as any;
  expect(compact.compactResults).toBeDefined();
  const { tables, lines, lineObjects } = compact.compactResults;
  const restored = compact[field].map((entry: any) => {
    const value = { ...entry.value };
    for (const [key, index] of Object.entries(entry.refs))
      value[key] = tables[key][index as number];
    if (entry.readRef !== undefined)
      value.read = { ...tables.readTemplate[entry.readRef], ...value.read };
    if (entry.lineRefs)
      value.linesText = entry.lineRefs.map((index: number) => lines[index]).join('\n');
    if (entry.objectRefs) value.lines = entry.objectRefs.map((index: number) => lineObjects[index]);
    return value;
  });
  expect(restored).toEqual(original[field]);
  expect(compact.warnings).toEqual(original.warnings);
  expect(compact.continuationCursor).toBe(original.continuationCursor);
  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(original).length);
});

it('leaves short and unsupported pages unchanged', () => {
  const page = { action: 'find', matches: [{ path: 'a' }, { path: 'b' }] };
  expect(compactResults(page)).toBe(page);
  expect(compactResults({ action: 'context', results: [] })).toEqual({
    action: 'context',
    results: [],
  });
});

it('preserves per-target errors alongside overlapping lines', () => {
  const rows = Array.from({ length: 10 }, (_, i) => `${i}|${'long line '.repeat(15)}`).join('\n');
  const error = { targetIndex: 2, status: 'error', error: 'unreadable', warnings: ['denied'] };
  const original = {
    action: 'read',
    results: [
      { path: 'example.ts', linesText: rows },
      { path: 'example.ts', linesText: rows },
      error,
    ],
  };
  const result = compactResults(original) as any;
  expect(result.compactResults).toBeDefined();
  expect(result.results[2].value).toEqual(error);
  expect(
    result.results[0].lineRefs.map((n: number) => result.compactResults.lines[n]).join('\n'),
  ).toBe(rows);
});

it('reduces actual MCP find and overlapping target responses', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'compact-wire-'));
  const previous = process.env.ONTOINDEX_COMPACT_RESULTS;
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  try {
    await fs.writeFile(
      path.join(root, 'long-source-file.ts'),
      Array.from({ length: 60 }, (_, i) => `needle ${i} ${'abc'.repeat(40)}`).join('\n'),
    );
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'add', 'long-source-file.ts']);
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      callTool: async () => ({}),
    };
    const server = createMCPServer(backend as never);
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    for (const args of [
      { action: 'find', pattern: 'needle', scope: 'long-source-file.ts', budget_bytes: 30000 },
      {
        action: 'read',
        targets: [
          { path: 'long-source-file.ts', start_line: 1, end_line: 20 },
          { path: 'long-source-file.ts', start_line: 10, end_line: 30 },
        ],
        budget_bytes: 30000,
      },
    ]) {
      delete process.env.ONTOINDEX_COMPACT_RESULTS;
      const request = { params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } } };
      const normal = await handler(request);
      process.env.ONTOINDEX_COMPACT_RESULTS = '1';
      const compact = await handler(request);
      expect(compact.isError, compact.content[0].text).toBeFalsy();
      expect(
        JSON.parse(compact.content[0].text).compactResults,
        compact.content[0].text,
      ).toBeDefined();
      expect(compact.content[0].text.length).toBeLessThan(normal.content[0].text.length);
    }
    for (const args of [
      {
        action: 'read',
        force_read: true,
        targets: [
          { path: 'long-source-file.ts', start_line: 1, end_line: 20 },
          { path: 'long-source-file.ts', start_line: 10, end_line: 30 },
        ],
      },
      {
        action: 'read',
        targets: [{ path: 'long-source-file.ts' }, { path: 'long-source-file.ts' }],
      },
      {
        action: 'read',
        format: 'full',
        targets: [{ path: 'long-source-file.ts' }, { path: 'long-source-file.ts' }],
      },
    ]) {
      const response = await handler({
        params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
      });
      expect(response.isError, response.content[0].text).toBeFalsy();
      expect(JSON.parse(response.content[0].text).compactResults).toBeUndefined();
    }
    await server.close();
  } finally {
    registrations.mockRestore();
    if (previous === undefined) delete process.env.ONTOINDEX_COMPACT_RESULTS;
    else process.env.ONTOINDEX_COMPACT_RESULTS = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});
