import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../../src/mcp/server.js';
import { taskOperation } from '../../../src/mcp/super/context-operations.js';
import { TaskMemory } from '../../../src/mcp/super/task-memory.js';

let home: string, root: string;
beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'onto-operation-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('TMPDIR', home);
  root = path.join(home, 'work');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'sample.ts'), 'export const value = 42;\n');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});
function connect(transport: 'http' | 'stdio' = 'http') {
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  registrations.mockClear();
  createMCPServer(
    {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      callTool: async () => ({}),
    } as never,
    { transport },
  );
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as any;
  return async (args: Record<string, unknown>, task = 'one') => {
    const response = await handler({
      params: { name: 'gn_context', arguments: { repo: root, task_id: task, ...args } },
    });
    if (response.isError) throw new Error(response.content[0].text);
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(
      Number(args.budget_bytes ?? 16000),
    );
    return JSON.parse(response.content[0].text);
  };
}
it('keeps artifacts isolated between stdio MCP sessions', async () => {
  const first = connect('stdio');
  await first({ action: 'artifact', request: { op: 'put', text: 'one', id: 'item' } });
  const second = connect('stdio');
  expect((await second({ action: 'artifact', request: { op: 'list' } })).artifacts).toEqual([]);
  expect((await first({ action: 'artifact', request: { op: 'list' } })).artifacts).toHaveLength(1);
});
it('indexes a check from the session inbox and keeps a nonzero outcome available', async () => {
  const call = connect();
  const { captureSession } = await call({ action: 'resume' });
  const script = fileURLToPath(new URL('../../../scripts/context-capture.mjs', import.meta.url));
  const { spawnSync } = await import('node:child_process');
  const run = spawnSync(
    process.execPath,
    [
      script,
      '--session',
      captureSession,
      '--',
      process.execPath,
      '-e',
      'console.log("error: rarecondition"); process.exitCode = 4;',
    ],
    { cwd: root, encoding: 'utf8' },
  );
  expect(run.status).toBe(4);
  const handle = run.stdout.match(/capture: capture:([a-f0-9-]+)/)![1];
  try {
    const data = await call({
      action: 'artifact',
      request: { op: 'search', query: 'rarecondition' },
    });
    expect(data.matches[0]).toMatchObject({ id: handle, line: 1 });
    expect((await call({ action: 'resume' })).checks[0]).toMatchObject({ exitCode: 4 });
    expect(
      (await connect()({ action: 'artifact', request: { op: 'list' } })).artifacts,
    ).toHaveLength(0);
  } finally {
    await fs.rm(path.join('/tmp', 'ontoindex-capture-' + handle), { recursive: true, force: true });
  }
});
it('batches scoped reads, links duplicates and keeps failure diagnostics', async () => {
  const call = connect();
  await call({
    action: 'artifact',
    request: { op: 'put', text: '[{"a":1},{"a":2}]', id: 'values' },
  });
  const count = {
    action: 'artifact',
    request: { op: 'analyze', id: 'values', operation: 'count' },
  };
  await expect(call(count, 'two')).rejects.toThrow(/not found/i);
  const read = { action: 'read', path: 'sample.ts', format: 'full' };
  const batch = await call({
    action: 'batch',
    budget_bytes: 8000,
    operations: [read, count, read, { ...count, request: { op: 'read', id: 'missing' } }],
  });
  expect(batch.results[0].linesText).toContain('value = 42');
  expect(batch.results[1].count).toBe(2);
  expect(batch.results[2]).toEqual({ sameAs: 0 });
  expect(batch.results[3].error).toMatch(/not found/i);
  expect(batch.complete).toBe(false);
  const discovery = await call({
    action: 'batch',
    operations: [{ action: 'artifact', request: { op: 'discover', id_prefix: 'val' } }],
  });
  expect(discovery.results[0].artifacts).toMatchObject([{ id: 'values', source: 'inline' }]);
  for (const bad of [
    { ...read, repo: 'another' },
    { action: 'batch' },
    { action: 'artifact', request: { op: 'delete', id: 'values' } },
    { action: 'artifact', request: { op: 'put', id: 'values', text: 'changed' } },
  ])
    await expect(call({ action: 'batch', operations: [bad] })).rejects.toThrow();
  expect((await call(count)).count).toBe(2);
});
it('shares a checkpoint across servers without copying recipient receipts and rechecks edits', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'init',
    '--allow-empty',
  );
  const call = connect();
  await call({ action: 'read', path: 'sample.ts', format: 'full' });
  await call({ action: 'artifact', request: { op: 'put', path: 'sample.ts', id: 'source' } });
  const saved = await call({
    action: 'handoff',
    request: {
      op: 'save',
      checkpoint: { objective: 'Read value', evidencePaths: ['sample.ts'] },
      ...(process.env.ONTOINDEX_ARTIFACTS_V2 === '1' ? { artifactIds: ['source'] } : {}),
    },
  });
  const load = { action: 'handoff', request: { op: 'load', capability: saved.capability } };
  const other = connect();
  expect(await other(load)).toMatchObject({
    stale: false,
    checkpoint: { objective: 'Read value' },
    resume: { reads: ['sample.ts'] },
    ...(process.env.ONTOINDEX_ARTIFACTS_V2 === '1'
      ? { artifacts: [{ id: 'source', content: 'export const value = 42;\n', stale: false }] }
      : {}),
  });
  expect((await other({ action: 'resume' })).reads).toEqual([]);
  const long = await call({
    action: 'handoff',
    request: { op: 'save', checkpoint: { objective: 'Проверка '.repeat(450) } },
  });
  await fs.writeFile(path.join(root, 'sample.ts'), 'new value');
  let offset = 0,
    text = '';
  for (let i = 0; i < 30; i++) {
    const page = await other({
      action: 'handoff',
      budget_bytes: 1800,
      request: { op: 'load', capability: long.capability, offset },
    });
    text += page.text;
    if (page.complete) break;
    expect(page.nextOffset).toBeGreaterThan(offset);
    offset = page.nextOffset;
  }
  expect(JSON.parse(text).checkpoint.objective).toBe('Проверка '.repeat(450));
  expect(JSON.parse(text).stalePaths).toEqual(['sample.ts']);
  expect(await other(load)).toMatchObject({ stale: true, stalePaths: ['sample.ts'] });
  await expect(other({ ...load, read_mode: 'committed' })).rejects.toThrow();
});

it.runIf(process.env.ONTOINDEX_ARTIFACTS_V2 === '1')(
  'ranks stored search results using the current task query automatically',
  async () => {
    const memory = new TaskMemory();
    await memory.delivered(root, 'one\0workspace', { action: 'context', query: 'login' }, {});
    const run = async () => ({});
    const invoke = (request: Record<string, unknown>, task_id = 'one') =>
      taskOperation(root, { action: 'artifact', task_id, request }, memory, 4000, run, 'session\0');
    await invoke({ op: 'put', id: 'first', text: 'error database' });
    await invoke({ op: 'put', id: 'second', text: 'error login' });
    const ranked = await invoke({ op: 'search', query: 'error' });
    expect((ranked.matches as Array<{ id: string }>)[0].id).toBe('second');
    expect((await invoke({ op: 'search', query: 'error' }, 'other')).matches).toEqual([]);
  },
);

it('recovers the unindexed tail of long lines, including multibyte text', async () => {
  const call = connect();
  const text = 'λ😀'.repeat(2000) + 'last';
  const { id } = await call({ action: 'artifact', request: { op: 'put', text } });
  let received = '',
    offset = 0;
  for (let i = 0; i < 50; i++) {
    const page = await call({
      action: 'artifact',
      budget_bytes: 2400,
      request: { op: 'read', id, line: 1, offset },
    });
    const part = page.rows[0];
    received += part.text;
    if (!part.truncated) break;
    expect(part.nextOffset).toBeGreaterThan(offset);
    offset = part.nextOffset;
  }
  expect(received).toBe(text);
});
