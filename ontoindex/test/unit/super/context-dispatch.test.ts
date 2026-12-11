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
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as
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
  expect(response.isError).toBeUndefined();
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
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
    while (cursor && requests < 400) {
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
  });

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
    let response = parseResponse(
      await callContext({ action: 'changes', base_ref: 'HEAD', budget_bytes: budget }),
    );
    let cursor = response.continuationCursor as string | undefined;
    let requests = 1;
    while (cursor && requests < 100) {
      collected.push(
        ...(response.files as Array<{ path: string }>).map(({ path: filePath }) => filePath),
      );
      response = parseResponse(
        await callContext({ action: 'changes', cursor, budget_bytes: budget }),
      );
      cursor = response.continuationCursor as string | undefined;
      requests += 1;
    }
    collected.push(
      ...(response.files as Array<{ path: string }>).map(({ path: filePath }) => filePath),
    );

    expect(cursor).toBeUndefined();
    expect(requests).toBeGreaterThan(1);
    expect(collected.sort()).toEqual(expected.sort());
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
    const files = result.files as Array<{ path: string; patch: string }>;
    expect(files.map(({ path: filePath }) => filePath).sort()).toEqual(['new.bin', 'tracked.bin']);
    expect(files.every(({ patch }) => patch.includes('GIT binary patch'))).toBe(true);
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
    const file = (result.files as Array<{ path: string; patch: string }>).find(
      ({ path: filePath }) => filePath === linkPath,
    );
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
    expect(file).toBeDefined();
    expect(file?.patch).toBe(expected.stdout);
    expect(file?.patch).toContain(`+${target}`);
    expect(file?.patch).not.toContain('must not be read through the symlink');
  });
});
