import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  contextTrimCategory,
  markContextChains,
  rankContextFiles,
  rankContextSymbols,
} from '../../../src/mcp/super/context-ranking.js';
import { contextIntent } from '../../../src/mcp/super/context-intent.js';
import { gnContext, type ContextRuntime } from '../../../src/mcp/super/context.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../../src/mcp/server.js';

const { exploreMock } = vi.hoisted(() => ({ exploreMock: vi.fn() }));
vi.mock('../../../src/mcp/super/explore.js', () => ({ gnExplore: exploreMock }));

describe('context ranking and allocation', () => {
  it('finds task behavior inside a long ranked method', async () => {
    vi.stubEnv('ONTOINDEX_NAVIGATION_V2', '1');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-method-body-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      await fs.mkdir(path.join(root, 'src'));
      const source = [
        'export function execute() {',
        ...Array(25).fill('  prepare();'),
        '  if (retryPolicy) return retryPolicy;',
        ...Array(8).fill('  prepare();'),
        '  else throw new Error("missing policy");',
        '}',
      ].join('\n');
      await fs.writeFile(path.join(root, 'src/execute.ts'), source);
      exploreMock.mockResolvedValue({
        topSymbols: [{ nodeId: 'execute', name: 'execute', filePath: 'src/execute.ts' }],
        topProcesses: [],
        warnings: [],
        retrievalDiagnostics: { warnings: [] },
      });
      const runtime: ContextRuntime = {
        resolveRepo: async (id) => ({ id, repoPath: root }),
        callTool: async () => ({ symbol: { name: 'execute', startLine: 1, endLine: 37 } }),
      };
      const result = await gnContext(
        'fixture',
        {
          action: 'context',
          query: 'Find retryPolicy behavior inside execute',
          budget_bytes: 8000,
        },
        runtime,
      );
      expect(
        (result.excerpts as Array<{ content: string }>).some((row) =>
          row.content.includes('if (retryPolicy)'),
        ),
      ).toBe(true);
      expect(
        (result.excerpts as Array<{ content: string }>).some((row) =>
          row.content.includes('throw new Error'),
        ),
      ).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8000);
      vi.stubEnv('ONTOINDEX_NAVIGATION_V2', 'true');
      const legacy = await gnContext(
        'fixture',
        {
          action: 'context',
          query: 'Find retryPolicy behavior inside execute',
          budget_bytes: 8000,
        },
        runtime,
      );
      expect(
        (legacy.excerpts as Array<{ reason: string }>).some((row) =>
          row.reason?.startsWith('Task-matching window'),
        ),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it('samples a strong lexical implementation when the leading graph file already has an excerpt', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-lexical-competitor-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      await fs.mkdir(path.join(root, 'src'));
      await fs.writeFile(
        path.join(root, 'src/dispatcher.ts'),
        'export function setup() { return true; }\n',
      );
      await fs.writeFile(
        path.join(root, 'src/retry-policy.ts'),
        'export function resolveRetryPolicy() {\n  return retryPolicy;\n}\n',
      );
      exploreMock.mockResolvedValue({
        topSymbols: [{ nodeId: 'setup', name: 'setup', filePath: 'src/dispatcher.ts' }],
        topProcesses: [],
        warnings: [],
        retrievalDiagnostics: { warnings: [] },
      });
      const runtime: ContextRuntime = {
        resolveRepo: async (id) => ({ id, repoPath: root }),
        callTool: async () => ({ symbol: { name: 'setup', startLine: 1, endLine: 1 } }),
      };
      const result = await gnContext(
        'fixture',
        {
          action: 'context',
          query:
            'Trace setup in src/dispatcher.ts and explain how retry-policy.ts selects the retry policy for failures during service execution, including the implementation of resolveRetryPolicy',
          budget_bytes: 6000,
        },
        runtime,
      );
      const excerpts = result.excerpts as Array<{ path: string; content: string }>;
      expect((result.files as Array<{ path: string }>)[0].path).toBe('src/dispatcher.ts');
      expect((result.files as Array<{ path: string }>).map((file) => file.path)).toContain(
        'src/retry-policy.ts',
      );
      expect(excerpts[0].path).toBe('src/retry-policy.ts');
      expect(excerpts[0].content).toContain('function resolveRetryPolicy');
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(6000);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('returns a relevant later implementation first within the context page budget', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-long-task-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      await fs.mkdir(path.join(root, 'src'));
      const source = [
        'export function setup() {',
        '  return true;',
        '}',
        ...Array(20).fill(''),
        'export function resolveRetryPolicy() {',
        '  return retryPolicy;',
        '}',
      ].join('\n');
      await fs.writeFile(path.join(root, 'src/policy.ts'), source);
      exploreMock.mockResolvedValue({
        topSymbols: [{ nodeId: 'setup', name: 'setup', filePath: 'src/policy.ts' }],
        topProcesses: [],
        warnings: [],
        retrievalDiagnostics: { warnings: [] },
      });
      const runtime: ContextRuntime = {
        resolveRepo: async (id) => ({ id, repoPath: root }),
        callTool: async () => ({ symbol: { name: 'setup', startLine: 1, endLine: 26 } }),
      };
      const result = await gnContext(
        'fixture',
        {
          action: 'context',
          query:
            'Please trace the retry configuration in the service and explain how the policy is selected during execution with resolveRetryPolicy as the relevant implementation',
          budget_bytes: 6000,
        },
        runtime,
      );
      const first = (
        result.excerpts as Array<{ path: string; content: string; startLine: number }>
      )[0];
      expect(first.path).toBe('src/policy.ts');
      expect(first.content).toContain('function resolveRetryPolicy');
      expect(first.startLine).toBeGreaterThan(1);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(6000);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fuses file evidence into unique ranks and promotes an exact actionable symbol', () => {
    const files = rankContextFiles(
      [{ path: 'src/other.ts' }, { path: 'src/engine.ts' }],
      [
        { path: 'src/engine.ts', pathTerms: ['engine'], contentTerms: [] },
        { path: 'src/new.ts', pathTerms: [], contentTerms: ['engine'] },
      ],
      'engine',
    );
    expect(files.map((file) => file.path)).toEqual(['src/engine.ts', 'src/other.ts', 'src/new.ts']);
    expect(files.map((file) => file.rank)).toEqual([1, 2, 3]);
    const symbols = rankContextSymbols(
      [
        { uid: 'a', name: 'Other', kind: 'Class', path: 'src/other.ts', rank: 1 },
        { uid: 'b', name: 'engine', kind: 'Function', path: 'src/engine.ts', rank: 2 },
        { uid: 'b', name: 'engine', kind: 'Function', path: 'src/engine.ts', rank: 2 },
      ],
      files,
      'engine',
    );
    expect(symbols.map((row) => row.uid)).toEqual(['b', 'a']);
    expect(symbols.map((row) => row.rank)).toEqual([1, 2]);
  });

  it('uses multi-term strength and corroborated calls without inventing neighbors', () => {
    const lexical = ['service.ts', 'client.ts'].map((path) => ({
      path,
      score: 12,
      pathTerms: [],
      contentTerms: ['parcel', 'return', 'window'],
    }));
    const graph = [{ path: 'start.ts' }];
    const symbols = [{ uid: 'start', path: 'start.ts' }];
    for (const direction of ['incoming', 'outgoing']) {
      const relationships = ['client.ts', 'unknown.ts'].map((path) => ({
        path,
        fromUid: 'start',
        type: 'CALLS',
        direction,
      }));
      const files = rankContextFiles(graph, lexical, 'parcel return window', {
        symbols,
        relationships,
      });
      expect(files.map((file) => file.path)).toEqual(['client.ts', 'service.ts', 'start.ts']);
      expect(
        rankContextFiles(graph, lexical, 'start.ts parcel return window', {
          symbols,
          relationships,
        })[0].path,
      ).toBe('start.ts');
    }
  });

  it('marks connected identified calls only, with the correct incoming direction', () => {
    const rows = [
      { fromUid: 'b', uid: 'a', type: 'calls', direction: 'incoming' },
      { fromUid: 'b', uid: 'c', type: 'calls', direction: 'outgoing' },
      { fromUid: 'c', uid: 'd', type: 'imports', direction: 'outgoing' },
      { fromUid: 'x', uid: 'y', type: 'calls', direction: 'outgoing' },
    ];
    const marked = markContextChains(rows);
    expect(marked[0]).toMatchObject({
      callerUid: 'a',
      calleeUid: 'b',
      chain: ['a', 'b', 'c'],
      chainEvidence: 'partial',
      chainEdges: [
        {
          type: 'CALLS',
          callerUid: 'a',
          calleeUid: 'b',
          observedFromUid: 'b',
          observedDirection: 'incoming',
        },
        {
          type: 'CALLS',
          callerUid: 'b',
          calleeUid: 'c',
          observedFromUid: 'b',
          observedDirection: 'outgoing',
        },
      ],
    });
    expect(marked[1]).toMatchObject({ callerUid: 'b', calleeUid: 'c', chainEvidence: 'partial' });
    expect(marked[2]).not.toHaveProperty('chainEvidence');
    expect(marked[3]).not.toHaveProperty('chainEvidence');
    expect(
      markContextChains([
        rows[0],
        { fromUid: 'a', uid: 'b', type: 'calls', direction: 'outgoing' },
      ])[0],
    ).not.toHaveProperty('chainEvidence');
    expect(
      markContextChains([
        { fromUid: 'a', uid: 'b', type: 'calls', direction: 'outgoing' },
        { fromUid: 'b', uid: 'a', type: 'calls', direction: 'outgoing' },
      ])[0],
    ).not.toHaveProperty('chainEvidence');
  });

  it('trims overrepresented categories and preserves every available leader', () => {
    expect(
      contextTrimCategory({
        excerpts: [{ content: 'x'.repeat(1000) }, { content: 'y'.repeat(1000) }],
        tests: [{}, {}],
      }),
    ).toBe('excerpts');
    expect(
      contextTrimCategory({
        excerpts: [{}],
        relationships: [{}],
        tests: [{}],
        files: [{}],
        symbols: [{}],
      }),
    ).toBeUndefined();
    expect(contextTrimCategory({ relationships: [{}, {}] })).toBe('relationships');
    expect(
      contextTrimCategory({ files: Array(5).fill({ path: 'a'.repeat(100) }), tests: [{}, {}] }, 5),
    ).toBe('tests');
  });

  it('prefers an explicitly named path over a graph-ranked document', () => {
    const files = rankContextFiles(
      [{ path: 'docs/overview.md' }],
      [
        { path: 'docs/overview.md', pathTerms: [], contentTerms: ['handler'] },
        { path: 'src/handler.ts', pathTerms: ['handler'], contentTerms: [] },
      ],
      'inspect src/handler.ts',
    );
    expect(files[0].path).toBe('src/handler.ts');
  });

  it('prefers multiple name matches with graph support over one word in a phrase', () => {
    const graph = [{ path: 'src/ledger-settlement.ts' }, { path: 'src/ledger.ts' }];
    const lexical = [
      { path: 'src/ledger-settlement.ts', pathTerms: ['ledger', 'settlement'], contentTerms: [] },
      { path: 'src/ledger.ts', pathTerms: ['ledger'], contentTerms: [] },
    ];
    expect(rankContextFiles(graph, lexical, 'trace ledger settlement processing')[0].path).toBe(
      'src/ledger-settlement.ts',
    );
    expect(rankContextFiles(graph, lexical, 'ledger')[0].path).toBe('src/ledger.ts');
    expect(rankContextFiles(graph, lexical, 'inspect ledger.ts processing')[0].path).toBe(
      'src/ledger.ts',
    );
    expect(rankContextFiles(graph, lexical, 'inspect src/ledger.ts processing')[0].path).toBe(
      'src/ledger.ts',
    );
  });

  it('uses named graph evidence for definitions, callers, impact, tests and errors', () => {
    const files = [
      { path: 'src/consumer.ts' },
      { path: 'src/provider.ts' },
      { path: 'src/recovery.ts' },
    ];
    const symbols = [
      { uid: 'provider', name: 'deliverParcel', kind: 'Function', path: 'src/provider.ts' },
      { uid: 'recovery', name: 'handleDeliveryFailure', kind: 'Function', path: 'src/recovery.ts' },
    ];
    const relationships = [
      {
        fromUid: 'provider',
        uid: 'consumer',
        direction: 'incoming',
        type: 'CALLS',
        path: 'src/consumer.ts',
      },
      {
        fromUid: 'provider',
        uid: 'dependent',
        direction: 'incoming',
        type: 'IMPORTS',
        path: 'src/dependent.ts',
      },
      {
        fromUid: 'unrelated',
        uid: 'stranger',
        direction: 'incoming',
        type: 'CALLS',
        path: 'src/stranger.ts',
      },
    ];
    const evidence = { symbols, relationships, tests: [{ path: 'tests/delivery.test.ts' }] };
    expect(rankContextFiles(files, [], 'implementation of deliverParcel', evidence)[0].path).toBe(
      'src/provider.ts',
    );
    expect(rankContextFiles(files.slice(1), [], 'callers of deliverParcel', evidence)[0].path).toBe(
      'src/consumer.ts',
    );
    const impact = rankContextFiles(files.slice(1), [], 'impact of deliverParcel', evidence);
    expect(impact.some((row) => row.path === 'src/dependent.ts')).toBe(true);
    expect(impact.some((row) => row.path === 'src/stranger.ts')).toBe(false);
    expect(rankContextFiles(files, [], 'tests for deliverParcel', evidence)[0].path).toBe(
      'tests/delivery.test.ts',
    );
    expect(rankContextFiles(files, [], 'diagnose delivery error', evidence)[0].path).toBe(
      'src/recovery.ts',
    );
    expect(
      rankContextFiles(files, [], 'callers of unknownName', evidence).some(
        (row) => row.path === 'src/stranger.ts',
      ),
    ).toBe(false);
    expect(
      rankContextSymbols(
        [
          ...symbols,
          { uid: 'consumer', name: 'dispatch', kind: 'Function', path: 'src/consumer.ts' },
        ],
        files,
        'callers of deliverParcel',
        relationships,
      )[0].uid,
    ).toBe('consumer');
    expect(
      rankContextSymbols(symbols, files, 'diagnose delivery error', relationships)[0].uid,
    ).toBe('recovery');
  });

  it('prefers named definitions for neutral questions without treating validation as testing', () => {
    const files = [{ path: 'src/consumer.ts' }, { path: 'src/validator.ts' }];
    const symbols = [
      { uid: 'v', name: 'verifyCredential', path: 'src/validator.ts', kind: 'Function' },
    ];
    expect(rankContextFiles(files, [], 'how does verifyCredential work', { symbols })[0].path).toBe(
      'src/validator.ts',
    );
    expect(rankContextFiles(files, [], 'как работает verifyCredential', { symbols })[0].path).toBe(
      'src/validator.ts',
    );
    expect(contextIntent('проверка входных данных')).toBe('general');
    expect(contextIntent('verify password')).toBe('general');
    expect(contextIntent('tests for input validation')).toBe('tests');
  });

  it('retains excerpts with many file matches and continues unique files and tests', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-ranking-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      await fs.mkdir(path.join(root, 'src'));
      await fs.mkdir(path.join(root, 'tests'));
      const topSymbols = Array.from({ length: 8 }, (_, i) => ({
        nodeId: `Function:unit${i}`,
        name: `unit${i}`,
        filePath: `src/unit${i}.ts`,
      }));
      await Promise.all(
        topSymbols.map((item, i) =>
          fs.writeFile(
            path.join(root, item.filePath),
            `export function unit${i}() { return 'widget'; }\n`,
          ),
        ),
      );
      await fs.writeFile(path.join(root, 'tests/unit.test.ts'), 'widget unit\n');
      exploreMock.mockResolvedValue({
        topSymbols,
        topProcesses: [],
        warnings: [],
        retrievalDiagnostics: { warnings: [] },
      });
      const runtime: ContextRuntime = {
        resolveRepo: async (id) => ({ id, repoPath: root }),
        callTool: async (_method, params) => {
          const uid = (params as { uid: string }).uid;
          const item = topSymbols.find((symbol) => symbol.nodeId === uid)!;
          const index = topSymbols.indexOf(item);
          const next = index < 2 ? topSymbols[index + 1] : undefined;
          return {
            symbol: {
              uid,
              name: item.name,
              filePath: item.filePath,
              kind: 'Function',
              startLine: 0,
              endLine: 0,
            },
            incoming: {
              imports: [{ uid: 'test', name: 'unit.test.ts', filePath: 'tests/unit.test.ts' }],
            },
            outgoing: {
              calls: next ? [{ uid: next.nodeId, name: next.name, filePath: next.filePath }] : [],
            },
          };
        },
      };
      const first = await gnContext(
        'fixture',
        { action: 'context', query: 'widget unit', budget_bytes: 4000 },
        runtime,
      );
      expect((first.files as unknown[]).length).toBeGreaterThan(0);
      expect((first.excerpts as unknown[]).length).toBeGreaterThan(0);
      expect(first.continuationCursor).toBeTruthy();
      const normal = await gnContext(
        'fixture',
        { action: 'context', query: 'widget unit', budget_bytes: 8000 },
        runtime,
      );
      expect((normal.files as unknown[]).length).toBeGreaterThanOrEqual(5);
      expect(Buffer.byteLength(JSON.stringify(normal))).toBeLessThanOrEqual(8000);
      const relationships = first.relationships as Array<Record<string, unknown>>;
      const leader = relationships.find((row) => row.chain);
      expect(leader).toMatchObject({
        chain: ['Function:unit0', 'Function:unit1', 'Function:unit2'],
        chainEdges: [
          {
            type: 'CALLS',
            callerUid: 'Function:unit0',
            calleeUid: 'Function:unit1',
            observedFromUid: 'Function:unit0',
            observedDirection: 'outgoing',
          },
          {
            type: 'CALLS',
            callerUid: 'Function:unit1',
            calleeUid: 'Function:unit2',
            observedFromUid: 'Function:unit1',
            observedDirection: 'outgoing',
          },
        ],
      });
      expect(
        relationships.some(
          (row) => row.fromUid === 'Function:unit1' && row.uid === 'Function:unit2',
        ),
      ).toBe(false);
      const files = [...(first.files as Array<{ path: string }>)];
      const tests = [...(first.tests as Array<{ path: string }>)];
      const continuedRelationships: Array<Record<string, unknown>> = [];
      let cursor = first.continuationCursor as string | undefined;
      while (cursor) {
        const page = await gnContext(
          'fixture',
          { action: 'context', cursor, budget_bytes: 4000 },
          runtime,
        );
        files.push(...((page.files as Array<{ path: string }>) ?? []));
        tests.push(...((page.tests as Array<{ path: string }>) ?? []));
        continuedRelationships.push(
          ...((page.relationships as Array<Record<string, unknown>>) ?? []),
        );
        cursor = page.continuationCursor as string | undefined;
      }
      expect(files).toHaveLength(8);
      expect(new Set(files.map((item) => item.path)).size).toBe(8);
      expect(tests.map((item) => item.path)).toEqual(['tests/unit.test.ts']);
      expect(
        continuedRelationships.some(
          (row) => row.fromUid === 'Function:unit1' && row.uid === 'Function:unit2',
        ),
      ).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('finds a late implementation for a short request and keeps original coordinates', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-late-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      const line = 'export function parcelWindowLimit() { return 12; }';
      await fs.writeFile(
        path.join(root, 'policy.ts'),
        '// parcel window limit\n'.repeat(310) + line + '\n',
      );
      exploreMock.mockResolvedValue({ topSymbols: [], topProcesses: [], warnings: [] });
      const result = await gnContext(
        'fixture',
        { action: 'context', query: 'parcel window limit', budget_bytes: 6000 },
        {
          resolveRepo: async (id) => ({ id, repoPath: root }),
          callTool: async () => ({}),
        },
      );
      expect(result.excerpts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'policy.ts',
            content: expect.stringContaining('311: ' + line),
          }),
        ]),
      );
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(6000);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('recovers the initial window when a late match is beyond the line preview', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-late-prefix-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      await fs.writeFile(
        path.join(root, 'policy.ts'),
        'function parcel() {}\n' +
          '\n'.repeat(98) +
          'return ' +
          ' '.repeat(150) +
          'parcelWindowLimit();',
      );
      exploreMock.mockResolvedValue({ topSymbols: [], topProcesses: [], warnings: [] });
      const result = await gnContext(
        'fixture',
        { action: 'context', query: 'parcel window limit', budget_bytes: 6000 },
        {
          resolveRepo: async (id) => ({ id, repoPath: root }),
          callTool: async () => ({}),
        },
      );
      expect(result.excerpts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ content: expect.stringContaining('1: function parcel') }),
        ]),
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('includes a bounded source window when graph retrieval finds no symbol', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-lexical-excerpt-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      await fs.mkdir(path.join(root, 'src'));
      await fs.writeFile(
        path.join(root, 'src/request-handler.ts'),
        'export function handleRequest(input: string) {\n  return input.trim();\n}\n',
      );
      exploreMock.mockResolvedValue({
        topSymbols: [],
        topProcesses: [],
        warnings: [],
        retrievalDiagnostics: { warnings: [] },
      });
      const runtime: ContextRuntime = {
        resolveRepo: async (id) => ({ id, repoPath: root }),
        callTool: async () => ({}),
      };
      const result = await gnContext(
        'fixture',
        { action: 'context', query: 'обработка запроса', budget_bytes: 6000 },
        runtime,
      );
      expect(result.files).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: 'src/request-handler.ts' })]),
      );
      expect(result.excerpts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'src/request-handler.ts',
            content: expect.stringContaining('function handleRequest'),
          }),
        ]),
      );
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(6000);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the source window in the actual serialized first page', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-wire-excerpt-'));
    const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      await fs.mkdir(path.join(root, 'src'));
      await fs.writeFile(
        path.join(root, 'src/request-handler.ts'),
        'export function handleRequest(input: string) {\n  return input.trim();\n}\n',
      );
      exploreMock.mockResolvedValue({
        topSymbols: [],
        topProcesses: [],
        warnings: [],
        retrievalDiagnostics: { warnings: [] },
      });
      const backend = {
        resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
        ensureRepoInitialized: async () => {},
        withPreparedRepoRead: async (
          _repo: unknown,
          _options: unknown,
          operation: () => Promise<unknown>,
        ) => operation(),
        callTool: async () => ({}),
      };
      const server = createMCPServer(backend as never);
      const handler = registrations.mock.calls.find(
        ([schema]) => schema === CallToolRequestSchema,
      )![1] as any;
      const response = await handler({
        params: {
          name: 'gn_context',
          arguments: {
            repo: 'fixture',
            action: 'context',
            query: 'обработка запроса',
            budget_bytes: 4096,
          },
        },
      });
      expect(response.isError, JSON.stringify(response)).toBeFalsy();
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(4096);
      const page = JSON.parse(response.content[0].text);
      expect(page.files[0].path).toBe('src/request-handler.ts');
      expect(page.excerpts[0].content).toContain('function handleRequest');
      await fs.mkdir(path.join(root, 'test'));
      await fs.writeFile(
        path.join(root, 'test/request-handler.test.ts'),
        'handleRequest("value");\n',
      );
      exploreMock.mockResolvedValue({
        topSymbols: [
          { name: 'handleRequest', filePath: 'src/request-handler.ts', nodeId: 'handler' },
        ],
        topProcesses: [],
        warnings: [],
        retrievalDiagnostics: { warnings: [] },
      });
      backend.callTool = async () => ({
        symbol: { name: 'handleRequest', startLine: 1, endLine: 3 },
        incoming: {
          CALLS: [{ uid: 'first', name: 'first', filePath: 'test/request-handler.test.ts' }],
        },
      });
      const related = await handler({
        params: {
          name: 'gn_context',
          arguments: {
            repo: 'fixture',
            task_id: 'links',
            action: 'context',
            query: 'inspect request handling',
            budget_bytes: 8000,
          },
        },
      });
      const evidence = JSON.parse(related.content[0].text);
      expect(evidence.excerpts[0].path).toBe('src/request-handler.ts');
      expect(evidence.relationships[0]).toMatchObject({ name: 'first', type: 'CALLS' });
      expect(evidence.tests[0].path).toBe('test/request-handler.test.ts');
      await server.close();
    } finally {
      registrations.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
