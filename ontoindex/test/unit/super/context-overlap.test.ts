import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskMemory } from '../../../src/mcp/super/task-memory.js';

const dirs: string[] = [];
it('shortens only a fully matching page, verifies files and preserves diagnostics, ranking and recovery', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'context-page-')));
  dirs.push(root);
  await fs.writeFile(path.join(root, 'a.ts'), 'export const a = 1;');
  const memory = new TaskMemory();
  const page = {
    action: 'context',
    query: 'inspect source',
    graph: { status: 'available', indexedCommit: 'rev' },
    files: [{ path: 'a.ts', rank: 1 }],
    warnings: ['partial coverage'],
    continuationCursor: 'first',
    excerpts: [{ path: 'a.ts', content: '1: ' + 'x'.repeat(1400) }],
    symbols: [],
    relationships: [],
    tests: [],
    navigation: { checks: [{ path: 'a.ts', line: 1, text: 'x'.repeat(180) }] },
  };
  await memory.recordContext(root, 'one', page);
  const repeat = (await memory.suppressContext(root, 'one', {
    ...page,
    continuationCursor: 'second',
    truncation: { relationships: 12 },
  })) as any;
  expect(repeat.truncation).toEqual({ relationships: 12 });
  expect(repeat).toMatchObject({
    warnings: page.warnings,
    files: page.files,
    continuationCursor: 'second',
    repeatedEvidence: { noNewEvidence: true, force_read: true, counts: { excerpts: 1 } },
    excerpts: [],
    navigation: { checks: [] },
  });
  expect(await memory.suppressContext(root, 'one', page, { force_read: true })).toBe(page);
  for (const changed of [
    { ...page, warnings: ['another issue'] },
    { ...page, query: 'different' },
    { ...page, graph: { ...page.graph, indexedCommit: 'other' } },
  ])
    expect(await memory.suppressContext(root, 'one', changed)).toMatchObject({
      excerpts: page.excerpts,
    });
  await fs.writeFile(path.join(root, 'a.ts'), 'export const a = 2;');
  expect(await memory.suppressContext(root, 'one', page)).toMatchObject({
    excerpts: page.excerpts,
  });
});
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});
it('shortens overlapping first-page evidence across differently ranked searches without hiding limitations', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'context-overlap-')));
  dirs.push(root);
  for (const file of ['a.ts', 'b.ts', 'a.test.ts'])
    await fs.writeFile(path.join(root, file), 'source');
  const memory = new TaskMemory();
  const first = {
    action: 'context',
    graph: { status: 'available', indexedCommit: 'head' },
    readContext: { mode: 'workspace', generation: 'build', inputDigest: 'digest' },
    warnings: ['partial graph'],
    files: [{ path: 'a.ts', rank: 1, source: 'graph-index', reason: 'Contains task.' }],
    symbols: [
      {
        uid: 'a',
        name: 'task',
        kind: 'Function',
        path: 'a.ts',
        startLine: 10,
        endLine: 20,
        rank: 1,
        reason: 'Ranked 1 using query, file, and graph evidence.',
        calls: 'detail '.repeat(100),
      },
    ],
    relationships: [
      {
        fromUid: 'a',
        from: 'task',
        uid: 'b',
        name: 'caller',
        direction: 'incoming',
        type: 'calls',
        path: 'b.ts',
        reason: 'relationship '.repeat(30),
      },
    ],
    tests: [{ path: 'a.test.ts', symbol: 'task', reason: 'test '.repeat(40) }],
    excerpts: [],
    topProcesses: [],
  };
  await memory.recordContext(root, 'task', first);
  const query = {
    ...first,
    query: 'alternative wording',
    continuationCursor: 'next',
    files: [{ ...first.files[0], rank: 2 }],
    symbols: [
      { ...first.symbols[0], rank: 2, reason: 'Ranked 2 using query, file, and graph evidence.' },
    ],
  };
  const repeated = (await memory.suppressContext(root, 'task', query)) as any;
  expect(Buffer.byteLength(JSON.stringify(repeated))).toBeLessThan(
    Buffer.byteLength(JSON.stringify(query)) * 0.7,
  );
  expect(repeated).toMatchObject({
    warnings: ['partial graph'],
    continuationCursor: 'next',
    symbols: [{ uid: 'a', path: 'a.ts', startLine: 10, endLine: 20, repeatedEvidence: true }],
    repeatedEvidence: {
      force_read: true,
      noNewEvidence: true,
      next: expect.stringContaining('continuationCursor'),
    },
  });
  expect(await memory.suppressContext(root, 'other', query)).toEqual(query);
  expect(await memory.suppressContext(root, 'task', query, { force_read: true })).toEqual(query);
  expect(await memory.suppressContext(root, 'task', query, { cursor: 'next' })).toEqual(query);
  const newFact = { ...query, symbols: [{ ...query.symbols[0], calls: 'new evidence' }] };
  expect(await memory.suppressContext(root, 'task', newFact)).toMatchObject({
    symbols: newFact.symbols,
  });
  await fs.writeFile(path.join(root, 'a.ts'), 'changed');
  expect(await memory.suppressContext(root, 'task', query)).toMatchObject({
    symbols: query.symbols,
    relationships: query.relationships,
  });
  expect(
    await memory.suppressContext(root, 'task', {
      ...query,
      readContext: { ...query.readContext, inputDigest: 'changed' },
    }),
  ).toEqual({ ...query, readContext: { ...query.readContext, inputDigest: 'changed' } });
});
