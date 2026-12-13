import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const { explore, search } = vi.hoisted(() => ({ explore: vi.fn(), search: vi.fn() }));
vi.mock('../../../src/mcp/super/explore.js', () => ({ gnExplore: explore }));
vi.mock('../../../src/mcp/super/task-context-search.js', () => ({ searchTaskFiles: search }));

let root = '';
afterEach(async () => {
  vi.restoreAllMocks();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

it('reduces small automatic discovery targets at every task threshold and respects explicit recovery', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-budget-modes-'));
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  const { createMCPServer } = await import('../../../src/mcp/server.js');
  const { TaskMemory } = await import('../../../src/mcp/super/task-memory.js');
  const context = await import('../../../src/mcp/super/context.js');
  const mode = vi.spyOn(TaskMemory.prototype, 'budgetMode');
  const targets: number[] = [];
  const original = context.gnContext;
  vi.spyOn(context, 'gnContext').mockImplementation(async (id, params, runtime, options) => {
    targets.push(params.budget_bytes as number);
    return original(id, params, runtime, options);
  });
  explore.mockResolvedValue({ warnings: [], topSymbols: [], topProcesses: [] });
  search.mockResolvedValue({
    files: [{ path: 'example.ts', pathTerms: [], contentTerms: [] }],
    tests: [],
    terms: [],
    warnings: [],
  });
  createMCPServer({
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
    ensureRepoInitialized: async () => {},
    callTool: async () => ({}),
  } as never);
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )![1] as any;
  const call = async (args: object) => {
    const response = await handler({
      params: {
        name: 'gn_context',
        arguments: {
          repo: 'fixture',
          task_id: 'usage',
          action: 'context',
          ...args,
        },
      },
    });
    expect(response.isError, response.content[0].text).toBeFalsy();
    const result = JSON.parse(response.content[0].text);
    expect(result.files[0].path).toBe('example.ts');
    expect(result.warnings.length).toBeGreaterThan(0);
  };
  for (const query of ['renderWidget', 'implement event parsing']) {
    targets.length = 0;
    for (const level of ['normal', 'compact', 'tight', 'critical'] as const) {
      mode.mockReturnValue(level);
      await call({ query });
    }
    expect(targets).toHaveLength(4);
    for (let i = 1; i < targets.length; i++) expect(targets[i]).toBeLessThan(targets[i - 1]);
    expect(targets[3]).toBeGreaterThanOrEqual(1024);
    await call({ query, force_read: true });
    expect(targets.at(-1)).toBeGreaterThan(targets[0]);
  }
});

it('repacks a prepared context without searching again, and searches again on the next request', async () => {
  explore.mockClear();
  search.mockClear();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-context-budget-'));
  let generation = 'first';
  explore.mockImplementation(async () => ({
    warnings: ['retrieval warning'],
    topProcesses: [],
    topSymbols: Array.from({ length: 30 }, (_, i) => ({
      nodeId: `Function:${generation}-${i}`,
      name: `${generation}-${i}`,
      filePath: `file${i}.ts`,
    })),
  }));
  search.mockResolvedValue({ files: [], tests: [], terms: [], warnings: [] });
  const { gnContext } = await import('../../../src/mcp/super/context.js');
  const initialFit = await gnContext(
    'fixture',
    { action: 'context', query: 'example', budget_bytes: 6400, token_budget: 2000 },
    {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({}),
    },
  );
  explore.mockClear();
  search.mockClear();
  const spools = async () =>
    (await fs.readdir(os.tmpdir())).filter((name) =>
      name.startsWith(`ontoindex-context-pages-${process.pid}-`),
    );
  const before = new Set(await spools());
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  const { createMCPServer } = await import('../../../src/mcp/server.js');
  const prepared = vi.fn(async (_repo, _options, operation) => {
    const result = await operation();
    return {
      ...result,
      readContext: { generation, padding: 'x'.repeat(2500) },
      warnings: [...result.warnings, 'prepared warning'],
    };
  });
  createMCPServer({
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
    ensureRepoInitialized: async () => {},
    withPreparedRepoRead: prepared,
    callTool: async () => ({}),
  } as never);
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )![1] as any;
  const call = async () =>
    handler({
      params: {
        name: 'gn_context',
        arguments: {
          repo: 'fixture',
          action: 'context',
          query: 'example',
          budget_bytes: 8000,
          token_budget: 2000,
        },
      },
    });
  const firstResponse = await call();
  expect(firstResponse.isError, JSON.stringify(firstResponse)).toBeUndefined();
  const first = JSON.parse(firstResponse.content[0].text);
  expect(prepared).toHaveBeenCalledTimes(1);
  expect(explore).toHaveBeenCalledTimes(1);
  expect(search).toHaveBeenCalledTimes(1);
  expect(first.readContext.generation).toBe('first');
  expect(first.warnings).toEqual(expect.arrayContaining(['retrieval warning', 'prepared warning']));
  expect(first.continuationCursor).toBeTruthy();
  const items = (value: any) =>
    ['files', 'symbols', 'relationships', 'tests', 'excerpts', 'topProcesses'].reduce(
      (count, key) => count + (value[key]?.length ?? 0),
      0,
    );
  expect(items(first)).toBeLessThan(items(initialFit));
  expect((await spools()).filter((name) => !before.has(name))).toHaveLength(1);
  expect(first.budget.effectiveBytes).toBe(8000);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(8000);

  generation = 'second';
  const secondResponse = await call();
  expect(secondResponse.isError, JSON.stringify(secondResponse)).toBeUndefined();
  const second = JSON.parse(secondResponse.content[0].text);
  expect(explore).toHaveBeenCalledTimes(2);
  expect(search).toHaveBeenCalledTimes(2);
  expect(second.readContext.generation).toBe('second');
  expect(JSON.stringify(second.symbols)).toContain('second-');
  expect((await spools()).filter((name) => !before.has(name))).toHaveLength(2);
  const continued = await handler({
    params: {
      name: 'gn_context',
      arguments: {
        repo: 'fixture',
        action: 'context',
        cursor: first.continuationCursor,
        budget_bytes: 8000,
        token_budget: 2000,
      },
    },
  });
  expect(continued.isError, JSON.stringify(continued)).toBeUndefined();
  expect(JSON.stringify(JSON.parse(continued.content[0].text))).toContain('first-');
});
