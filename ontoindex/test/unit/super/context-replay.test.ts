import { it, expect, vi } from 'vitest';
import { replay } from '../../../scripts/context-replay.mjs';

it('separates first-page quality from later candidates and never sends labels to the server', async () => {
  const expected = [
    { path: 'correct.ts', startLine: 10, endLine: 11, symbolStartLine: 5, symbolEndLine: 14 },
  ];
  const request = JSON.stringify({ action: 'context', query: 'test', expected });
  const call = vi.fn(async (args: Record<string, unknown>) => {
    const n = args.cursor ? 10 : 7;
    return {
      content: [
        {
          text: JSON.stringify({
            action: 'context',
            files: [{ path: 'correct.ts' }],
            excerpts: [
              { path: 'correct.ts', startLine: n, endLine: n, content: n + ': private source' },
            ],
            continuationCursor: args.cursor ? undefined : 'page2',
          }),
        },
      ],
    };
  });
  const report = await replay([request, request], call);
  expect(call).toHaveBeenCalledTimes(4);
  expect(JSON.stringify(call.mock.calls)).not.toContain('correct.ts');
  expect(report.steps[0]).toMatchObject({
    quality: {
      fileHit: true,
      excerptHit: true,
      symbolHit: true,
      directHit: false,
      nearest: 3,
      fileRank: 1,
      excerptRank: 2,
      complete: true,
    },
    repeatedBytes: 0,
  });
  expect(report.steps[1].repeatedBytes).toBe(14);
  expect(JSON.stringify(report)).not.toContain('private');
});

it('counts only unchanged returned source in the same task and mode', async () => {
  const step = (task_id: string, read_mode = 'workspace') =>
    JSON.stringify({ action: 'read', task_id, read_mode, path: 'x' });
  const call = vi.fn(async () => ({
    content: [{ text: JSON.stringify({ action: 'read', path: 'x', linesText: '1|abc' }) }],
  }));
  const report = await replay([step('a'), step('b'), step('a', 'committed'), step('a')], call);
  expect(report.steps.map((s: { repeatedBytes: number }) => s.repeatedBytes)).toEqual([0, 0, 0, 3]);
});
const response = (cursor?: string) => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        action: 'read',
        continuationCursor: cursor,
        linesText: 'sensitive source',
      }),
    },
  ],
});
const event = (args: Record<string, unknown>, cursor?: string) =>
  JSON.stringify({
    type: 'item.completed',
    item: { type: 'mcp_tool_call', tool: 'gn_context', arguments: args, result: response(cursor) },
  });
it('pins the checkout, ignores shell operations, isolates tasks and maps interleaved cursors', async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(response('fresh1'))
    .mockResolvedValueOnce(response('fresh2'))
    .mockResolvedValue(response());
  const log = [
    event({ action: 'read', repo: 'old', task_id: 'private', path: 'x' }, 'stale1'),
    event({ action: 'read', repo: 'old', task_id: 'private', path: 'y' }, 'stale2'),
    event({ action: 'read', task_id: 'private', cursor: 'stale1' }),
    event({ action: 'read', task_id: 'other', cursor: 'stale1' }),
    event({ action: 'artifact', request: { op: 'store' } }),
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'command_execution', command: 'exit 1' },
    }),
  ];
  const report = await replay(log, call);
  expect(call).toHaveBeenCalledTimes(3);
  expect(call.mock.calls[0][0]).toEqual({ action: 'read', path: 'x', task_id: 'replay-0' });
  expect(call.mock.calls[2][0].cursor).toBe('fresh1');
  expect(report).toMatchObject({ skipped: 1, errors: 1 });
  expect(JSON.stringify(report)).not.toMatch(/sensitive|private|stale1/);
});
it('reports failed requests and refuses mixed repositories', async () => {
  const call = vi.fn().mockResolvedValue({ isError: true, content: [{ text: 'private' }] });
  const request = (repo: string) => JSON.stringify({ repo, action: 'find', pattern: 'abc' });
  expect(await replay([request('x')], call)).toMatchObject({ errors: 1 });
  await expect(replay([request('x'), request('y')], call)).rejects.toThrow('single repository');
});
