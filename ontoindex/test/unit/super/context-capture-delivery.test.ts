import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../../src/mcp/server.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('uses only verified shell ranges in the matching MCP task and allows force and reset', async () => {
  vi.stubEnv('ONTOINDEX_SHARED_READS', '1');
  vi.resetModules();
  const { publishSourceRead } = await import('../../../scripts/context-check-inbox.mjs');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'shell-source-mcp-')));
  const text =
    [
      'first',
      ...Array.from({ length: 8 }, (_, i) => `line ${i + 2} ` + 'x'.repeat(80)),
      'last',
    ].join('\n') + '\n';
  let server: ReturnType<typeof createMCPServer> | undefined;
  let key = '';
  try {
    await fs.writeFile(path.join(root, 'sample.ts'), text);
    const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
    server = createMCPServer(
      {
        resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
        callTool: async () => ({}),
      } as never,
      { transport: 'http' },
    );
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    const call = async (args: Record<string, unknown>) => {
      const response = await handler({
        params: { name: 'gn_context', arguments: { repo: 'fixture', task_id: 'a', ...args } },
      });
      expect(response.isError, response.content[0].text).toBeFalsy();
      return JSON.parse(response.content[0].text);
    };
    const read = {
      action: 'read',
      path: 'sample.ts',
      format: 'slice',
      start_line: 2,
      end_line: 10,
    };
    const initial = await call({
      action: 'read',
      path: 'sample.ts',
      format: 'slice',
      start_line: 1,
      end_line: 1,
    });
    key = initial.captureSession;
    const bytes = text.split('\n').slice(1, 9).join('\n') + '\n';
    await publishSourceRead(key, {
      repo: root,
      path: 'sample.ts',
      startLine: 2,
      endLine: 9,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    const reused = await call(read);
    expect(reused.repeatedSource.ranges).toEqual([{ startLine: 2, endLine: 9 }]);
    expect(reused.linesText).toContain('10|last');
    expect((await call({ ...read, force_read: true })).linesText).toContain('2|line 2 ');
    expect((await call({ ...read, task_id: 'other' })).linesText).toContain('2|line 2 ');
    await fs.writeFile(path.join(root, 'sample.ts'), text.replace('line 5 ', 'changed '));
    const batch = await call({
      action: 'read',
      targets: [{ path: 'sample.ts', format: 'slice', start_line: 2, end_line: 10 }],
    });
    expect(batch.results[0].linesText).toContain('5|changed ');
    expect(batch.results[0].repeatedSource.ranges).toContainEqual({ startLine: 2, endLine: 4 });
    await call({ action: 'reset' });
    expect((await call(read)).linesText).toContain('2|line 2 ');
  } finally {
    await server?.close();
    if (key)
      await fs.rm(path.join('/tmp', `ontoindex-check-inbox-${process.getuid!()}`, key), {
        recursive: true,
        force: true,
      });
    await fs.rm(root, { recursive: true, force: true });
  }
});
