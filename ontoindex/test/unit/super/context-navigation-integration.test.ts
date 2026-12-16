import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { gnContext, type ContextRuntime } from '../../../src/mcp/super/context.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../../src/mcp/server.js';

const { explore } = vi.hoisted(() => ({ explore: vi.fn() }));
vi.mock('../../../src/mcp/super/explore.js', () => ({ gnExplore: explore }));

it('bounds concurrent lookups and preserves ranked warnings on partial failures', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-parallel-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const ordered = ['one', 'two', 'three', 'four', 'five'];
    explore.mockResolvedValue({
      topSymbols: ordered.map((id) => ({ nodeId: id, name: id, filePath: id + '.ts' })),
      topProcesses: [],
      warnings: [],
    });
    let active = 0,
      peak = 0;
    let release!: () => void;
    const second = new Promise<void>((resolve) => {
      release = resolve;
    });
    const page = await gnContext(
      'fixture',
      { action: 'context', query: 'sample' },
      {
        resolveRepo: async (id) => ({ id, repoPath: root }),
        callTool: async (_tool, args) => {
          const id = (args as { uid: string }).uid;
          peak = Math.max(peak, ++active);
          if (id === 'two') release();
          if (id === 'one') await second;
          active--;
          throw new Error('error ' + id);
        },
      },
    );
    expect(peak).toBe(2);
    expect(
      (page.warnings as string[])
        .filter((w) => w.includes('Symbol context unavailable'))
        .map((w) => w.split('error ')[1]?.split('.')[0]),
    ).toEqual(ordered);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('pages implementation, verified direct callers and callees without exceeding the budget', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-navigation-integration-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(
      path.join(root, 'src/core.ts'),
      [
        'export function calculateWidget() {',
        ...Array.from({ length: 38 }, (_, i) => `  const value${i} = ${i};`),
        '}',
      ].join('\n'),
    );
    await fs.writeFile(
      path.join(root, 'src/caller.ts'),
      'export function runWidget() { return calculateWidget(); }\n',
    );
    await fs.writeFile(
      path.join(root, 'src/dependency.ts'),
      'export function formatWidget() { return true; }\n',
    );
    const records: Record<string, { name: string; filePath: string; endLine: number }> = {
      core: { name: 'calculateWidget', filePath: 'src/core.ts', endLine: 39 },
      caller: { name: 'runWidget', filePath: 'src/caller.ts', endLine: 0 },
      dependency: { name: 'formatWidget', filePath: 'src/dependency.ts', endLine: 0 },
    };
    explore.mockResolvedValue({
      topSymbols: [{ nodeId: 'core', name: 'calculateWidget', filePath: 'src/core.ts' }],
      topProcesses: [],
      warnings: [],
      retrievalDiagnostics: {
        warnings: [],
        lanes: [
          { name: 'graph', executed: true, candidateCount: 1, emittedCount: 1, warnings: [] },
        ],
        graph: {
          status: 'completed',
          impacted: true,
          seedCount: 1,
          nonzeroContributionCount: 1,
          candidates: [],
        },
      },
    });
    const runtime: ContextRuntime = {
      resolveRepo: async (id) => ({ id, repoPath: root }),
      callTool: async (_tool, params) => {
        const uid = String((params as { uid: string }).uid);
        const symbol = records[uid];
        return {
          status: 'found',
          symbol: { ...symbol, uid, kind: 'Function', startLine: 0 },
          incoming: uid === 'core' ? { calls: [{ uid: 'caller', ...records.caller }] } : {},
          outgoing: uid === 'core' ? { calls: [{ uid: 'dependency', ...records.dependency }] } : {},
        };
      },
    };
    const full = await gnContext(
      'fixture',
      {
        action: 'context',
        query: 'calculateWidget implementation',
        budget_bytes: 16000,
        token_budget: 4000,
      },
      runtime,
    );
    expect(full.navigation).toBeDefined();
    expect((full.navigation as { paths: unknown[] }).paths.length).toBeGreaterThan(0);
    expect(full.excerpts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'src/caller.ts',
          content: expect.stringContaining('runWidget'),
        }),
        expect.objectContaining({
          path: 'src/dependency.ts',
          content: expect.stringContaining('formatWidget'),
        }),
        expect.objectContaining({
          path: 'src/core.ts',
          content: expect.stringContaining('value30'),
        }),
      ]),
    );
    const legacy = await gnContext(
      'fixture',
      {
        action: 'context',
        query: 'calculateWidget implementation',
        api_version: 1,
        budget_bytes: 16000,
      },
      runtime,
    );
    expect(legacy.navigation).toBeUndefined();
    expect((legacy.capabilities as Record<string, unknown>).retrievalGraph).toBeUndefined();
    const compact = await gnContext(
      'fixture',
      {
        action: 'context',
        query: 'calculateWidget implementation',
        budget_bytes: 8000,
        token_budget: 2000,
      },
      runtime,
      { repackContext: true, reserveEvidence: true, maxDiscoveryBytes: 8000 },
    );
    expect(compact.relationships).toEqual(
      expect.arrayContaining([expect.objectContaining({ fromUid: 'core' })]),
    );
    expect(compact.diagnosticsHint).toContain('force_read');
    expect(compact.retrievalDiagnostics).toBeUndefined();
    expect(compact.searchTerms).toBeUndefined();
    expect(compact.capabilities).toMatchObject({
      retrievalSources: ['graph'],
      retrievalGraph: {
        status: 'completed',
        mergeRankingChanged: true,
        nonzeroContributionCount: 1,
      },
    });
    expect(compact.excerpts).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'src/core.ts' })]),
    );
    expect((compact.navigation as { paths: unknown[] }).paths.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThanOrEqual(8000);
    const wide = await gnContext(
      'fixture',
      {
        action: 'context',
        query: 'calculateWidget implementation',
        budget_bytes: 38000,
        token_budget: 9500,
        force_read: true,
      },
      runtime,
    );
    expect(wide.retrievalDiagnostics).toMatchObject({ graph: { seedCount: 1, candidates: [] } });
    expect(wide.searchTerms).toBeDefined();
    expect((wide.navigation as { paths: unknown[] }).paths.length).toBeGreaterThan(0);
    let page = await gnContext(
      'fixture',
      { action: 'context', query: 'calculateWidget implementation', budget_bytes: 3000 },
      runtime,
    );
    expect((page.navigation as { unknowns: string[] }).unknowns.length).toBeGreaterThan(0);
    const excerpts = [...(page.excerpts as Record<string, unknown>[])];
    while (page.continuationCursor) {
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(3000);
      page = await gnContext(
        'fixture',
        { action: 'context', cursor: page.continuationCursor as string, budget_bytes: 3000 },
        runtime,
      );
      excerpts.push(...((page.excerpts as Record<string, unknown>[]) ?? []));
    }
    expect(excerpts.some((row) => String(row.content).includes('value30'))).toBe(true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('keeps navigation in the serialized task-scoped MCP response', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-navigation-wire-'));
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'widget.ts'),
      'export function widget() {\n  if (!ready) throw new Error("not ready");\n  return ready;\n}\n',
    );
    explore.mockResolvedValue({
      topSymbols: [{ nodeId: 'widget', name: 'widget', filePath: 'widget.ts' }],
      topProcesses: [],
      warnings: [],
      retrievalDiagnostics: {
        warnings: [],
        lanes: [
          { name: 'graph', executed: true, candidateCount: 1, emittedCount: 1, warnings: [] },
        ],
        graph: {
          status: 'completed',
          impacted: false,
          seedCount: 1,
          nonzeroContributionCount: 1,
          candidates: [],
        },
      },
    });
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      withPreparedRepoRead: async (
        _repo: unknown,
        _options: unknown,
        operation: () => Promise<unknown>,
      ) => operation(),
      callTool: async () => ({
        status: 'found',
        symbol: {
          uid: 'widget',
          name: 'widget',
          filePath: 'widget.ts',
          kind: 'Function',
          startLine: 0,
          endLine: 3,
        },
        incoming: {},
        outgoing: {},
      }),
    };
    const server = createMCPServer(backend as never);
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    const query =
      'Inspect the widget implementation and explain the error handling, including the condition that prevents execution when readiness is missing.';
    const response = await handler({
      params: {
        name: 'gn_context',
        arguments: {
          repo: 'fixture',
          task_id: 'navigation-wire',
          action: 'context',
          query,
          budget_bytes: 16000,
          token_budget: 4000,
        },
      },
    });
    expect(response.isError, JSON.stringify(response)).toBeFalsy();
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(16000);
    const page = JSON.parse(response.content[0].text);
    expect(page.navigation).toBeDefined();
    expect(page.navigation.unknowns.length).toBeGreaterThan(0);
    expect(page.excerpts[0].content).toContain('if (!ready)');
    expect(page.query).toBeUndefined();
    expect(page.diagnosticsHint).toContain('force_read');
    expect(page.capabilities.retrievalGraph.status).toBe('completed');
    const forced = await handler({
      params: {
        name: 'gn_context',
        arguments: {
          repo: 'fixture',
          task_id: 'navigation-wire-forced',
          action: 'context',
          query,
          budget_bytes: 16000,
          token_budget: 4000,
          force_read: true,
        },
      },
    });
    expect(forced.isError, JSON.stringify(forced)).toBeFalsy();
    const full = JSON.parse(forced.content[0].text);
    expect(full.query).toBe(query);
    expect(full.retrievalDiagnostics.graph).toMatchObject({
      status: 'completed',
      seedCount: 1,
      candidates: [],
    });
    expect(page.excerpts.map((item: { content: string }) => item.content)).toEqual(
      full.excerpts.map((item: { content: string }) => item.content),
    );
    // Measure against the old wire shape without the newly exposed diagnostics.
    const baseline = structuredClone(full);
    delete baseline.retrievalDiagnostics;
    delete baseline.capabilities.retrievalGraph;
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(baseline)),
    );
    await server.close();
  } finally {
    registrations.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('keeps a useful contiguous first window when the source has blanks and long lines', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-navigation-window-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'widget.ts'),
      `\n// heading\nexport function widget() {\n  const value = '${'x'.repeat(240)}';\n  if (!value) throw new Error('missing');\n  return value;\n}\n`,
    );
    explore.mockResolvedValue({
      topSymbols: [{ nodeId: 'widget', name: 'widget', filePath: 'widget.ts' }],
      topProcesses: [],
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });
    const runtime: ContextRuntime = {
      resolveRepo: async (id) => ({ id, repoPath: root }),
      callTool: async () => ({
        status: 'found',
        symbol: {
          uid: 'widget',
          name: 'widget',
          filePath: 'widget.ts',
          kind: 'Function',
          startLine: 0,
          endLine: 6,
        },
        incoming: {},
        outgoing: {},
      }),
    };
    let page = await gnContext(
      'fixture',
      { action: 'context', query: 'fix widget', budget_bytes: 3000 },
      runtime,
    );
    const first = (page.excerpts as { content: string }[])[0].content;
    expect(first).toContain('export function widget');
    const all = [...(page.excerpts as { content: string }[])];
    while (page.continuationCursor) {
      page = await gnContext(
        'fixture',
        { action: 'context', cursor: page.continuationCursor as string, budget_bytes: 3000 },
        runtime,
      );
      all.push(...(page.excerpts as { content: string }[]));
    }
    expect(all.some((item) => item.content.includes('// heading'))).toBe(true);
    expect(all.some((item) => item.content.includes('return value'))).toBe(true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('retains the leading symbol call and navigation under competing graph evidence', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-navigation-priority-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'lead.ts'),
      'export function lead() {\n  if (!ready) throw new Error("missing");\n  return dependency();\n}\n',
    );
    await fs.writeFile(path.join(root, 'other.ts'), 'export function other() { return 1; }\n');
    const topSymbols = [
      { nodeId: 'other', name: 'other', filePath: 'other.ts' },
      { nodeId: 'lead', name: 'lead', filePath: 'lead.ts' },
    ];
    explore.mockResolvedValue({
      topSymbols,
      topProcesses: [],
      warnings: [],
      retrievalDiagnostics: { warnings: [] },
    });
    const many = Array.from({ length: 60 }, (_, i) => ({
      uid: `Function:src/helper${i}.ts:helper${i}`,
      name: `helper${i}`,
      filePath: `src/helper${i}.ts`,
    }));
    const runtime: ContextRuntime = {
      resolveRepo: async (id) => ({ id, repoPath: root }),
      callTool: async (_tool, params) => {
        const uid = String((params as { uid: string }).uid);
        if (uid === 'lead')
          return {
            status: 'found',
            symbol: {
              uid,
              name: uid,
              filePath: 'lead.ts',
              kind: 'Function',
              startLine: 0,
              endLine: 3,
            },
            incoming: {},
            outgoing: { calls: many },
          };
        if (uid === 'other')
          return {
            status: 'found',
            symbol: {
              uid,
              name: uid,
              filePath: 'other.ts',
              kind: 'Function',
              startLine: 0,
              endLine: 0,
            },
            incoming: { calls: [{ uid: 'otherCaller', name: 'caller', filePath: 'caller.ts' }] },
            outgoing: {
              calls: [{ uid: 'otherDependency', name: 'dependency', filePath: 'dependency.ts' }],
            },
          };
        return { status: 'not_found' };
      },
    };
    for (const [bytes, force] of [
      [8000, false],
      [38000, true],
    ] as const) {
      const page = await gnContext(
        'fixture',
        {
          action: 'context',
          query: 'fix lead',
          budget_bytes: bytes,
          token_budget: bytes / 4,
          force_read: force,
        },
        runtime,
        { repackContext: true, reserveEvidence: true, maxDiscoveryBytes: bytes },
      );
      expect((page.symbols as { uid: string }[])[0].uid).toBe('lead');
      expect((page.relationships as { fromUid: string }[])[0].fromUid).toBe('lead');
      const paths = (
        page.navigation as { paths: Array<Array<{ from: { uid: string }; to: { uid: string } }>> }
      ).paths;
      expect(
        paths.some((path) =>
          path.some((edge) => edge.from.uid === 'lead' || edge.to.uid === 'lead'),
        ),
      ).toBe(true);
      expect((page.excerpts as { content: string }[])[0].content).toContain('export function lead');
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(bytes);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
