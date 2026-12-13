import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { TaskMemory } from '../../../src/mcp/super/task-memory.js';

const roots: string[] = [];
async function root(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-memory-'));
  roots.push(dir);
  await fs.writeFile(path.join(dir, 'a.ts'), 'first');
  await fs.writeFile(path.join(dir, 'b.ts'), 'second');
  return fs.realpath(dir);
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('session task memory', () => {
  it('guides remaining delivered targets, revalidates reads, and isolates scope and topics', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    await memory.delivered(
      dir,
      'one',
      { action: 'context', query: 'route handler' },
      {
        files: [{ path: 'a.ts' }, { path: 'b.ts' }],
        symbols: [
          { path: 'a.ts', name: 'route' },
          { path: 'b.ts', name: 'handler' },
        ],
        warnings: ['partial'],
      },
    );
    expect(await memory.guidance(dir, 'one', 'route lookup')).toMatchObject({
      targets: [
        { path: 'a.ts', symbol: 'route' },
        { path: 'b.ts', symbol: 'handler' },
      ],
      advice: expect.arrayContaining([
        expect.stringMatching(/together/),
        expect.stringMatching(/incomplete/),
      ]),
    });
    expect(await memory.guidance(dir, 'two', 'route lookup')).toBeUndefined();
    expect(await memory.guidance(dir, 'one', 'different domain')).toBeUndefined();
    await memory.delivered(
      dir,
      'one',
      { action: 'read', path: 'a.ts', format: 'full' },
      {
        path: 'a.ts',
        format: 'full',
        linesText: '1|first',
        provenance: {
          readMode: 'workspace',
          sha256: createHash('sha256').update('first').digest('hex'),
        },
      },
    );
    expect(await memory.guidance(dir, 'one')).toMatchObject({
      targets: [{ path: 'b.ts', symbol: 'handler' }],
    });
    await fs.writeFile(path.join(dir, 'a.ts'), 'changed');
    await memory.delivered(
      dir,
      'one',
      { action: 'context', query: 'route handler' },
      { files: [{ path: 'a.ts' }], symbols: [{ path: 'a.ts', name: 'route' }] },
    );
    expect((await memory.guidance(dir, 'one'))?.targets).toContainEqual({
      path: 'a.ts',
      symbol: 'route',
    });
    await memory.delivered(
      dir,
      'one',
      { action: 'context', query: 'unrelated subject' },
      { files: [{ path: 'a.ts' }], symbols: [{ path: 'a.ts', name: 'fresh' }] },
    );
    expect((await memory.guidance(dir, 'one'))?.targets).toEqual([
      { path: 'a.ts', symbol: 'fresh' },
    ]);
  });

  it('does not mark partial or undelivered reads complete', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    await memory.delivered(
      dir,
      'one',
      { action: 'context', query: 'route handler' },
      { files: [{ path: 'a.ts' }] },
    );
    await memory.delivered(
      dir,
      'one',
      { action: 'read', format: 'full' },
      { path: 'a.ts', linesText: '1|first', continuationCursor: 'next' },
    );
    expect((await memory.guidance(dir, 'one'))?.targets).toEqual([{ path: 'a.ts' }]);
    expect((await memory.resume(dir, 'one')).guidance).toMatchObject({
      targets: [{ path: 'a.ts' }],
    });
    await memory.delivered(
      dir,
      'one',
      { action: 'read', format: 'full' },
      {
        path: 'a.ts',
        format: 'full',
        linesText: '1|old',
        provenance: {
          readMode: 'workspace',
          sha256: createHash('sha256').update('old').digest('hex'),
        },
      },
    );
    expect((await memory.guidance(dir, 'one'))?.targets).toEqual([{ path: 'a.ts' }]);
  });
  it('shortens repeated file evidence without masking a changed file or stripping warnings', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    const result = {
      action: 'context',
      graph: { status: 'available', generationId: 'v1' },
      warnings: ['incomplete coverage'],
      files: ['a.ts', 'b.ts'].map((path, i) => ({
        path,
        rank: i + 1,
        source: 'graph-index',
        reason: 'Contains the requested definition or a direct caller of that definition.',
      })),
    };
    await memory.recordContext(dir, 'task', result);
    const repeated = await memory.suppressContext(dir, 'task', result);
    expect(JSON.stringify(repeated).length).toBeLessThan(JSON.stringify(result).length);
    await fs.writeFile(path.join(dir, 'b.ts'), 'change');
    expect(await memory.suppressContext(dir, 'task', result)).toMatchObject({
      files: [
        { path: 'a.ts', rank: 1, source: 'graph-index', repeatedEvidence: true },
        result.files[1],
      ],
      warnings: result.warnings,
    });
  });
  it('uses the prepared workspace generation and never reuses a different input digest', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    const result = {
      action: 'context',
      graph: { status: 'available' },
      readContext: { mode: 'workspace', generation: 'build', inputDigest: 'one' },
      symbols: [{ uid: 'a', name: 'first', path: 'a.ts' }],
    };
    await memory.recordContext(dir, 'task', result);
    expect(await memory.suppressContext(dir, 'task', result)).toMatchObject({
      symbols: [{ uid: 'a', repeatedEvidence: true }],
    });
    const changed = { ...result, readContext: { ...result.readContext, inputDigest: 'two' } };
    expect(await memory.suppressContext(dir, 'task', changed)).toEqual(changed);
  });
  it('distinguishes methods with the same name and both ends of a repeated call', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    const symbols = ['A.run', 'B.run'].map((uid) => ({ uid, path: 'a.ts', name: 'run' }));
    const relationships = symbols.map(({ uid }) => ({
      fromUid: uid,
      from: 'run',
      uid: 'C.open',
      name: 'open',
      type: 'CALLS',
      direction: 'outgoing',
      path: 'b.ts',
    }));
    const result = {
      action: 'context',
      graph: { status: 'available', generationId: 'v1' },
      symbols,
      relationships,
    };
    await memory.recordContext(dir, 'task', result);
    expect(await memory.suppressContext(dir, 'task', result)).toMatchObject({
      symbols: symbols.map(({ uid }) => ({ uid, repeatedEvidence: true })),
      relationships: relationships.map(({ uid, fromUid }) => ({
        uid,
        fromUid,
        repeatedEvidence: true,
      })),
    });
  });
  it('only compacts confirmed identical graph evidence with matching generation and files', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    const result = {
      action: 'context',
      graph: { status: 'available', generationId: 'g1' },
      symbols: [{ name: 'first', path: 'a.ts', detail: 'method details' }],
      relationships: [
        {
          from: 'first',
          name: 'second',
          type: 'CALLS',
          direction: 'outgoing',
          path: 'b.ts',
          detail: 'edge details',
        },
      ],
      tests: [{ path: 'b.ts', detail: 'test details' }],
    };
    expect(await memory.suppressContext(dir, 'task', result)).toEqual(result);
    await memory.recordContext(dir, 'task', result);
    expect(await memory.suppressContext(dir, 'task', result)).toMatchObject({
      symbols: [{ name: 'first', repeatedEvidence: true }],
      relationships: [{ from: 'first', repeatedEvidence: true }],
      tests: [{ path: 'b.ts', repeatedEvidence: true }],
    });
    expect(await memory.suppressContext(dir, 'other', result)).toEqual(result);
    expect(await memory.suppressContext(dir, 'task', result, { force_read: true })).toEqual(result);
    expect(await memory.suppressContext(dir, 'task', result, { cursor: 'next' })).toEqual(result);
    expect(
      await memory.suppressContext(dir, 'task', {
        ...result,
        graph: { status: 'available', generationId: 'g2' },
      }),
    ).toEqual({ ...result, graph: { status: 'available', generationId: 'g2' } });
    expect(
      await memory.suppressContext(dir, 'task', {
        ...result,
        graph: { status: 'degraded', generationId: 'g1' },
      }),
    ).toEqual({ ...result, graph: { status: 'degraded', generationId: 'g1' } });
    await fs.writeFile(path.join(dir, 'a.ts'), 'changed');
    expect(await memory.suppressContext(dir, 'task', result)).toMatchObject({
      symbols: result.symbols,
      relationships: result.relationships,
    });
    const incomplete = { ...result, symbols: [{ ...result.symbols[0], truncated: true }] };
    await memory.recordContext(dir, 'task', incomplete);
    expect(
      ((await memory.suppressContext(dir, 'task', incomplete)) as typeof incomplete).symbols,
    ).toEqual(incomplete.symbols);
  });

  it('switches soft budget modes at 40, 70 and 90 percent and preserves the custom budget', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    expect(memory.statistics(dir, 'task')).toMatchObject({
      taskBudgetTokens: 20000,
      budgetSource: 'default',
      budgetMode: 'normal',
    });
    memory.setBudget(dir, 'task', 1000);
    const add = (bytes: number) =>
      memory.account(dir, 'task', 'gn_context', {}, 'x'.repeat(bytes), [], {});
    add(1596);
    expect(memory.budgetMode(dir, 'task')).toBe('normal');
    add(4);
    expect(memory.budgetMode(dir, 'task')).toBe('compact');
    add(1200);
    expect(memory.budgetMode(dir, 'task')).toBe('tight');
    add(800);
    expect(memory.budgetMode(dir, 'task')).toBe('critical');
    add(1000);
    expect(memory.statistics(dir, 'task')).toMatchObject({
      taskBudgetTokens: 1000,
      budgetSource: 'custom',
      remainingTokens: 0,
    });
  });

  it('accounts delivered bytes and source lines per task and clears usage on reset and expiry', async () => {
    const dir = await root();
    vi.useFakeTimers();
    const memory = new TaskMemory();
    memory.setBudget(dir, 'one', 1000);
    const lines = [{ path: 'a.ts', line: 1, text: 'first' }];
    memory.account(dir, 'one', 'gn_context', { action: 'context', query: 'route' }, 'тест', lines, {
      files: [],
    });
    memory.account(dir, 'one', 'gn_context', { action: 'context', query: 'route' }, 'ok', lines, {
      files: [],
    });
    expect((await memory.resume(dir, 'one')).statistics).toMatchObject({
      deliveredBytes: 10,
      estimatedTokens: 3,
      remainingTokens: 997,
      calls: 2,
      uniqueSourceLines: 1,
      duplicateSourceLines: 1,
      repeatedSearches: 1,
      emptySearches: 2,
    });
    expect((await memory.resume(dir, 'other')).statistics).toMatchObject({ calls: 0 });
    memory.reset(dir, 'one');
    expect((await memory.resume(dir, 'one')).statistics).toMatchObject({
      calls: 0,
      uniqueSourceLines: 0,
    });
    memory.account(dir, 'one', 'search', {}, 'ok', [], {});
    vi.advanceTimersByTime(31 * 60_000);
    expect((await memory.resume(dir, 'one')).statistics).toMatchObject({ calls: 0 });
  });
  it('counts repeated find selectors and distinguishes scopes', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    const args = { action: 'find', pattern: 'needle', scope: 'src' };
    memory.account(dir, 'task', 'gn_context', args, '{}', [], { matches: [] });
    memory.account(dir, 'task', 'gn_context', args, '{}', [], { matches: [] });
    memory.account(dir, 'task', 'gn_context', { ...args, scope: 'test' }, '{}', [], {
      matches: [],
    });
    memory.account(dir, 'task', 'gn_context', { action: 'find', cursor: 'next' }, '{}', [], {
      matches: [],
    });
    expect((await memory.resume(dir, 'task')).statistics).toMatchObject({
      repeatedSearches: 1,
      emptySearches: 3,
    });
  });
  it('isolates server instances, repositories and tasks and forgets changed evidence', async () => {
    const first = await root();
    const second = await root();
    const memory = new TaskMemory();
    await memory.delivered(
      first,
      'one',
      { action: 'context', query: 'route lookup' },
      { files: [{ path: 'a.ts' }], symbols: [{ path: 'a.ts', name: 'route' }] },
    );
    expect(await memory.resume(first, 'one')).toMatchObject({
      files: ['a.ts'],
      symbols: [{ path: 'a.ts', name: 'route' }],
    });
    expect(await memory.resume(first, 'two')).toMatchObject({ files: [] });
    expect(await memory.resume(second, 'one')).toMatchObject({ files: [] });
    expect(await new TaskMemory().resume(first, 'one')).toMatchObject({ files: [] });
    await fs.writeFile(path.join(first, 'a.ts'), 'changed');
    expect(await memory.resume(first, 'one')).toMatchObject({ files: [], symbols: [] });
  });

  it('reranks only fresh evidence for related queries and retains original candidates', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    await memory.delivered(
      dir,
      '',
      { action: 'context', query: 'route lookup' },
      { files: [{ path: 'a.ts' }] },
    );
    const result = { files: [{ path: 'b.ts' }, { path: 'a.ts' }] };
    await memory.rerank(dir, '', 'route handler', result);
    expect(result.files.map((x) => x.path)).toEqual(['a.ts', 'b.ts']);
    await fs.writeFile(path.join(dir, 'a.ts'), 'different');
    const changed = { files: [{ path: 'b.ts' }, { path: 'a.ts' }] };
    await memory.rerank(dir, '', 'route handler', changed);
    expect(changed.files.map((x) => x.path)).toEqual(['b.ts', 'a.ts']);
  });

  it('resets and expires idle tasks with sliding access', async () => {
    const dir = await root();
    vi.useFakeTimers();
    const memory = new TaskMemory();
    memory.commitNotes(dir, '', ['decision'], ['issue']);
    vi.advanceTimersByTime(29 * 60_000);
    expect(await memory.resume(dir, '')).toMatchObject({ decisions: ['decision'] });
    vi.advanceTimersByTime(31 * 60_000);
    expect(await memory.resume(dir, '')).toMatchObject({ decisions: [] });
    memory.commitNotes(dir, '', ['again']);
    memory.reset(dir, '');
    expect(await memory.resume(dir, '')).toMatchObject({ decisions: [] });
  });

  it('records only the reported check status, never log content', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    await memory.delivered(
      dir,
      '',
      { action: 'output', path: 'test.log', exit_code: 1 },
      { content: 'private log text' },
    );
    const result = await memory.resume(dir, '');
    expect(result.checks).toEqual([{ path: 'test.log', exitCode: 1, source: 'client-reported' }]);
    expect(JSON.stringify(result)).not.toContain('private log text');
  });

  it('accumulates delivered context and revalidates observed relationships', async () => {
    const dir = await root();
    const memory = new TaskMemory();
    await memory.delivered(
      dir,
      'task',
      { action: 'context', query: 'first' },
      {
        files: [{ path: 'a.ts' }],
        symbols: [{ name: 'first', path: 'a.ts' }],
        relationships: [
          { from: 'first', name: 'second', type: 'CALLS', direction: 'outgoing', path: 'b.ts' },
        ],
      },
    );
    await memory.delivered(
      dir,
      'task',
      { action: 'context', query: 'second' },
      { files: [{ path: 'b.ts' }] },
    );
    expect(await memory.resume(dir, 'task')).toMatchObject({
      files: ['a.ts', 'b.ts'],
      symbols: [{ name: 'first', path: 'a.ts' }],
      relationships: [{ from: 'first', name: 'second', path: 'b.ts' }],
    });
    await fs.writeFile(path.join(dir, 'b.ts'), 'edited');
    expect(await memory.resume(dir, 'task')).toMatchObject({ files: ['a.ts'], relationships: [] });
  });
});
