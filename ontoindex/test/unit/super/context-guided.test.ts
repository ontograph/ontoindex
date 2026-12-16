import { expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../../src/mcp/server.js';
import { GuidedNavigation } from '../../../src/mcp/super/guided-navigation.js';

const task = { repo: '/work/repo', task_id: 'one' };
const discovery = { ...task, action: 'context', query: 'example' };
const excerpt = { path: 'lib/example.ts', startLine: 5, endLine: 7, content: '5: example()' };
const evidence = {
  action: 'context',
  excerpts: [excerpt],
  tests: [{ path: 'test/example.ts' }],
  relationships: [{ from: 'example', name: 'caller', path: 'main.ts' }],
};
const fits = () => true;
const refFor = (guide: GuidedNavigation) =>
  (guide.deliver(discovery, evidence, fits).nextStep as { ref: string }).ref;

it('only advertises and dispatches opt-in, read-only shortcuts', async () => {
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  try {
    for (const enabled of ['0', '1']) {
      vi.stubEnv('ONTOINDEX_GUIDED_TOOLS', enabled);
      registrations.mockClear();
      const server = createMCPServer({} as never, { transport: 'http' });
      try {
        const handler = (schema: unknown) =>
          registrations.mock.calls.find(([key]) => key === schema)![1] as any;
        const listed = (await handler(ListToolsRequestSchema)()).tools.filter((t: any) =>
          ['gn_symbol', 'gn_find', 'gn_read'].includes(t.name),
        );
        expect(listed).toHaveLength(enabled === '1' ? 3 : 0);
        for (const t of listed) {
          expect(t.annotations.readOnlyHint).toBe(true);
          expect(t.inputSchema.properties.action).toBeUndefined();
          const result = await handler(CallToolRequestSchema)({
            params: { name: t.name, arguments: { action: 'reset', ...task } },
          });
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toMatch(/shortcut/i);
        }
      } finally {
        await server.close();
      }
    }
  } finally {
    vi.unstubAllEnvs();
    registrations.mockRestore();
  }
});

it('confines refs to one task, repository, session and mode with bounded expiry', () => {
  const g = new GuidedNavigation();
  const ref = refFor(g);
  expect(g.route('gn_read', { ...task, ref })).toMatchObject({
    path: excerpt.path,
    start_line: 1,
    end_line: 19,
  });
  for (const invalid of [
    { repo: '/work/two' },
    { task_id: 'other' },
    { read_mode: 'committed' },
    { path: 'other' },
    { cursor: 'abc' },
    { action: 'changes' },
    { api_version: 1 },
  ]) {
    expect(() => g.route('gn_read', { ...task, ref, ...invalid })).toThrow();
  }
  expect(() => new GuidedNavigation().route('gn_read', { ...task, ref })).toThrow(/expired_ref/);
  vi.useFakeTimers();
  try {
    vi.advanceTimersByTime(31 * 60_000);
    expect(() => g.route('gn_read', { ...task, ref })).toThrow(/expired_ref/);
  } finally {
    vi.useRealTimers();
  }
  const other = refFor(g);
  g.deliver({ ...task, action: 'reset' }, {}, fits);
  expect(() => g.route('gn_read', { ...task, ref: other })).toThrow();
  const legacy = refFor(g);
  g.deliver({ ...task, action: 'reset', api_version: 1 }, {}, fits);
  expect(() => g.route('gn_read', { ...task, ref: legacy })).toThrow();
});

it('expands one or multiple excerpt refs without weakening scope and selector checks', () => {
  const g = new GuidedNavigation();
  const second = { ...excerpt, path: 'src/other.ts' };
  const page = g.deliver(discovery, { ...evidence, excerpts: [excerpt, second] }, fits);
  const [ref, other] = (page.excerpts as { ref: string }[]).map((e) => e.ref);
  const targets = [{ ref }, { ref: other }, { path: 'lib/third.ts', start_line: 2 }];
  const result = g.route('gn_read', { ...task, targets, force_read: true });
  expect(result).toMatchObject({
    action: 'read',
    force_read: true,
    targets: [
      { path: excerpt.path, start_line: 1, end_line: 19 },
      { path: second.path, start_line: 1, end_line: 19 },
      targets[2],
    ],
  });
  expect(g.route('gn_context', { ...task, action: 'auto', ref })).toEqual(
    g.route('gn_read', { ...task, ref }),
  );
  expect(g.route('gn_context', { ...task, action: 'read', targets })).toMatchObject({
    targets: result.targets,
  });
  const budgets = { task_budget_tokens: 5000, response_budget_bytes: 4096 };
  for (const selector of [{ ref }, { targets }]) {
    const request = { ...task, ...selector, ...budgets };
    expect(g.route('gn_context', { ...request, action: 'read' })).toMatchObject(budgets);
    expect(() => g.route('gn_read', request)).toThrow(/advertised fields/);
  }
  for (const extra of [
    { task_id: 'another' },
    { repo: '/other' },
    { read_mode: 'committed' },
    { cursor: 'abc' },
    { ref },
    { path: excerpt.path },
    { targets: [{ ref, path: excerpt.path }] },
    { targets: [{ ref, repo: '/elsewhere' }] },
    { targets: [{ ref }, { ref: 'unknown' }] },
    { targets: Array(21).fill({ ref }) },
  ])
    expect(() => g.route('gn_read', { ...task, targets, ...extra })).toThrow();
  expect(() => g.route('gn_context', { ...task, action: 'find', targets })).toThrow();
  expect(() =>
    g.route('gn_context', { ...task, action: 'read', targets, api_version: 1 }),
  ).toThrow();
});

it('tracks full reads without a status and drops stale refs on subsequent diff pages', () => {
  const g = new GuidedNavigation();
  const ref = refFor(g);
  const resume = () => g.deliver({ ...task, action: 'resume' }, {}, fits).investigation;
  g.deliver(
    { ...task, action: 'read' },
    { path: excerpt.path, format: 'full', binary: false },
    fits,
  );
  expect(resume()).toMatchObject({ openedPaths: [excerpt.path], unverifiedPaths: [] });
  const page = { action: 'changes', files: [{ path: excerpt.path }] };
  g.deliver({ ...task, action: 'changes' }, { ...page, changed: false }, fits);
  expect(g.route('gn_read', { ...task, ref })).toMatchObject({ path: excerpt.path });
  g.deliver({ ...task, action: 'changes', cursor: 'next' }, page, fits);
  expect(() => g.route('gn_read', { ...task, ref })).toThrow(/expired_ref/);
  expect(resume()).toMatchObject({ openedPaths: [], unverifiedPaths: [excerpt.path] });
});

it('only links delivered excerpts, expands a unique enclosing symbol and respects budgets', () => {
  const g = new GuidedNavigation();
  expect(g.deliver(discovery, evidence, () => false)).toBe(evidence);
  expect(g.deliver({ ...discovery, api_version: 1 }, evidence, fits)).toBe(evidence);
  expect(g.deliver({ ...discovery, task_id: undefined }, evidence, fits)).toBe(evidence);
  const symbol = { uid: 'fn', path: excerpt.path, startLine: 4, endLine: 10 };
  const result = g.deliver(discovery, { ...evidence, symbols: [symbol] }, fits);
  const ref = (result.nextStep as { ref: string }).ref;
  expect(g.route('gn_read', { ...task, ref })).toMatchObject({
    format: 'symbol',
    symbol_uid: 'fn',
  });
  expect(g.route('gn_read', { ...task, ref, force_read: true })).toEqual({
    ...task,
    action: 'read',
    path: excerpt.path,
    symbol_uid: 'fn',
    format: 'symbol',
    force_read: true,
  });
});

it('remembers opened paths and marks historical links after an edit, without source reuse', () => {
  const g = new GuidedNavigation();
  const ref = refFor(g);
  g.deliver(
    { ...task, action: 'read' },
    { results: [{ path: excerpt.path, status: 'found' }] },
    fits,
  );
  const page = g.deliver({ ...task, action: 'resume' }, {}, fits);
  expect(page.investigation).toMatchObject({ openedPaths: [excerpt.path], unverifiedPaths: [] });
  expect(JSON.stringify(page)).not.toContain(excerpt.content);
  const changed = g.deliver(
    { ...task, action: 'read' },
    { action: 'changes', files: [{ path: excerpt.path }] },
    fits,
  );
  expect(changed.afterEdit).toMatchObject({
    candidateTests: ['test/example.ts'],
    previousLinks: [{ name: 'caller' }],
  });
  expect(() => g.route('gn_read', { ...task, ref })).toThrow(/expired_ref/);
});

it('repairs only exact names and changes advice after repeated failures or empty searches', () => {
  const g = new GuidedNavigation();
  expect(g.route('gn_symbol', { query: 'Δ0' })).toEqual({ action: 'symbol', symbol: 'Δ0' });
  const ambiguous = { ...task, action: 'symbol', query: 'several secret words' };
  expect(g.route('gn_context', ambiguous)).toEqual(ambiguous);
  const first = g.error(ambiguous, 'symbol lookup requires one exact symbol name or UID.');
  expect(first).toContain('"action":"context"');
  expect(first).not.toContain('secret');
  expect(g.error(ambiguous, 'symbol lookup requires one exact symbol name or UID.')).toMatch(
    /Repeated failure/,
  );
  const find = { ...task, action: 'find', pattern: 'q' };
  expect(g.deliver(find, { matches: [] }, fits).nextStep).toBeUndefined();
  expect(g.deliver(find, { matches: [] }, fits).nextStep).toMatch(/Broaden/);
});
