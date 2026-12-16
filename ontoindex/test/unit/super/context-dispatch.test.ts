import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const temporaryRoots: string[] = [];
let spoolDirectoriesBefore = new Set<string>();

async function listChangeSpools(): Promise<string[]> {
  return (await fs.readdir(os.tmpdir())).filter((name) =>
    name.startsWith('ontoindex-context-changes-'),
  );
}

async function listContextSpools(): Promise<string[]> {
  const prefixes = [
    `ontoindex-context-changes-${process.pid}-`,
    `ontoindex-context-pages-${process.pid}-`,
    `ontoindex-context-read-${process.pid}-`,
  ];
  return (await fs.readdir(os.tmpdir())).filter((name) =>
    prefixes.some((prefix) => name.startsWith(prefix)),
  );
}

interface ContextHandlerResponse {
  isError?: boolean;
  content: Array<{ text: string }>;
  structuredContent?: Record<string, unknown>;
}

async function createGitRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-context-dispatch-'));
  temporaryRoots.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'ontoindex-test@example.invalid'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'OntoIndex Test'], { cwd: root });
  return root;
}

async function createContextCall(
  root: string | Record<string, string>,
  defaultRepo = 'fixture',
  backendOverrides: Record<string, unknown> = {},
): Promise<(args: Record<string, unknown>) => Promise<ContextHandlerResponse>> {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  const { createMCPServer } = await import('../../../src/mcp/server.js');
  const repoRoots = typeof root === 'string' ? { fixture: root } : root;
  const backend = {
    resolveRepo: vi.fn(async (repoId?: string) => {
      const selectedRepo = repoId ?? defaultRepo;
      const repoPath = repoRoots[selectedRepo];
      if (!repoPath) throw new Error(`Unknown fixture repository: ${selectedRepo}`);
      return { id: selectedRepo, name: selectedRepo, repoPath };
    }),
    ensureRepoInitialized: vi.fn(),
    callTool: vi.fn(async () => ({})),
    ...backendOverrides,
  };
  createMCPServer(backend as never);
  const handler = registrations.mock.calls
    .slice()
    .reverse()
    .find(([schema]) => schema === CallToolRequestSchema)?.[1] as
    | ((request: {
        params: { name: string; arguments: Record<string, unknown> };
      }) => Promise<ContextHandlerResponse>)
    | undefined;
  if (!handler) throw new Error('gn_context MCP call handler was not registered.');
  return async (args) =>
    handler({
      params: { name: 'gn_context', arguments: { repo: defaultRepo, ...args } },
    });
}

function parseResponse(response: ContextHandlerResponse): Record<string, unknown> {
  expect(response.isError, JSON.stringify(response)).toBeUndefined();
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

async function collectPatches(
  call: (args: Record<string, unknown>) => Promise<ContextHandlerResponse>,
  first: Record<string, unknown>,
  budget: number,
): Promise<Map<string, string>> {
  const patches = new Map<string, string>();
  const indexes = new Map<string, number>();
  let page = first;
  for (;;) {
    for (const item of page.files as Array<{
      path: string;
      patch: string;
      patchPart: { index: number };
    }>) {
      expect(item.patchPart.index).toBe((indexes.get(item.path) ?? 0) + 1);
      indexes.set(item.path, item.patchPart.index);
      patches.set(item.path, (patches.get(item.path) ?? '') + item.patch);
    }
    if (!page.continuationCursor) return patches;
    page = parseResponse(
      await call({ action: 'changes', cursor: page.continuationCursor, budget_bytes: budget }),
    );
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  const createdSpools = (await listContextSpools()).filter(
    (name) => !spoolDirectoriesBefore.has(name),
  );
  await Promise.all(
    createdSpools.map((name) =>
      fs.rm(path.join(os.tmpdir(), name), { recursive: true, force: true }),
    ),
  );
  await Promise.all(
    temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

beforeEach(async () => {
  spoolDirectoriesBefore = new Set(await listContextSpools());
});

describe('gn_context MCP dispatch for Git changes', () => {
  it('returns unverified checks tied to changed branch lines through MCP', async () => {
    vi.stubEnv('ONTOINDEX_NAVIGATION_V2', '1');
    const root = await createGitRoot();
    await fs.writeFile(
      path.join(root, 'sample.ts'),
      'export function run(x: boolean) {\n  return x;\n}\n',
    );
    execFileSync('git', ['add', 'sample.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'sample.ts'),
      'export function run(x: boolean) {\n  if (x) return true;\n  return false;\n}\n',
    );
    const call = await createContextCall(root);
    const page = parseResponse(
      await call({ action: 'changes', base_ref: 'HEAD', budget_bytes: 4096 }),
    );
    expect(page.suggestedChecks).toEqual([
      expect.objectContaining({
        path: 'sample.ts',
        line: 2,
        kind: 'branch',
        verification: 'not confirmed',
      }),
    ]);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(4096);
    vi.stubEnv('ONTOINDEX_NAVIGATION_V2', 'true');
    const disabled = parseResponse(
      await call({ action: 'changes', base_ref: 'HEAD', budget_bytes: 4096 }),
    );
    expect(disabled.suggestedChecks).toBeUndefined();
  });
  it('identifies removed branch candidates in the base revision', async () => {
    vi.stubEnv('ONTOINDEX_NAVIGATION_V2', '1');
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'sample.ts'), 'if (denied) throw error;\nrun();\n');
    execFileSync('git', ['add', 'sample.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    await fs.writeFile(path.join(root, 'sample.ts'), 'run();\n');
    const call = await createContextCall(root);
    const page = parseResponse(
      await call({ action: 'changes', base_ref: 'HEAD', budget_bytes: 4096 }),
    );
    expect(page.suggestedChecks).toEqual([
      expect.objectContaining({
        path: 'sample.ts',
        line: 1,
        revision: 'base',
        verification: 'not confirmed',
      }),
    ]);
  });
  it('reads and continues open ranges through the MCP protocol', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { createMCPServer } = await import('../../../src/mcp/server.js');
    const root = await createGitRoot();
    const source = Array.from({ length: 40 }, (_, i) => `line ${i + 1} ${'x'.repeat(30)}`);
    await fs.writeFile(path.join(root, 'sample.ts'), source.join('\n'));
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      callTool: async () => ({}),
    };
    const server = createMCPServer(backend as never);
    const client = new Client({ name: 'open-range-test', version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(right);
      await client.connect(left);
      for (const selector of [
        { action: 'auto', path: 'sample.ts', start_line: 3 },
        { action: 'read', format: 'slice', targets: [{ path: 'sample.ts', start_line: 3 }] },
      ]) {
        let args: Record<string, unknown> = {
          repo: 'fixture',
          ...selector,
          force_read: true,
          budget_bytes: 1400,
        };
        const seen: number[] = [];
        for (;;) {
          const response = await client.callTool({ name: 'gn_context', arguments: args });
          expect(response.isError).toBeFalsy();
          const page = JSON.parse((response.content as Array<{ text: string }>)[0].text);
          expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1400);
          const items = page.results ?? [page];
          for (const item of items) {
            for (const line of String(item.linesText ?? '')
              .split('\n')
              .filter(Boolean))
              seen.push(Number(line.split('|')[0]));
          }
          if (!page.continuationCursor) break;
          args = {
            repo: 'fixture',
            action: 'read',
            cursor: page.continuationCursor,
            budget_bytes: 1400,
          };
        }
        expect(seen).toEqual(source.slice(2).map((_, i) => i + 3));
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('accepts safe selector aliases through MCP and rejects conflicts before backend access', async () => {
    const { getPublicToolDefinitions } = await import('../../../src/mcp/shared/tool-registry.js');
    const definition = getPublicToolDefinitions({ includeFacades: true }).find(
      (tool) => tool.name === 'gn_context',
    );
    const properties = definition!.inputSchema.properties as Record<string, any>;
    expect(properties).toMatchObject({
      literal: { type: 'string' },
      query: { type: 'string' },
      path: { type: 'string' },
      scope: { type: 'string' },
      start_line: { type: 'integer' },
      end_line: { type: 'integer' },
    });
    expect(properties.targets.items.properties.format.enum).toEqual([
      'auto',
      'full',
      'slice',
      'symbol',
    ]);
    const root = await createGitRoot();
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(path.join(root, 'src', 'sample.ts'), 'one\ntwo\nthree\n');
    const callContext = await createContextCall(root);
    for (const selector of [
      { query: 'two' },
      { literal: 'two' },
      { pattern: 'two', path: 'src/' },
      { pattern: 'two', scope: '/' },
    ]) {
      const found = parseResponse(await callContext({ action: 'find', ...selector }));
      expect(found.matches).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: 'src/sample.ts', line: 2 })]),
      );
    }
    const slice = parseResponse(
      await callContext({
        action: 'read',
        path: 'src/sample.ts',
        api_version: 1,
        start_line: 2,
        end_line: 3,
      }),
    );
    expect(slice).toMatchObject({
      format: 'slice',
      lines: [
        expect.objectContaining({ line: 2, text: 'two' }),
        expect.objectContaining({ line: 3, text: 'three' }),
      ],
    });
    const batch = parseResponse(
      await callContext({
        action: 'read',
        targets: [
          { path: 'src/sample.ts', format: 'full' },
          { path: 'src/sample.ts', format: 'slice', start_line: 2, end_line: 3 },
        ],
      }),
    );
    expect(batch.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ targetIndex: 0, linesText: '1|one\n2|two\n3|three' }),
        expect.objectContaining({ targetIndex: 1, linesText: '2|two\n3|three' }),
      ]),
    );
    const forcedBatch = parseResponse(
      await callContext({
        action: 'read',
        task_id: 'provenance-test',
        force_read: true,
        targets: [1, 2, 3].map((line) => ({
          path: 'src/sample.ts',
          start_line: line,
          end_line: line,
        })),
      }),
    );
    expect(forcedBatch.results).toMatchObject(
      [1, 2, 3].map(() => ({ provenance: { source: 'working-tree' } })),
    );
    const legacyBatch = parseResponse(
      await callContext({
        action: 'read',
        api_version: 1,
        targets: [1, 2, 3].map((line) => ({
          path: 'src/sample.ts',
          start_line: line,
          end_line: line,
        })),
      }),
    );
    expect(legacyBatch.results).toMatchObject(
      [1, 2, 3].map(() => ({ provenance: { source: 'working-tree' } })),
    );
    for (const request of [
      { action: 'auto', path: 'src/sample.ts', start_line: 2, force_read: true },
      { action: 'read', path: 'src/sample.ts', format: 'slice', start_line: 2, force_read: true },
    ]) {
      const open = parseResponse(await callContext(request));
      expect(open.linesText ?? open.lines).toEqual(expect.anything());
      expect(JSON.stringify(open)).toContain('three');
    }
    for (const request of [
      {
        action: 'read',
        force_read: true,
        targets: [{ path: 'src/sample.ts', format: 'slice', start_line: 2 }],
      },
      {
        action: 'auto',
        format: 'slice',
        force_read: true,
        targets: [{ path: 'src/sample.ts', start_line: 2 }],
      },
    ]) {
      const open = parseResponse(await callContext(request));
      expect(open.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ targetIndex: 0, linesText: '2|two\n3|three' }),
        ]),
      );
    }
    for (const invalid of [
      { action: 'auto', cursor: 'x' },
      { action: 'find', pattern: 'x', targets: [{ path: 'src/sample.ts' }] },
      { action: 'find', pattern: 'x', scope: '/etc/' },
      { action: 'find', pattern: 'x', scope: '../' },
      { action: 'read', path: 'src/sample.ts', format: 'full', start_line: 1 },
      {
        action: 'read',
        targets: [
          { path: 'src/sample.ts', symbol: 'test', format: 'full', start_line: 1, end_line: 2 },
        ],
      },
      {
        action: 'read',
        api_version: 1,
        path: 'src/sample.ts',
        format: 'full',
        start_line: 1,
        end_line: 2,
      },
      { action: 'find', pattern: 'x', context_lines: 101 },
    ])
      expect((await callContext(invalid)).isError, JSON.stringify(invalid)).toBe(true);
    const limited = parseResponse(
      await callContext({
        action: 'find',
        path: 'src/sample.ts',
        pattern: 'two',
        format: 'focus',
        context_lines: 12,
      }),
    );
    expect(limited.warnings).toContain(
      'find context_lines limited to 10. Use read for wider ranges.',
    );
    for (const corrected of [
      {
        action: 'read',
        format: 'full',
        targets: [
          { path: 'src/sample.ts', start_line: 1, end_line: 2 },
          { path: 'src/sample.ts', start_line: 2, end_line: 3 },
        ],
      },
      {
        action: 'read',
        targets: [{ path: 'src/sample.ts', format: 'full', start_line: 1, end_line: 2 }],
      },
      {
        action: 'read',
        targets: [{ path: 'src/sample.ts', format: 'full' }],
        start_line: 1,
        end_line: 2,
      },
    ]) {
      const result = parseResponse(await callContext({ ...corrected, force_read: true }));
      expect(result.results[0].linesText).toBe('1|one\n2|two');
    }
    const single = parseResponse(
      await callContext({
        action: 'read',
        path: 'src/sample.ts',
        format: 'full',
        start_line: 1,
        end_line: 2,
        force_read: true,
      }),
    );
    expect(single.linesText).toBe('1|one\n2|two');
  });
  it('returns a smaller edit with an explicit baseline and preserves forced disclosure', async () => {
    const root = await createGitRoot();
    const file = path.join(root, 'demo.ts');
    const before = Array.from({ length: 40 }, (_, i) => 'const item' + i + ' = ' + i + ';');
    await fs.writeFile(file, before.join('\n'));
    const call = await createContextCall(root);
    const args = { action: 'read', path: 'demo.ts', format: 'full', task_id: 'edit' };
    const first = parseResponse(await call(args));
    expect(first.linesText).toContain('1|const item0');
    const after = before.slice();
    after.splice(20, 0, '// inserted');
    await fs.writeFile(file, after.join('\n'));
    const delta = parseResponse(await call(args));
    expect(delta).toMatchObject({
      linesText: '21|// inserted',
      repeatedSource: {
        baseSha256: (first.provenance as Record<string, unknown>).sha256,
        unchangedPrefix: 20,
        unchangedSuffix: 20,
        removedLines: 0,
      },
    });
    const full = parseResponse(await call({ ...args, force_read: true }));
    expect(full.linesText).toContain('41|const item39');
    expect(full.repeatedSource).toBeUndefined();
    await fs.writeFile(file, before.join('\n'));
    expect(parseResponse(await call(args))).toMatchObject({ repeatedSource: { removedLines: 1 } });
  });

  it('accepts mixed read targets over MCP and reports invalid target selectors', async () => {
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'sample.ts'), 'one\ntwo\nthree\n');
    const callContext = await createContextCall(root);
    const page = parseResponse(
      await callContext({
        action: 'auto',
        targets: [{ path: 'sample.ts' }, { path: 'sample.ts', start_line: 2, end_line: 3 }],
      }),
    );
    expect(page, JSON.stringify(page)).toMatchObject({
      action: 'read',
      format: 'auto',
      results: [
        { targetIndex: 0, linesText: '1|one\n2|two\n3|three' },
        { targetIndex: 1, linesText: '2|two\n3|three' },
      ],
    });
    for (const target of [
      { path: 'sample.ts', end_line: 2 },
      { path: 'sample.ts', start_line: 1, end_line: 2, symbol: 'f' },
      { path: 'sample.ts', symbol: 'f', symbol_uid: 'uid' },
    ]) {
      const error = await callContext({ action: 'read', targets: [target] });
      expect(error.isError).toBe(true);
      expect(error.content[0].text).toMatch(/target|line range/i);
    }
  });
  it('accepts paths as batch read targets and rejects conflicting selectors', async () => {
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'sample.ts'), 'one\n');
    const call = await createContextCall(root);
    const page = parseResponse(await call({ action: 'read', paths: ['sample.ts'] }));
    expect(page).toMatchObject({
      action: 'read',
      results: [{ targetIndex: 0, linesText: '1|one' }],
    });
    const conflict = await call({
      action: 'read',
      paths: ['sample.ts'],
      targets: [{ path: 'sample.ts' }],
    });
    expect(conflict.isError).toBe(true);
  });
  it('returns available batch reads with an indexed missing-file error', async () => {
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'sample.ts'), 'one\n');
    const call = await createContextCall(root);
    const page = parseResponse(await call({ action: 'read', paths: ['missing.ts', 'sample.ts'] }));
    expect(page).toMatchObject({
      partial: true,
      results: [
        { targetIndex: 0, error: { code: 'FILE_NOT_FOUND', field: 'path' } },
        { targetIndex: 1, linesText: '1|one' },
      ],
    });
  });
  it('retains the partial marker on batch continuation pages', async () => {
    const root = await createGitRoot();
    await fs.writeFile(
      path.join(root, 'sample.ts'),
      Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n'),
    );
    const call = await createContextCall(root);
    const first = parseResponse(
      await call({ action: 'read', paths: ['missing.ts', 'sample.ts'], budget_bytes: 2048 }),
    );
    expect(first.partial).toBe(true);
    expect(first.continuationCursor).toBeTruthy();
    const next = parseResponse(
      await call({ action: 'read', cursor: first.continuationCursor, budget_bytes: 2048 }),
    );
    expect(next.partial).toBe(true);
  });
  it('returns structured diagnostics for incompatible selectors and missing files', async () => {
    const root = await createGitRoot();
    const call = await createContextCall(root);
    for (const [args, field] of [
      [{ action: 'symbol', symbol: 'name', depth: 2 }, 'depth'],
      [{ action: 'find', pattern: 'a', literal: 'b' }, 'literal'],
    ] as const) {
      const response = await call(args);
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toMatchObject({
        code: 'INVALID_ARGUMENT',
        field,
        nextRequest: expect.any(Object),
      });
    }
    const missing = await call({ action: 'read', path: 'missing.ts' });
    expect(missing.structuredContent).toMatchObject({ code: 'FILE_NOT_FOUND', field: 'path' });
  });
  it('identifies the invalid field in scoped context requests', async () => {
    const root = await createGitRoot();
    const call = await createContextCall(root);
    for (const [args, field] of [
      [{ action: 'context', scope: 'src' }, 'query'],
      [{ action: 'context', query: 'service', scope: '../outside' }, 'scope'],
    ] as const) {
      const response = await call(args);
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toMatchObject({
        code: 'INVALID_ARGUMENT',
        field,
        nextRequest: { action: 'context', query: 'describe the task' },
      });
    }
  });
  it('distinguishes access failures from internal failures', async () => {
    const root = await createGitRoot();
    for (const [error, code] of [
      [Object.assign(new Error('denied'), { code: 'EACCES' }), 'PERMISSION_DENIED'],
      [new Error('broken'), 'INTERNAL_ERROR'],
      [
        Object.assign(new Error('workspace failed'), { code: 'workspace_build_failed' }),
        'workspace_build_failed',
      ],
    ] as const) {
      const call = await createContextCall(root, 'fixture', {
        resolveRepo: async () => {
          throw error;
        },
      });
      const response = await call({ action: 'read', path: 'sample.ts' });
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toMatchObject({ code });
    }
  });
  it('recovers all targets on a forced repeat without rebuilding the workspace graph', async () => {
    const root = await createGitRoot();
    const file = path.join(root, 'sample.ts');
    await fs.writeFile(file, 'function selected() { return 1; }\n');
    await fs.writeFile(
      path.join(root, 'more.php'),
      '<?php\nclass More {\n public function second() { return 7; }\n}\n',
    );
    const ensureRepoInitialized = vi.fn(async () => {
      throw new Error('graph unavailable');
    });
    const call = await createContextCall(root, 'fixture', { ensureRepoInitialized });
    const args = {
      action: 'read',
      task_id: 'mix',
      read_mode: 'workspace',
      targets: [
        { path: 'sample.ts', start_line: 1, end_line: 1 },
        { path: 'sample.ts', symbol: 'selected' },
        { path: 'more.php', symbol: 'second' },
      ],
    };
    for (const force_read of [false, true]) {
      const page = parseResponse(await call({ ...args, force_read }));
      expect(page.results).toMatchObject([
        { targetIndex: 0, linesText: expect.stringContaining('return 1') },
        {
          targetIndex: 1,
          linesText: expect.stringContaining('return 1'),
          symbol: { name: 'selected', source: 'workspace-syntax' },
        },
        { targetIndex: 2, linesText: expect.stringContaining('return 7') },
      ]);
    }
    await fs.writeFile(file, '// moved\nfunction selected() { return 2; }\n');
    const changed = parseResponse(await call({ ...args, force_read: true }));
    expect(JSON.stringify(changed.results)).toContain('2|function selected() { return 2; }');
    expect(ensureRepoInitialized).not.toHaveBeenCalled();
  });

  it.each(['ts', 'js'])('resolves duplicate captures of one exported %s function', async (ext) => {
    const root = await createGitRoot();
    const file = 'sample.' + ext;
    await fs.writeFile(path.join(root, file), 'export const selected = () => 1;\n');
    const ensureRepoInitialized = vi.fn(async () => {
      throw new Error('graph unavailable');
    });
    const call = await createContextCall(root, 'fixture', { ensureRepoInitialized });
    const page = parseResponse(
      await call({ action: 'read', targets: [{ path: file, symbol: 'selected' }] }),
    );
    expect(page.results).toMatchObject([
      {
        symbol: { name: 'selected', kind: 'Function', source: 'workspace-syntax' },
        linesText: expect.stringContaining('export const selected'),
      },
    ]);
    expect(ensureRepoInitialized).not.toHaveBeenCalled();
  });

  it('discards unpublished snapshots before retrying an ambiguous batch with the graph', async () => {
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'sample.ts'), 'class A { run() {} }\nclass B { run() {} }');
    const call = await createContextCall(root, 'fixture', {
      ensureRepoInitialized: async () => {
        throw new Error('graph unavailable');
      },
    });
    const before = await listContextSpools();
    const response = await call({
      action: 'read',
      targets: [
        { path: 'sample.ts', start_line: 1, end_line: 1 },
        { path: 'sample.ts', symbol: 'run' },
      ],
    });
    expect(response.content[0].text).toContain('graph unavailable');
    expect((await listContextSpools()).sort()).toEqual(before.sort());
  });

  it('retains graph admission for ambiguous, missing, UID, pinned and committed targets', async () => {
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'sample.cs'), 'class User(string name) { }');
    await fs.writeFile(
      path.join(root, 'sample.ts'),
      'class A { run() {} }\nclass B { run() {} }\nfunction unique() {}',
    );
    const ensureRepoInitialized = vi.fn(async () => {
      throw new Error('graph unavailable');
    });
    const call = await createContextCall(root, 'fixture', { ensureRepoInitialized });
    for (const args of [
      { targets: [{ path: 'sample.cs', symbol: 'User' }] },
      { targets: [{ path: 'sample.ts', symbol: 'run' }] },
      { targets: [{ path: 'sample.ts', symbol: 'absent' }] },
      { targets: [{ path: 'sample.ts', symbol_uid: 'id' }] },
      { targets: [{ path: 'sample.ts', symbol: 'unique' }], api_version: 1, format: 'symbol' },
      { targets: [{ path: 'sample.ts', symbol: 'unique' }], read_mode: 'committed' },
    ]) {
      const response = await call({ action: 'read', ...args });
      expect(response.content[0].text).toContain('graph unavailable');
    }
    expect(ensureRepoInitialized).toHaveBeenCalledTimes(6);
  });

  it('skips graph preparation for unambiguous automatic workspace reads only', async () => {
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'sample.ts'), 'one\ntwo\nthree\n');
    const ensureRepoInitialized = vi.fn(async () => {
      throw new Error('graph unavailable');
    });
    const withPreparedRepoRead = vi.fn(
      async (_repo: unknown, _options: unknown, operation: () => Promise<unknown>) => operation(),
    );
    const callContext = await createContextCall(root, 'fixture', {
      ensureRepoInitialized,
      withPreparedRepoRead,
    });
    for (const selector of [
      { literal: 'two' },
      { start_line: 2, end_line: 2 },
      { format: 'auto', force_read: true },
      { literal: 'two', read_mode: 'workspace' },
      { start_line: 2, end_line: 2, read_mode: 'workspace' },
      {},
      { format: 'auto', read_mode: 'workspace' },
    ]) {
      const result = parseResponse(
        await callContext({ action: 'read', path: 'sample.ts', ...selector }),
      );
      expect(['focus', 'slice', 'full']).toContain(result.format);
    }
    expect(ensureRepoInitialized).not.toHaveBeenCalled();
    expect(withPreparedRepoRead).not.toHaveBeenCalled();
    await fs.writeFile(
      path.join(root, 'sample.ts'),
      Array.from({ length: 200 }, (_, i) => `const value${i} = ${i};`).join('\n'),
    );
    for (const selector of [{}, { format: 'auto', read_mode: 'workspace' }]) {
      const result = parseResponse(
        await callContext({ action: 'read', path: 'sample.ts', ...selector }),
      );
      expect(result).toMatchObject({ action: 'changes', automaticDiff: true, changed: true });
    }
    expect(ensureRepoInitialized).not.toHaveBeenCalled();
    expect(withPreparedRepoRead).not.toHaveBeenCalled();
    await callContext({ action: 'reset' });
    for (const selector of [{}, { format: 'auto', read_mode: 'workspace' }]) {
      const result = parseResponse(
        await callContext({ action: 'read', path: 'sample.ts', ...selector }),
      );
      expect(result.format).toBe('signatures');
      expect(result.symbols).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'value0' })]),
      );
      expect(ensureRepoInitialized).not.toHaveBeenCalled();
      expect(withPreparedRepoRead).not.toHaveBeenCalled();
      await callContext({ action: 'reset' });
    }
    for (const selector of [
      { literal: 'two', read_mode: 'committed' },
      { format: 'signatures' },
      { symbol: 'two' },
      { format: 'signatures', read_mode: 'workspace' },
      { symbol: 'two', read_mode: 'workspace' },
      { api_version: 1 },
    ]) {
      const previousCalls = ensureRepoInitialized.mock.calls.length;
      const result = await callContext({ action: 'read', path: 'sample.ts', ...selector });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('graph unavailable');
      expect(ensureRepoInitialized.mock.calls.length).toBeGreaterThan(previousCalls);
    }
  });

  it('prepares the graph for an automatic large-file outline with ambiguous methods', async () => {
    const root = await createGitRoot();
    await fs.writeFile(
      path.join(root, 'sample.ts'),
      Array.from({ length: 200 }, (_, i) => `class Item${i} { same() {} }`).join('\n'),
    );
    let prepared = false;
    const ensureRepoInitialized = vi.fn(async () => undefined);
    const withPreparedRepoRead = vi.fn(
      async (_repo: unknown, _options: unknown, operation: () => Promise<unknown>) => {
        prepared = true;
        return operation();
      },
    );
    const callTool = vi.fn(async () => {
      expect(prepared).toBe(true);
      return { symbols: [] };
    });
    const callContext = await createContextCall(root, 'fixture', {
      ensureRepoInitialized,
      withPreparedRepoRead,
      callTool,
    });
    const result = parseResponse(
      await callContext({
        action: 'read',
        path: 'sample.ts',
        format: 'auto',
        read_mode: 'workspace',
      }),
    );
    expect(result.format).toBe('signatures');
    expect(ensureRepoInitialized).toHaveBeenCalled();
    expect(withPreparedRepoRead).toHaveBeenCalled();
    expect(callTool).toHaveBeenCalled();
  });

  it('passes explicit read receipts through the MCP boundary without affecting ordinary reads', async () => {
    const root = await createGitRoot();
    const source =
      Array.from({ length: 60 }, (_, i) => `export const value${i} = ${i};`).join('\n') + '\n';
    await fs.writeFile(path.join(root, 'sample.ts'), source);
    const callContext = await createContextCall(root);
    let page = parseResponse(
      await callContext({
        action: 'read',
        path: 'sample.ts',
        format: 'full',
        api_version: 1,
        track_reads: true,
        budget_bytes: 2048,
      }),
    );
    const lines = [...(page.lines as Array<{ text: string }>)];
    while (page.continuationCursor) {
      expect(page.readReceipt).toBeUndefined();
      page = parseResponse(
        await callContext({
          action: 'read',
          cursor: page.continuationCursor,
          api_version: 1,
          budget_bytes: 2048,
        }),
      );
      lines.push(...(page.lines as Array<{ text: string }>));
    }
    expect(lines.map(({ text }) => text).join('\n') + '\n').toBe(source);
    expect(page.readReceipt).toBeTruthy();
    const repeat = parseResponse(
      await callContext({
        action: 'read',
        path: 'sample.ts',
        format: 'full',
        api_version: 1,
        known_read_receipt: page.readReceipt,
      }),
    );
    expect(repeat).toMatchObject({
      status: 'unchanged',
      lines: [],
      repeatRead: { originalAvailable: true },
    });
    const full = parseResponse(
      await callContext({ action: 'read', path: 'sample.ts', format: 'full', api_version: 1 }),
    );
    expect((full.lines as unknown[]).length).toBe(60);
  });

  it('includes untracked descendants for a directory path filter', async () => {
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'tracked.ts'), 'export const base = true;\n');
    execFileSync('git', ['add', 'tracked.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    await fs.mkdir(path.join(root, 'newdir', 'nested'), { recursive: true });
    await fs.mkdir(path.join(root, 'otherdir'), { recursive: true });
    await fs.writeFile(path.join(root, 'newdir', 'one.ts'), 'export const one = 1;\n');
    await fs.writeFile(path.join(root, 'newdir', 'nested', 'two.ts'), 'export const two = 2;\n');
    await fs.writeFile(path.join(root, 'otherdir', 'three.ts'), 'export const three = 3;\n');

    const callContext = await createContextCall(root);
    const result = parseResponse(
      await callContext({ action: 'changes', base_ref: 'HEAD', path: 'newdir' }),
    );
    const files = result.files as Array<{ path: string; status: string }>;

    expect(result).toMatchObject({
      source: 'git-base',
      current: { untrackedPathFilterApplied: true, untrackedFilesIncluded: true },
    });
    expect(files.map(({ path: filePath }) => filePath).sort()).toEqual([
      'newdir/nested/two.ts',
      'newdir/one.ts',
    ]);
    expect(files.every(({ status }) => status === 'added')).toBe(true);
  });

  it.each([
    ['context', 'ctx-page-v2-invalid'],
    ['read', 'ctx-read-page-v1-invalid'],
    ['changes', 'ctx-change-v1-invalid'],
  ] as const)('does not prepare a graph for a %s cursor continuation', async (action, cursor) => {
    const root = await createGitRoot();
    const ensureRepoInitialized = vi.fn(async () => undefined);
    const withPreparedRepoRead = vi.fn(
      async (_repo: unknown, _options: unknown, operation: () => Promise<unknown>) => operation(),
    );
    const callContext = await createContextCall(root, 'fixture', {
      ensureRepoInitialized,
      withPreparedRepoRead,
    });

    const response = await callContext({ action, cursor });

    expect(response.isError).toBe(true);
    expect(response.content[0].text.toLowerCase()).toContain('continuation');
    expect(ensureRepoInitialized).not.toHaveBeenCalled();
    expect(withPreparedRepoRead).not.toHaveBeenCalled();
  });

  it('continues a full read cursor without graph preparation or changing its pinned source', async () => {
    const root = await createGitRoot();
    const file = path.join(root, 'pinned.ts');
    const original = Array.from(
      { length: 80 },
      (_, index) => `const originalLine${index} = "${'o'.repeat(120)}";`,
    ).join('\n');
    await fs.writeFile(file, `${original}\n`);

    const ensureRepoInitialized = vi.fn(async () => {
      throw new Error('graph unavailable');
    });
    const withPreparedRepoRead = vi.fn(
      async (_repo: unknown, _options: unknown, operation: () => Promise<unknown>) => {
        await operation();
        throw new Error('graph unavailable');
      },
    );
    const callContext = await createContextCall(root, 'fixture', {
      ensureRepoInitialized,
      withPreparedRepoRead,
    });
    const first = parseResponse(
      await callContext({
        action: 'read',
        path: 'pinned.ts',
        format: 'full',
        budget_bytes: 2_048,
      }),
    );
    const cursor = first.continuationCursor as string;
    expect(cursor).toBeTypeOf('string');

    await fs.writeFile(file, `${original.replaceAll('originalLine', 'mutatedLine')}\n`);
    const continued = await callContext({
      action: 'read',
      cursor,
      budget_bytes: 2_048,
    });
    const payload = JSON.parse(continued.content[0].text) as Record<string, unknown>;

    expect(continued.isError).toBeUndefined();
    expect(payload.snapshotId).toBe(first.snapshotId);
    expect(JSON.stringify(payload)).toContain('originalLine');
    expect(JSON.stringify(payload)).not.toContain('mutatedLine');
    expect(ensureRepoInitialized).not.toHaveBeenCalled();
    expect(withPreparedRepoRead).not.toHaveBeenCalled();
  });

  it('continues a Git changes cursor in the explicitly selected repository', async () => {
    const alphaRoot = await createGitRoot();
    const betaRoot = await createGitRoot();
    for (const [root, name] of [
      [alphaRoot, 'alpha'],
      [betaRoot, 'beta'],
    ] as const) {
      const file = `${name}.ts`;
      const lines = Array.from(
        { length: 400 },
        (_, index) => `export const item${index} = "${'a'.repeat(160)}";`,
      );
      await fs.writeFile(path.join(root, file), `${lines.join('\n')}\n`);
      execFileSync('git', ['add', file], { cwd: root });
      execFileSync('git', ['commit', '-qm', `base ${name}`], { cwd: root });
      const changed = lines.map((line) => line.replace('a'.repeat(160), 'b'.repeat(160)));
      await fs.writeFile(path.join(root, file), `${changed.join('\n')}\n`);
    }

    const callContext = await createContextCall({ alpha: alphaRoot, beta: betaRoot }, 'beta');
    const first = parseResponse(
      await callContext({
        repo: 'alpha',
        action: 'changes',
        base_ref: 'HEAD',
        path: 'alpha.ts',
        budget_bytes: 2_048,
      }),
    );
    const cursor = first.continuationCursor as string;
    expect(cursor).toBeTypeOf('string');

    const continued = await callContext({
      repo: 'alpha',
      action: 'changes',
      cursor,
      budget_bytes: 2_048,
    });
    expect(continued.isError).toBeUndefined();
    expect(JSON.stringify(continued)).toContain('alpha.ts');

    const defaultProject = await callContext({
      action: 'changes',
      cursor,
      budget_bytes: 2_048,
    });
    expect(defaultProject.isError).toBe(true);
    expect(defaultProject.content[0].text).toContain('different repository');
  });

  it('keeps more than sixteen active Git change cursors', async () => {
    const root = await createGitRoot();
    const lines = Array.from(
      { length: 400 },
      (_, index) => `export const item${index} = "${'a'.repeat(160)}";`,
    );
    await fs.writeFile(path.join(root, 'large.ts'), `${lines.join('\n')}\n`);
    execFileSync('git', ['add', 'large.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'large.ts'),
      `${lines.map((line) => line.replaceAll('a', 'b')).join('\n')}\n`,
    );

    const callContext = await createContextCall(root);
    const prefix = `ontoindex-context-changes-${process.pid}-`;
    const before = new Set(await listChangeSpools());
    const cursors: string[] = [];
    for (let index = 0; index < 17; index += 1) {
      const page = parseResponse(
        await callContext({
          action: 'changes',
          base_ref: 'HEAD',
          path: 'large.ts',
          budget_bytes: 2_048,
        }),
      );
      expect(page.continuationCursor).toBeTypeOf('string');
      cursors.push(page.continuationCursor as string);
    }
    const after = await listChangeSpools();
    expect(after.filter((name) => name.startsWith(prefix) && !before.has(name))).toHaveLength(17);

    const continued = parseResponse(
      await callContext({ action: 'changes', cursor: cursors[0], budget_bytes: 2_048 }),
    );
    expect((continued.files as Array<unknown>).length).toBeGreaterThan(0);
    expect(continued.continuationCursor).toBeTypeOf('string');
  });

  it('reports ENOSPC and removes the partial Git change spool', async () => {
    const root = await createGitRoot();
    const lines = Array.from(
      { length: 30 },
      (_, index) => `export const item${index} = "${'a'.repeat(100)}";`,
    );
    await fs.writeFile(path.join(root, 'large.ts'), `${lines.join('\n')}\n`);
    execFileSync('git', ['add', 'large.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'large.ts'),
      `${lines.map((line) => line.replaceAll('a', 'b')).join('\n')}\n`,
    );

    const before = new Set(await listChangeSpools());
    const openOriginal = fs.open.bind(fs) as (...args: any[]) => Promise<any>;
    const noSpace = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const handle = await openOriginal(...args);
      if (path.basename(String(args[0])) !== 'patches.bin') return handle;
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
      const response = await (
        await createContextCall(root)
      )({
        action: 'changes',
        base_ref: 'HEAD',
        path: 'large.ts',
        budget_bytes: 2_048,
      });
      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain(
        'Temporary storage ran out of space while writing Git change patch',
      );
    } finally {
      openSpy.mockRestore();
    }
    expect((await listChangeSpools()).filter((name) => !before.has(name))).toEqual([]);
  });

  it('continues and exactly reconstructs a changed patch larger than 4 MiB', async () => {
    const root = await createGitRoot();
    const lines = Array.from(
      { length: 5_000 },
      (_, index) => `export const item${index} = "${'a'.repeat(450)}";`,
    );
    await fs.writeFile(path.join(root, 'large.ts'), `${lines.join('\n')}\n`);
    execFileSync('git', ['add', 'large.ts'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'large base'], { cwd: root });
    const changed = lines.map((line) => line.replaceAll('a', 'b'));
    await fs.writeFile(path.join(root, 'large.ts'), `${changed.join('\n')}\n`);

    const callContext = await createContextCall(root);
    const budget = 40_000;
    const pages: Array<Record<string, unknown>> = [];
    let response = parseResponse(
      await callContext({
        action: 'changes',
        base_ref: 'HEAD',
        path: 'large.ts',
        budget_bytes: budget,
      }),
    );
    pages.push(response);
    let cursor = response.continuationCursor as string | undefined;
    let requests = 1;
    while (cursor && requests < 1_000) {
      response = parseResponse(
        await callContext({
          action: 'changes',
          cursor,
          budget_bytes: budget,
        }),
      );
      pages.push(response);
      cursor = response.continuationCursor as string | undefined;
      requests += 1;
    }

    const chunks = pages.flatMap((page) => page.files as Array<Record<string, unknown>>);
    const patchParts = chunks
      .filter((file) => file.path === 'large.ts')
      .map((file) => ({
        patch: file.patch as string,
        index: (file.patchPart as { index: number }).index,
        total: (file.patchPart as { total: number }).total,
      }))
      .sort((left, right) => left.index - right.index);
    const fullPatch = patchParts.map(({ patch }) => patch).join('');

    expect(cursor).toBeUndefined();
    expect(requests).toBeGreaterThan(1);
    expect(pages[0].budget).toMatchObject({ truncated: true });
    expect((pages[0].truncation as { patchParts: number }).patchParts).toBeGreaterThan(0);
    expect(
      pages.every((page) => (page.budget as { returnedBytes: number }).returnedBytes <= budget),
    ).toBe(true);
    expect(patchParts.length).toBe(patchParts[0]?.total);
    expect(patchParts.map(({ index }) => index)).toEqual(
      Array.from({ length: patchParts.length }, (_, index) => index + 1),
    );
    expect(Buffer.byteLength(fullPatch, 'utf8')).toBeGreaterThan(4 * 1024 * 1024);
    expect(fullPatch).toContain(`+${changed[0]}`);
    expect(fullPatch).toBe(
      execFileSync(
        'git',
        [
          'diff',
          '--binary',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '--unified=2',
          'HEAD',
          '--',
          'large.ts',
        ],
        { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
      ),
    );
    expect(pages.every((page) => (page.truncation as { patches: number }).patches === 0)).toBe(
      true,
    );
  }, 120_000);

  it('continues through more than 100 changed files without dropping any', async () => {
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'base.txt'), 'base\n');
    execFileSync('git', ['add', 'base.txt'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    const expected = Array.from({ length: 107 }, (_, index) => `added/file-${index}.ts`);
    await fs.mkdir(path.join(root, 'added'), { recursive: true });
    await Promise.all(
      expected.map((filePath, index) =>
        fs.writeFile(path.join(root, filePath), `export const item${index} = ${index};\n`),
      ),
    );

    const callContext = await createContextCall(root);
    const budget = 4_096;
    const collected: string[] = [];
    const patches = new Map<string, string>();
    const indexes = new Map<string, number>();
    const collect = (page: Record<string, unknown>) => {
      for (const item of page.files as Array<{
        path: string;
        patch: string;
        patchPart: { index: number };
      }>) {
        expect(item.patchPart.index).toBe((indexes.get(item.path) ?? 0) + 1);
        indexes.set(item.path, item.patchPart.index);
        collected.push(item.path);
        patches.set(item.path, (patches.get(item.path) ?? '') + item.patch);
      }
    };
    let response = parseResponse(
      await callContext({ action: 'changes', base_ref: 'HEAD', budget_bytes: budget }),
    );
    let cursor = response.continuationCursor as string | undefined;
    let requests = 1;
    while (cursor && requests < 100) {
      collect(response);
      response = parseResponse(
        await callContext({ action: 'changes', cursor, budget_bytes: budget }),
      );
      cursor = response.continuationCursor as string | undefined;
      requests += 1;
    }
    collect(response);

    expect(cursor).toBeUndefined();
    expect(requests).toBeGreaterThan(1);
    expect([...new Set(collected)].sort()).toEqual(expected.sort());
    for (let index = 0; index < 107; index++) {
      const file = `added/file-${index}.ts`;
      const exact = spawnSync(
        'git',
        [
          'diff',
          '--no-index',
          '--binary',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '--unified=2',
          '--',
          '/dev/null',
          file,
        ],
        { cwd: root, encoding: 'utf8' },
      );
      expect(exact.status).toBe(1);
      expect(patches.get(file)).toBe(exact.stdout);
    }
    expect(response.changedCount).toBe(107);
    expect((response.budget as { returnedBytes: number }).returnedBytes).toBeLessThanOrEqual(
      budget,
    );
  });

  it('uses private spool files, replays a cursor, and removes an expired spool', async () => {
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'base.txt'), 'base\n');
    execFileSync('git', ['add', 'base.txt'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    for (let index = 0; index < 8; index += 1) {
      await fs.writeFile(
        path.join(root, `new-${index}.ts`),
        `export const value${index} = ${index};\n`,
      );
    }
    const before = new Set(await listChangeSpools());
    const callContext = await createContextCall(root);
    const first = parseResponse(
      await callContext({ action: 'changes', base_ref: 'HEAD', budget_bytes: 2_048 }),
    );
    const cursor = first.continuationCursor as string;
    expect(cursor).toMatch(/^ctx-change-v1-/);
    const after = await listChangeSpools();
    const created = after.filter((name) => !before.has(name));
    expect(created).toHaveLength(1);
    const spoolPath = path.join(os.tmpdir(), created[0]);
    expect((await fs.stat(spoolPath)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(spoolPath, 'files.ndjson'))).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.join(spoolPath, 'patches.bin'))).mode & 0o777).toBe(0o600);

    const replayOne = parseResponse(
      await callContext({ action: 'changes', cursor, budget_bytes: 2_048 }),
    );
    const replayTwo = parseResponse(
      await callContext({ action: 'changes', cursor, budget_bytes: 2_048 }),
    );
    expect(replayOne).toEqual(replayTwo);

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 31 * 60 * 1_000);
    const expired = await callContext({ action: 'changes', cursor, budget_bytes: 2_048 });
    expect(expired.isError).toBe(true);
    expect(expired.content[0].text).toContain('unknown or expired');
    expect(await fs.readdir(os.tmpdir())).not.toContain(created[0]);
  });

  it('returns reconstructible Git binary patches for tracked and untracked files', async () => {
    const root = await createGitRoot();
    await fs.writeFile(path.join(root, 'tracked.bin'), Buffer.from([0, 1, 2, 0, 3]));
    execFileSync('git', ['add', 'tracked.bin'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'binary base'], { cwd: root });
    await fs.writeFile(path.join(root, 'tracked.bin'), Buffer.from([0, 8, 2, 0, 7]));
    await fs.writeFile(path.join(root, 'new.bin'), Buffer.from([0, 5, 0, 9]));

    const callContext = await createContextCall(root);
    const result = parseResponse(
      await callContext({ action: 'changes', base_ref: 'HEAD', budget_bytes: 4_096 }),
    );
    const patches = await collectPatches(callContext, result, 4_096);
    expect([...patches.keys()].sort()).toEqual(['new.bin', 'tracked.bin']);
    expect([...patches.values()].every((patch) => patch.includes('GIT binary patch'))).toBe(true);
    const flags = ['--binary', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=2'];
    const tracked = spawnSync(
      'git',
      ['--literal-pathspecs', 'diff', ...flags, 'HEAD', '--', 'tracked.bin'],
      { cwd: root, encoding: 'utf8' },
    );
    const added = spawnSync('git', ['diff', ...flags, '--no-index', '--', '/dev/null', 'new.bin'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(patches.get('tracked.bin')).toBe(tracked.stdout);
    expect(patches.get('new.bin')).toBe(added.stdout);
  });

  it('quotes untracked symlink paths and records the link without reading its target', async () => {
    const root = await createGitRoot();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-context-outside-'));
    temporaryRoots.push(outside);
    const secret = path.join(outside, 'secret.txt');
    await fs.writeFile(secret, 'must not be read through the symlink');
    await fs.writeFile(path.join(root, 'base.txt'), 'base\n');
    execFileSync('git', ['add', 'base.txt'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
    const linkPath = 'untracked\nlink';
    const target = path.relative(root, secret);
    await fs.symlink(target, path.join(root, linkPath));

    const callContext = await createContextCall(root);
    const result = parseResponse(
      await callContext({ action: 'changes', base_ref: 'HEAD', budget_bytes: 4_096 }),
    );
    const patch = (await collectPatches(callContext, result, 4_096)).get(linkPath);
    const expected = spawnSync(
      'git',
      [
        'diff',
        '--no-index',
        '--binary',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--unified=2',
        '--',
        '/dev/null',
        linkPath,
      ],
      { cwd: root, encoding: 'utf8' },
    );

    expect(expected.status).toBe(1);
    expect(patch).toBe(expected.stdout);
    expect(patch).toContain(`+${target}`);
    expect(patch).not.toContain('must not be read through the symlink');
  });
});
