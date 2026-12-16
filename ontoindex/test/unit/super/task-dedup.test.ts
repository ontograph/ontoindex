import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskMemory } from '../../../src/mcp/super/task-memory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../../src/mcp/server.js';

const dirs: string[] = [];
const originalFlag = process.env.ONTOINDEX_TASK_DEDUP;
afterEach(async () => {
  if (originalFlag === undefined) delete process.env.ONTOINDEX_TASK_DEDUP;
  else process.env.ONTOINDEX_TASK_DEDUP = originalFlag;
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

it('deduplicates complete find results through the MCP server and restores them on request', async () => {
  process.env.ONTOINDEX_TASK_DEDUP = '1';
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'task-find-mcp-')));
  dirs.push(root);
  execFileSync('git', ['init', '-q', root]);
  await fs.writeFile(path.join(root, 'sample.ts'), 'const needle = 1;\n');
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  const server = createMCPServer(
    {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      callTool: async () => ({}),
    } as never,
    { transport: 'http' },
  );
  try {
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    const call = async (extra: Record<string, unknown> = {}) => {
      const response = await handler({
        params: {
          name: 'gn_context',
          arguments: {
            repo: 'fixture',
            task_id: 't',
            action: 'find',
            pattern: 'needle',
            ...extra,
          },
        },
      });
      expect(response.isError, response.content[0].text).toBeFalsy();
      return JSON.parse(response.content[0].text);
    };
    expect((await call()).matches).toHaveLength(1);
    expect(await call()).toMatchObject({ matches: [], repeatedSearch: { count: 1 } });
    expect((await call({ force_read: true })).matches).toHaveLength(1);
    await fs.writeFile(path.join(root, 'sample.ts'), 'const needle = 2;\n');
    expect((await call()).matches).toHaveLength(1);
  } finally {
    await server.close();
  }
});

it('reuses the delivered cursor only for the same unchanged task request', async () => {
  process.env.ONTOINDEX_TASK_DEDUP = '1';
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'task-dedup-')));
  dirs.push(root);
  await fs.writeFile(path.join(root, 'a.ts'), 'export const a = 1;');
  await fs.writeFile(path.join(root, 'shared.ts'), 'export const shared = 1;');
  const memory = new TaskMemory();
  const args = { action: 'context', query: 'inspect source', task_id: 'one' };
  const page = {
    action: 'context',
    query: args.query,
    graph: { status: 'available', indexedCommit: 'rev' },
    readContext: { mode: 'workspace', generation: 'build', inputDigest: 'workspace-v1' },
    files: [
      { path: 'a.ts', rank: 1 },
      { path: 'shared.ts', rank: 2 },
    ],
    excerpts: [
      { path: 'a.ts', content: '1: export const a = 1;' },
      { path: 'shared.ts', content: '1: export const shared = 1;' },
    ],
    symbols: [],
    relationships: [],
    tests: [],
    topProcesses: [],
    navigation: {
      paths: [{ path: 'a.ts', reason: 'detail '.repeat(400) }],
      unknowns: ['inspect later'],
    },
    warnings: ['partial coverage'],
    continuationCursor: 'original',
  };
  await memory.recordContext(root, 'one', page, args);
  expect(
    await memory.suppressContext(root, 'one', { ...page, continuationCursor: 'new' }, args),
  ).toMatchObject({
    continuationCursor: 'new',
    files: page.files,
    repeatedEvidence: { noNewEvidence: true },
  });
  await memory.recordContext(
    root,
    'partial',
    {
      ...page,
      excerpts: [{ ...page.excerpts[0], part: { index: 0 } }],
    },
    args,
  );
  expect(
    ((await memory.suppressContext(root, 'partial', page, args, () => true)) as any)
      .repeatedEvidence?.noNewEvidence,
  ).not.toBe(true);
  const later = {
    ...page,
    files: [
      { path: 'shared.ts', rank: 1 },
      { path: 'a.ts', rank: 2 },
    ],
    excerpts: [...page.excerpts].reverse(),
    continuationCursor: 'new',
  };
  const repeated = (await memory.suppressContext(root, 'one', later, args, () => true)) as any;
  expect(repeated).toMatchObject({
    files: [],
    continuationCursor: 'original',
    navigation: { unknowns: ['inspect later'] },
    warnings: ['partial coverage'],
    repeatedEvidence: { noNewEvidence: true, force_read: true },
  });
  expect(repeated.navigation.paths).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(repeated))).toBeLessThan(
    Buffer.byteLength(JSON.stringify(page)) / 2,
  );
  const newEvidence = {
    ...page,
    files: [{ path: 'b.ts', rank: 1 }],
    excerpts: [{ path: 'b.ts', content: '1: new evidence' }],
    continuationCursor: 'new',
  };
  const newResult = (await memory.suppressContext(
    root,
    'one',
    newEvidence,
    args,
    () => true,
  )) as any;
  expect(newResult).toMatchObject({
    files: newEvidence.files,
    excerpts: newEvidence.excerpts,
    continuationCursor: 'new',
  });
  expect(newResult.repeatedEvidence?.noNewEvidence).not.toBe(true);
  for (const changed of [
    { ...page, capabilities: { graph: 'unavailable' } },
    { ...page, warnings: [...page.warnings, 'search method failed'] },
    { ...page, readContext: { ...page.readContext, inputDigest: 'changed' } },
    { ...page, excerpts: [{ ...page.excerpts[0], content: '1: changed text' }] },
    { ...page, relationships: [{ path: 'b.ts', name: 'new relation' }] },
  ]) {
    const result = (await memory.suppressContext(root, 'one', changed, args, () => true)) as any;
    expect(result.repeatedEvidence?.noNewEvidence).not.toBe(true);
  }
  expect(await memory.suppressContext(root, 'other', later, args)).toEqual(later);
  expect(await memory.suppressContext(root, 'one', later, { ...args, cursor: 'original' })).toEqual(
    later,
  );
  expect(await memory.suppressContext(root, 'one', later, { ...args, force_read: true })).toEqual(
    later,
  );
  expect(await memory.suppressContext(root, 'one', later, args, () => false)).toMatchObject({
    files: later.files,
    continuationCursor: 'new',
  });
  const partial = {
    ...later,
    excerpts: [{ path: 'a.ts', content: 'partial', part: { index: 0 } }],
  };
  expect(await memory.suppressContext(root, 'one', partial, args, () => true)).toMatchObject({
    excerpts: partial.excerpts,
    continuationCursor: 'new',
  });
  await fs.writeFile(path.join(root, 'a.ts'), 'export const a = 2;');
  expect(await memory.suppressContext(root, 'one', later, args, () => true)).toMatchObject({
    files: later.files,
  });
});

it('acknowledges identical complete searches, preserving diagnostics and recovery', async () => {
  process.env.ONTOINDEX_TASK_DEDUP = '1';
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'task-find-')));
  dirs.push(root);
  await fs.writeFile(path.join(root, 'a.ts'), 'needle');
  const memory = new TaskMemory();
  const args = { action: 'find', pattern: 'needle', task_id: 't' };
  const result = {
    action: 'find',
    matches: [{ path: 'a.ts', line: 1, text: 'needle' }],
    warnings: ['limited'],
  };
  await memory.recordFind(root, 't', args, result);
  expect(await memory.suppressFind(root, 't', args, result)).toMatchObject({
    matches: [],
    warnings: ['limited'],
    repeatedSearch: { count: 1, instruction: expect.stringContaining('force_read') },
  });
  expect(await memory.suppressFind(root, 't', { ...args, force_read: true }, result)).toEqual(
    result,
  );
  const withNestedWarning = {
    ...result,
    matches: [{ ...result.matches[0], context: [{ warning: 'partial source' }] }],
  };
  await memory.recordFind(root, 't', args, withNestedWarning);
  expect(await memory.suppressFind(root, 't', args, withNestedWarning)).toEqual(withNestedWarning);
  const changedResult = {
    ...result,
    matches: [...result.matches, { path: 'a.ts', line: 2, text: 'new' }],
  };
  expect(await memory.suppressFind(root, 't', args, changedResult)).toEqual(changedResult);
  await fs.writeFile(path.join(root, 'a.ts'), 'changed');
  expect(await memory.suppressFind(root, 't', args, result)).toEqual(result);
  expect(
    await memory.suppressFind(root, 't', args, { ...result, continuationCursor: 'next' }),
  ).toMatchObject({ matches: result.matches });
});

it('tracks delivered budget and checks without blocking later reads', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'task-budget-')));
  dirs.push(root);
  const memory = new TaskMemory();
  memory.setBudget(root, 't', 1000);
  memory.account(
    root,
    't',
    'gn_context',
    { action: 'find', pattern: 'x' },
    'x'.repeat(5000),
    [],
    {},
  );
  await memory.delivered(root, 't', { action: 'output', path: 'capture:check', exit_code: 0 }, {});
  const resume = await memory.resume(root, 't');
  expect(resume.statistics).toMatchObject({ budgetMode: 'critical', remainingTokens: 0 });
  expect(resume.checks).toContainEqual({
    path: 'capture:check',
    exitCode: 0,
    source: 'client-reported',
  });
  const page = { action: 'find', matches: [{ path: 'a.ts', line: 1, text: 'x' }] };
  expect(await memory.suppressFind(root, 't', { action: 'find', pattern: 'x' }, page)).toEqual(
    page,
  );
});
