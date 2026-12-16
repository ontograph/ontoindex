import { it, expect, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { behaviorSignals } from '../../../src/mcp/super/context-behavior.js';
import {
  historyBias,
  promoteContextExcerpt,
} from '../../../src/mcp/super/context-excerpt-selection.js';
import {
  implementationWindow,
  type ImplementationWindow,
} from '../../../src/mcp/super/context-window.js';
import { TaskMemory } from '../../../src/mcp/super/task-memory.js';
import { gnContext } from '../../../src/mcp/super/context.js';

const terms = ['parcel', 'retry', 'queue'];
function entry(file: string, text: string, start = 1) {
  return { path: file, content: start + ': ' + text, startLine: start, endLine: start };
}
const options = () => ({ verified: new Map(), symbols: [], edges: [], bias: () => 0 });

it('scores task-specific behavior and allows relevant imports only for initialization', () => {
  const line = 'import { parcelRetryQueue } from "./transport";';
  const files = [{ path: 'app.ts', contentTerms: terms }];
  const hits = () => [{ line: 7, text: line }];
  expect(implementationWindow(files, terms, 'parcel retry queue', hits, [])).toBeUndefined();
  expect(
    implementationWindow(files, terms, 'fix startup parcel retry queue', hits, []),
  ).toMatchObject({ anchor: 7 });
  expect(behaviorSignals('исправь ошибку').score('if (bad) throw err')).toBeGreaterThan(
    behaviorSignals('изменить цвет').score('if (bad) throw err'),
  );
  expect(behaviorSignals('calculate grand total').score('return sum(costs)')).toBeGreaterThan(0);
  expect(behaviorSignals('show price').score('<strong>price</strong>')).toBeGreaterThan(0);
});

it('uses a distinct near tie, but a precise request and a clear winner do not need one', () => {
  const a = entry('a.ts', 'return parcel.retry(queue);');
  const b = entry('b.ts', 'return queue.retry(parcel);');
  const copy = { ...a };
  expect(promoteContextExcerpt([a, copy, b], [], 'parcel retry queue', terms, options())).toBe(b);
  const explicit = [b, a];
  expect(
    promoteContextExcerpt(explicit, [], 'parcel retry queue a.ts', terms, options()),
  ).toBeUndefined();
  expect(explicit[0]).toBe(a);
  const sameName = [
    entry('other/a.ts', 'queue.retry(parcel);'),
    entry('wanted/a.ts', 'return parcel;'),
  ];
  promoteContextExcerpt(sameName, [], 'parcel retry queue wanted/a.ts', terms, options());
  expect(sameName[0].path).toBe('wanted/a.ts');
  expect(
    promoteContextExcerpt(
      [a, entry('other.ts', 'return value;')],
      [],
      'parcel retry queue',
      terms,
      options(),
    ),
  ).toBeUndefined();
  const partial = { ...b, part: { index: 0 } },
    rest = { ...b, part: { index: 1 } };
  const parts = [partial, rest, a];
  promoteContextExcerpt(parts, [], 'parcel retry queue', terms, options());
  expect(parts).toEqual([a, partial, rest]);
});

it('keeps bounded independent alternatives and avoids expanding a strong winner', () => {
  const files = ['low.ts', 'main.ts', 'next.ts'].map((path) => ({ path, contentTerms: terms }));
  const backup: ImplementationWindow[] = [];
  const scan = (path: string) => [
    { line: 7, text: path === 'low.ts' ? 'return parcel' : 'queue.retry(parcel);' },
  ];
  expect(implementationWindow(files, terms, 'parcel queue retry', scan, backup)?.path).toBe(
    'main.ts',
  );
  expect(backup.map((b) => b.path)).toEqual(['next.ts']);
  const none: never[] = [];
  implementationWindow(files.slice(0, 2), terms, 'parcel queue retry', scan, none);
  expect(none).toEqual([]);
});

it('uses verified activity only in a related task and invalidates changed files and ambiguous symbols', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ranking-'));
  try {
    const memory = new TaskMemory(),
      id = 'a\0workspace';
    const file = 'reader.ts',
      sha256 = createHash('sha256').update('current').digest('hex');
    await writeFile(path.join(root, file), 'current');
    await memory.delivered(
      root,
      id,
      { action: 'context', query: 'parcel queue' },
      { files: [{ path: file }] },
    );
    await memory.delivered(
      root,
      id,
      { action: 'read', path: file, format: 'symbol', symbol: 'load' },
      {
        format: 'symbol',
        path: file,
        linesText: '1|current',
        provenance: { readMode: 'workspace', sha256 },
      },
    );
    const history = memory.rankingHistory(root, id, 'parcel delivery');
    expect(history?.reads).toHaveLength(1);
    expect(memory.rankingHistory(root, id, 'unrelated question')).toBeUndefined();
    expect(memory.rankingHistory(root, 'b\0workspace', 'parcel queue')).toBeUndefined();
    const symbols = [{ path: file, name: 'load', uid: 'a', startLine: 1, endLine: 3 }];
    const edges = [
      { type: 'CALLS', fromUid: 'a', path: 'next.ts' },
      { type: 'CALLS', fromUid: 'b', path: 'unrelated.ts' },
    ];
    const snapshots = new Map([[file, { sha256 }]]);
    const bias = historyBias(history, snapshots, symbols, edges);
    expect(bias(entry(file, 'current'))).toBeLessThan(0);
    expect(bias(entry(file, 'other', 5))).toBe(0);
    expect(bias(entry('next.ts', 'other'))).toBeGreaterThan(0);
    expect(
      historyBias(
        history,
        snapshots,
        [...symbols, { path: file, name: 'sibling', uid: 'b' }],
        edges,
      )(entry('unrelated.ts', 'other')),
    ).toBe(0);
    expect(
      historyBias(history, snapshots, [...symbols, ...symbols], edges)(entry(file, 'current')),
    ).toBe(0);
    expect(
      historyBias(
        history,
        new Map([[file, { sha256: 'changed' }]]),
        symbols,
        edges,
      )(entry(file, 'other')),
    ).toBe(0);
    memory.reset(root, id);
    expect(memory.rankingHistory(root, id, 'parcel queue')).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('finds dependency setup on startup failure and never applies task history to forced or committed reads', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'imports-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await writeFile(
      path.join(root, 'queue.ts'),
      'import { missing } from "./support";\n' +
        '\n'.repeat(60) +
        'if (parcel.retry(queue)) throw new Error("startup");\n',
    );
    const runtime = {
      resolveRepo: async () => ({ id: 'demo', repoPath: root }),
      callTool: async () => ({}),
    };
    const rankingHistory = vi.fn();
    const params = {
      action: 'context' as const,
      query: 'fix parcel retry queue startup failure',
      task_id: 'scope',
      budget_bytes: 8000,
    };
    const page = await gnContext('demo', params, runtime, { rankingHistory });
    expect(rankingHistory).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(page)).toContain('missing');
    await gnContext('demo', { ...params, force_read: true }, runtime, { rankingHistory });
    await gnContext('demo', { ...params, read_mode: 'committed' }, runtime, { rankingHistory });
    expect(rankingHistory).toHaveBeenCalledTimes(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
