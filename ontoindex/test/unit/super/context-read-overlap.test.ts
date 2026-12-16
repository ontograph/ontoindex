import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { gnContext } from '../../../src/mcp/super/context.js';
import { createMCPServer } from '../../../src/mcp/server.js';
import { DeliveredSourceLines } from '../../../src/mcp/shared/context-wire.js';

it('keeps short repeated lines when omission metadata would increase the response', () => {
  const previous = process.env.ONTOINDEX_TASK_DEDUP;
  process.env.ONTOINDEX_TASK_DEDUP = '1';
  try {
    const tracker = new DeliveredSourceLines();
    const scope = JSON.stringify(['/fixture', 'task', 'workspace']);
    const short = { action: 'read', path: 'a.ts', lines: [{ line: 1, text: 'x' }] };
    tracker.delivered(scope, 'gn_context', short);
    expect(tracker.suppress(scope, 'gn_context', short)).toEqual(short);
    const long = { action: 'read', path: 'a.ts', lines: [{ line: 2, text: 'x'.repeat(300) }] };
    tracker.delivered(scope, 'gn_context', long);
    const compact = tracker.suppress(scope, 'gn_context', long) as Record<string, unknown>;
    expect(compact.repeatedSource).toBeDefined();
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(long).length);
  } finally {
    if (previous === undefined) delete process.env.ONTOINDEX_TASK_DEDUP;
    else process.env.ONTOINDEX_TASK_DEDUP = previous;
  }
});

it('caps an implicit open slice while preserving cursor recovery and explicit requests', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'open-slice-'));
  const previous = process.env.ONTOINDEX_TASK_DEDUP;
  process.env.ONTOINDEX_TASK_DEDUP = '1';
  try {
    const source = Array.from({ length: 300 }, (_, i) => `line ${i + 1} ${'x'.repeat(60)}`);
    await fs.writeFile(path.join(root, 'a.ts'), source.join('\n'));
    const runtime = {
      resolveRepo: async (id: string) => ({ id, repoPath: root }),
      callTool: async () => ({}),
    };
    const base = { action: 'read' as const, path: 'a.ts', start_line: 1, task_id: 'slice' };
    const first = await gnContext('fixture', base, runtime);
    const explicit = await gnContext('fixture', { ...base, budget_bytes: 16000 }, runtime);
    const forced = await gnContext('fixture', { ...base, force_read: true }, runtime);
    const bounded = await gnContext('fixture', { ...base, end_line: 300 }, runtime);
    const anchored = await gnContext('fixture', { ...base, anchored: true }, runtime);
    expect(Buffer.byteLength(JSON.stringify(first)), JSON.stringify(first.budget)).toBeLessThan(
      4001,
    );
    expect(Buffer.byteLength(JSON.stringify(explicit))).toBeGreaterThan(4000);
    expect(Buffer.byteLength(JSON.stringify(forced))).toBeGreaterThan(4000);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeGreaterThan(4000);
    expect(Buffer.byteLength(JSON.stringify(anchored))).toBeGreaterThan(4000);
    expect(first.continuationCursor).toBeTruthy();
    const lines = [...(first.lines as Array<{ line: number; text: string }>)];
    let cursor = first.continuationCursor as string | undefined;
    while (cursor) {
      const page = await gnContext(
        'fixture',
        { action: 'read', cursor, task_id: 'slice' },
        runtime,
      );
      lines.push(...(page.lines as Array<{ line: number; text: string }>));
      cursor = page.continuationCursor as string | undefined;
    }
    expect(lines.map((line) => line.text)).toEqual(source);
  } finally {
    if (previous === undefined) delete process.env.ONTOINDEX_TASK_DEDUP;
    else process.env.ONTOINDEX_TASK_DEDUP = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('applies the cap through MCP after selector normalization', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'open-slice-mcp-'));
  const previous = process.env.ONTOINDEX_TASK_DEDUP;
  process.env.ONTOINDEX_TASK_DEDUP = '1';
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  try {
    await fs.writeFile(
      path.join(root, 'a.ts'),
      Array.from({ length: 300 }, (_, i) => `${i} ${'x'.repeat(60)}`).join('\n'),
    );
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      callTool: async () => ({}),
    };
    const server = createMCPServer(backend as never);
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    const response = await handler({
      params: {
        name: 'gn_context',
        arguments: {
          repo: 'fixture',
          task_id: 'mcp-slice',
          action: 'read',
          path: 'a.ts',
          start_line: 1,
        },
      },
    });
    expect(response.isError, JSON.stringify(response)).toBeFalsy();
    const page = JSON.parse(response.content[0].text);
    expect(Buffer.byteLength(JSON.stringify(page)), JSON.stringify(page.budget)).toBeLessThan(4001);
    expect(page.continuationCursor).toBeTruthy();
    await server.close();
  } finally {
    registrations.mockRestore();
    if (previous === undefined) delete process.env.ONTOINDEX_TASK_DEDUP;
    else process.env.ONTOINDEX_TASK_DEDUP = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});
