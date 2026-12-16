import { it, expect } from 'vitest';
import { compareConfigurations } from '../../../scripts/context-compare.mjs';

const flags = [
  'ONTOINDEX_GRAPH_RERANK',
  'ONTOINDEX_BLOCK_RANKING',
  'ONTOINDEX_ADAPTIVE_BUDGET',
  'ONTOINDEX_TASK_DEDUP',
];
function fixture() {
  return {
    runs: ['A', 'B', 'C', 'D', 'E', 'F'].map((config, index) => ({
      config,
      indexId: 'snapshot-1',
      flags: Object.fromEntries(flags.map((flag, i) => [flag, i < index - 1])),
      tasks: [
        {
          id: 'one',
          expected: [
            { path: 'a.ts', startLine: 10, endLine: 10, symbolStartLine: 8, symbolEndLine: 12 },
          ],
          requests: [
            {
              response: {
                files: [{ path: 'a.ts' }],
                excerpts: [{ path: 'a.ts', startLine: 8, endLine: 8, content: '8: code' }],
              },
              ms: 10,
              measuredTokens: 7,
              measuredCost: 0.1,
            },
            {
              response: {
                excerpts: [{ path: 'a.ts', startLine: 10, endLine: 10, content: '10: result' }],
              },
              ms: 5,
              measuredTokens: 4,
              measuredCost: 0.2,
            },
          ],
        },
      ],
    })),
  };
}
it('compares hits and measured cost without counting a later hit on the first page', () => {
  const report = compareConfigurations(fixture());
  const a = report.configurations.A;
  expect(a).toMatchObject({ taskCount: 1, top5FileHits: 1, symbolHits: 1, lineHits: 0 });
  expect(a.cases[0]).toMatchObject({
    requestsToHit: 2,
    measuredTokensToHit: 11,
    firstMs: 10,
    firstAndRepeatMs: 15,
  });
  expect(a.cases[0].firstAndRepeatCost).toBeCloseTo(0.3);
});
it('rejects mismatched tasks, indexes and flags and leaves missing measurements unknown', () => {
  const input = fixture();
  delete (input.runs[1].tasks[0].requests[1] as { measuredTokens?: number }).measuredTokens;
  expect(compareConfigurations(input).configurations.B.cases[0].measuredTokensToHit).toBeNull();
  input.runs[2].indexId = 'different';
  expect(() => compareConfigurations(input)).toThrow('same indexId');
  input.runs[2].indexId = 'snapshot-1';
  input.runs[2].tasks[0].id = 'different';
  expect(() => compareConfigurations(input)).toThrow('identical task IDs');
  input.runs[2].tasks[0].id = 'one';
  input.runs[2].flags.ONTOINDEX_BLOCK_RANKING = true;
  expect(() => compareConfigurations(input)).toThrow('Invalid experimental flags');
});
it('counts failures as misses and does not invent a hit or token count', () => {
  const input = fixture();
  input.runs[0].tasks[0].requests = [{ failed: true } as never];
  const a = compareConfigurations(input).configurations.A;
  expect(a).toMatchObject({ taskCount: 1, top5FileHits: 0, symbolHits: 0, lineHits: 0 });
  expect(a.cases[0]).toMatchObject({
    requestsToHit: null,
    measuredTokensToHit: null,
    complete: false,
    failedRequests: 1,
  });
});
it('requires a connected cursor chain from the initial context', () => {
  const input = fixture();
  const task = input.runs[0].tasks[0] as any;
  task.requests = [
    { response: { action: 'context', continuationCursor: 'first' } },
    { response: { action: 'read' } },
    { cursor: 'other', response: { action: 'context' } },
  ];
  const complete = () => compareConfigurations(input).configurations.A.cases[0].complete;
  expect(complete()).toBe(false);
  task.requests.push({
    cursor: 'first',
    response: { action: 'context', continuationCursor: 'second' },
  });
  expect(complete()).toBe(false);
  task.requests.push({ cursor: 'second', response: { action: 'context' } });
  expect(complete()).toBe(true);
  task.requests[4].response.continuationCursor = 'first';
  expect(complete()).toBe(false);
});
it('treats status and nested result errors as failures even if they contain matching evidence', () => {
  for (const error of [
    { status: 'error' },
    { results: [{ error: 'failed' }] },
    { results: [{ status: 'error' }] },
  ]) {
    const input = fixture();
    const task = input.runs[0].tasks[0] as any;
    task.requests = [
      {
        response: {
          ...error,
          files: [{ path: 'a.ts' }],
          excerpts: [{ path: 'a.ts', startLine: 10, endLine: 10, content: '10: result' }],
        },
      },
    ];
    const result = compareConfigurations(input).configurations.A;
    expect(result).toMatchObject({ top5FileHits: 0, symbolHits: 0, lineHits: 0 });
    expect(result.cases[0]).toMatchObject({
      requestsToHit: null,
      failedRequests: 1,
      complete: false,
    });
  }
});
