import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../../src/mcp/server.js';

it('accepts exact duplicate selectors through MCP', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'selector-mcp-')));
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  let server: ReturnType<typeof createMCPServer> | undefined;
  try {
    execFileSync('git', ['init', '-q', root]);
    await fs.writeFile(path.join(root, 'a.ts'), 'export function needle() { return 1; }\n');
    execFileSync('git', ['-C', root, 'add', 'a.ts']);
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      callTool: async () => ({
        status: 'found',
        symbol: { name: 'needle', filePath: 'a.ts', startLine: 0, endLine: 0 },
        incoming: {},
        outgoing: {},
      }),
    };
    server = createMCPServer(backend as never, { transport: 'http' });
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    const call = (args: object) =>
      handler({ params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } } });
    for (const [a, b] of [
      [
        { action: 'find', query: 'needle', patterns: ['needle', 'return'] },
        { action: 'find', patterns: ['needle', 'return'] },
      ],
      [
        { action: 'read', symbol: 'needle', targets: [{ path: 'a.ts', symbol: 'needle' }] },
        { action: 'read', targets: [{ path: 'a.ts', symbol: 'needle' }] },
      ],
    ]) {
      const actual = await call(a);
      const expected = await call(b);
      expect(actual.isError, actual.content[0].text).toBeFalsy();
      expect(expected.isError, expected.content[0].text).toBeFalsy();
      const clean = (x: any) =>
        JSON.parse(
          JSON.stringify(JSON.parse(x.content[0].text), (key, value) =>
            ['snapshotId', 'captureSession'].includes(key) ? undefined : value,
          ),
        );
      expect(clean(actual)).toEqual(clean(expected));
    }
  } finally {
    await server?.close();
    registrations.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
