import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  gnContext,
  adaptiveContextTokenBudget,
  validateContextParams,
  type ContextRuntime,
} from '../../../src/mcp/super/context.js';
import { withPreparedSuperRead } from '../../../src/mcp/super/names.js';
import { saveBatchRead } from '../../../src/mcp/super/batch-read-cursors.js';

const { exploreMock } = vi.hoisted(() => ({ exploreMock: vi.fn() }));
vi.mock('../../../src/mcp/super/explore.js', () => ({ gnExplore: exploreMock }));

const temporaryRoots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-context-'));
  temporaryRoots.push(root);
  return root;
}

function runtime(
  root: string,
  callTool?: ContextRuntime['callTool'],
  repoInfo: { lastCommit?: string; storagePath?: string } = {},
): ContextRuntime {
  return {
    resolveRepo: async (id) => ({
      id,
      name: 'fixture',
      repoPath: root,
      lastCommit: repoInfo.lastCommit ?? 'abc123',
      ...(repoInfo.storagePath ? { storagePath: repoInfo.storagePath } : {}),
    }),
    callTool: callTool ?? (async () => ({})),
    getPinnedCommittedGeneration: () => repoInfo.lastCommit ?? 'abc123',
  };
}

afterEach(async () => {
  exploreMock.mockReset();
  await Promise.all(
    temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe('gn_context', () => {
  it('keeps task discovery inside the requested directory boundary', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    for (const dir of ['src/a', 'src/ab']) {
      await fs.mkdir(path.join(root, dir), { recursive: true });
      await fs.writeFile(
        path.join(root, dir, 'service.ts'),
        'export function service() { return true; }\n',
      );
    }
    exploreMock.mockResolvedValue({
      topProcesses: [{ name: 'outside', keySymbols: ['outside'], relevanceScore: 1 }],
      topSymbols: [
        { nodeId: 'inside', name: 'service', filePath: 'src/a/service.ts' },
        { nodeId: 'outside', name: 'service', filePath: 'src/ab/service.ts' },
      ],
      warnings: [],
    });
    const testRuntime = runtime(root, async () => ({
      status: 'found',
      symbol: {
        uid: 'inside',
        name: 'service',
        kind: 'Function',
        filePath: 'src/a/service.ts',
        startLine: 0,
        endLine: 0,
      },
      incoming: { CALLS: [{ uid: 'external', name: 'external', filePath: 'src/ab/service.ts' }] },
      outgoing: {},
    }));
    const result = await gnContext(
      'fixture',
      { action: 'auto', query: 'service', scope: 'src/a', token_budget: 10000 },
      testRuntime,
    );
    expect(JSON.stringify(result)).not.toContain('src/ab');
    expect(result.topProcesses).toEqual([]);
    const empty = await gnContext(
      'fixture',
      { action: 'context', query: 'service', scope: 'missing', token_budget: 10000 },
      testRuntime,
    );
    expect(empty.files).toEqual([]);
    expect(empty.symbols).toEqual([]);
  });
  it('resolves scoped symbols before filtering relationships', async () => {
    const root = await createRoot();
    const call = vi.fn(async (_method: string, args: Record<string, unknown>) => {
      expect(args.scope).toBe('src/a');
      return {
        status: 'found',
        symbol: { uid: 'one', filePath: 'src/a/file.ts' },
        incoming: { CALLS: [{ filePath: 'src/a/caller.ts' }, { filePath: 'src/ab/caller.ts' }] },
      };
    });
    const result = await gnContext(
      'fixture',
      { action: 'symbol', symbol: 'one', scope: 'src/a' },
      runtime(root, call),
    );
    expect(result.result).toMatchObject({ incoming: { CALLS: [{ filePath: 'src/a/caller.ts' }] } });
  });
  it('validates scoped short forms and passes committed mode to symbol lookup', async () => {
    expect(() =>
      validateContextParams({ action: 'auto', query: 'x', scope: '../outside' }),
    ).toThrow();
    expect(() =>
      validateContextParams({ action: 'auto', symbol: 'x', scope: '/absolute' }),
    ).toThrow();
    const root = await createRoot();
    const call = vi.fn(async () => ({
      status: 'found',
      symbol: { uid: 'x', filePath: 'src/a.ts' },
      incoming: {},
      outgoing: {},
    }));
    await gnContext(
      'fixture',
      { action: 'auto', symbol: 'x', scope: 'src', read_mode: 'committed' },
      runtime(root, call),
    );
    expect(call).toHaveBeenCalledWith(
      'context',
      expect.objectContaining({ scope: 'src', read_mode: 'committed' }),
    );
  });
  it('adds graph symbols from scoped lexical files when global retrieval misses them', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'src', 'service.ts'),
      'export function service() { return true; }\n',
    );
    exploreMock.mockResolvedValue({ topSymbols: [], topProcesses: [], warnings: [] });
    const call = vi.fn(async (method: string) =>
      method === 'repomap'
        ? { symbols: [{ uid: 'Function:service', name: 'service', filePath: 'src/service.ts' }] }
        : {
            symbol: {
              uid: 'Function:service',
              name: 'service',
              kind: 'Function',
              filePath: 'src/service.ts',
              startLine: 0,
              endLine: 0,
            },
            incoming: {},
            outgoing: {},
          },
    );
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'service', scope: 'src', token_budget: 10000 },
      runtime(root, call),
    );
    expect(result.symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ uid: 'Function:service', path: 'src/service.ts' }),
      ]),
    );
  });
  it('pins scope in continuation and isolates repeated task requests', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    exploreMock.mockImplementation(async () => ({
      topProcesses: [],
      warnings: [],
      topSymbols: [
        { nodeId: 'a', name: 'service', filePath: 'src/a/service.ts' },
        { nodeId: 'b', name: 'service', filePath: 'src/b/service.ts' },
      ],
    }));
    const call = vi.fn(async (_method: string, args: Record<string, unknown>) => {
      const dir = args.uid === 'a' ? 'a' : 'b';
      return {
        symbol: { uid: args.uid, name: 'service', filePath: `src/${dir}/service.ts` },
        incoming: {
          CALLS: Array.from({ length: 20 }, (_, i) => ({
            uid: `${dir}${i}`,
            name: `call${i}`,
            filePath: `src/${dir}/file${i}.ts`,
          })),
        },
        outgoing: {},
      };
    });
    const rt = runtime(root, call);
    const first = await gnContext(
      'fixture',
      { action: 'context', query: 'service', scope: 'src/a', task_id: 'same', budget_bytes: 2048 },
      rt,
    );
    expect(first.continuationCursor).toBeDefined();
    const other = await gnContext(
      'fixture',
      { action: 'context', query: 'service', scope: 'src/b', task_id: 'same', budget_bytes: 2048 },
      rt,
    );
    expect(JSON.stringify(other)).not.toContain('src/a/');
    let cursor = first.continuationCursor as string | undefined;
    while (cursor) {
      const page = await gnContext(
        'fixture',
        { action: 'context', cursor, task_id: 'same', budget_bytes: 2048 },
        rt,
      );
      expect(JSON.stringify(page)).not.toContain('src/b/');
      cursor = page.continuationCursor as string | undefined;
    }
  });
  it('distinguishes a missing symbol from a graph failure in batch reads', async () => {
    const root = await createRoot();
    await fs.writeFile(path.join(root, 'sample.ts'), 'export const present = 1;\n');
    const args = {
      action: 'read' as const,
      targets: [{ path: 'sample.ts', symbol: 'missing' }, { path: 'sample.ts' }],
    };
    const missing = await gnContext(
      'fixture',
      args,
      runtime(root, async () => ({ error: "Symbol 'missing' not found" })),
    );
    expect(missing).toMatchObject({
      partial: true,
      results: [
        { targetIndex: 0, error: { code: 'SYMBOL_NOT_FOUND', field: 'symbol' } },
        { targetIndex: 1 },
      ],
    });
    const direct = await gnContext(
      'fixture',
      { action: 'symbol', symbol: 'missing' },
      runtime(root, async () => ({ error: "Symbol 'missing' not found" })),
    );
    expect(direct).toMatchObject({ error: { code: 'SYMBOL_NOT_FOUND', field: 'symbol' } });
    await expect(
      gnContext(
        'fixture',
        { action: 'symbol', symbol: 'missing' },
        runtime(root, async () => ({ error: 'graph failed' })),
      ),
    ).rejects.toThrow('graph failed');
    await expect(
      gnContext(
        'fixture',
        args,
        runtime(root, async () => {
          throw new Error('graph failed');
        }),
      ),
    ).rejects.toThrow('graph failed');
  });
  it('probes workspace signatures and named symbols and falls back for ambiguous syntax', async () => {
    const root = await createRoot();
    const prepared = vi.fn(async (_repo, _options, operation) => operation());
    const backend = {
      ensureRepoInitialized: vi.fn(),
      withPreparedRepoRead: prepared,
      withCommittedGraphNotice: vi.fn(async (result) => result),
    };
    const repo = { id: 'fixture', repoPath: root } as never;
    const graph = vi.fn(async (method: string) =>
      method === 'repomap'
        ? { symbols: [{ name: 'duplicate', type: 'Function', startLine: 0, endLine: 0 }] }
        : {
            status: 'found',
            symbol: {
              name: 'duplicate',
              filePath: 'sample.ts',
              kind: 'Function',
              startLine: 0,
              endLine: 0,
            },
          },
    );
    const testRuntime = runtime(root, graph);
    const run = (args: Parameters<typeof gnContext>[1]) =>
      withPreparedSuperRead(
        'gn_context',
        { ...args },
        repo,
        backend as never,
        { automaticWorkspace: true, committedRead: false },
        () => gnContext('fixture', args, testRuntime),
      );
    await fs.writeFile(
      path.join(root, 'sample.ts'),
      `export function example() { return 1; }\n${'// padding\n'.repeat(800)}`,
    );
    const outline = await run({ action: 'read', path: 'sample.ts' });
    expect(outline).toMatchObject({
      format: 'signatures',
      outlineSource: 'workspace-syntax',
      symbols: [expect.objectContaining({ name: 'example', startLine: 1, endLine: 1 })],
    });
    const symbol = await run({
      action: 'read',
      path: 'sample.ts',
      format: 'symbol',
      symbol: 'example',
    });
    expect(symbol).toMatchObject({
      status: 'found',
      symbol: { name: 'example', source: 'workspace-syntax' },
    });
    const forced = await run({
      action: 'read',
      path: 'sample.ts',
      symbol: 'example',
      force_read: true,
      anchored: true,
    });
    expect(forced).toMatchObject({
      status: 'found',
      symbol: { name: 'example', source: 'workspace-syntax' },
    });
    expect(prepared).not.toHaveBeenCalled();
    expect(graph).not.toHaveBeenCalled();
    await fs.writeFile(
      path.join(root, 'sample.ts'),
      `function duplicate() {}\nfunction duplicate() {}\n${'// padding\n'.repeat(800)}`,
    );
    const fallback = await run({ action: 'read', path: 'sample.ts' });
    expect(fallback).toMatchObject({ outlineSource: 'indexed-ranges-over-workspace-source' });
    expect(prepared).toHaveBeenCalledTimes(1);
    expect(graph).toHaveBeenCalledTimes(1);
  });
  it('chooses a discovery target from the scope of the request', () => {
    expect(adaptiveContextTokenBudget({ action: 'context', query: 'method calculateTotal' })).toBe(
      400,
    );
    expect(
      adaptiveContextTokenBudget({ action: 'context', query: 'изменить src/core/service.ts' }),
    ).toBe(500);
    expect(
      adaptiveContextTokenBudget({ action: 'context', query: 'implement payment retries' }),
    ).toBe(750);
    expect(
      adaptiveContextTokenBudget({ action: 'context', query: 'ошибка обработки данных' }),
    ).toBe(1000);
    expect(adaptiveContextTokenBudget({ action: 'context', query: 'архитектура системы' })).toBe(
      1250,
    );
    expect(
      adaptiveContextTokenBudget({ action: 'context', query: 'цепочка зависимостей сервисов' }),
    ).toBe(3000);
    expect(() =>
      validateContextParams({ action: 'context', query: 'service', force_read: true }),
    ).not.toThrow();
    expect(() =>
      validateContextParams({ action: 'context', query: 'service', force_read: 'yes' as never }),
    ).toThrow();
  });
  it('retains evidence while compacting generated explanations and restores them on force_read', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'service.ts'),
      'export function service() { return true; }\n',
    );
    exploreMock.mockResolvedValue({
      topProcesses: [],
      topSymbols: [{ nodeId: 'Function:service', name: 'service', filePath: 'service.ts' }],
      warnings: ['diagnostic'],
      retrievalDiagnostics: { warnings: [] },
    });
    const testRuntime = runtime(root, async () => ({
      status: 'found',
      symbol: {
        uid: 'Function:service',
        name: 'service',
        kind: 'Function',
        filePath: 'service.ts',
        startLine: 0,
        endLine: 0,
      },
      incoming: {},
      outgoing: {},
      contextCompleteness: { truncated: false },
    }));
    const compact = await gnContext(
      'fixture',
      { action: 'context', query: 'service', token_budget: 10000 },
      testRuntime,
      { repackContext: true },
    );
    const full = await gnContext(
      'fixture',
      { action: 'context', query: 'service', token_budget: 10000, force_read: true },
      testRuntime,
      { repackContext: true },
    );
    expect((compact.symbols as Record<string, unknown>[])[0]).not.toHaveProperty('reason');
    expect((full.symbols as Record<string, unknown>[])[0]).toHaveProperty('reason');
    expect(compact.graph).toEqual(full.graph);
    expect(compact.warnings).toEqual(full.warnings);
    expect((compact.excerpts as Record<string, unknown>[])[0]).toMatchObject({
      path: 'service.ts',
      source: 'working-tree',
    });
  });
  it('only suppresses a repeated full read after a completed explicit receipt', async () => {
    const root = await createRoot();
    const source = Array.from({ length: 60 }, (_, i) => `const item${i} = ${i};`).join('\n') + '\n';
    await fs.writeFile(path.join(root, 'sample.ts'), source);
    const repo = runtime(root);
    const first = await gnContext(
      'fixture',
      { action: 'read', path: 'sample.ts', format: 'full', track_reads: true, budget_bytes: 1024 },
      repo,
    );
    expect(first.continuationCursor).toBeTruthy();
    expect(first.readReceipt).toBeUndefined();
    const partial = await gnContext(
      'fixture',
      {
        action: 'read',
        path: 'sample.ts',
        format: 'full',
        known_read_receipt: first.snapshotId as string,
        budget_bytes: 1024,
      },
      repo,
    );
    expect(partial.status).not.toBe('unchanged');
    expect(partial.lines).not.toEqual([]);
    let page = first;
    const lines = [...(page.lines as Array<{ text: string }>)];
    while (page.continuationCursor) {
      page = await gnContext(
        'fixture',
        { action: 'read', cursor: page.continuationCursor as string, budget_bytes: 1024 },
        repo,
      );
      lines.push(...(page.lines as Array<{ text: string }>));
      if (page.continuationCursor) expect(page.readReceipt).toBeUndefined();
    }
    expect(lines.map((line) => line.text).join('\n') + '\n').toBe(source);
    expect(page.readReceipt).toEqual(expect.stringMatching(/^ctx-read-receipt-v1-/));
    const known = page.readReceipt as string;
    const repeat = await gnContext(
      'fixture',
      { action: 'read', path: 'sample.ts', format: 'full', known_read_receipt: known },
      repo,
    );
    expect(repeat).toMatchObject({
      status: 'unchanged',
      lines: [],
      repeatRead: { reused: true, originalAvailable: true },
    });
    const independent = await gnContext(
      'fixture',
      { action: 'read', path: 'sample.ts', format: 'full' },
      repo,
    );
    expect(independent.status).not.toBe('unchanged');
    expect(independent.lines).not.toEqual([]);
    await fs.writeFile(path.join(root, 'sample.ts'), `${source}const changed = true;\n`);
    const changed = await gnContext(
      'fixture',
      { action: 'read', path: 'sample.ts', format: 'full', known_read_receipt: known },
      repo,
    );
    expect(changed.status).not.toBe('unchanged');
    expect(changed.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('could not be reused')]),
    );
    expect(changed.lines).not.toEqual([]);
  });

  it('isolates receipts by repository, path, source mode and symbol scope', async () => {
    const root = await createRoot();
    const other = await createRoot();
    const source = 'class One {\n  run() { return 1; }\n}\nclass Two {\n  run() { return 2; }\n}\n';
    await fs.writeFile(path.join(root, 'sample.ts'), source);
    await fs.writeFile(path.join(root, 'other.ts'), source);
    await fs.writeFile(path.join(other, 'sample.ts'), source);
    const read = await gnContext(
      'fixture',
      { action: 'read', path: 'sample.ts', format: 'full', track_reads: true },
      runtime(root),
    );
    const receipt = read.readReceipt as string;
    expect(receipt).toBeTruthy();
    const wrongPath = await gnContext(
      'fixture',
      { action: 'read', path: 'other.ts', format: 'full', known_read_receipt: receipt },
      runtime(root),
    );
    const wrongRepo = await gnContext(
      'fixture',
      { action: 'read', path: 'sample.ts', format: 'full', known_read_receipt: receipt },
      runtime(other),
    );
    expect(wrongPath.status).not.toBe('unchanged');
    expect(wrongRepo.status).not.toBe('unchanged');
    const symbolRuntime = runtime(root, async (_method, params: any) => {
      if (params.name === 'run') return { status: 'ambiguous', candidates: ['one', 'two'] };
      return {
        status: 'found',
        symbol: {
          uid: params.uid,
          name: 'run',
          kind: 'Method',
          filePath: params.uid === 'elsewhere' ? 'other.ts' : 'sample.ts',
          startLine: params.uid === 'one' ? 1 : 4,
          endLine: params.uid === 'one' ? 1 : 4,
        },
      };
    });
    const ambiguous = await gnContext(
      'fixture',
      { action: 'read', path: 'sample.ts', format: 'symbol', symbol: 'run', track_reads: true },
      symbolRuntime,
    );
    expect(ambiguous).toMatchObject({ status: 'ambiguous', lines: [] });
    expect(ambiguous.readReceipt).toBeUndefined();
    const symbol = await gnContext(
      'fixture',
      {
        action: 'read',
        path: 'sample.ts',
        format: 'symbol',
        symbol_uid: 'one',
        track_reads: true,
        known_read_receipt: receipt,
      },
      symbolRuntime,
    );
    expect(symbol).toMatchObject({
      status: 'found',
      lines: [{ line: 2, text: '  run() { return 1; }' }],
    });
    const symbolReceipt = symbol.readReceipt as string;
    expect(symbolReceipt).toBeTruthy();
    const same = await gnContext(
      'fixture',
      {
        action: 'read',
        path: 'sample.ts',
        format: 'symbol',
        symbol_uid: 'one',
        known_read_receipt: symbolReceipt,
      },
      symbolRuntime,
    );
    expect(same.status).toBe('unchanged');
    const otherSymbol = await gnContext(
      'fixture',
      {
        action: 'read',
        path: 'sample.ts',
        format: 'symbol',
        symbol_uid: 'two',
        known_read_receipt: symbolReceipt,
      },
      symbolRuntime,
    );
    expect(otherSymbol).toMatchObject({
      status: 'found',
      lines: [{ line: 5, text: '  run() { return 2; }' }],
    });
    const fullAfterSymbol = await gnContext(
      'fixture',
      { action: 'read', path: 'sample.ts', format: 'full', known_read_receipt: symbolReceipt },
      symbolRuntime,
    );
    expect(fullAfterSymbol.status).not.toBe('unchanged');
    expect(fullAfterSymbol.lines).toContainEqual({ line: 1, text: 'class One {' });
    const wrongSymbolPath = await gnContext(
      'fixture',
      { action: 'read', path: 'sample.ts', format: 'symbol', symbol_uid: 'elsewhere' },
      symbolRuntime,
    );
    expect(wrongSymbolPath).toMatchObject({
      status: 'unavailable',
      lines: [],
      warnings: [expect.stringContaining('does not match')],
    });
  });

  it('extends an actively used receipt and falls back to full reading after idle expiry', async () => {
    const root = await createRoot();
    await fs.writeFile(path.join(root, 'sample.ts'), 'export const value = true;\n');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const repo = runtime(root);
      const first = await gnContext(
        'fixture',
        { action: 'read', path: 'sample.ts', format: 'full', track_reads: true },
        repo,
      );
      const receipt = first.readReceipt as string;
      await vi.advanceTimersByTimeAsync(29 * 60 * 1000);
      const active = await gnContext(
        'fixture',
        { action: 'read', path: 'sample.ts', format: 'full', known_read_receipt: receipt },
        repo,
      );
      expect(active.status).toBe('unchanged');
      await vi.advanceTimersByTimeAsync(29 * 60 * 1000);
      const renewed = await gnContext(
        'fixture',
        { action: 'read', path: 'sample.ts', format: 'full', known_read_receipt: receipt },
        repo,
      );
      expect(renewed.status).toBe('unchanged');
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 1);
      const expired = await gnContext(
        'fixture',
        { action: 'read', path: 'sample.ts', format: 'full', known_read_receipt: receipt },
        repo,
      );
      expect(expired.status).not.toBe('unchanged');
      expect(expired.lines).toEqual([{ line: 1, text: 'export const value = true;' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks complete empty and binary reads without inventing text', async () => {
    const root = await createRoot();
    await fs.writeFile(path.join(root, 'empty.ts'), '');
    await fs.writeFile(path.join(root, 'data.bin'), Buffer.from([0, 255, 1, 2]));
    const repo = runtime(root);
    for (const [file, binary] of [
      ['empty.ts', false],
      ['data.bin', true],
    ] as const) {
      const first = await gnContext(
        'fixture',
        { action: 'read', path: file, format: 'full', track_reads: true },
        repo,
      );
      expect(first.readReceipt).toBeTruthy();
      expect(first.continuationCursor).toBeUndefined();
      const again = await gnContext(
        'fixture',
        {
          action: 'read',
          path: file,
          format: 'full',
          known_read_receipt: first.readReceipt as string,
        },
        repo,
      );
      expect(again).toMatchObject({
        status: 'unchanged',
        binary,
        ...(binary ? { binaryChunks: [] } : { lines: [] }),
      });
      const forced = await gnContext(
        'fixture',
        { action: 'read', path: file, format: 'full' },
        repo,
      );
      if (binary)
        expect(forced).toMatchObject({
          status: 'binary',
          binaryChunks: [{ base64: Buffer.from([0, 255, 1, 2]).toString('base64') }],
        });
      else expect(forced).toMatchObject({ binary: false, lines: [] });
    }
  });

  it('only issues a receipt after all UTF-8 parts of a long line have been emitted', async () => {
    const root = await createRoot();
    const source = 'α'.repeat(500);
    await fs.writeFile(path.join(root, 'long.ts'), source);
    const repo = runtime(root);
    let page = await gnContext(
      'fixture',
      { action: 'read', path: 'long.ts', format: 'full', track_reads: true, budget_bytes: 1024 },
      repo,
    );
    let output = '';
    while (true) {
      output += (page.lines as Array<{ text: string }>).map(({ text }) => text).join('');
      if (!page.continuationCursor) break;
      expect(page.readReceipt).toBeUndefined();
      page = await gnContext(
        'fixture',
        { action: 'read', cursor: page.continuationCursor as string, budget_bytes: 1024 },
        repo,
      );
    }
    expect(output).toBe(source);
    expect(page.readReceipt).toBeTruthy();
    const again = await gnContext(
      'fixture',
      {
        action: 'read',
        path: 'long.ts',
        format: 'full',
        known_read_receipt: page.readReceipt as string,
      },
      repo,
    );
    expect(again.status).toBe('unchanged');
  });

  it('uses a compact default only for context and keeps explicit full-read budgets', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'service.ts'),
      'export function service() { return true; }\n',
    );
    exploreMock.mockResolvedValue({
      query: { original: 'service', classified: { intent: 'nl-conceptual', confidence: 1 } },
      topProcesses: [],
      topSymbols: [],
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });
    const context = await gnContext(
      'fixture',
      { action: 'context', query: 'service' },
      runtime(root),
    );
    expect(context.budget).toMatchObject({ requestedTokens: 2000, effectiveBytes: 8000 });
    const full = await gnContext(
      'fixture',
      { action: 'read', path: 'service.ts', format: 'full' },
      runtime(root),
    );
    expect(full.budget).toMatchObject({ requestedTokens: 4000, effectiveBytes: 16000 });
    const explicit = await gnContext(
      'fixture',
      { action: 'context', query: 'service', token_budget: 4000 },
      runtime(root),
    );
    expect(explicit.budget).toMatchObject({ requestedTokens: 4000, effectiveBytes: 16000 });
  });

  it('keeps the first evidence from each category and reconstructs the compact context through cursors', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.mkdir(path.join(root, 'src'));
    const topSymbols = Array.from({ length: 18 }, (_, i) => ({
      nodeId: `Function:fn${i}`,
      name: `fn${i}`,
      filePath: `src/file${i}.ts`,
    }));
    for (let i = 0; i < topSymbols.length; i++)
      await fs.writeFile(
        path.join(root, 'src', `file${i}.ts`),
        `export function fn${i}() { return ${i}; }\n`,
      );
    exploreMock.mockResolvedValue({
      query: { original: 'fixture task', classified: { intent: 'nl-conceptual', confidence: 1 } },
      topProcesses: [],
      topSymbols,
      warnings: ['fixture diagnostic'],
      retrievalDiagnostics: { warnings: [] },
    });
    const testRuntime = runtime(root, async (_method, params: any) => {
      const index = Number(String(params.uid).split('fn')[1]);
      return {
        status: 'found',
        symbol: {
          uid: params.uid,
          name: `fn${index}`,
          kind: 'Function',
          filePath: `src/file${index}.ts`,
          startLine: 0,
          endLine: 0,
        },
        incoming: {
          CALLS: [
            {
              uid: `File:tests/file${index}.test.ts`,
              name: `file${index}.test.ts`,
              filePath: `tests/file${index}.test.ts`,
            },
          ],
        },
        outgoing: {},
        contextCompleteness: { truncated: false },
      };
    });
    const categories = ['files', 'symbols', 'relationships', 'tests', 'excerpts'] as const;
    const compact = await gnContext(
      'fixture',
      { action: 'context', query: 'fixture task' },
      testRuntime,
    );
    expect(compact.continuationCursor).toBeTruthy();
    expect((compact.warnings as string[]).join(' ')).toContain('fixture diagnostic');
    for (const key of categories)
      expect((compact[key] as unknown[]).length, key).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThanOrEqual(8000);
    const collected = Object.fromEntries(
      categories.map((key) => [key, [...(compact[key] as unknown[])]]),
    ) as Record<(typeof categories)[number], unknown[]>;
    let cursor = compact.continuationCursor as string | undefined;
    while (cursor) {
      const page = await gnContext('fixture', { action: 'context', cursor }, testRuntime);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8000);
      expect((page.warnings as string[]).join(' ')).toContain('fixture diagnostic');
      for (const key of categories)
        collected[key].push(...(Array.isArray(page[key]) ? (page[key] as unknown[]) : []));
      cursor = page.continuationCursor as string | undefined;
    }
    const large = await gnContext(
      'fixture',
      { action: 'context', query: 'fixture task', token_budget: 10000, budget_bytes: 40000 },
      testRuntime,
    );
    for (const key of categories) expect(collected[key]).toEqual(large[key]);
  });

  it('does not reuse committed source receipts for a workspace read, even at identical content', async () => {
    const root = await createRoot();
    const storage = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'ontoindex-test@example.invalid'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'OntoIndex Test'], { cwd: root });
    await fs.writeFile(path.join(root, 'same.ts'), 'export const value = true;\n');
    execFileSync('git', ['add', 'same.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    await fs.writeFile(
      path.join(storage, 'meta.json'),
      JSON.stringify({
        repoPath: root,
        lastCommit: commit,
        indexedAt: new Date().toISOString(),
        sourceProvenance: { kind: 'commit', head: commit, changedPathCount: 0 },
      }),
    );
    const repo = runtime(root, undefined, { storagePath: storage, lastCommit: commit });
    const committed = await gnContext(
      'fixture',
      {
        action: 'read',
        path: 'same.ts',
        format: 'full',
        read_mode: 'committed',
        track_reads: true,
      },
      repo,
    );
    const workspace = await gnContext(
      'fixture',
      {
        action: 'read',
        path: 'same.ts',
        format: 'full',
        read_mode: 'workspace',
        known_read_receipt: committed.readReceipt as string,
      },
      repo,
    );
    expect(workspace.status).not.toBe('unchanged');
    expect(workspace.lines).toEqual([{ line: 1, text: 'export const value = true;' }]);
  });

  it('uses independent file and test matches when graph retrieval fails', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.mkdir(path.join(root, 'src'));
    await fs.mkdir(path.join(root, 'tests'));
    await fs.writeFile(path.join(root, 'src', 'billing.ts'), 'export const billing = "invoice";\n');
    await fs.writeFile(
      path.join(root, 'tests', 'billing.spec.ts'),
      'test("invoice billing", () => {});\n',
    );
    exploreMock.mockRejectedValueOnce(new Error('graph unavailable'));
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'billing invoice', budget_bytes: 16000 },
      runtime(root),
    );
    expect(result.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'src/billing.ts', source: 'task-lexical-search' }),
      ]),
    );
    expect(result.tests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'tests/billing.spec.ts',
          source: 'task-lexical-search',
          reason: expect.stringContaining('not verified'),
        }),
      ]),
    );
    expect(result.graph).toMatchObject({ status: 'unavailable' });
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('Graph retrieval failed')]),
    );
  });

  it('validates action-specific inputs and supported contract version', () => {
    expect(() => validateContextParams({ action: 'context' })).toThrow('requires query');
    expect(() =>
      validateContextParams({ action: 'read', path: 'src/a.ts', format: 'symbol' }),
    ).toThrow('requires symbol');
    expect(() =>
      validateContextParams({
        action: 'read',
        path: 'src/a.ts',
        format: 'symbol',
        symbol_uid: 'Method:src/a.ts:A.run#0',
      }),
    ).not.toThrow();
    expect(() =>
      validateContextParams({
        action: 'read',
        path: 'src/a.ts',
        format: 'symbol',
        symbol: 'run',
        symbol_uid: 'uid',
      }),
    ).toThrow('not both');
    expect(() =>
      validateContextParams({
        action: 'read',
        path: 'src/a.ts',
        format: 'outline',
        track_reads: true,
      }),
    ).toThrow('require read format');
    expect(() =>
      validateContextParams({ action: 'context', query: 'x', known_read_receipt: 'receipt' }),
    ).toThrow('only supported');
    expect(() => validateContextParams({ action: 'changes' })).toThrow('exactly one');
    expect(() =>
      validateContextParams({ action: 'changes', snapshot_id: 'a', base_ref: 'main' }),
    ).toThrow('exactly one');
    expect(() =>
      validateContextParams({ action: 'read', path: 'src/a.ts', api_version: 2 }),
    ).toThrow('supported version is 1');
    expect(() =>
      validateContextParams({ action: 'read', path: 'src/a.ts', budget_bytes: 10 }),
    ).toThrow('budget_bytes');
    expect(() =>
      validateContextParams({ action: 'read', path: 'src/a.ts', token_budget: 255 }),
    ).toThrow('token_budget');
    expect(() =>
      validateContextParams({ action: 'read', path: 'src/a.ts', read_mode: 'committed' }),
    ).not.toThrow();
  });

  it('pins graph-backed reads to workspace or committed mode', async () => {
    const prepared = vi.fn(async (_repo, _options, operation) => operation());
    const backend = {
      ensureRepoInitialized: vi.fn(),
      withPreparedRepoRead: prepared,
      withCommittedGraphNotice: vi.fn(async (result) => result),
    };
    const repo = { id: 'fixture', name: 'fixture' } as never;
    const run = vi.fn(async () => ({ status: 'ok' }));

    await withPreparedSuperRead(
      'gn_context',
      { action: 'context' },
      repo,
      backend as never,
      { automaticWorkspace: true, committedRead: false },
      run,
    );
    expect(prepared).toHaveBeenLastCalledWith(
      repo,
      { needsRelationships: true, readMode: 'workspace' },
      expect.any(Function),
    );

    await withPreparedSuperRead(
      'gn_context',
      { action: 'read', format: 'symbol', read_mode: 'committed' },
      repo,
      backend as never,
      { automaticWorkspace: true, committedRead: true },
      run,
    );
    expect(prepared).toHaveBeenLastCalledWith(
      repo,
      { needsRelationships: true, readMode: 'committed' },
      expect.any(Function),
    );

    await withPreparedSuperRead(
      'gn_context',
      { action: 'read', format: 'full', read_mode: 'committed' },
      repo,
      backend as never,
      { automaticWorkspace: true, committedRead: true },
      run,
    );
    expect(prepared).toHaveBeenLastCalledWith(
      repo,
      { needsRelationships: true, readMode: 'committed' },
      expect.any(Function),
    );

    prepared.mockClear();
    await withPreparedSuperRead(
      'gn_context',
      { action: 'read', format: 'full', read_mode: 'workspace' },
      repo,
      backend as never,
      { automaticWorkspace: true, committedRead: false },
      run,
    );
    expect(prepared).not.toHaveBeenCalled();
    const root = await fs.realpath(await createRoot());
    const scopedRepo = { id: 'fixture', name: 'fixture', repoPath: root } as never;
    const cursor = (
      targets: Array<{ path: string; symbol?: string }>,
      readMode: 'workspace' | 'committed' = 'workspace',
    ) =>
      saveBatchRead({
        repoPath: root,
        targets,
        index: 0,
        readMode,
        memo: new Map(),
        cursors: new Map(),
      });
    await withPreparedSuperRead(
      'gn_context',
      { action: 'read', cursor: cursor([{ path: 'a' }, { path: 'b' }]) },
      scopedRepo,
      backend as never,
      { automaticWorkspace: true, committedRead: false },
      run,
    );
    expect(prepared).not.toHaveBeenCalled();
    await withPreparedSuperRead(
      'gn_context',
      { action: 'read', cursor: cursor([{ path: 'a', symbol: 'f' }]) },
      scopedRepo,
      backend as never,
      { automaticWorkspace: true, committedRead: false },
      run,
    );
    expect(prepared).toHaveBeenLastCalledWith(
      scopedRepo,
      { needsRelationships: true, readMode: 'workspace' },
      expect.any(Function),
    );
    await withPreparedSuperRead(
      'gn_context',
      { action: 'read', cursor: cursor([{ path: 'a' }], 'committed') },
      scopedRepo,
      backend as never,
      { automaticWorkspace: true, committedRead: false },
      run,
    );
    expect(prepared).toHaveBeenLastCalledWith(
      scopedRepo,
      { needsRelationships: true, readMode: 'committed' },
      expect.any(Function),
    );
    await expect(
      withPreparedSuperRead(
        'gn_context',
        { action: 'read', cursor: cursor([{ path: 'a' }], 'committed'), read_mode: 'workspace' },
        scopedRepo,
        backend as never,
        { automaticWorkspace: true, committedRead: false },
        run,
      ),
    ).rejects.toThrow('different read mode');
    const otherRoot = await fs.realpath(await createRoot());
    await expect(
      withPreparedSuperRead(
        'gn_context',
        { action: 'read', cursor: cursor([{ path: 'a' }]) },
        { id: 'other', repoPath: otherRoot } as never,
        backend as never,
        { automaticWorkspace: true, committedRead: false },
        run,
      ),
    ).rejects.toThrow('different repository');
  });

  it('reads source with line numbers, returns a versioned snapshot, and compares later edits', async () => {
    const root = await createRoot();
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const file = path.join(root, 'src', 'service.ts');
    await fs.writeFile(file, 'export const value = 1;\nexport const other = 2;\n');

    const read = await gnContext(
      'fixture',
      { action: 'read', path: 'src/service.ts', format: 'full' },
      runtime(root),
    );
    expect(read).toMatchObject({
      action: 'read',
      format: 'full',
      snapshotVersion: 1,
      provenance: { source: 'working-tree' },
      lines: [
        { line: 1, text: 'export const value = 1;' },
        { line: 2, text: 'export const other = 2;' },
      ],
    });
    expect(read.snapshotId).toMatch(/^ctx-read-v1-/);

    await fs.writeFile(file, 'export const value = 3;\nexport const other = 2;\n');
    const changes = await gnContext(
      'fixture',
      {
        action: 'changes',
        snapshot_id: read.snapshotId as string,
      },
      runtime(root),
    );
    expect(changes).toMatchObject({
      source: 'read-snapshot',
      changed: true,
      files: [
        {
          path: 'src/service.ts',
          status: 'modified',
          removed: ['export const value = 1;'],
          added: ['export const value = 3;'],
        },
      ],
    });
  });

  it('applies the estimated-token ceiling separately from the byte ceiling', async () => {
    const root = await createRoot();
    await fs.writeFile(path.join(root, 'small.ts'), 'export const value = 1;\n');
    const result = await gnContext(
      'fixture',
      {
        action: 'read',
        path: 'small.ts',
        format: 'full',
        budget_bytes: 20_000,
        token_budget: 256,
      },
      runtime(root),
    );
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    expect(result.budget).toMatchObject({
      requestedBytes: 20_000,
      requestedTokens: 256,
      effectiveBytes: 1_024,
      returnedBytes: bytes,
      estimatedTokens: Math.ceil(bytes / 4),
    });
    expect(bytes).toBeLessThanOrEqual(1_024);
  });

  it('keeps cursors available beyond 32 snapshots and refuses new snapshots when disk is full', async () => {
    const root = await createRoot();
    const lines = Array.from({ length: 240 }, (_, index) => `const value${index} = ${index};`);
    await fs.writeFile(path.join(root, 'first.ts'), `${lines.join('\n')}\n`);
    const first = await gnContext(
      'fixture',
      { action: 'read', path: 'first.ts', format: 'full', budget_bytes: 1_024 },
      runtime(root),
    );
    expect(first.continuationCursor).toBeTruthy();

    for (let index = 0; index < 32; index += 1) {
      const file = `small-${index}.ts`;
      await fs.writeFile(path.join(root, file), `const value${index} = ${index};\n`);
      const read = await gnContext(
        'fixture',
        { action: 'read', path: file, format: 'full' },
        runtime(root),
      );
      expect(read.snapshotId).toBeTruthy();
    }

    const actualCapacity = await fs.statfs(os.tmpdir());
    const statfs = vi.spyOn(fs, 'statfs').mockResolvedValue({ ...actualCapacity, bavail: 0 });
    try {
      await expect(
        gnContext('fixture', { action: 'read', path: 'small-0.ts', format: 'full' }, runtime(root)),
      ).rejects.toThrow('Insufficient temporary storage for source snapshot');
    } finally {
      statfs.mockRestore();
    }

    const next = await gnContext(
      'fixture',
      { action: 'read', cursor: first.continuationCursor as string, budget_bytes: 1_024 },
      runtime(root),
    );
    expect(next.lines).toBeDefined();
  });

  it('continues complete snapshot diffs beyond 80 changed lines', async () => {
    const root = await createRoot();
    const file = path.join(root, 'large-diff.ts');
    const before = Array.from({ length: 110 }, (_, index) => `before ${index}`);
    const after = Array.from({ length: 105 }, (_, index) => `after ${index}`);
    await fs.writeFile(file, `${before.join('\n')}\n`);

    const read = await gnContext(
      'fixture',
      { action: 'read', path: 'large-diff.ts', format: 'full' },
      runtime(root),
    );
    await fs.writeFile(file, `${after.join('\n')}\n`);
    let page = await gnContext(
      'fixture',
      {
        action: 'changes',
        snapshot_id: read.snapshotId as string,
        budget_bytes: 1_024,
      },
      runtime(root),
    );
    const removed: string[] = [];
    const added: string[] = [];
    let pages = 0;
    let cursor = page.continuationCursor as string | undefined;
    while (true) {
      const fileDiff = (page.files as Array<{ removed?: string[]; added?: string[] }>)[0];
      removed.push(...(fileDiff?.removed ?? []));
      added.push(...(fileDiff?.added ?? []));
      if (pages === 0) {
        expect((page.truncation as { changeLines: number }).changeLines).toBeGreaterThan(0);
      }
      pages += 1;
      if (!cursor) break;
      page = await gnContext(
        'fixture',
        { action: 'changes', cursor, budget_bytes: 1_024 },
        runtime(root),
      );
      cursor = page.continuationCursor as string | undefined;
      expect(pages).toBeLessThan(40);
    }

    expect(pages).toBeGreaterThan(1);
    expect(cursor).toBeUndefined();
    expect(removed).toEqual(before);
    expect(added).toEqual(after);
  });

  it('continues a changed long line without dropping or repeating any source bytes', async () => {
    const root = await createRoot();
    const file = path.join(root, 'long-diff.ts');
    const before = 'a'.repeat(600 * 1024);
    const after = 'b'.repeat(600 * 1024);
    await fs.writeFile(file, before);
    const read = await gnContext(
      'fixture',
      { action: 'read', path: 'long-diff.ts', format: 'full', budget_bytes: 1_024 },
      runtime(root),
    );
    await fs.writeFile(file, after);

    const snapshotPrefix = `ontoindex-context-read-${process.pid}-`;
    const snapshotsBeforeRejectedDiff = (await fs.readdir(os.tmpdir()))
      .filter((name) => name.startsWith(snapshotPrefix))
      .sort();
    const tooSmall = await gnContext(
      'fixture',
      {
        action: 'changes',
        snapshot_id: read.snapshotId as string,
        budget_bytes: 1_024,
        token_budget: 256,
      },
      runtime(root),
    ).catch((error: unknown) => error);
    expect(tooSmall).toBeInstanceOf(Error);
    const minimumBytes = Number(
      /minimum response is (\d+) bytes/.exec((tooSmall as Error).message)?.[1],
    );
    expect(minimumBytes).toBeGreaterThan(1_024);
    expect((tooSmall as Error).message).toContain('Increase budget_bytes and token_budget.');
    expect(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(snapshotPrefix)).sort(),
    ).toEqual(snapshotsBeforeRejectedDiff);

    let page = await gnContext(
      'fixture',
      {
        action: 'changes',
        snapshot_id: read.snapshotId as string,
        budget_bytes: 40_000,
        token_budget: 10_000,
      },
      runtime(root),
    );
    let cursor = page.continuationCursor as string | undefined;
    const removed: string[] = [];
    const added: string[] = [];
    let pages = 0;
    while (true) {
      const fileDiff = (
        page.files as Array<{
          removed?: Array<string | { text: string }>;
          added?: Array<string | { text: string }>;
        }>
      )[0];
      removed.push(
        ...(fileDiff?.removed ?? []).map((item) => (typeof item === 'string' ? item : item.text)),
      );
      added.push(
        ...(fileDiff?.added ?? []).map((item) => (typeof item === 'string' ? item : item.text)),
      );
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(40_000);
      if (!cursor) break;
      page = await gnContext(
        'fixture',
        { action: 'changes', cursor, budget_bytes: 40_000, token_budget: 10_000 },
        runtime(root),
      );
      cursor = page.continuationCursor as string | undefined;
      pages += 1;
      expect(pages).toBeLessThan(80);
    }

    expect(pages).toBeGreaterThan(1);
    expect(removed.join('')).toBe(before);
    expect(added.join('')).toBe(after);
    expect(page.truncation as { removedLines: number; addedLines: number }).toMatchObject({
      removedLines: 0,
      addedLines: 0,
    });
  });

  it('keeps disk-backed read cursors stable after workspace edits and allows cursor replay', async () => {
    const root = await createRoot();
    const file = path.join(root, 'stable.ts');
    const original = Array.from(
      { length: 240 },
      (_, index) => `const original${index} = ${index};`,
    );
    await fs.writeFile(file, `${original.join('\n')}\n`);
    const prefix = `ontoindex-context-read-${process.pid}-`;
    const before = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix)),
    );
    const first = await gnContext(
      'fixture',
      { action: 'read', path: 'stable.ts', format: 'full', budget_bytes: 1_024 },
      runtime(root),
    );
    const cursor = first.continuationCursor as string;
    expect(cursor).toMatch(/^ctx-read-page-v1-/);
    const created = (await fs.readdir(os.tmpdir())).filter(
      (name) => name.startsWith(prefix) && !before.has(name),
    );
    expect(created).toHaveLength(1);
    const directory = path.join(os.tmpdir(), created[0]);
    expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
    const snapshotFile = path.join(directory, 'source.bin');
    expect((await fs.stat(snapshotFile)).mode & 0o777).toBe(0o600);

    await fs.writeFile(file, 'const changedAfterFirstPage = true;\n');
    const repeated = await gnContext(
      'fixture',
      { action: 'read', cursor, budget_bytes: 1_024 },
      runtime(root),
    );
    const page = await gnContext(
      'fixture',
      { action: 'read', cursor, budget_bytes: 1_024 },
      runtime(root),
    );
    expect(repeated).toEqual(page);
    const returned = [
      ...(first.lines as Array<{ line: number; text: string }>),
      ...(page.lines as Array<{ line: number; text: string }>),
    ];
    let nextCursor = page.continuationCursor as string | undefined;
    while (nextCursor) {
      const next = await gnContext(
        'fixture',
        { action: 'read', cursor: nextCursor, budget_bytes: 1_024 },
        runtime(root),
      );
      returned.push(...(next.lines as Array<{ line: number; text: string }>));
      nextCursor = next.continuationCursor as string | undefined;
    }
    expect(returned.map(({ text }) => text)).toEqual(original);
  });

  it('keeps returned line ranges and omission counts accurate under the package budget', async () => {
    const root = await createRoot();
    const lines = Array.from(
      { length: 100 },
      (_, index) => `export const value${index} = ${index};`,
    );
    await fs.writeFile(path.join(root, 'large.ts'), `${lines.join('\n')}\n`);

    const result = await gnContext(
      'fixture',
      { action: 'read', path: 'large.ts', format: 'full', budget_bytes: 1_024 },
      runtime(root),
    );
    const returnedLines = result.lines as Array<{ line: number }>;
    const range = result.range as { endLine: number };

    expect(result.budget).toMatchObject({ truncated: true });
    expect((result.truncation as { omittedLines: number }).omittedLines).toBeGreaterThan(0);
    expect(range.endLine).toBe(returnedLines.at(-1)?.line);

    const collected = [...returnedLines];
    let cursor = result.continuationCursor as string | undefined;
    let pageCount = 1;
    while (cursor && pageCount < 60) {
      const page = await gnContext(
        'fixture',
        { action: 'read', cursor, budget_bytes: 1_024 },
        runtime(root),
      );
      collected.push(...(page.lines as Array<{ line: number }>));
      cursor = page.continuationCursor as string | undefined;
      pageCount += 1;
    }
    expect(cursor).toBeUndefined();
    expect(collected.map(({ line }) => line)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
  });

  it('pages a UTF-8 long line above 512 KiB without losing or splitting code points', async () => {
    const root = await createRoot();
    const file = path.join(root, 'long-line.ts');
    const source = 'é'.repeat(300_000);
    await fs.writeFile(file, source, 'utf8');
    const params = {
      action: 'read' as const,
      path: 'long-line.ts',
      format: 'full' as const,
      budget_bytes: 20_000,
      token_budget: 10_000,
    };
    let page = await gnContext('fixture', params, runtime(root));
    const parts = page.lines as Array<{
      line: number;
      text: string;
      part?: { index: number; byteOffset: number; continues: boolean };
    }>;
    const collected = [...parts];
    let cursor = page.continuationCursor as string | undefined;
    let pageCount = 1;
    while (cursor) {
      page = await gnContext(
        'fixture',
        { action: 'read', cursor, budget_bytes: 20_000, token_budget: 10_000 },
        runtime(root),
      );
      collected.push(...(page.lines as typeof parts));
      cursor = page.continuationCursor as string | undefined;
      pageCount += 1;
      expect(pageCount).toBeLessThan(200);
    }
    expect(pageCount).toBeGreaterThan(1);
    expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(20_000);
    expect(page.budget).toMatchObject({
      requestedBytes: 20_000,
      requestedTokens: 10_000,
      effectiveBytes: 20_000,
    });
    expect(collected.every((part) => part.line === 1 && part.part)).toBe(true);
    expect(collected.every((part, index) => part.part?.index === index)).toBe(true);
    expect(collected.every((part, index) => part.part?.byteOffset === index * 128)).toBe(true);
    expect(collected.at(-1)?.part?.continues).toBe(false);
    expect(collected.slice(0, -1).every((part) => part.part?.continues)).toBe(true);
    expect(collected.map((part) => part.text).join('')).toBe(source);
  });

  it('streams large workspace and committed sources under a bounded heap', async () => {
    const root = await createRoot();
    const storagePath = await createRoot();
    const filePath = 'large-source.ts';
    const absolutePath = path.join(root, filePath);
    const size = 80 * 1024 * 1024;
    const block = Buffer.alloc(1024 * 1024, 0x61);
    const output = await fs.open(absolutePath, 'w');
    const expectedHash = createHash('sha256');
    try {
      for (let offset = 0; offset < size; offset += block.byteLength) {
        const { bytesWritten } = await output.write(block, 0, block.byteLength, offset);
        expect(bytesWritten).toBe(block.byteLength);
        expectedHash.update(block);
      }
    } finally {
      await output.close();
    }
    const expectedSha256 = expectedHash.digest('hex');

    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'ontoindex-test@example.invalid'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'OntoIndex Test'], { cwd: root });
    execFileSync('git', ['add', filePath], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'large source fixture'], { cwd: root });
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    await fs.writeFile(
      path.join(storagePath, 'meta.json'),
      JSON.stringify({
        repoPath: root,
        lastCommit: commit,
        indexedAt: new Date().toISOString(),
        sourceProvenance: { kind: 'commit', head: commit, changedPathCount: 0 },
      }),
    );

    const worker = fileURLToPath(
      new URL('../../fixtures/context-large-read-worker.mjs', import.meta.url),
    );
    const runRead = (readMode: 'workspace' | 'committed') => {
      const stdout = execFileSync(
        process.execPath,
        ['--max-old-space-size=64', '--import', 'tsx', worker],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          timeout: 120_000,
          maxBuffer: 256 * 1024,
          env: {
            ...process.env,
            CONTEXT_READ_ROOT: root,
            CONTEXT_READ_PATH: filePath,
            CONTEXT_READ_MODE: readMode,
            CONTEXT_READ_COMMIT: commit,
            CONTEXT_READ_STORAGE_PATH: storagePath,
          },
        },
      );
      return JSON.parse(stdout.trim().split('\n').at(-1) as string) as {
        first: {
          provenance: { sha256: string; source: string; indexedCommit?: string };
          byteLength: number;
          totalLines: number;
          lines: Array<{ line: number; text: string }>;
        };
        next: {
          provenance: { sha256: string };
          lines: Array<{ line: number; text: string }>;
        };
        changesFirst: {
          continuationCursor: string;
          current: { sha256: string };
          truncation: { removedLines: number };
          files: Array<{
            removed: Array<{ text?: string; part?: { index: number; continues: boolean } }>;
          }>;
        };
        changesNext: {
          continuationCursor?: string;
          current: { sha256: string };
          files: Array<{
            removed: Array<{ text?: string; part?: { index: number; continues: boolean } }>;
          }>;
        };
        firstBytes: number;
        nextBytes: number;
        changesFirstBytes: number;
        changesNextBytes: number;
      };
    };

    for (const readMode of ['workspace', 'committed'] as const) {
      const pages = runRead(readMode);
      expect(pages.first.provenance).toMatchObject({
        source: readMode === 'committed' ? 'committed-index' : 'working-tree',
        sha256: expectedSha256,
        ...(readMode === 'committed' ? { indexedCommit: commit } : {}),
      });
      expect(pages.first.byteLength).toBe(size);
      expect(pages.first.totalLines).toBe(1);
      expect(pages.firstBytes).toBeLessThanOrEqual(1_024);
      expect(pages.nextBytes).toBeLessThanOrEqual(1_024);
      expect(pages.first.lines[0]).toMatchObject({ line: 1, text: 'a'.repeat(128) });
      expect(pages.next.lines[0]).toMatchObject({ line: 1, text: 'a'.repeat(128) });
      expect(pages.next.provenance.sha256).toBe(pages.first.provenance.sha256);
      expect(pages.changesFirstBytes).toBeLessThanOrEqual(4_096);
      expect(pages.changesNextBytes).toBeLessThanOrEqual(4_096);
      expect(pages.changesFirst.current.sha256).toBe(pages.changesNext.current.sha256);
      expect(pages.changesFirst.truncation.removedLines).toBeGreaterThan(0);
      expect(pages.changesFirst.files[0].removed[0]).toMatchObject({
        text: 'a'.repeat(128),
        part: { index: 0, continues: true },
      });
      expect(pages.changesNext.files[0].removed[0]?.part?.index).toBeGreaterThan(0);
      expect(pages.changesNext.files[0].removed[0]?.text).toBe('a'.repeat(128));
    }
  }, 240_000);

  it('collects each budgeted page of focused outline ranges', async () => {
    const root = await createRoot();
    await fs.writeFile(path.join(root, 'sample.ts'), 'function one() {}\nfunction two() {}\n');
    const fetch = vi.fn(async (_method, params: any) =>
      params.focus_offset === 0
        ? {
            symbols: [
              {
                uid: 'Function:sample.ts:one',
                name: 'one',
                type: 'Function',
                startLine: 0,
                endLine: 0,
              },
            ],
            next_focus_offset: 1,
          }
        : { symbols: [{ name: 'two', type: 'Function', startLine: 1, endLine: 1 }] },
    );
    const testRuntime = runtime(root, fetch);
    const result = await gnContext(
      'fixture',
      { action: 'read', path: 'sample.ts', format: 'outline', token_budget: 256 },
      testRuntime,
    );
    const symbols = [...(result.symbols as unknown[])];
    let cursor = result.continuationCursor as string | undefined;
    while (cursor) {
      const page = await gnContext(
        'fixture',
        { action: 'read', cursor, token_budget: 256 },
        testRuntime,
      );
      symbols.push(...(page.symbols as unknown[]));
      cursor = page.continuationCursor as string | undefined;
    }
    expect(symbols).toEqual([
      expect.objectContaining({ uid: 'Function:sample.ts:one', name: 'one' }),
      expect.objectContaining({ name: 'two' }),
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][1]).toMatchObject({ focus_offset: 1, token_budget: 256 });
  });

  it('streams outline and paginates large symbol reads above 4 MiB', async () => {
    const root = await createRoot();
    const file = path.join(root, 'large.ts');
    const source = 'é'.repeat(2_100_000);
    await fs.writeFile(file, source);
    const largeRuntime = runtime(root, async (method, params) => {
      if (method === 'repomap') {
        expect(params).toMatchObject({ focus: ['large.ts'], focus_only: true });
        return { symbols: [{ name: 'value', type: 'const', startLine: 0, endLine: 0 }] };
      }
      return {
        status: 'found',
        symbol: { name: 'value', kind: 'const', startLine: 0, endLine: 0 },
      };
    });

    const outline = await gnContext(
      'fixture',
      { action: 'read', path: 'large.ts', format: 'outline' },
      largeRuntime,
    );
    expect(outline).toMatchObject({
      status: 'found',
      byteLength: Buffer.byteLength(source),
      provenance: { source: 'working-tree' },
      symbols: [
        {
          source: 'working-tree',
          lines: [
            { line: 1, text: 'é'.repeat(64), part: { index: 0, byteOffset: 0, continues: true } },
            { line: 1, text: 'é'.repeat(64), part: { index: 1, byteOffset: 128, continues: true } },
          ],
          truncated: true,
        },
      ],
    });
    expect(outline.warnings).toContain(
      '1 outline excerpts omit source lines or long-line parts; use format=symbol or format=full to continue reading.',
    );

    const first = await gnContext(
      'fixture',
      { action: 'read', path: 'large.ts', format: 'symbol', symbol: 'value', budget_bytes: 1_024 },
      largeRuntime,
    );
    expect(first).toMatchObject({
      status: 'found',
      range: { startLine: 1, endLine: 1, source: 'indexed-symbol-range' },
      lines: [{ line: 1, text: 'é'.repeat(64), part: { index: 0, byteOffset: 0 } }],
    });
    const second = await gnContext(
      'fixture',
      { action: 'read', cursor: first.continuationCursor as string, budget_bytes: 1_024 },
      largeRuntime,
    );
    expect(second.lines).toContainEqual(
      expect.objectContaining({
        line: 1,
        text: 'é'.repeat(64),
        part: expect.objectContaining({
          index: expect.any(Number),
          byteOffset: expect.any(Number),
        }),
      }),
    );
    expect(
      (second.lines as Array<{ part?: { byteOffset?: number } }>)[0]?.part?.byteOffset,
    ).toBeGreaterThan(0);
  });

  it('returns binary files as paged base64 bytes and compares them by hash', async () => {
    const root = await createRoot();
    const file = path.join(root, 'binary.dat');
    const before = Buffer.alloc(1_024, 0x61);
    before[0] = 0;
    before[13] = 0xff;
    await fs.writeFile(file, before);
    const read = await gnContext(
      'fixture',
      { action: 'read', path: 'binary.dat', format: 'full', budget_bytes: 1_024 },
      runtime(root),
    );
    expect(read).toMatchObject({
      status: 'binary',
      binary: true,
      byteLength: before.byteLength,
      range: { startByte: 0, endByte: 128 },
      binaryChunks: [{ byteOffset: 0 }],
    });
    const chunks = [...(read.binaryChunks as Array<{ byteOffset: number; base64: string }>)];
    let cursor = read.continuationCursor as string | undefined;
    while (cursor) {
      const page = await gnContext(
        'fixture',
        { action: 'read', cursor, budget_bytes: 1_024 },
        runtime(root),
      );
      chunks.push(...(page.binaryChunks as typeof chunks));
      cursor = page.continuationCursor as string | undefined;
    }
    expect(chunks.map((chunk) => chunk.byteOffset)).toEqual([0, 128, 256, 384, 512, 640, 768, 896]);
    expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.base64, 'base64')))).toEqual(
      before,
    );

    const after = Buffer.from(before);
    after[100] = 0x62;
    await fs.writeFile(file, after);
    const changes = await gnContext(
      'fixture',
      { action: 'changes', snapshot_id: read.snapshotId as string },
      runtime(root),
    );
    expect(changes).toMatchObject({
      changed: true,
      files: [
        {
          binary: true,
          previousSha256: read.provenance && (read.provenance as { sha256: string }).sha256,
        },
      ],
    });
    expect((changes.files as Array<Record<string, unknown>>)[0]).not.toHaveProperty('removed');
  });

  it('reads the verified indexed commit and keeps committed context free of working-tree excerpts', async () => {
    const root = await createRoot();
    const storagePath = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'ontoindex-test@example.invalid'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'OntoIndex Test'], { cwd: root });
    await fs.writeFile(path.join(root, 'service.ts'), 'export const value = "committed";\n');
    execFileSync('git', ['add', 'service.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'indexed source'], { cwd: root });
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    await fs.writeFile(path.join(root, 'service.ts'), 'export const value = "workspace";\n');
    await fs.writeFile(
      path.join(storagePath, 'meta.json'),
      JSON.stringify({
        repoPath: root,
        lastCommit: commit,
        indexedAt: new Date().toISOString(),
        sourceProvenance: { kind: 'commit', head: commit, changedPathCount: 0 },
      }),
    );

    const repository = runtime(root, undefined, { storagePath, lastCommit: commit });
    const committed = await gnContext(
      'fixture',
      { action: 'read', path: 'service.ts', format: 'full', read_mode: 'committed' },
      repository,
    );
    const workspace = await gnContext(
      'fixture',
      { action: 'read', path: 'service.ts', format: 'full', read_mode: 'workspace' },
      repository,
    );
    expect(committed).toMatchObject({
      provenance: { source: 'committed-index', indexedCommit: commit },
      lines: [{ line: 1, text: 'export const value = "committed";' }],
    });
    expect(workspace).toMatchObject({
      provenance: { source: 'working-tree' },
      lines: [{ line: 1, text: 'export const value = "workspace";' }],
    });
    const batch = await gnContext(
      'fixture',
      { action: 'read', paths: ['missing.ts', 'service.ts'], read_mode: 'committed' },
      repository,
    );
    expect(batch).toMatchObject({
      partial: true,
      results: [
        { targetIndex: 0, error: { code: 'FILE_NOT_FOUND', field: 'path' } },
        { targetIndex: 1, provenance: { source: 'committed-index', indexedCommit: commit } },
      ],
    });
    const committedSymbol = await gnContext(
      'fixture',
      {
        action: 'read',
        path: 'service.ts',
        format: 'symbol',
        symbol: 'value',
        read_mode: 'committed',
      },
      runtime(
        root,
        async () => ({
          status: 'found',
          symbol: {
            name: 'value',
            kind: 'Variable',
            filePath: 'service.ts',
            startLine: 0,
            endLine: 0,
          },
        }),
        { storagePath, lastCommit: commit },
      ),
    );
    expect(committedSymbol).toMatchObject({
      provenance: { source: 'committed-index', indexedCommit: commit },
      lines: [{ line: 1, text: 'export const value = "committed";' }],
    });
    const committedOutline = await gnContext(
      'fixture',
      { action: 'read', path: 'service.ts', format: 'outline', read_mode: 'committed' },
      runtime(
        root,
        async () => ({
          symbols: [
            {
              name: 'value',
              type: 'Variable',
              startLine: 0,
              endLine: 0,
            },
          ],
        }),
        { storagePath, lastCommit: commit },
      ),
    );
    expect(committedOutline).toMatchObject({
      outlineSource: 'indexed-ranges-over-committed-source',
      symbols: [
        {
          source: 'committed-index',
          lines: [{ line: 1, text: 'export const value = "committed";' }],
        },
      ],
    });

    exploreMock.mockResolvedValue({
      query: { original: 'service', classified: { intent: 'nl-conceptual', confidence: 0.8 } },
      topProcesses: [],
      topSymbols: [{ nodeId: 'Function:service', name: 'service', filePath: 'service.ts' }],
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });
    const committedContext = await gnContext(
      'fixture',
      { action: 'context', query: 'service', read_mode: 'committed' },
      runtime(
        root,
        async () => ({
          status: 'found',
          symbol: { startLine: 0, endLine: 0, kind: 'Variable', filePath: 'service.ts' },
          incoming: {},
          outgoing: {},
        }),
        { storagePath, lastCommit: commit },
      ),
    );
    expect(committedContext).toMatchObject({
      graph: {
        source: 'committed-index',
        sourceProvenance: 'commit',
        indexedCommit: commit,
      },
      excerpts: [
        {
          path: 'service.ts',
          source: 'committed-index',
          indexedCommit: commit,
          content: '1: export const value = "committed";',
        },
      ],
    });
    const changes = await gnContext(
      'fixture',
      { action: 'changes', snapshot_id: committed.snapshotId as string },
      repository,
    );
    expect(changes).toMatchObject({
      base: { source: 'committed-index', indexedCommit: commit },
      current: { source: 'working-tree' },
    });
    await fs.writeFile(
      path.join(storagePath, 'meta.json'),
      JSON.stringify({
        repoPath: root,
        lastCommit: commit,
        indexedAt: new Date().toISOString(),
        sourceProvenance: { kind: 'working-tree', head: commit, changedPathCount: 1 },
      }),
    );
    const unverifiedCommittedContext = await gnContext(
      'fixture',
      { action: 'context', query: 'service', read_mode: 'committed' },
      runtime(
        root,
        async () => ({
          status: 'found',
          symbol: { startLine: 0, endLine: 0, kind: 'Variable', filePath: 'service.ts' },
          incoming: {},
          outgoing: {},
        }),
        { storagePath, lastCommit: commit },
      ),
    );
    expect(unverifiedCommittedContext).toMatchObject({
      graph: { source: 'unverified-indexed-source', sourceProvenance: 'unverified' },
      excerpts: [],
    });
    expect((unverifiedCommittedContext.warnings as string[]).join(' ')).toContain(
      'Committed source excerpts unavailable: index provenance does not verify',
    );
    await expect(
      gnContext(
        'fixture',
        { action: 'read', path: 'service.ts', format: 'full', read_mode: 'committed' },
        repository,
      ),
    ).rejects.toThrow('does not verify the exact indexed Git commit');
  });

  it('continues relationships and tests removed by the shared context budget', async () => {
    const root = await createRoot();
    exploreMock.mockResolvedValue({
      query: { original: 'service', classified: { intent: 'nl-conceptual', confidence: 0.8 } },
      topProcesses: [],
      topSymbols: [{ nodeId: 'Function:service', name: 'service', filePath: 'service.ts' }],
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });
    const related = Array.from({ length: 12 }, (_, index) => ({
      uid: `File:tests/related-${index}.test.ts`,
      name: `related-${index}.test.ts`,
      filePath: `tests/related-${index}.test.ts`,
    }));
    const contextReader = vi.fn(async () => ({
      status: 'found',
      symbol: { startLine: 0, endLine: 1, kind: 'Function', filePath: 'service.ts' },
      incoming: { CALLS: related },
      outgoing: {},
    }));
    const first = await gnContext(
      'fixture',
      { action: 'context', query: 'service', budget_bytes: 2_048 },
      runtime(root, contextReader),
    );
    expect(first.continuationCursor).toBeDefined();
    const relationships = [...(first.relationships as Array<{ uid: string }>)];
    const tests = [...(first.tests as Array<{ path: string }>)];
    let cursor = first.continuationCursor as string | undefined;
    let pages = 1;
    while (cursor && pages < 20) {
      const page = await gnContext(
        'fixture',
        { action: 'context', cursor, budget_bytes: 2_048 },
        runtime(root, contextReader),
      );
      relationships.push(...(page.relationships as Array<{ uid: string }>));
      tests.push(...(page.tests as Array<{ path: string }>));
      cursor = page.continuationCursor as string | undefined;
      pages += 1;
    }
    expect(cursor).toBeUndefined();
    expect(new Set(relationships.map(({ uid }) => uid)).size).toBe(12);
    expect(new Set(tests.map(({ path }) => path)).size).toBe(12);
    expect(contextReader).toHaveBeenCalledOnce();
  });

  it('keeps more than sixteen active context continuation cursors', async () => {
    const root = await createRoot();
    exploreMock.mockResolvedValue({
      query: { original: 'controlled fixture', classified: { intent: 'nl-conceptual' } },
      topProcesses: Array.from({ length: 60 }, (_, index) => ({
        name: `fixture-process-${index}`,
        relevanceScore: 0.5,
        keySymbols: [],
      })),
      topSymbols: [],
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });
    const prefix = `ontoindex-context-pages-${process.pid}-`;
    const before = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix)),
    );
    const cursors: string[] = [];

    for (let index = 0; index < 17; index += 1) {
      const page = await gnContext(
        'fixture',
        { action: 'context', query: `controlled fixture ${index}`, budget_bytes: 2_048 },
        runtime(root),
      );
      expect(page.continuationCursor).toBeTypeOf('string');
      cursors.push(page.continuationCursor as string);
    }

    const after = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix));
    expect(after.filter((name) => !before.has(name))).toHaveLength(17);
    const firstContinuation = await gnContext(
      'fixture',
      { action: 'context', cursor: cursors[0], budget_bytes: 2_048 },
      runtime(root),
    );
    expect(Array.isArray(firstContinuation.topProcesses)).toBe(true);
    expect((firstContinuation.topProcesses as unknown[]).length).toBeGreaterThan(0);
    expect(firstContinuation.continuationCursor).toBeTypeOf('string');
  });

  it('rejects new package spools when temporary storage is low and keeps old cursors', async () => {
    const root = await createRoot();
    exploreMock.mockResolvedValue({
      query: { original: 'controlled fixture', classified: { intent: 'nl-conceptual' } },
      topProcesses: Array.from({ length: 40 }, (_, index) => ({
        name: `fixture-process-${index}`,
        relevanceScore: 0.5,
        keySymbols: [],
      })),
      topSymbols: [],
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });
    const first = await gnContext(
      'fixture',
      { action: 'context', query: 'controlled first package', budget_bytes: 2_048 },
      runtime(root),
    );
    expect(first.continuationCursor).toBeTypeOf('string');

    const capacity = await fs.statfs(os.tmpdir());
    const statfs = vi.spyOn(fs, 'statfs').mockResolvedValue({ ...capacity, bavail: 0 });
    try {
      await expect(
        gnContext(
          'fixture',
          { action: 'context', query: 'controlled second package', budget_bytes: 2_048 },
          runtime(root),
        ),
      ).rejects.toThrow('Insufficient temporary storage for gn_context continuation package');
    } finally {
      statfs.mockRestore();
    }

    const continued = await gnContext(
      'fixture',
      { action: 'context', cursor: first.continuationCursor as string, budget_bytes: 2_048 },
      runtime(root),
    );
    expect(Array.isArray(continued.topProcesses)).toBe(true);
    expect((continued.topProcesses as unknown[]).length).toBeGreaterThan(0);
  });

  it('cleans an ENOSPC package spool and keeps existing cursors', async () => {
    const root = await createRoot();
    exploreMock.mockResolvedValue({
      query: { original: 'controlled fixture', classified: { intent: 'nl-conceptual' } },
      topProcesses: Array.from({ length: 40 }, (_, index) => ({
        name: `fixture-process-${index}`,
        relevanceScore: 0.5,
        keySymbols: [],
      })),
      topSymbols: [],
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });
    const prefix = `ontoindex-context-pages-${process.pid}-`;
    const before = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix)),
    );
    const first = await gnContext(
      'fixture',
      { action: 'context', query: 'controlled first package', budget_bytes: 2_048 },
      runtime(root),
    );
    expect(first.continuationCursor).toBeTypeOf('string');

    const openOriginal = fs.open.bind(fs) as (...args: any[]) => Promise<any>;
    const noSpace = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const handle = await openOriginal(...args);
      if (!String(args[0]).startsWith(path.join(os.tmpdir(), prefix))) return handle;
      if (path.extname(String(args[0])) !== '.ndjson') return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'write')
            return async () => {
              throw noSpace;
            };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
    try {
      await expect(
        gnContext(
          'fixture',
          { action: 'context', query: 'controlled second package', budget_bytes: 2_048 },
          runtime(root),
        ),
      ).rejects.toThrow(
        'Temporary storage ran out of space while writing the gn_context continuation package',
      );
    } finally {
      openSpy.mockRestore();
    }

    const current = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix));
    expect(current.filter((name) => !before.has(name))).toHaveLength(1);
    const continued = await gnContext(
      'fixture',
      { action: 'context', cursor: first.continuationCursor as string, budget_bytes: 2_048 },
      runtime(root),
    );
    expect((continued.topProcesses as unknown[]).length).toBeGreaterThan(0);
  });

  it('extends package continuation idle TTL whenever a cursor is used', async () => {
    const root = await createRoot();
    exploreMock.mockResolvedValue({
      query: { original: 'controlled fixture', classified: { intent: 'nl-conceptual' } },
      topProcesses: Array.from({ length: 80 }, (_, index) => ({
        name: `fixture-process-${index}`,
        relevanceScore: 0.5,
        keySymbols: [],
      })),
      topSymbols: [],
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });
    const prefix = `ontoindex-context-pages-${process.pid}-`;
    const before = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix)),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const first = await gnContext(
        'fixture',
        { action: 'context', query: 'controlled fixture', budget_bytes: 2_048 },
        runtime(root),
      );
      const created = (await fs.readdir(os.tmpdir())).filter(
        (name) => name.startsWith(prefix) && !before.has(name),
      );
      expect(created).toHaveLength(1);
      const directory = path.join(os.tmpdir(), created[0]);

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1_000);
      const continued = await gnContext(
        'fixture',
        { action: 'context', cursor: first.continuationCursor as string, budget_bytes: 2_048 },
        runtime(root),
      );
      expect(continued.continuationCursor).toBeTypeOf('string');

      await vi.advanceTimersByTimeAsync(2_000);
      const afterOriginalExpiry = await gnContext(
        'fixture',
        {
          action: 'context',
          cursor: continued.continuationCursor as string,
          budget_bytes: 2_048,
        },
        runtime(root),
      );
      expect(afterOriginalExpiry.continuationCursor).toBeTypeOf('string');
      expect(
        await fs
          .stat(directory)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1_000);
      expect(
        await fs
          .stat(directory)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(1_001);
      await vi.waitFor(async () =>
        expect(await fs.stat(directory).catch(() => undefined)).toBeUndefined(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads bounded context excerpts from large source snapshots with provenance', async () => {
    const root = await createRoot();
    const source = 'é'.repeat(2_100_000);
    await fs.writeFile(path.join(root, 'large.ts'), source);
    exploreMock.mockResolvedValue({
      query: { original: 'value', classified: { intent: 'nl-conceptual', confidence: 0.8 } },
      topProcesses: [],
      topSymbols: [{ nodeId: 'Function:value', name: 'value', filePath: 'large.ts' }],
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });

    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'value' },
      runtime(root, async () => ({
        status: 'found',
        symbol: { name: 'value', kind: 'Function', startLine: 0, endLine: 0 },
        incoming: {},
        outgoing: {},
      })),
    );

    expect(result.excerpts).toEqual([
      expect.objectContaining({
        path: 'large.ts',
        source: 'working-tree',
        line: 1,
        part: { index: 0, byteOffset: 0, continues: true },
        content: `1: ${'é'.repeat(64)}`,
        truncated: true,
      }),
      expect.objectContaining({
        path: 'large.ts',
        source: 'working-tree',
        line: 1,
        part: { index: 1, byteOffset: 128, continues: true },
        content: `1: ${'é'.repeat(64)}`,
        truncated: true,
      }),
    ]);
    expect(result.warnings).toContain(
      'Context excerpt on a long source line was capped for large.ts; use gn_context(action: "read", format: "full") to continue.',
    );
  });

  it('rejects traversal, sensitive paths, and symlinks that escape the repository', async () => {
    const root = await createRoot();
    const outside = await createRoot();
    await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'outside.txt'));

    await expect(
      gnContext(
        'fixture',
        { action: 'read', path: '../outside.txt', format: 'full' },
        runtime(root),
      ),
    ).rejects.toThrow('Unsafe or sensitive');
    await expect(
      gnContext('fixture', { action: 'read', path: '.env', format: 'full' }, runtime(root)),
    ).rejects.toThrow('Unsafe or sensitive');
    await expect(
      gnContext('fixture', { action: 'read', path: 'outside.txt', format: 'full' }, runtime(root)),
    ).rejects.toThrow('outside the repository');
  });

  it('reports the executed vector lane and available embeddings without an unknown warning', async () => {
    const root = await createRoot();
    exploreMock.mockResolvedValue({
      query: {
        original: 'search behavior',
        classified: { intent: 'nl-conceptual', confidence: 0.8 },
      },
      topProcesses: [],
      topSymbols: [],
      warnings: [],
      retrievalDiagnostics: {
        warnings: [],
        embeddings: { status: 'available' },
        lanes: [
          { name: 'vector', executed: true, candidateCount: 0, emittedCount: 0, warnings: [] },
        ],
      },
    });
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'search behavior' },
      runtime(root),
    );
    expect(result.capabilities).toMatchObject({
      embeddings: 'available',
      retrievalSources: ['vector'],
    });
    expect((result.warnings as string[]).join(' ')).not.toContain(
      'Embedding availability was not reported',
    );
  });

  it('keeps the first packet explicit when embeddings are absent', async () => {
    const root = await createRoot();
    exploreMock.mockResolvedValue({
      query: {
        original: 'search behavior',
        classified: { intent: 'nl-conceptual', confidence: 0.8 },
      },
      topProcesses: [],
      topSymbols: [],
      warnings: [],
      retrievalDiagnostics: {
        warnings: [],
        embeddings: { status: 'unavailable', reason: 'No indexed embeddings.' },
        lanes: [
          { name: 'lexical', executed: true, candidateCount: 0, emittedCount: 0, warnings: [] },
          { name: 'vector', executed: true, candidateCount: 0, emittedCount: 0, warnings: [] },
          { name: 'graph', executed: false, candidateCount: 0, emittedCount: 0, warnings: [] },
        ],
      },
    });
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'search behavior' },
      runtime(root),
    );
    expect(result.capabilities).toMatchObject({
      embeddings: 'unavailable',
      embeddingsReason: 'No indexed embeddings.',
      retrievalSources: ['lexical', 'vector'],
    });
  });

  it('returns ranked graph evidence, related tests, excerpts, and an honest missing-embeddings state', async () => {
    const root = await createRoot();
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'src', 'service.ts'),
      'export function service() {\n  return true;\n}\n',
    );
    exploreMock.mockResolvedValue({
      query: {
        original: 'service behavior',
        classified: { intent: 'nl-conceptual', confidence: 0.8 },
      },
      topProcesses: [],
      topSymbols: [
        {
          nodeId: 'Function:service',
          name: 'service',
          filePath: 'src/service.ts',
          cluster: '',
          coChangedFiles: [],
        },
      ],
      warnings: [],
      retrievalDiagnostics: {
        warnings: ['Embeddings unavailable; typed retrieval downgraded vector lanes.'],
      },
    });
    const contextReader = vi.fn(async () => ({
      status: 'found',
      symbol: {
        uid: 'Function:service',
        name: 'service',
        kind: 'Function',
        filePath: 'src/service.ts',
        startLine: 0,
        endLine: 2,
      },
      incoming: {
        CALLS: [
          {
            uid: 'File:tests/service.test.ts',
            name: 'service.test.ts',
            filePath: 'tests/service.test.ts',
          },
        ],
      },
      outgoing: {},
      contextCompleteness: { truncated: false },
    }));
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'service behavior' },
      runtime(root, contextReader),
    );

    expect(result).toMatchObject({
      graph: { status: 'available', indexedCommit: 'abc123' },
      capabilities: { embeddings: 'unavailable', embeddingsRequired: false },
      files: [{ path: 'src/service.ts', rank: 1 }],
      symbols: [
        {
          name: 'service',
          path: 'src/service.ts',
          startLine: 1,
          endLine: 3,
          calls: { status: 'found', incoming: 1, outgoing: 0 },
        },
      ],
      tests: [{ path: 'tests/service.test.ts', symbol: 'service' }],
      excerpts: [{ path: 'src/service.ts', source: 'working-tree' }],
    });
    expect((result.relationships as unknown[]).length).toBe(1);
    expect((result.warnings as string[]).join(' ')).toContain('Embeddings unavailable');
    expect((result.excerpts as Array<{ startLine: number; endLine: number }>)[0]).toMatchObject({
      startLine: 1,
      endLine: 3,
    });
    expect(contextReader).toHaveBeenCalledOnce();
  });

  it('distinguishes found, none_found, unknown, and truncated call evidence per symbol', async () => {
    const root = await createRoot();
    const symbols = ['none', 'found', 'unknown', 'truncated'].map((name) => ({
      nodeId: `Function:${name}`,
      name,
      filePath: `src/${name}.ts`,
    }));
    exploreMock.mockResolvedValue({
      query: {
        original: 'call evidence',
        classified: { intent: 'nl-conceptual', confidence: 0.8 },
      },
      topProcesses: [],
      topSymbols: symbols,
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });
    const callTarget = {
      uid: 'Function:caller',
      name: 'caller',
      filePath: 'src/caller.ts',
    };
    const contextReader = vi.fn(async (_method: string, params: unknown) => {
      const uid = (params as { uid: string }).uid;
      if (uid === 'Function:unknown') throw new Error('graph context unavailable');
      if (uid === 'Function:found') {
        return {
          status: 'found',
          incoming: { CALLS: [callTarget] },
          outgoing: {},
          contextCompleteness: { truncated: false },
        };
      }
      if (uid === 'Function:truncated') {
        return {
          status: 'found',
          incoming: { CALLS: [callTarget] },
          outgoing: {},
          contextCompleteness: { truncated: true },
        };
      }
      return {
        status: 'found',
        incoming: {},
        outgoing: {},
        contextCompleteness: { truncated: false },
      };
    });

    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'call evidence' },
      runtime(root, contextReader as ContextRuntime['callTool']),
    );
    const calls = (result.symbols as Array<{ uid: string; calls: { status: string } }>).map(
      (symbol) => [symbol.uid, symbol.calls.status],
    );
    expect(calls).toHaveLength(4);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['Function:none', 'none_found'],
        ['Function:found', 'found'],
        ['Function:unknown', 'unknown'],
        ['Function:truncated', 'truncated'],
      ]),
    );
    expect((result.warnings as string[]).join(' ')).toContain(
      'Symbol context unavailable for unknown',
    );
  });

  it('compares a requested Git base and includes safe untracked source', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'ontoindex-test@example.invalid'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'OntoIndex Test'], { cwd: root });
    await fs.writeFile(path.join(root, 'tracked.ts'), 'export const value = 1;\n');
    execFileSync('git', ['add', 'tracked.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    await fs.writeFile(path.join(root, 'tracked.ts'), 'export const value = 2;\n');
    await fs.writeFile(path.join(root, 'new.ts'), 'export const created = true;\n');

    const result = await gnContext(
      'fixture',
      { action: 'changes', base_ref: 'HEAD' },
      runtime(root),
    );
    expect(result).toMatchObject({
      source: 'git-base',
      current: { worktreeIncluded: true, untrackedFilesIncluded: true },
    });
    expect(result.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'tracked.ts',
          status: 'M',
          patch: expect.stringContaining('+export const value = 2;'),
        }),
        expect.objectContaining({
          path: 'new.ts',
          status: 'added',
          patch: expect.stringContaining('+export const created = true;'),
        }),
      ]),
    );

    const filtered = await gnContext(
      'fixture',
      { action: 'changes', base_ref: 'HEAD', path: 'new.ts' },
      runtime(root),
    );
    expect(filtered).toMatchObject({
      current: { untrackedPathFilterApplied: true, untrackedFilesIncluded: true },
      files: [{ path: 'new.ts', status: 'added' }],
    });
    expect(
      (filtered.files as Array<{ path: string }>).map(({ path: filePath }) => filePath),
    ).toEqual(['new.ts']);
  });

  it('prunes dead-process spools and preserves spools with a live owner PID', async () => {
    const root = await createRoot();
    const deadPid = 0x7fffffff;
    const orphan = await fs.mkdtemp(
      path.join(os.tmpdir(), `ontoindex-context-changes-${deadPid}-unknown-`),
    );
    const reusedPid = await fs.mkdtemp(
      path.join(os.tmpdir(), `ontoindex-context-changes-${process.pid}-${'0'.repeat(16)}-`),
    );
    const orphanPages = await fs.mkdtemp(
      path.join(os.tmpdir(), `ontoindex-context-pages-${deadPid}-unknown-`),
    );
    const orphanRead = await fs.mkdtemp(
      path.join(os.tmpdir(), `ontoindex-context-read-${deadPid}-unknown-`),
    );
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    const childPid = child.pid;
    expect(childPid).toBeTruthy();
    const live = await fs.mkdtemp(
      path.join(os.tmpdir(), `ontoindex-context-changes-${childPid}-unknown-`),
    );
    await Promise.all([
      fs.chmod(orphan, 0o700),
      fs.chmod(reusedPid, 0o700),
      fs.chmod(orphanPages, 0o700),
      fs.chmod(orphanRead, 0o700),
      fs.chmod(live, 0o700),
    ]);
    await Promise.all([
      fs.writeFile(path.join(orphan, 'patches.bin'), 'private orphan'),
      fs.writeFile(path.join(reusedPid, 'patches.bin'), 'reused PID orphan'),
      fs.writeFile(path.join(orphanPages, 'lines.ndjson'), 'private page data'),
      fs.writeFile(path.join(orphanRead, 'source.bin'), 'private source data'),
      fs.writeFile(path.join(live, 'patches.bin'), 'active spool'),
    ]);

    try {
      await expect(
        gnContext('fixture', { action: 'read', path: 'missing.ts' }, runtime(root)),
      ).rejects.toThrow('ENOENT');
      await expect(fs.stat(orphan)).rejects.toThrow();
      await expect(fs.stat(reusedPid)).rejects.toThrow();
      await expect(fs.stat(orphanPages)).rejects.toThrow();
      await expect(fs.stat(orphanRead)).rejects.toThrow();
      expect((await fs.stat(live)).isDirectory()).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      await fs.rm(orphan, { recursive: true, force: true });
      await fs.rm(reusedPid, { recursive: true, force: true });
      await fs.rm(orphanPages, { recursive: true, force: true });
      await fs.rm(orphanRead, { recursive: true, force: true });
      await fs.rm(live, { recursive: true, force: true });
    }
  });

  it('removes first-page spool state when the patch part cannot fit', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'ontoindex-test@example.invalid'], {
      cwd: root,
    });
    execFileSync('git', ['config', 'user.name', 'OntoIndex Test'], { cwd: root });
    await fs.writeFile(path.join(root, 'base.ts'), 'export const base = true;\n');
    execFileSync('git', ['add', 'base.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });

    const nestedPath = path.join(
      root,
      ...Array.from({ length: 3 }, () => `d${'x'.repeat(175)}`),
      'new-file.ts',
    );
    await fs.mkdir(path.dirname(nestedPath), { recursive: true });
    await fs.writeFile(nestedPath, 'export const value = true;\n');

    for (let attempt = 0; attempt < 17; attempt += 1) {
      await expect(
        gnContext(
          'fixture',
          { action: 'changes', base_ref: 'HEAD', budget_bytes: 1_024 },
          runtime(root),
        ),
      ).rejects.toThrow('cannot fit within budget_bytes=1024');
    }
  });

  it('expires an idle changes spool without another MCP request', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'ontoindex-test@example.invalid'], {
      cwd: root,
    });
    execFileSync('git', ['config', 'user.name', 'OntoIndex Test'], { cwd: root });
    const lines = Array.from(
      { length: 200 },
      (_, index) => `export const value${index} = ${index};`,
    );
    await fs.writeFile(path.join(root, 'large.ts'), `${lines.join('\n')}\n`);
    execFileSync('git', ['add', 'large.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'large.ts'),
      `${lines.map((line) => `${line} + 1`).join('\n')}\n`,
    );

    const prefix = `ontoindex-context-changes-${process.pid}-`;
    const before = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix)),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const result = await gnContext(
        'fixture',
        { action: 'changes', base_ref: 'HEAD', budget_bytes: 4_096 },
        runtime(root),
      );
      expect(result.continuationCursor).toBeTruthy();
      const after = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix));
      const created = after.filter((name) => !before.has(name));
      expect(created).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 1);
      const spoolDirectory = path.join(os.tmpdir(), created[0]);
      let exists = true;
      for (let attempt = 0; attempt < 20 && exists; attempt += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        exists = await fs
          .stat(spoolDirectory)
          .then(() => true)
          .catch(() => false);
      }
      expect(exists).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('extends Git change cursor TTL after use and prunes at the renewed expiry', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'ontoindex-test@example.invalid'], {
      cwd: root,
    });
    execFileSync('git', ['config', 'user.name', 'OntoIndex Test'], { cwd: root });
    const lines = Array.from(
      { length: 200 },
      (_, index) => `export const value${index} = "${'a'.repeat(80)}";`,
    );
    await fs.writeFile(path.join(root, 'large.ts'), `${lines.join('\n')}\n`);
    execFileSync('git', ['add', 'large.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'large.ts'),
      `${lines.map((line) => line.replaceAll('a', 'b')).join('\n')}\n`,
    );

    const prefix = `ontoindex-context-changes-${process.pid}-`;
    const before = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix)),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const first = await gnContext(
        'fixture',
        { action: 'changes', base_ref: 'HEAD', budget_bytes: 2_048 },
        runtime(root),
      );
      const created = (await fs.readdir(os.tmpdir())).filter(
        (name) => name.startsWith(prefix) && !before.has(name),
      );
      expect(created).toHaveLength(1);
      const directory = path.join(os.tmpdir(), created[0]);

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1_000);
      const continued = await gnContext(
        'fixture',
        { action: 'changes', cursor: first.continuationCursor as string, budget_bytes: 2_048 },
        runtime(root),
      );
      expect(continued.continuationCursor).toBeTypeOf('string');

      await vi.advanceTimersByTimeAsync(2_000);
      const afterOriginalExpiry = await gnContext(
        'fixture',
        {
          action: 'changes',
          cursor: continued.continuationCursor as string,
          budget_bytes: 2_048,
        },
        runtime(root),
      );
      expect(afterOriginalExpiry.continuationCursor).toBeTypeOf('string');
      expect(
        await fs
          .stat(directory)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1_000);
      expect(
        await fs
          .stat(directory)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(1_001);
      await vi.waitFor(async () =>
        expect(await fs.stat(directory).catch(() => undefined)).toBeUndefined(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects Git spool creation when available temporary storage is insufficient', async () => {
    const root = await createRoot();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'ontoindex-test@example.invalid'], {
      cwd: root,
    });
    execFileSync('git', ['config', 'user.name', 'OntoIndex Test'], { cwd: root });
    const lines = Array.from(
      { length: 40 },
      (_, index) => `export const value${index} = "${'a'.repeat(100)}";`,
    );
    await fs.writeFile(path.join(root, 'large.ts'), `${lines.join('\n')}\n`);
    execFileSync('git', ['add', 'large.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'large.ts'),
      `${lines.map((line) => line.replaceAll('a', 'b')).join('\n')}\n`,
    );

    const first = await gnContext(
      'fixture',
      { action: 'changes', base_ref: 'HEAD', budget_bytes: 2_048 },
      runtime(root),
    );
    expect(first.continuationCursor).toBeTypeOf('string');

    const capacity = await fs.statfs(os.tmpdir());
    const statfs = vi.spyOn(fs, 'statfs').mockResolvedValue({ ...capacity, bavail: 0 });
    try {
      await expect(
        gnContext(
          'fixture',
          { action: 'changes', base_ref: 'HEAD', budget_bytes: 2_048 },
          runtime(root),
        ),
      ).rejects.toThrow('Insufficient temporary storage for Git changes spool');
    } finally {
      statfs.mockRestore();
    }

    const continued = await gnContext(
      'fixture',
      { action: 'changes', cursor: first.continuationCursor as string, budget_bytes: 2_048 },
      runtime(root),
    );
    expect(continued.files).toBeDefined();
  });

  it('expires a read continuation spool without another MCP request', async () => {
    const root = await createRoot();
    await fs.writeFile(
      path.join(root, 'paged.ts'),
      `${Array.from({ length: 240 }, (_, index) => `const value${index} = ${index};`).join('\n')}\n`,
    );
    const snapshotPrefix = `ontoindex-context-read-${process.pid}-`;
    const snapshotsBefore = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(snapshotPrefix)),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const result = await gnContext(
        'fixture',
        { action: 'read', path: 'paged.ts', format: 'full', budget_bytes: 1_024 },
        runtime(root),
      );
      const createdSnapshots = (await fs.readdir(os.tmpdir())).filter(
        (name) => name.startsWith(snapshotPrefix) && !snapshotsBefore.has(name),
      );
      expect(createdSnapshots).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 1);
      const snapshotDirectory = path.join(os.tmpdir(), createdSnapshots[0]);
      await vi.waitFor(async () =>
        expect(await fs.stat(snapshotDirectory).catch(() => undefined)).toBeUndefined(),
      );
      await expect(
        gnContext(
          'fixture',
          { action: 'read', cursor: result.continuationCursor as string, budget_bytes: 1_024 },
          runtime(root),
        ),
      ).rejects.toThrow('unknown or expired');
      await expect(
        gnContext(
          'fixture',
          { action: 'changes', snapshot_id: result.snapshotId as string },
          runtime(root),
        ),
      ).rejects.toThrow('unknown or expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('extends read snapshot expiry when a cursor is used before its idle TTL', async () => {
    const root = await createRoot();
    await fs.writeFile(
      path.join(root, 'renewed.ts'),
      `${Array.from({ length: 240 }, (_, index) => `const value${index} = ${index};`).join('\n')}\n`,
    );
    const prefix = `ontoindex-context-read-${process.pid}-`;
    const before = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix)),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const first = await gnContext(
        'fixture',
        { action: 'read', path: 'renewed.ts', format: 'full', budget_bytes: 1_024 },
        runtime(root),
      );
      const created = (await fs.readdir(os.tmpdir())).filter(
        (name) => name.startsWith(prefix) && !before.has(name),
      );
      expect(created).toHaveLength(1);
      const directory = path.join(os.tmpdir(), created[0]);

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1_000);
      const continued = await gnContext(
        'fixture',
        { action: 'read', cursor: first.continuationCursor as string, budget_bytes: 1_024 },
        runtime(root),
      );
      expect(continued.lines).toBeDefined();

      await vi.advanceTimersByTimeAsync(2_000);
      const afterOriginalExpiry = await gnContext(
        'fixture',
        {
          action: 'read',
          cursor: continued.continuationCursor as string,
          budget_bytes: 1_024,
        },
        runtime(root),
      );
      expect(afterOriginalExpiry.lines).toBeDefined();
      expect(
        await fs
          .stat(directory)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1_000);
      expect(
        await fs
          .stat(directory)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(1_001);
      await vi.waitFor(async () =>
        expect(await fs.stat(directory).catch(() => undefined)).toBeUndefined(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a snapshot while a page read is active beyond its TTL', async () => {
    const root = await createRoot();
    await fs.writeFile(
      path.join(root, 'active.ts'),
      `${Array.from({ length: 240 }, (_, index) => `const value${index} = ${index};`).join('\n')}\n`,
    );
    const prefix = `ontoindex-context-read-${process.pid}-`;
    const before = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix)),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let releaseRead!: () => void;
    let reportReadStarted!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const readStarted = new Promise<void>((resolve) => {
      reportReadStarted = resolve;
    });
    const openOriginal = fs.open.bind(fs) as (...args: any[]) => Promise<any>;
    const openSpy = vi.spyOn(fs, 'open');
    try {
      const first = await gnContext(
        'fixture',
        { action: 'read', path: 'active.ts', format: 'full', budget_bytes: 1_024 },
        runtime(root),
      );
      const created = (await fs.readdir(os.tmpdir())).filter(
        (name) => name.startsWith(prefix) && !before.has(name),
      );
      expect(created).toHaveLength(1);
      const sourcePath = path.join(os.tmpdir(), created[0], 'source.bin');
      let blocked = false;
      openSpy.mockImplementation(async (...args: any[]) => {
        const handle = await openOriginal(...args);
        if (String(args[0]) !== sourcePath) return handle;
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'read')
              return async (...readArgs: any[]) => {
                if (!blocked) {
                  blocked = true;
                  reportReadStarted();
                  await readGate;
                }
                return Reflect.apply(target.read, target, readArgs);
              };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });

      const pending = gnContext(
        'fixture',
        { action: 'read', cursor: first.continuationCursor as string, budget_bytes: 1_024 },
        runtime(root),
      );
      await readStarted;
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 1_000);
      const directory = path.join(os.tmpdir(), created[0]);
      expect(
        await fs
          .stat(directory)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);

      releaseRead();
      const continued = await pending;
      expect(continued.lines).toBeDefined();
      expect(
        await fs
          .stat(directory)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);
    } finally {
      releaseRead();
      openSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('protects a valid cursor while repository resolution is still pending', async () => {
    const root = await createRoot();
    await fs.writeFile(
      path.join(root, 'waiting.ts'),
      `${Array.from({ length: 240 }, (_, index) => `const value${index} = ${index};`).join('\n')}\n`,
    );
    const prefix = `ontoindex-context-read-${process.pid}-`;
    const before = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix)),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let releaseResolve!: () => void;
    let reportResolveStarted!: () => void;
    const resolveGate = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const resolveStarted = new Promise<void>((resolve) => {
      reportResolveStarted = resolve;
    });
    try {
      const first = await gnContext(
        'fixture',
        { action: 'read', path: 'waiting.ts', format: 'full', budget_bytes: 1_024 },
        runtime(root),
      );
      const created = (await fs.readdir(os.tmpdir())).filter(
        (name) => name.startsWith(prefix) && !before.has(name),
      );
      expect(created).toHaveLength(1);
      const directory = path.join(os.tmpdir(), created[0]);
      const base = runtime(root);
      const delayedRuntime: ContextRuntime = {
        ...base,
        resolveRepo: async (id) => {
          reportResolveStarted();
          await resolveGate;
          return base.resolveRepo(id);
        },
      };

      const pending = gnContext(
        'fixture',
        { action: 'read', cursor: first.continuationCursor as string, budget_bytes: 1_024 },
        delayedRuntime,
      );
      await resolveStarted;
      await vi.advanceTimersToNextTimerAsync();
      expect(
        await fs
          .stat(directory)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);

      releaseResolve();
      const continued = await pending;
      expect(continued.lines).toBeDefined();
      expect(
        await fs
          .stat(directory)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);
    } finally {
      releaseResolve();
      vi.useRealTimers();
    }
  });
});
