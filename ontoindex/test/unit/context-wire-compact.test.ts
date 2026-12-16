import { expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../src/mcp/server.js';
import { compactContextChecks, DeliveredSourceLines } from '../../src/mcp/shared/context-wire.js';

it('reuses only delivered complete batch lines in the same scope and preserves recovery metadata', () => {
  const tracker = new DeliveredSourceLines();
  const scope = JSON.stringify(['/repo', 'task-a', 'workspace']);
  const longLine = 'first ' + 'x'.repeat(250);
  const batch = {
    action: 'read',
    continuationCursor: 'next',
    warnings: ['more pages'],
    results: [
      {
        action: 'read',
        status: 'found',
        format: 'slice',
        path: 'a.ts',
        targetIndex: 0,
        lines: [
          { line: 1, text: longLine },
          { line: 2, text: 'partial', part: 1 },
        ],
      },
      { status: 'error', path: 'bad.ts', error: 'unavailable' },
    ],
  };
  tracker.delivered(scope, 'gn_context', batch);
  const next = {
    action: 'read',
    continuationCursor: 'later',
    warnings: ['warning'],
    results: [
      {
        action: 'read',
        status: 'found',
        format: 'slice',
        path: 'a.ts',
        targetIndex: 0,
        lines: [
          { line: 1, text: longLine },
          { line: 2, text: 'partial' },
          { line: 3, text: 'new' },
        ],
      },
      { status: 'error', path: 'bad.ts', error: 'unavailable' },
    ],
  };
  const reused = tracker.suppress(scope, 'gn_context', next) as any;
  expect(reused).toMatchObject({ continuationCursor: 'later', warnings: ['warning'] });
  expect(reused.results[0]).toMatchObject({
    targetIndex: 0,
    lines: [
      { line: 2, text: 'partial' },
      { line: 3, text: 'new' },
    ],
    repeatedSource: { ranges: [{ startLine: 1, endLine: 1 }] },
  });
  expect(reused.results[0].repeatedSource.instruction).toContain('force_read');
  expect(reused.results[1]).toEqual(next.results[1]);
  expect(
    tracker.suppress(JSON.stringify(['/repo', 'other-task', 'workspace']), 'gn_context', next),
  ).toEqual(next);
  expect(
    tracker.suppress(JSON.stringify(['/repo', null, 'workspace']), 'gn_context', next),
  ).toEqual(next);
  expect(tracker.suppress(JSON.stringify(['/repo', '', 'workspace']), 'gn_context', next)).toEqual(
    next,
  );
  const short = { ...next, results: [{ ...next.results[0], lines: [{ line: 3, text: 'new' }] }] };
  tracker.delivered(scope, 'gn_context', short);
  expect(tracker.suppress(scope, 'gn_context', short)).toEqual(short);
  const compact = { ...next, results: [{ ...next.results[0], lines: [], linesText: '3|new' }] };
  expect(tracker.suppress(scope, 'gn_context', compact)).toEqual(compact);
  expect(
    tracker.suppress(scope, 'gn_context', {
      ...next,
      results: [{ ...next.results[0], format: 'full' }],
    }),
  ).toMatchObject({ results: [{ lines: next.results[0].lines }] });
  expect(
    tracker.suppress(scope, 'gn_context', {
      ...next,
      results: [{ ...next.results[0], lines: [{ line: 1, text: 'changed' }] }],
    }),
  ).toMatchObject({ results: [{ lines: [{ line: 1, text: 'changed' }] }] });
});

it('reuses overlapping batch slices on the MCP wire and honors forced reads', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wire-batch-reuse-'));
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  try {
    const longLine = 'two ' + 'x'.repeat(100);
    const anotherLine = 'three ' + 'y'.repeat(100);
    await fs.writeFile(path.join(root, 'a.ts'), `one\n${longLine}\n${anotherLine}\nfour\nfive\n`);
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      callTool: async () => ({}),
    };
    const server = createMCPServer(backend as never);
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    const call = async (
      start: number,
      end: number,
      force_read = false,
      task_id?: string | null,
    ) => {
      const response = await handler({
        params: {
          name: 'gn_context',
          arguments: {
            repo: 'fixture',
            ...(task_id === null ? {} : { task_id: task_id ?? 'batch' }),
            action: 'read',
            force_read,
            targets: [{ path: 'a.ts', start_line: start, end_line: end }],
          },
        },
      });
      expect(response.isError, JSON.stringify(response)).toBeFalsy();
      return JSON.parse(response.content[0].text);
    };
    const first = await call(1, 3);
    expect(JSON.stringify(first.results)).toContain('one');
    const overlap = await call(2, 4);
    expect(overlap.results[0], JSON.stringify({ first, overlap })).toMatchObject({
      repeatedSource: { ranges: [{ startLine: 2, endLine: 3 }] },
    });
    expect(Buffer.byteLength(JSON.stringify(overlap.results[0]))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(first.results[0])),
    );
    expect(JSON.stringify(overlap.results)).toContain('four');
    const forced = await call(2, 4, true);
    expect(JSON.stringify(forced.results)).toContain(longLine);
    expect(forced.results[0].repeatedSource).toBeUndefined();
    await call(1, 3, false, null);
    const anonymous = await call(2, 4, false, null);
    expect(JSON.stringify(anonymous.results)).toContain(longLine);
    expect(anonymous.results[0].repeatedSource).toBeUndefined();
    await call(4, 5);
    const short = await call(4, 5);
    expect(JSON.stringify(short.results)).toContain('four');
    expect(short.results[0].repeatedSource).toBeUndefined();
    await server.close();
  } finally {
    registrations.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('shares recovery instructions and avoids repeating complete find context on the same page', () => {
  const tracker = new DeliveredSourceLines();
  const shared = 'const sharedImplementation = ' + 'x'.repeat(120);
  const result = {
    action: 'find',
    source: 'working-tree',
    warnings: ['incomplete outline'],
    continuationCursor: 'next',
    matches: Array.from({ length: 20 }, (_, index) => ({
      path: 'a.ts',
      line: index + 10,
      text: `match ${index}`,
      textComplete: true,
      context: [{ line: 1, text: shared, textComplete: true }],
      read: { action: 'read', path: 'a.ts', start_line: 1, end_line: index + 10 },
    })),
  };
  const compact = tracker.suppress('scope', 'gn_context', result) as typeof result & {
    repeatedSource: { instruction: string };
  };
  expect(compact.matches[0].context[0].text).toBe(shared);
  expect(compact.matches[1]).toMatchObject({
    text: 'match 1',
    context: [{ line: 1, text: '', repeatedSource: { reused: true } }],
    read: result.matches[1].read,
  });
  expect(compact.repeatedSource.instruction).toContain('force_read: true');
  expect(compact.warnings).toEqual(result.warnings);
  expect(compact.continuationCursor).toBe('next');
  expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(
    Buffer.byteLength(JSON.stringify(result)) * 0.8,
  );
});

it('compacts delivered find lines only within the same scope and preserves changes', () => {
  const tracker = new DeliveredSourceLines();
  const scope = JSON.stringify(['/repo', 'task', 'committed']);
  const match = (line: number, text: string) => ({
    path: 'a.ts',
    line,
    text,
    textComplete: true,
    context: [],
    read: { action: 'read', path: 'a.ts', start_line: line, end_line: line },
  });
  const original = {
    action: 'find',
    source: 'committed-index',
    warnings: ['incomplete'],
    continuationCursor: 'next',
    matches: Array.from({ length: 10 }, (_, i) => match(i + 1, 'long source '.repeat(12))),
  };
  tracker.delivered(scope, 'gn_context', original);
  const changed = { ...original, matches: [...original.matches, match(11, 'new source')] };
  changed.matches[0] = match(1, 'changed source');
  const compact = tracker.suppress(scope, 'gn_context', changed) as typeof changed & {
    repeatedSource: { instruction: string };
  };
  expect(compact.matches[0].text).toBe('changed source');
  expect(compact.matches[1]).toMatchObject({
    path: 'a.ts',
    line: 2,
    repeatedSource: { reused: true },
    read: original.matches[1].read,
  });
  expect(compact.matches[10].text).toBe('new source');
  expect(compact.warnings).toEqual(['incomplete']);
  expect(compact.continuationCursor).toBe('next');
  expect(compact.repeatedSource.instruction).toContain('force_read');
  expect(
    tracker.suppress(JSON.stringify(['/repo', 'other', 'committed']), 'gn_context', changed),
  ).toEqual(changed);
  expect(
    tracker.suppress(JSON.stringify(['/repo', 'task', 'workspace']), 'gn_context', changed),
  ).toEqual(changed);
  const short = { ...original, matches: [match(1, 'x')] };
  tracker.delivered(scope, 'gn_context', short);
  expect(tracker.suppress(scope, 'gn_context', short)).toEqual(short);
});

it('omits only recoverable discovery metadata and retains ambiguous or unmatched endpoints', () => {
  const first = { uid: 'lead', name: 'service', path: 'src/entry/service.ts', line: 15 };
  const second = { uid: 'other', path: 'src/entry/other.ts' };
  const page = {
    action: 'context',
    query: 'service other',
    searchTerms: ['service', 'other'],
    symbols: [first],
    files: [
      { path: first.path, reason: 'Contains service.' },
      { path: 'src/other.ts', reason: 'Contains missing.' },
      { path: 'src/lexical.ts', source: 'task-lexical-search', reason: 'Query terms matched.' },
    ],
    relationships: [second],
    excerpts: [{ content: '15: body' }],
    navigation: { checks: [], paths: [[{ from: first, to: second, type: 'CALLS' }]] },
    continuationCursor: 'next',
    warnings: ['coverage incomplete'],
  };
  const compact = compactContextChecks(page);
  expect(compact).toMatchObject({
    navigation: {
      paths: [[{ from: { uid: 'lead', line: 15 }, to: { uid: 'other' }, type: 'CALLS' }]],
    },
    symbols: page.symbols,
    relationships: page.relationships,
    excerpts: page.excerpts,
    continuationCursor: 'next',
    warnings: page.warnings,
  });
  expect(compact).not.toHaveProperty('searchTerms');
  expect(compact).not.toHaveProperty('query');
  expect((compact as any).files).toEqual([
    { path: first.path },
    { path: 'src/other.ts', reason: 'Contains missing.' },
    { path: 'src/lexical.ts', source: 'task-lexical-search' },
  ]);
  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(page).length);
  const partial = {
    ...page,
    searchTerms: ['expanded'],
    symbols: [],
    relationships: [{ ...second, path: 'different' }],
  };
  expect(compactContextChecks(partial)).toMatchObject({
    searchTerms: ['expanded'],
    navigation: partial.navigation,
    files: [
      partial.files[0],
      partial.files[1],
      { path: 'src/lexical.ts', source: 'task-lexical-search' },
    ],
  });
});

it('retains the first source excerpt and edge while avoiding repeated check text', () => {
  const source = 'if (!ready) throw new Error("a detailed failure message");';
  const input = {
    action: 'context',
    excerpts: [{ path: 'a.ts', content: `3:   ${source}` }],
    relationships: [{ fromUid: 'a', uid: 'b', direction: 'outgoing', type: 'CALLS' }],
    navigation: { checks: [{ path: 'a.ts', line: 3, kind: 'error', text: source }] },
    warnings: ['warning'],
    continuationCursor: 'next',
  };
  const output = compactContextChecks(input) as any;
  expect(output.excerpts).toEqual(input.excerpts);
  expect(output.relationships).toEqual(input.relationships);
  expect(output.navigation.checks[0]).toEqual({
    path: 'a.ts',
    line: 3,
    kind: 'error',
    textFromExcerpt: true,
  });
  expect(output.warnings).toEqual(input.warnings);
  expect(output.continuationCursor).toBe('next');
  expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(
    Buffer.byteLength(JSON.stringify(input)),
  );
});

it('compacts automatic signatures on the MCP wire and preserves explicit and forced formats', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wire-signatures-'));
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  try {
    const lines = Array.from(
      { length: 60 },
      (_, i) =>
        `export function example${i}(input: string): string { return input; } // ${'x'.repeat(100)}`,
    );
    await fs.writeFile(path.join(root, 'sample.ts'), lines.join('\n') + '\n');
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      callTool: async () => ({
        symbols: lines.map((_, i) => ({
          uid: `function-${i}`,
          name: `example${i}`,
          type: 'Function',
          startLine: i,
          endLine: i,
        })),
      }),
    };
    const server = createMCPServer(backend as never);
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
            budget_bytes: 38000,
            token_budget: 9500,
            ...args,
          },
        },
      });
      expect(response.isError, JSON.stringify(response)).toBeFalsy();
      return {
        bytes: Buffer.byteLength(JSON.stringify(response)),
        page: JSON.parse(response.content[0].text),
      };
    };
    const automatic = await call({});
    const explicit = await call({ format: 'signatures' });
    expect(automatic.page.format).toBe('signatures');
    expect(automatic.page.symbols.length).toBe(explicit.page.symbols.length);
    expect(automatic.page.symbolDefaults).toMatchObject({
      path: 'sample.ts',
      source: 'working-tree',
    });
    expect(automatic.page.symbols[0].linesText).toContain('export function example0');
    expect(explicit.page.symbols[0]).toMatchObject({
      path: 'sample.ts',
      source: 'working-tree',
      lines: expect.any(Array),
    });
    expect(automatic.bytes).toBeLessThan(explicit.bytes * 0.85);
    const forced = await call({ force_read: true });
    expect(forced.page.format).toBe('full');
    expect(JSON.stringify(forced.page.lines)).toContain('export function example0');
    await server.close();
  } finally {
    registrations.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
