import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../../src/mcp/server.js';

const { explore } = vi.hoisted(() => ({ explore: vi.fn() }));
vi.mock('../../../src/mcp/super/explore.js', () => ({ gnExplore: explore }));

it('repeats a compact context response with the original valid cursor through MCP', async () => {
  const flag = process.env.ONTOINDEX_TASK_DEDUP;
  process.env.ONTOINDEX_TASK_DEDUP = '1';
  for (const name of [
    'ONTOINDEX_GRAPH_RERANK',
    'ONTOINDEX_BLOCK_RANKING',
    'ONTOINDEX_ADAPTIVE_BUDGET',
  ])
    vi.stubEnv(name, '1');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dedup-context-mcp-')));
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  let server: ReturnType<typeof createMCPServer> | undefined;
  try {
    execFileSync('git', ['init', '-q', root]);
    const symbols = Array.from({ length: 20 }, (_, i) => ({
      nodeId: `widget${i}`,
      name: `widget${i}`,
      filePath: `widget${i}.ts`,
    }));
    await Promise.all(
      symbols.map((s, i) =>
        fs.writeFile(
          path.join(root, s.filePath),
          `export function widget${i}() {\n  return ${i};\n}\n`,
        ),
      ),
    );
    explore.mockResolvedValue({
      topSymbols: symbols,
      topProcesses: [],
      warnings: ['partial coverage'],
    });
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      withPreparedRepoRead: async (
        _repo: unknown,
        _options: unknown,
        operation: () => Promise<any>,
      ) => {
        const row = await operation();
        return {
          ...row,
          graph: { ...row.graph, status: 'available', indexedCommit: 'head' },
          readContext: { mode: 'workspace', generation: 'build', inputDigest: 'digest' },
        };
      },
      callTool: async (_name: string, args: { uid?: string }) => {
        const symbol = symbols.find((s) => s.nodeId === args.uid)!;
        return {
          status: 'found',
          symbol: { ...symbol, uid: symbol.nodeId, kind: 'Function', startLine: 0, endLine: 2 },
          incoming: {},
          outgoing: {},
        };
      },
    };
    server = createMCPServer(backend as never, { transport: 'http' });
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    const call = async (extra: Record<string, unknown> = {}) => {
      const response = await handler({
        params: {
          name: 'gn_context',
          arguments: {
            repo: 'fixture',
            task_id: 'context',
            action: 'context',
            ...(!extra.cursor ? { query: 'inspect widget implementation' } : {}),
            budget_bytes: 5000,
            token_budget: 1250,
            ...extra,
          },
        },
      });
      expect(response.isError, response.content[0].text).toBeFalsy();
      return JSON.parse(response.content[0].text);
    };
    const first = await call();
    expect(first.query).toBeUndefined();
    expect(first.continuationCursor).toBeTruthy();
    const repeated = await call();
    expect(repeated).toMatchObject({
      repeatedEvidence: { noNewEvidence: true, force_read: true },
      continuationCursor: first.continuationCursor,
      warnings: first.warnings,
    });
    expect(Buffer.byteLength(JSON.stringify(repeated))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(first)),
    );
    const continued = await call({ cursor: first.continuationCursor });
    expect(continued.repeatedEvidence?.noNewEvidence).not.toBe(true);
    const forced = await call({ force_read: true });
    expect(forced.excerpts.length).toBeGreaterThan(0);
    await fs.writeFile(path.join(root, first.excerpts[0].path), 'changed source\n');
    expect((await call()).repeatedEvidence?.noNewEvidence).not.toBe(true);
  } finally {
    await server?.close();
    registrations.mockRestore();
    vi.unstubAllEnvs();
    if (flag === undefined) delete process.env.ONTOINDEX_TASK_DEDUP;
    else process.env.ONTOINDEX_TASK_DEDUP = flag;
    await fs.rm(root, { recursive: true, force: true });
  }
});
