import { describe, expect, it, vi } from 'vitest';
import {
  compactReadLines,
  DeliveredReadTracker,
  DeliveredSourceLines,
  TaskCursorModes,
} from '../../src/mcp/shared/context-wire.js';

describe('context wire reads', () => {
  it('scopes external full-file receipts and invalidates by digest and reset', () => {
    const tracker = new DeliveredReadTracker();
    tracker.externalRead('/repo', 'task', 'a.ts', 'hash');
    const args = { action: 'read', task_id: 'task' };
    const result = {
      path: 'a.ts',
      format: 'full',
      provenance: { source: 'working-tree', readMode: 'workspace', sha256: 'hash' },
    };
    expect(tracker.has(tracker.key(args, result, '/repo')!)).toBe(true);
    expect(
      tracker.has(
        tracker.key(
          args,
          { ...result, provenance: { ...result.provenance, sha256: 'changed' } },
          '/repo',
        )!,
      ),
    ).toBe(false);
    expect(tracker.has(tracker.key({ ...args, task_id: 'other' }, result, '/repo')!)).toBe(false);
    tracker.reset('/repo', 'task', 'workspace');
    expect(tracker.has(tracker.key(args, result, '/repo')!)).toBe(false);
  });
  it('keeps continuation modes scoped and expires them', () => {
    vi.useFakeTimers();
    try {
      const modes = new TaskCursorModes();
      modes.set('/repo', 'task', 'read', 'cursor', 'committed');
      expect(modes.get('/repo', 'task', 'read', 'cursor')).toBe('committed');
      expect(modes.get('/repo', 'other', 'read', 'cursor')).toBeUndefined();
      expect(modes.get('/other', 'task', 'read', 'cursor')).toBeUndefined();
      vi.advanceTimersByTime(31 * 60_000);
      expect(modes.get('/repo', 'task', 'read', 'cursor')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it('only reuses complete find lines and keeps their read pointers', () => {
    const tracker = new DeliveredSourceLines();
    const completeLine = 'one '.repeat(60);
    const match = {
      path: 'a.ts',
      line: 1,
      text: completeLine,
      textComplete: true,
      read: { path: 'a.ts' },
      context: [{ line: 2, text: 'partial', textComplete: false }],
    };
    tracker.delivered('scope', 'gn_context', {
      action: 'read',
      path: 'a.ts',
      linesText: `1|${completeLine}\n2|partial`,
    });
    const result = tracker.suppress('scope', 'gn_context', {
      action: 'find',
      source: 'working-tree',
      matches: [match],
      continuationCursor: 'next',
    });
    expect(result).toMatchObject({
      continuationCursor: 'next',
      matches: [
        {
          text: '',
          repeatedSource: { reused: true },
          read: { path: 'a.ts' },
          context: [{ text: 'partial' }],
        },
      ],
    });
    expect(tracker.extract('gn_context', result)).toEqual([]);
  });
  it('reuses exact delivered lines across tools and preserves changed or undelivered content', () => {
    const tracker = new DeliveredSourceLines();
    const scope = 'repo/task/workspace';
    const read = { action: 'read', path: 'a.ts', lines: [], linesText: '1|one\n2|two' };
    const inspect = {
      status: 'found',
      symbol: { filePath: 'a.ts', startLine: 1, endLine: 2, content: 'one\ntwo' },
    };
    tracker.delivered(scope, 'gn_context', {
      ...read,
      linesText: '1|one',
      continuationCursor: 'next',
    });
    expect(tracker.suppress(scope, 'inspect', inspect)).toEqual(inspect);
    tracker.delivered(scope, 'gn_context', read);
    expect(tracker.suppress(scope, 'inspect', inspect)).toMatchObject({
      symbol: { content: '', repeatedSource: { reused: true } },
    });
    expect(tracker.suppress('other', 'inspect', inspect)).toEqual(inspect);
    tracker.delivered(scope, 'inspect', inspect);
    const context = {
      action: 'context',
      excerpts: [{ path: 'a.ts', startLine: 1, endLine: 2, content: '1: one\n2: two' }],
    };
    expect(tracker.suppress(scope, 'gn_context', context)).toMatchObject({
      excerpts: [{ content: '', repeatedSource: { reused: true } }],
    });
    const changed = {
      ...context,
      excerpts: [{ ...context.excerpts[0], content: '1: one\n2: changed' }],
    };
    expect(tracker.suppress(scope, 'gn_context', changed)).toEqual(changed);
    tracker.reset(scope);
    expect(tracker.suppress(scope, 'gn_context', context)).toEqual(context);
  });
  it('does not use explicitly truncated symbols as evidence for suppression', () => {
    const tracker = new DeliveredSourceLines();
    const symbol = {
      filePath: 'a.ts',
      startLine: 1,
      endLine: 1,
      content: 'partial',
      truncated: true,
    };
    tracker.delivered('scope', 'inspect', { status: 'found', symbol });
    const later = { action: 'read', path: 'a.ts', lines: [{ line: 1, text: 'partial' }] };
    expect(tracker.suppress('scope', 'gn_context', later)).toEqual(later);
    tracker.delivered('scope', 'search', { definitions: [symbol] });
    expect(tracker.suppress('scope', 'gn_context', later)).toEqual(later);
  });
  it('compacts complete lines and preserves long-line fragments', () => {
    expect(
      compactReadLines({
        action: 'read',
        lines: [
          { line: 1, text: 'a|b' },
          { line: 2, text: '' },
          { line: 3, text: 'part', part: { index: 0, byteOffset: 0, continues: true } },
        ],
      }),
    ).toEqual({
      action: 'read',
      linesText: '1|a|b\n2|',
      lines: [{ line: 3, text: 'part', part: { index: 0, byteOffset: 0, continues: true } }],
    });
    expect(
      compactReadLines({
        action: 'read',
        results: [{ action: 'read', lines: [{ line: 9, text: 'nested' }] }],
      }),
    ).toEqual({ action: 'read', results: [{ action: 'read', lines: [], linesText: '9|nested' }] });
  });

  it('tracks only a fully delivered chain in one tracker and source scope', () => {
    const tracker = new DeliveredReadTracker();
    const args = { action: 'read', format: 'full' };
    const result = {
      path: 'a.ts',
      format: 'full',
      provenance: { sha256: 'a', source: 'working-tree' },
    };
    const key = tracker.key(args, result, '/repo')!;
    tracker.delivered(key, undefined, 'first');
    expect(tracker.has(key)).toBe(false);
    tracker.delivered(undefined, 'unknown', undefined);
    expect(tracker.has(key)).toBe(false);
    tracker.delivered(undefined, 'first', 'second');
    tracker.delivered(undefined, 'second', undefined);
    expect(tracker.has(key)).toBe(true);
    expect(
      tracker.has(
        tracker.key(
          { action: 'read', format: 'slice', start_line: 2, end_line: 3 },
          { ...result, format: 'slice', status: 'found' },
          '/repo',
        )!,
      ),
    ).toBe(true);
    expect(
      tracker.key(
        { action: 'read', format: 'symbol', symbol: 'missing' },
        { ...result, format: 'symbol', status: 'not_found' },
        '/repo',
      ),
    ).toBeUndefined();
    expect(new DeliveredReadTracker().has(key)).toBe(false);
    expect(tracker.has(tracker.key(args, result, '/other')!)).toBe(false);
    expect(
      tracker.has(tracker.key(args, { ...result, provenance: { sha256: 'b' } }, '/repo')!),
    ).toBe(false);
  });

  it('extends the idle lifetime when a delivered read is reused', () => {
    vi.useFakeTimers();
    try {
      const tracker = new DeliveredReadTracker();
      const key = JSON.stringify(['/repo', 'file', 'full']);
      tracker.delivered(key, undefined, undefined);
      vi.advanceTimersByTime(29 * 60_000);
      expect(tracker.has(key)).toBe(true);
      vi.advanceTimersByTime(29 * 60_000);
      expect(tracker.has(key)).toBe(true);
      vi.advanceTimersByTime(30 * 60_000);
      expect(tracker.has(key)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not complete a reset pending chain or a chain delivered under another task', () => {
    const tracker = new DeliveredReadTracker();
    const result = {
      path: 'a.ts',
      format: 'full',
      provenance: { sha256: 'a', source: 'working-tree', readMode: 'workspace' },
    };
    const key = tracker.key({ action: 'read', task_id: 'a' }, result, '/repo')!;
    tracker.delivered(key, undefined, 'next');
    tracker.delivered(undefined, 'next', undefined, '/repo', 'b');
    expect(tracker.has(key)).toBe(false);
    tracker.reset('/repo', 'a', 'workspace');
    tracker.delivered(undefined, 'next', undefined, '/repo', 'a');
    expect(tracker.has(key)).toBe(false);
  });
});
