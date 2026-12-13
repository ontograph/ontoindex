import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../src/mcp/server.js';

afterEach(() => vi.restoreAllMocks());

it('reuses exact source across HTTP tools only within one session and task', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cross-source-'));
  try {
    await fs.writeFile(path.join(root, 'sample.ts'), 'one\ntwo\n');
    const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      callTool: async () => ({
        repoLabel: 'fixture',
        repoPath: root,
        status: 'found',
        symbol: { filePath: 'sample.ts', startLine: 0, endLine: 1, content: 'one\ntwo' },
      }),
    };
    const make = () => {
      registrations.mockClear();
      const server = createMCPServer(backend as never, { transport: 'http' });
      const handler = registrations.mock.calls.find(
        ([schema]) => schema === CallToolRequestSchema,
      )![1] as any;
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = await handler({
          params: { name, arguments: { repo: 'fixture', ...args } },
        });
        expect(response.isError, JSON.stringify(response)).toBeFalsy();
        return JSON.parse(response.content[0].text.split('\n\n---\n')[0]);
      };
      return { server, call };
    };
    const first = make();
    const second = make();
    await first.call('gn_context', {
      action: 'read',
      path: 'sample.ts',
      format: 'full',
      task_id: 'a',
    });
    const inspect = { action: 'context', name: 'item', include_content: true, task_id: 'a' };
    expect((await first.call('inspect', inspect)).symbol.repeatedSource.reused).toBe(true);
    expect((await first.call('inspect', { ...inspect, force_read: true })).symbol.content).toBe(
      'one\ntwo',
    );
    expect((await second.call('inspect', inspect)).symbol.content).toBe('one\ntwo');
    expect((await first.call('inspect', { ...inspect, task_id: 'b' })).symbol.content).toBe(
      'one\ntwo',
    );
    await first.call('gn_context', { action: 'reset', task_id: 'a' });
    expect((await first.call('inspect', inspect)).symbol.content).toBe('one\ntwo');
    await first.server.close();
    await second.server.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('returns new lines and marks reused ranges in overlapping slices', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cross-slice-'));
  try {
    await fs.writeFile(path.join(root, 'sample.ts'), 'one\ntwo\nthree\n');
    const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
    const server = createMCPServer(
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
        params: {
          name: 'gn_context',
          arguments: {
            repo: 'fixture',
            action: 'read',
            path: 'sample.ts',
            format: 'slice',
            task_id: 'a',
            ...args,
          },
        },
      });
      expect(response.isError, response.content[0].text).toBeFalsy();
      return JSON.parse(response.content[0].text);
    };
    expect((await call({ start_line: 1, end_line: 2 })).linesText).toBe('1|one\n2|two');
    const overlap = await call({ start_line: 2, end_line: 3 });
    expect(overlap.linesText).toBe('3|three');
    expect(overlap.repeatedSource.ranges).toEqual([{ startLine: 2, endLine: 2 }]);
    expect((await call({ start_line: 2, end_line: 3, force_read: true })).linesText).toBe(
      '2|two\n3|three',
    );
    await server.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('fits actual MCP bytes across read pages and reuses only a complete session read', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-wire-test-'));
  try {
    const source =
      Array.from({ length: 120 }, (_, i) => `const line${i} = "\\\"quoted\\\\value";`).join('\n') +
      '\n';
    await fs.writeFile(path.join(root, 'sample.ts'), source);
    const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      callTool: async () => ({}),
    };
    const server = createMCPServer(backend as never);
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    const call = async (args: Record<string, unknown>) => {
      const response = await handler({
        params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
      });
      expect(response.isError, JSON.stringify(response)).toBeFalsy();
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(2048);
      const page = JSON.parse(response.content[0].text);
      expect(page.budget.returnedBytes).toBe(Buffer.byteLength(JSON.stringify(response)));
      expect(page.responsePage).toBeUndefined();
      return page;
    };
    let page = await call({
      action: 'read',
      path: 'sample.ts',
      format: 'full',
      budget_bytes: 2048,
    });
    let recovered = page.linesText;
    while (page.continuationCursor) {
      page = await call({ action: 'read', cursor: page.continuationCursor, budget_bytes: 2048 });
      recovered += '\n' + page.linesText;
    }
    expect(
      recovered
        .split('\n')
        .map((line: string) => line.slice(line.indexOf('|') + 1))
        .join('\n') + '\n',
    ).toBe(source);
    const repeat = await call({
      action: 'read',
      path: 'sample.ts',
      format: 'full',
      budget_bytes: 2048,
    });
    expect(repeat.status).toBe('unchanged');
    const forced = await call({
      action: 'read',
      path: 'sample.ts',
      format: 'full',
      budget_bytes: 2048,
      force_read: true,
    });
    expect(forced.linesText).toContain('1|');
    const legacy = await call({
      action: 'read',
      path: 'sample.ts',
      format: 'full',
      budget_bytes: 2048,
      api_version: 1,
    });
    expect(legacy.linesText).toBeUndefined();
    expect(legacy.lines[0]).toMatchObject({ line: 1 });
    const constrained = await call({
      action: 'read',
      path: 'sample.ts',
      format: 'full',
      budget_bytes: 2048,
      response_budget_bytes: 1800,
      force_read: true,
    });
    expect(constrained.budget.returnedBytes).toBeLessThanOrEqual(1800);
    const capped = await handler({
      params: {
        name: 'gn_context',
        arguments: {
          repo: 'fixture',
          action: 'read',
          path: 'sample.ts',
          format: 'full',
          budget_bytes: 999999,
          force_read: true,
        },
      },
    });
    expect(capped.isError).toBeFalsy();
    expect(JSON.parse(capped.content[0].text).budget.corrections.budget_bytes).toEqual({
      requested: 999999,
      used: 40000,
    });
    for (const invalid of [2048.5]) {
      const response = await handler({
        params: {
          name: 'gn_context',
          arguments: {
            repo: 'fixture',
            action: 'read',
            path: 'sample.ts',
            format: 'full',
            budget_bytes: invalid,
          },
        },
      });
      expect(response.isError).toBe(true);
    }
    await server.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reads workspace slices, focus and snapshot diffs without preparing a graph', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-source-only-'));
  try {
    await fs.writeFile(path.join(root, 'sample.ts'), 'one\ntarget\nthree\n');
    const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
    const ensureRepoInitialized = vi.fn(async () => {
      throw new Error('unexpected graph');
    });
    const withPreparedRepoRead = vi.fn(async () => {
      throw new Error('unexpected graph');
    });
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized,
      withPreparedRepoRead,
      callTool: async () => ({}),
    };
    const server = createMCPServer(backend as never);
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    const call = async (args: Record<string, unknown>) => {
      const response = await handler({
        params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
      });
      expect(response.isError, JSON.stringify(response)).toBeFalsy();
      return JSON.parse(response.content[0].text);
    };
    const full = await call({
      action: 'read',
      path: 'sample.ts',
      format: 'full',
      read_mode: 'workspace',
    });
    const slice = await call({
      action: 'read',
      path: 'sample.ts',
      format: 'slice',
      start_line: 2,
      end_line: 2,
      read_mode: 'workspace',
      force_read: true,
    });
    expect(slice.linesText).toContain('2|target');
    const focus = await call({
      action: 'read',
      path: 'sample.ts',
      format: 'focus',
      literal: 'target',
      read_mode: 'workspace',
      force_read: true,
    });
    expect(focus.linesText).toContain('2|target');
    const automatic = await call({
      action: 'auto',
      path: 'sample.ts',
      read_mode: 'workspace',
      force_read: true,
    });
    expect(automatic.linesText).toContain('target');
    const batch = await call({
      action: 'read',
      read_mode: 'workspace',
      targets: [{ path: 'sample.ts' }, { path: 'sample.ts', start_line: 2, end_line: 2 }],
    });
    expect(batch.results).toHaveLength(2);
    expect(batch.results[1].linesText).toContain('2|target');
    await fs.writeFile(
      path.join(root, 'long.ts'),
      Array.from({ length: 100 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n'),
    );
    let continuation = await call({
      action: 'read',
      read_mode: 'workspace',
      budget_bytes: 1400,
      targets: [{ path: 'long.ts' }, { path: 'sample.ts', start_line: 2, end_line: 2 }],
    });
    expect(continuation.continuationCursor).toBeTruthy();
    let pages = 0;
    while (continuation.continuationCursor) {
      expect(++pages).toBeLessThan(100);
      continuation = await call({
        action: 'read',
        budget_bytes: 1400,
        cursor: continuation.continuationCursor,
      });
    }
    await fs.writeFile(path.join(root, 'sample.ts'), 'one\nchanged\nthree\n');
    const diff = await call({ action: 'read', format: 'diff', snapshot_id: full.snapshotId });
    expect(diff.action).toBe('changes');
    expect(ensureRepoInitialized).not.toHaveBeenCalled();
    expect(withPreparedRepoRead).not.toHaveBeenCalled();
    const symbol = await handler({
      params: {
        name: 'gn_context',
        arguments: {
          repo: 'fixture',
          action: 'read',
          targets: [{ path: 'sample.ts', symbol: 'target' }],
          read_mode: 'workspace',
        },
      },
    });
    expect(symbol.isError).toBe(true);
    expect(ensureRepoInitialized).toHaveBeenCalled();
    const committed = await handler({
      params: {
        name: 'gn_context',
        arguments: {
          repo: 'fixture',
          action: 'read',
          path: 'sample.ts',
          format: 'slice',
          start_line: 1,
          end_line: 1,
          read_mode: 'committed',
        },
      },
    });
    expect(committed.isError).toBe(true);
    expect(ensureRepoInitialized).toHaveBeenCalled();
    await server.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reconstructs backslash-heavy changes within the serialized wire budget', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-escaped-changes-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'Fixture');
    await fs.writeFile(path.join(root, 'sample.txt'), 'original\n');
    git('add', 'sample.txt');
    git('commit', '-qm', 'base');
    await fs.writeFile(
      path.join(root, 'sample.txt'),
      Array.from({ length: 120 }, (_, i) => `${i}:${'\\'.repeat(90)}`).join('\n') + '\n',
    );
    const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      callTool: async () => ({}),
    };
    const server = createMCPServer(backend as never);
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    let args: Record<string, unknown> = { action: 'changes', base_ref: 'HEAD', budget_bytes: 4096 };
    let patch = '';
    for (let count = 0; ; count++) {
      expect(count).toBeLessThan(200);
      const response = await handler({
        params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
      });
      expect(response.isError, JSON.stringify(response)).toBeFalsy();
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(4096);
      const page = JSON.parse(response.content[0].text);
      expect(page.budget.returnedBytes).toBe(Buffer.byteLength(JSON.stringify(response)));
      expect(page.warnings).toEqual([]);
      patch += page.files.map((file: { patch: string }) => file.patch).join('');
      if (!page.continuationCursor) break;
      args = { action: 'changes', cursor: page.continuationCursor, budget_bytes: 4096 };
    }
    expect(patch).toBe(
      git(
        'diff',
        '--binary',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--unified=2',
        'HEAD',
        '--',
        'sample.txt',
      ),
    );
    await fs.writeFile(path.join(root, 'sample.txt'), 'original\n');
    const snapshotResponse = await handler({
      params: {
        name: 'gn_context',
        arguments: {
          repo: 'fixture',
          action: 'read',
          path: 'sample.txt',
          format: 'full',
        },
      },
    });
    const snapshot = JSON.parse(snapshotResponse.content[0].text).snapshotId;
    const changed = Array.from({ length: 120 }, (_, i) => `${i}:${'\\'.repeat(90)}`);
    await fs.writeFile(path.join(root, 'sample.txt'), changed.join('\n') + '\n');
    args = { action: 'read', format: 'diff', snapshot_id: snapshot, budget_bytes: 4096 };
    const added: string[] = [];
    for (let count = 0; ; count++) {
      expect(count).toBeLessThan(200);
      const response = await handler({
        params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
      });
      expect(response.isError, JSON.stringify(response)).toBeFalsy();
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(4096);
      const page = JSON.parse(response.content[0].text);
      expect(page.warnings).toEqual([]);
      for (const file of page.files) added.push(...file.added);
      if (!page.continuationCursor) break;
      args = { action: 'changes', cursor: page.continuationCursor, budget_bytes: 4096 };
    }
    expect(added).toEqual(changed);
    await server.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('pages many indexed signatures within the actual MCP budget', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-many-signatures-'));
  try {
    const lines = Array.from(
      { length: 350 },
      (_, i) => `export function indexed${i}(input: string): string { return input; }`,
    );
    await fs.writeFile(path.join(root, 'sample.ts'), lines.join('\n') + '\n');
    const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
    const callTool = vi.fn(async () => ({
      symbols: lines.map((_, i) => ({
        uid: `symbol-${i}`,
        name: `indexed${i}`,
        type: 'Function',
        startLine: i,
        endLine: i,
      })),
    }));
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      callTool,
    };
    const server = createMCPServer(backend as never);
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    let args: Record<string, unknown> = {
      action: 'read',
      path: 'sample.ts',
      format: 'signatures',
      budget_bytes: 16000,
    };
    const names: string[] = [];
    for (let count = 0; ; count++) {
      expect(count).toBeLessThan(30);
      const response = await handler({
        params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
      });
      expect(response.isError, JSON.stringify(response)).toBeFalsy();
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(16000);
      const page = JSON.parse(response.content[0].text);
      expect(page.budget.returnedBytes).toBe(Buffer.byteLength(JSON.stringify(response)));
      names.push(...page.symbols.map((symbol: { name: string }) => symbol.name));
      if (!page.continuationCursor) break;
      args = { action: 'read', cursor: page.continuationCursor, budget_bytes: 16000 };
    }
    expect(names).toEqual(lines.map((_, i) => `indexed${i}`));
    expect(callTool.mock.calls.length).toBeLessThanOrEqual(3);
    await server.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
