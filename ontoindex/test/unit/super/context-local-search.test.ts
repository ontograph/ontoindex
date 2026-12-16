import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gnContext, type ContextRuntime } from '../../../src/mcp/super/context.js';

const { explore } = vi.hoisted(() => ({ explore: vi.fn() }));
vi.mock('../../../src/mcp/super/explore.js', () => ({ gnExplore: explore }));
const roots: string[] = [];
afterEach(async () => {
  explore.mockReset();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it('searches graph-only files, packs unique evidence, and preserves exact paths and forced reads', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-local-window-'));
  roots.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  await fs.writeFile(path.join(root, '.gitignore'), 'graph-only.ts\n');
  const source = [
    'export function calculateParcelTotal(parcel: any) {',
    ...Array.from({ length: 25 }, () => '  // filler'),
    '  if (parcel.error) throw new Error("parcel total error");',
    '  const total = parcel.price * parcel.count;',
    '  return total;',
    '}',
  ].join('\n');
  await fs.writeFile(path.join(root, 'graph-only.ts'), source);
  explore.mockResolvedValue({
    topSymbols: [
      {
        nodeId: 'Function:calculateParcelTotal',
        name: 'calculateParcelTotal',
        filePath: 'graph-only.ts',
      },
    ],
    topProcesses: [],
    warnings: [],
    retrievalDiagnostics: { warnings: [] },
  });
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root, lastCommit: 'abc' }),
    callTool: async () => ({
      status: 'found',
      symbol: {
        uid: 'Function:calculateParcelTotal',
        name: 'calculateParcelTotal',
        kind: 'Function',
        filePath: 'graph-only.ts',
        startLine: 0,
        endLine: 29,
      },
      incoming: {},
      outgoing: {},
    }),
  };
  const result = await gnContext(
    'fixture',
    {
      action: 'context',
      query: 'calculate parcel total error',
      budget_bytes: 8000,
      token_budget: 2000,
    },
    runtime,
  );
  const excerpts = result.excerpts as Array<{
    path: string;
    startLine: number;
    endLine: number;
    content: string;
    part?: unknown;
    truncated?: unknown;
  }>;
  expect((result.files as Array<{ path: string }>)[0].path).toBe(excerpts[0].path);
  expect(excerpts[0].content).toContain('parcel.error');
  expect(excerpts.some((row) => row.content.includes('export function calculateParcelTotal'))).toBe(
    true,
  );
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8000);
  const seen = new Set<string>();
  for (const excerpt of excerpts.filter((row) => !row.part && !row.truncated)) {
    for (let line = excerpt.startLine; line <= excerpt.endLine; line++) {
      const key = `${excerpt.path}:${line}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  }
  const explicit = await gnContext(
    'fixture',
    {
      action: 'context',
      query: 'graph-only.ts calculateParcelTotal error + $[]',
      budget_bytes: 8000,
    },
    runtime,
  );
  expect((explicit.files as Array<{ path: string }>)[0].path).toBe('graph-only.ts');
  expect((explicit.excerpts as typeof excerpts)[0].content).toContain('calculateParcelTotal');
  const read = await gnContext(
    'fixture',
    { action: 'read', path: 'graph-only.ts', format: 'full', force_read: true },
    runtime,
  );
  expect(JSON.stringify(read)).toContain('parcel.error');
  const legacy = await gnContext(
    'fixture',
    { action: 'context', query: 'calculate parcel total error', api_version: 1 },
    runtime,
  );
  expect(legacy.version).toBe(1);
});

it('keeps the selected caller file visible beside the lead without losing later files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-paired-files-'));
  roots.push(root);
  const paths = ['lead.ts', 'second.ts', 'third.ts', 'fourth.ts', 'fifth.ts', 'sixth.ts'];
  for (const [i, file] of paths.entries())
    await fs.writeFile(
      path.join(root, file),
      `function ${i === 0 ? 'decodePayload' : `other${i}`}() { return ${i}; }\n`,
    );
  await fs.writeFile(
    path.join(root, 'caller.ts'),
    'function caller() { return decodePayload(); }\n',
  );
  explore.mockResolvedValue({
    topSymbols: paths.map((file, i) => ({
      nodeId: `uid${i}`,
      name: i === 0 ? 'decodePayload' : `other${i}`,
      filePath: file,
    })),
    topProcesses: [],
    warnings: [],
    retrievalDiagnostics: { warnings: [] },
  });
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async (_tool, raw) => {
      const { uid } = raw as { uid: string };
      const i = Number(uid.slice(3));
      if (uid === 'caller')
        return {
          status: 'found',
          symbol: {
            uid,
            name: uid,
            kind: 'Function',
            filePath: 'caller.ts',
            startLine: 0,
            endLine: 0,
          },
        };
      return {
        status: 'found',
        symbol: {
          uid,
          name: i === 0 ? 'decodePayload' : `other${i}`,
          kind: 'Function',
          filePath: paths[i],
          startLine: 0,
          endLine: 0,
        },
        incoming:
          i === 0 ? { CALLS: [{ uid: 'caller', name: 'caller', filePath: 'caller.ts' }] } : {},
        outgoing: {},
      };
    },
  };
  const params = {
    action: 'context' as const,
    query: 'decodePayload',
    budget_bytes: 8000,
    token_budget: 2000,
  };
  const page = await gnContext('fixture', params, runtime);
  const files = (page.files as Array<{ path: string }>).map((file) => file.path);
  const excerpts = page.excerpts as Array<{ path: string; reason: string }>;
  expect(excerpts.slice(0, 2).map((item) => item.path)).toEqual(['lead.ts', 'caller.ts']);
  expect(excerpts[1].reason).toContain('Caller');
  expect(files.slice(0, 3)).toContain('lead.ts');
  expect(files.slice(0, 5)).toContain('caller.ts');
  expect(files.slice(0, 4)).toEqual(paths.slice(0, 4));
  expect(new Set(files).size).toBe(files.length);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8000);
  let cursor = page.continuationCursor as string | undefined;
  while (cursor) {
    const next = await gnContext('fixture', { action: 'context', cursor }, runtime);
    files.push(...((next.files as Array<{ path: string }>) ?? []).map((file) => file.path));
    cursor = next.continuationCursor as string | undefined;
  }
  for (const file of paths) expect(files).toContain(file);
  expect(new Set(files).size).toBe(files.length);

  const full = await gnContext(
    'fixture',
    { ...params, budget_bytes: 40000, token_budget: 10000 },
    runtime,
  );
  for (const budget of [2500, 3500, 5000]) {
    const callsBefore = explore.mock.calls.length;
    const first = await gnContext('fixture', { ...params, budget_bytes: budget }, runtime);
    expect(explore.mock.calls.length).toBe(callsBefore + 1);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(budget);
    const firstFiles = (first.files as Array<{ path: string }>).map((file) => file.path);
    const firstExcerpts = first.excerpts as Array<{ path: string; reason: string }>;
    if (budget === 2500) {
      expect(firstExcerpts.slice(0, 2).map((item) => item.path)).toEqual(['lead.ts', 'caller.ts']);
      expect(firstFiles.slice(0, 2)).toEqual(['lead.ts', 'caller.ts']);
      expect((first.files as Array<{ path: string; rank: number }>).slice(0, 2)).toEqual(
        (full.files as Array<{ path: string; rank: number }>).filter((file) =>
          ['lead.ts', 'caller.ts'].includes(file.path),
        ),
      );
    }
    if (firstExcerpts[1]?.reason.includes('Caller')) expect(firstFiles).toContain('caller.ts');
    if (firstExcerpts.length) expect(firstFiles).toContain(firstExcerpts[0].path);
    const allFiles = [...(first.files as unknown[])];
    const allExcerpts = [...(first.excerpts as unknown[])];
    let nextCursor = first.continuationCursor as string | undefined;
    while (nextCursor) {
      const next = await gnContext(
        'fixture',
        { action: 'context', cursor: nextCursor, budget_bytes: budget },
        runtime,
      );
      expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(budget);
      allFiles.push(...((next.files as unknown[]) ?? []));
      allExcerpts.push(...((next.excerpts as unknown[]) ?? []));
      nextCursor = next.continuationCursor as string | undefined;
    }
    expect(allFiles.sort((a: any, b: any) => a.rank - b.rank)).toEqual(full.files);
    expect(allExcerpts).toEqual(full.excerpts);
  }
});

it('keeps a source window from the highest-ranked file beside a stronger window elsewhere', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-ranked-evidence-'));
  roots.push(root);
  const paths = ['primary.ts', 'worker.ts', 'backup.ts'];
  const source = [
    'export function primary() { return 1; }\n',
    'export function processParcelRetry(parcel: any) { if (parcel.retry) return parcel.delivery; }\n',
    'export function processDeliveryRetry(parcel: any) { if (parcel.delivery) return parcel.retry; }\n',
  ];
  for (const [i, file] of paths.entries()) await fs.writeFile(path.join(root, file), source[i]);
  explore.mockResolvedValue({
    topSymbols: paths.map((file, i) => ({
      nodeId: `s${i}`,
      name: ['primary', 'processParcelRetry', 'processDeliveryRetry'][i],
      filePath: file,
    })),
    topProcesses: [],
    warnings: [],
    retrievalDiagnostics: { warnings: [] },
  });
  const runtime: ContextRuntime = {
    resolveRepo: async (id) => ({ id, repoPath: root }),
    callTool: async (_tool, raw) => {
      const i = Number(String((raw as { uid: string }).uid).slice(1));
      return {
        status: 'found',
        symbol: {
          uid: `s${i}`,
          name: ['primary', 'processParcelRetry', 'processDeliveryRetry'][i],
          kind: 'Function',
          filePath: paths[i],
          startLine: 0,
          endLine: 0,
        },
        incoming: {},
        outgoing: {},
      };
    },
  };
  const page = await gnContext(
    'fixture',
    { action: 'context', query: 'trace parcel retry delivery', budget_bytes: 8000 },
    runtime,
  );
  const files = page.files as Array<{ path: string }>;
  const excerpts = page.excerpts as Array<{ path: string; content: string }>;
  expect(files[0].path).toBe('primary.ts');
  expect(excerpts[0].path).not.toBe(files[0].path);
  expect(excerpts[1]).toMatchObject({
    path: files[0].path,
    content: expect.stringContaining('primary'),
    reason: 'Source from highest-ranked file.',
  });
  let limited = await gnContext(
    'fixture',
    { action: 'context', query: 'trace parcel retry delivery', budget_bytes: 3000 },
    runtime,
  );
  const recovered = [...(limited.excerpts as typeof excerpts)];
  expect(recovered.slice(0, 2).map((excerpt) => excerpt.path)).toEqual(
    excerpts.slice(0, 2).map((excerpt) => excerpt.path),
  );
  while (limited.continuationCursor) {
    limited = await gnContext(
      'fixture',
      { action: 'context', cursor: limited.continuationCursor as string, budget_bytes: 3000 },
      runtime,
    );
    recovered.push(...((limited.excerpts as typeof excerpts) ?? []));
  }
  expect(recovered).toEqual(excerpts);
});
