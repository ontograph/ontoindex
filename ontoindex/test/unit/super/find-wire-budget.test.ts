import { expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../../src/mcp/server.js';
import { serializedMcpToolResultBytes } from '../../../src/mcp/shared/response-pages.js';

it('repacks find pages to the actual wire budget and continues the original snapshot', async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'find-wire-')));
  const spy = vi.spyOn(Server.prototype, 'setRequestHandler');
  try {
    execFileSync('git', ['init', '-q', dir]);
    await fs.writeFile(
      path.join(dir, 'a.ts'),
      Array.from({ length: 40 }, (_, i) => `needle ${i} ${'x'.repeat(30)}`).join('\n'),
    );
    createMCPServer({
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
      ensureRepoInitialized: async () => {},
      callTool: async () => ({}),
    } as never);
    const handler = spy.mock.calls.find(([schema]) => schema === CallToolRequestSchema)?.[1] as any;
    const call = async (args: Record<string, unknown>) => {
      const response = await handler({
        params: {
          name: 'gn_context',
          arguments: { repo: 'fixture', task_id: 'task', budget_bytes: 1024, ...args },
        },
      });
      expect(response.isError, response.content[0].text).toBeFalsy();
      const text = response.content[0].text;
      const page = JSON.parse(text);
      expect(page.budget.returnedBytes).toBe(serializedMcpToolResultBytes(text));
      expect(page.budget.returnedBytes).toBeLessThanOrEqual(1024);
      return page;
    };
    const first = await call({ action: 'find', pattern: 'needle', context_lines: 0 });
    expect(first.continuationCursor).toBeTruthy();
    await fs.writeFile(path.join(dir, 'a.ts'), 'changed\n');
    const next = await call({ action: 'find', cursor: first.continuationCursor });
    expect(next.matches.length).toBeGreaterThan(0);
    expect(next.matches[0].text).toContain('needle');
  } finally {
    spy.mockRestore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
