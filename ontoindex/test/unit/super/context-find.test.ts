import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gnContext } from '../../../src/mcp/super/context.js';
import { normalizeContextAuto } from '../../../src/mcp/super/context-auto.js';
import { findContext } from '../../../src/mcp/super/context-find.js';

const metrics = vi.hoisted(() => ({ calls: [] as Array<[string, number | undefined]> }));
vi.mock('../../../src/mcp/super/context-perf.js', async (original) => ({
  ...(await original<typeof import('../../../src/mcp/super/context-perf.js')>()),
  countContext: (name: string, value?: number) => metrics.calls.push([name, value]),
}));

describe('context exact find', () => {
  it('batches regex searches over safe content with stable paths and line numbers', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'onto-find-batch-')));
    try {
      execFileSync('git', ['init', '-q', root]);
      for (let i = 0; i < 40; i++)
        await writeFile(path.join(root, `file${String(i).padStart(2, '0')}.ts`), 'skip\nabc123\n');
      await writeFile(path.join(root, '.env'), 'abc123\n');
      metrics.calls = [];
      const result = await findContext(
        root,
        { action: 'find', pattern: 'abc[0-9]+', regex: true, context_lines: 0 },
        { resolveRepo: async () => ({ id: 'test', repoPath: root }), callTool: async () => ({}) },
        100000,
      );
      const matches = result.matches as Array<{ path: string; line: number }>;
      expect(matches).toHaveLength(40);
      expect(matches.map((m) => m.path)).toEqual(
        Array.from({ length: 40 }, (_, i) => `file${String(i).padStart(2, '0')}.ts`),
      );
      expect(matches.every((m) => m.line === 2)).toBe(true);
      expect(metrics.calls.filter(([name]) => name === 'regexBatches')).toHaveLength(2);
      expect(metrics.calls.filter(([name]) => name === 'git')).toHaveLength(4);
      expect(metrics.calls.filter(([name]) => name === 'readBytes')).toHaveLength(40);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('searches the union of bounded paths without duplicates or widening and pins continuation', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'onto-find-paths-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      await mkdir(path.join(root, 'src'));
      await mkdir(path.join(root, 'src-extra'));
      await writeFile(
        path.join(root, 'src/a.ts'),
        Array.from({ length: 30 }, (_, i) => `needle ${i}`).join('\n'),
      );
      await writeFile(path.join(root, 'src/b.ts'), 'needle b\n');
      await writeFile(path.join(root, 'src-extra/c.ts'), 'needle outside\n');
      const resolveRepo = vi.fn(async () => ({ id: 'test', repoPath: root }));
      const callTool = vi.fn(async () => ({}));
      const runtime = { resolveRepo, callTool };
      let page = await gnContext(
        root,
        {
          action: 'find',
          patterns: ['needle'],
          paths: ['src/', 'src/a.ts', 'missing'],
          budget_bytes: 1024,
          token_budget: 256,
        },
        runtime,
      );
      const matches: Array<{ path: string; line: number }> = [];
      for (;;) {
        matches.push(...(page.matches as Array<{ path: string; line: number }>));
        if (!page.continuationCursor) break;
        page = await gnContext(
          root,
          {
            action: 'find',
            cursor: page.continuationCursor as string,
            budget_bytes: 1024,
            token_budget: 256,
          },
          runtime,
        );
      }
      expect(matches).toHaveLength(31);
      expect(new Set(matches.map((m) => `${m.path}:${m.line}`)).size).toBe(31);
      expect(new Set(matches.map((m) => m.path))).toEqual(new Set(['src/a.ts', 'src/b.ts']));
      const missing = await gnContext(
        root,
        { action: 'find', pattern: 'needle', paths: ['missing'] },
        runtime,
      );
      expect(missing.matches).toEqual([]);
      resolveRepo.mockClear();
      for (const extra of [
        { paths: [] },
        { paths: [''] },
        { paths: ['/'] },
        { paths: ['/etc'] },
        { paths: ['../src'] },
        { paths: ['src//'] },
        { paths: ['src'], scope: '/' },
        { paths: ['src'], path: 'src' },
        { paths: ['src'], within_symbol: 'f' },
        { paths: Array.from({ length: 21 }, () => 'src') },
        { cursor: 'x', paths: [] },
      ])
        await expect(
          gnContext(root, { action: 'find', pattern: 'needle', ...extra }, runtime),
        ).rejects.toThrow();
      expect(resolveRepo).not.toHaveBeenCalled();
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('searches safe workspace files, regex, filters, and continues results', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'onto-find-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      await mkdir(path.join(root, 'src'));
      await writeFile(path.join(root, '.gitignore'), 'ignored.ts\n');
      await writeFile(path.join(root, 'ignored.ts'), 'needle\n');
      await writeFile(path.join(root, '.env'), 'needle\n');
      await writeFile(
        path.join(root, 'src/a.ts'),
        Array.from({ length: 40 }, (_, i) => `needle ${i}`).join('\n'),
      );
      const runtime = {
        resolveRepo: async () => ({ id: 'test', repoPath: root }),
        callTool: async () => ({}),
      };
      const first = await gnContext(
        root,
        {
          action: 'find',
          patterns: ['needle', 'absent'],
          scope: 'src',
          extensions: ['ts'],
          budget_bytes: 1024,
          token_budget: 256,
        },
        runtime,
      );
      expect(first.source).toBe('working-tree');
      expect((first.matches as unknown[]).length).toBeGreaterThan(0);
      expect(first.continuationCursor).toBeTruthy();
      const second = await gnContext(
        root,
        {
          action: 'find',
          cursor: first.continuationCursor as string,
          budget_bytes: 1024,
          token_budget: 256,
        },
        runtime,
      );
      expect(second.matches).not.toEqual(first.matches);
      const repeated = await gnContext(
        root,
        {
          action: 'find',
          cursor: first.continuationCursor as string,
          budget_bytes: 1024,
          token_budget: 256,
        },
        runtime,
      );
      expect(JSON.parse(JSON.stringify(repeated))).toEqual(JSON.parse(JSON.stringify(second)));
      const larger = await gnContext(
        root,
        {
          action: 'find',
          cursor: first.continuationCursor as string,
          budget_bytes: 2000,
          token_budget: 500,
        },
        runtime,
      );
      expect((larger.matches as unknown[]).slice(0, (second.matches as unknown[]).length)).toEqual(
        second.matches,
      );
      const regex = await gnContext(
        root,
        { action: 'find', pattern: 'needle (3|7)$', regex: true, filenames: ['a.ts'] },
        runtime,
      );
      expect((regex.matches as unknown[]).length).toBe(2);
      const control = (regex as any)[Symbol.for('ontoindex.context.pageRetry')];
      await control.release();
      await expect(control.retry(4000)).rejects.toThrow('cursor expired');
      const none = await gnContext(
        root,
        { action: 'find', pattern: 'needle', filenames: ['.env'] },
        runtime,
      );
      expect(none.matches).toEqual([]);
      const rootSearch = await gnContext(
        root,
        { action: 'find', pattern: 'needle', scope: '/' },
        runtime,
      );
      expect((rootSearch.matches as unknown[]).length).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('selects only explicit inputs and rejects ambiguous inputs', () => {
    expect(normalizeContextAuto({ action: 'auto', pattern: 'x' }).action).toBe('find');
    expect(normalizeContextAuto({ action: 'auto', path: 'a', symbol: 'f' }).action).toBe('read');
    expect(normalizeContextAuto({ action: 'auto', symbol: 'f' }).action).toBe('symbol');
    expect(normalizeContextAuto({ action: 'auto', query: 'change code' }).action).toBe('context');
    expect(() => normalizeContextAuto({ action: 'auto', query: 'task', pattern: 'x' })).toThrow();
  });
  it('searches the pinned commit instead of workspace and restricts a symbol range', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'onto-find-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      await writeFile(path.join(root, 'a.ts'), 'needle one\nneedle two\nneedle three\n');
      execFileSync('git', ['-C', root, 'add', 'a.ts']);
      execFileSync('git', [
        '-C',
        root,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-qm',
        'test',
      ]);
      const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim();
      await writeFile(path.join(root, 'a.ts'), 'workspace only\n');
      await writeFile(path.join(root, '.gitignore'), '*.ts\n');
      await writeFile(path.join(root, 'ignored.ts'), 'workspace only\n');
      const runtime = {
        resolveRepo: async () => ({ id: 'test', repoPath: root }),
        callTool: async (method: string, args: any) =>
          method === 'context' && args.read_mode === 'committed'
            ? { status: 'found', symbol: { name: 'C', filePath: 'a.ts', startLine: 1, endLine: 1 } }
            : {},
      };
      const canonicalRoot = await realpath(root);
      const tracked = await findContext(
        canonicalRoot,
        { action: 'find', pattern: 'workspace only' },
        runtime,
        4000,
      );
      expect((tracked.matches as { path: string }[]).map((row) => row.path)).toEqual(['a.ts']);
      const result = await findContext(
        canonicalRoot,
        { action: 'find', pattern: 'needle', within_symbol: 'C', read_mode: 'committed' },
        runtime,
        4000,
        { commit, generationId: 'generation' },
      );
      expect(result.source).toBe('committed-index');
      expect(result.indexedCommit).toBe(commit);
      expect((result.matches as { line: number }[]).map((m) => m.line)).toEqual([2]);
      const match = (
        result.matches as Array<{
          context: unknown[];
          read: { start_line: number; end_line: number };
        }>
      )[0];
      expect(match.context).toEqual([]);
      expect(match.read).toMatchObject({ start_line: 2, end_line: 2 });
      await symlink('/etc/passwd', path.join(root, 'leak.ts'));
      const workspace = await findContext(
        canonicalRoot,
        { action: 'find', pattern: 'root:' },
        runtime,
        4000,
      );
      expect(workspace.matches).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('retries and continues find pages through the MCP server without losing matches', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'onto-find-server-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      await writeFile(
        path.join(root, 'a.ts'),
        Array.from({ length: 60 }, (_, i) => `needle ${i}`).join('\n'),
      );
      const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
      const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
      const spy = vi.spyOn(Server.prototype, 'setRequestHandler');
      const { createMCPServer } = await import('../../../src/mcp/server.js');
      const prepared = vi.fn(async (_repo, _options, operation) => ({
        ...(await operation()),
        padding: 'x'.repeat(500),
      }));
      createMCPServer({
        resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
        ensureRepoInitialized: async () => {},
        withPreparedRepoRead: prepared,
        callTool: async () => ({}),
      } as never);
      const handler = spy.mock.calls.find(
        ([schema]) => schema === CallToolRequestSchema,
      )![1] as any;
      const call = async (args: Record<string, unknown>) => {
        const response = await handler({
          params: {
            name: 'gn_context',
            arguments: {
              repo: 'fixture',
              action: 'find',
              budget_bytes: 2200,
              token_budget: 550,
              ...args,
            },
          },
        });
        expect(response.isError, JSON.stringify(response)).toBeUndefined();
        return JSON.parse(response.content[0].text);
      };
      let page = await call({ patterns: ['needle'], paths: ['a.ts', 'missing', 'a.ts'] });
      expect(page.matches.length).toBeGreaterThan(0);
      expect(page.warnings).toContain('Symbol context omitted for workspace text search.');
      const lines: number[] = [];
      while (true) {
        lines.push(...page.matches.map((m: { line: number }) => m.line));
        if (!page.continuationCursor) break;
        page = await call({ cursor: page.continuationCursor });
      }
      expect(lines).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
      expect(prepared).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('advertises compact guidance when enabled', async () => {
    vi.stubEnv('ONTOINDEX_COMPACT_GUIDANCE', '1');
    vi.resetModules();
    try {
      const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
      const { ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
      const spy = vi.spyOn(Server.prototype, 'setRequestHandler');
      const { createMCPServer } = await import('../../../src/mcp/server.js');
      const server = createMCPServer({ callTool: async () => ({}) } as never);
      const list = spy.mock.calls.find(([schema]) => schema === ListToolsRequestSchema)![1] as any;
      const tools = await list({ params: {} });
      const description = tools.tools.find((item: any) => item.name === 'gn_context').description;
      expect(description).toContain('never with targets, outline, signatures or receipts');
      await server.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
  it('keeps individual paths and batch provenance', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'onto-find-default-wire-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      const file = 'a-very-long-example-source-file-name.ts';
      await writeFile(path.join(root, file), 'needle 1\nneedle 2\nneedle 3\n');
      const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
      const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
      const spy = vi.spyOn(Server.prototype, 'setRequestHandler');
      const { createMCPServer } = await import('../../../src/mcp/server.js');
      createMCPServer({
        resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
        ensureRepoInitialized: async () => {},
        callTool: async () => ({}),
      } as never);
      const handler = spy.mock.calls.find(
        ([schema]) => schema === CallToolRequestSchema,
      )![1] as any;
      const call = async (args: Record<string, unknown>) => {
        const response = await handler({
          params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
        });
        expect(response.isError, JSON.stringify(response)).toBeUndefined();
        return JSON.parse(response.content[0].text);
      };
      const found = await call({ action: 'find', pattern: 'needle', paths: [file] });
      expect(found.matches.map((hit: any) => hit.path)).toEqual([file, file, file]);
      const batch = await call({
        action: 'read',
        targets: [1, 2, 3].map((line) => ({ path: file, start_line: line, end_line: line })),
      });
      expect(batch.results.every((entry: any) => entry.provenance.source === 'working-tree')).toBe(
        true,
      );
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('recovers all hits across continuation pages', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'onto-find-group-pages-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      const file = 'a-very-long-example-source-file-name.ts';
      await writeFile(
        path.join(root, file),
        Array.from({ length: 200 }, (_, i) => `needle ${i}`).join('\n'),
      );
      const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
      const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
      const spy = vi.spyOn(Server.prototype, 'setRequestHandler');
      const { createMCPServer } = await import('../../../src/mcp/server.js');
      createMCPServer({
        resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
        ensureRepoInitialized: async () => {},
        callTool: async () => ({}),
      } as never);
      const handler = spy.mock.calls.find(
        ([schema]) => schema === CallToolRequestSchema,
      )![1] as any;
      const call = async (args: Record<string, unknown>) => {
        const response = await handler({
          params: { name: 'gn_context', arguments: { repo: 'fixture', action: 'find', ...args } },
        });
        expect(response.isError, JSON.stringify(response)).toBeUndefined();
        return JSON.parse(response.content[0].text);
      };
      let page = await call({ pattern: 'needle', paths: [file], context_lines: 0 });
      const lines: number[] = [];
      for (;;) {
        lines.push(...page.matches.map((hit: any) => hit.line));
        if (!page.continuationCursor) break;
        page = await call({ cursor: page.continuationCursor });
      }
      expect(lines).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('rejects a search whose retained snapshot exceeds its capacity', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'onto-find-limit-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      await writeFile(
        path.join(root, 'a.ts'),
        Array.from({ length: 700 }, (_, i) => `needle ${i} ${'x'.repeat(380)}`).join('\n'),
      );
      const runtime = {
        resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
        callTool: async () => ({}),
      };
      await expect(
        gnContext(root, { action: 'find', pattern: 'needle', context_lines: 10 }, runtime),
      ).rejects.toThrow('snapshot capacity');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
