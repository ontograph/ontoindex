import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gnContext, type ContextRuntime } from '../../../src/mcp/super/context.js';

const roots: string[] = [];
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-output-'));
  roots.push(root);
  const runtime: ContextRuntime = {
    resolveRepo: async () => ({ id: 'test', repoPath: root }),
    callTool: async () => ({}),
  };
  return { root, runtime };
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('context output', () => {
  it('pages diagnostics within the budget and keeps caller-provided outcome metadata', async () => {
    const { root, runtime } = await fixture();
    await fs.writeFile(
      path.join(root, 'test.log'),
      [
        'warning: deprecated',
        'SKIPPED case',
        ...Array.from({ length: 60 }, (_, i) => `FAIL test ${i}`),
        'Tests: 60 failed',
        'Tests: 2 passed',
      ].join('\n'),
    );
    let page = await gnContext(
      'test',
      { action: 'output', path: 'test.log', exit_code: 7, signal: 'SIGTERM', budget_bytes: 1024 },
      runtime,
    );
    const entries: Array<{ kind: string; text: string }> = [];
    for (;;) {
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024);
      expect(page).toMatchObject({ status: 'unknown', exitCode: 7, signal: 'SIGTERM' });
      entries.push(...(page.diagnostics as typeof entries));
      if (!page.continuationCursor) break;
      page = await gnContext(
        'test',
        { action: 'output', cursor: page.continuationCursor as string, budget_bytes: 1024 },
        runtime,
      );
    }
    expect(entries).toHaveLength(64);
    expect(entries.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(['warning', 'skipped', 'error', 'summary']),
    );
  });

  it('reports unknown status, rejects changed files, traversal, links and binary data', async () => {
    const { root, runtime } = await fixture();
    await fs.writeFile(path.join(root, 'test.log'), 'warning: example\n'.repeat(500));
    const first = await gnContext(
      'test',
      { action: 'output', path: 'test.log', budget_bytes: 1024 },
      runtime,
    );
    expect(first).toMatchObject({
      exitCode: null,
      signal: null,
      status: 'unknown',
      complete: false,
    });
    await fs.appendFile(path.join(root, 'test.log'), 'error: changed\n');
    await expect(
      gnContext('test', { action: 'output', cursor: first.continuationCursor as string }, runtime),
    ).rejects.toThrow('changed');
    await expect(
      gnContext('test', { action: 'output', path: '../test.log' }, runtime),
    ).rejects.toThrow('traversal');
    await fs.symlink(os.tmpdir(), path.join(root, 'outside'));
    await expect(
      gnContext('test', { action: 'output', path: 'outside/test.log' }, runtime),
    ).rejects.toThrow('symbolic link');
    await fs.writeFile(path.join(root, 'binary.log'), Buffer.from([0, 1, 2]));
    await expect(
      gnContext('test', { action: 'output', path: 'binary.log' }, runtime),
    ).rejects.toThrow('binary');
  });

  it('finds diagnostics beyond the preview and reports omitted text', async () => {
    const { root, runtime } = await fixture();
    await fs.writeFile(
      path.join(root, 'test.log'),
      `${'x'.repeat(300)} ERROR late failure\n${'x'.repeat(300)} SKIPPED late test\n`,
    );
    let page = await gnContext(
      'test',
      { action: 'output', path: 'test.log', budget_bytes: 1024 },
      runtime,
    );
    const entries: Array<{ kind: string; text: string; truncated?: boolean }> = [];
    const warnings: string[] = [];
    for (;;) {
      entries.push(...(page.diagnostics as typeof entries));
      warnings.push(...(page.warnings as string[]));
      if (!page.continuationCursor) break;
      page = await gnContext(
        'test',
        { action: 'output', cursor: page.continuationCursor as string, budget_bytes: 1024 },
        runtime,
      );
    }
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'error',
          text: expect.stringContaining('ERROR'),
          truncated: true,
        }),
        expect.objectContaining({
          kind: 'skipped',
          text: expect.stringContaining('SKIPPED'),
          truncated: true,
        }),
      ]),
    );
    expect(warnings.join(' ')).toContain('truncated');
  });

  it('keeps bounded responses for a long log path and long diagnostics', async () => {
    const { root, runtime } = await fixture();
    const name = `${'a'.repeat(160)}.log`;
    await fs.writeFile(path.join(root, name), `${'x'.repeat(300)} ERROR ${'details'.repeat(50)}\n`);
    const result = await gnContext(
      'test',
      { action: 'output', path: name, budget_bytes: 1024 },
      runtime,
    );
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024);
    expect(result.diagnostics).toEqual([expect.objectContaining({ kind: 'error' })]);
  });

  it('dispatches the log through MCP within its wire budget', async () => {
    const { root } = await fixture();
    await fs.writeFile(path.join(root, 'test.log'), 'warning: test\n'.repeat(50));
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
    const { createMCPServer } = await import('../../../src/mcp/server.js');
    createMCPServer({
      resolveRepo: async () => ({ id: 'test', name: 'test', repoPath: root }),
      callTool: async () => ({}),
      ensureRepoInitialized: async () => {},
    } as never);
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )?.[1] as unknown as (
      request: unknown,
    ) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
    const result = await handler({
      params: {
        name: 'gn_context',
        arguments: { repo: 'test', action: 'output', path: 'test.log', budget_bytes: 1024 },
      },
    });
    expect(result.isError, JSON.stringify(result)).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      action: 'output',
      exitCode: null,
      budget: {
        requestedBytes: 1024,
        effectiveBytes: 1024,
        returnedBytes: Buffer.byteLength(JSON.stringify(result)),
      },
    });
  });
});
