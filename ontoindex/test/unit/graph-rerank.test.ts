import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/core/lbug/pool-adapter.js', () => ({ executeParameterized: vi.fn() }));
import { executeParameterized } from '../../src/core/lbug/pool-adapter.js';
import { graphRerankPolicy, rerankGraphCandidates } from '../../src/core/search/graph-rerank.js';
import { applyEnsemble } from '../../src/core/search/per-intent-ensemble.js';
import type { EnrichedSymbolRow } from '../../src/core/search/symbol-merge.js';

const row = (id: string, filePath = `src/${id}.ts`): EnrichedSymbolRow => ({
  nodeId: id,
  name: id,
  filePath,
});
const entries = (...rows: EnrichedSymbolRow[]) =>
  rows.map(
    (data) =>
      [data.nodeId!, { data, score: 1 }] as [string, { data: EnrichedSymbolRow; score: number }],
  );
const intent = { intent: 'calls-of' as const, confidence: 0.9, matchedKeywords: [] };
const mock = vi.mocked(executeParameterized);

beforeEach(() => {
  mock.mockReset();
});

describe('graph candidate reranking', () => {
  it('uses independent seeds, direction and distance without adding nodes', async () => {
    const [a, b, near, far, unrelated] = ['a', 'b', 'near', 'far', 'unrelated'].map((id) =>
      row(id),
    );
    mock.mockImplementation(async (_repo, sql, params: any) => {
      const incoming = sql.includes('(n)-[r:CodeRelation]->');
      if (incoming && params.nodeIds.includes('a'))
        return ['a', 'b'].flatMap((fromId) => [
          { fromId, toId: 'near', edgeType: 'CALLS' },
          { fromId, toId: 'bridge', edgeType: 'CALLS' },
        ]);
      if (incoming && params.nodeIds.includes('bridge'))
        return [{ fromId: 'bridge', toId: 'far', edgeType: 'CALLS' }];
      return [];
    });
    const result = await rerankGraphCandidates(
      'r',
      entries(a, b, near, far, unrelated),
      [a, b],
      [a, b],
      'who calls a',
      intent,
      true,
    );
    const scores = new Map(result.entries.map(([id, value]) => [id, value.score]));
    expect(scores.get('near')!).toBeGreaterThan(scores.get('far')!);
    expect(scores.get('far')!).toBeGreaterThan(scores.get('unrelated')!);
    expect(result.entries).toHaveLength(5);
    expect(result.entries.find(([id]) => id === 'near')![1].trace).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: 'graph' })]),
    );
    expect(mock.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('falls back to separate lexical and semantic seeds, and protects intentional tests', async () => {
    const a = row('CacheStore', 'src/cache.ts');
    const b = row('Helper', 'src/cache.ts');
    const test = row('test', 'test/unit/example.test.ts');
    mock.mockImplementation(async (_repo, sql, params: any) =>
      params.nodeIds.includes('CacheStore') && sql.includes('(n)-[r:CodeRelation]->')
        ? [{ fromId: 'CacheStore', toId: 'Helper', edgeType: 'CALLS' }]
        : [],
    );
    const ordinary = await rerankGraphCandidates(
      'r',
      entries(a, b, test),
      [a],
      [b],
      'who calls CacheStore',
      intent,
      false,
    );
    const deliberate = await rerankGraphCandidates(
      'r',
      entries(a, b, test),
      [a],
      [b],
      'тесты для вызова CacheStore',
      intent,
      false,
    );
    expect(ordinary.seeds).toBe(2);
    expect(ordinary.entries.find(([id]) => id === 'test')![1].score).toBeLessThan(1);
    expect(deliberate.entries.find(([id]) => id === 'test')![1].score).toBe(1);
    expect(deliberate.entries.every(([, item]) => !item.trace)).toBe(true);
  });

  it('preserves ranking when graph requests fail', async () => {
    mock.mockRejectedValue(new Error('unavailable'));
    const a = row('cache');
    const b = row('b');
    const input = entries(a, b);
    const result = await rerankGraphCandidates(
      'r',
      input,
      [a],
      [],
      'who calls cache',
      intent,
      true,
    );
    expect(result.entries).toBe(input);
    expect(result.failed).toBe(2);
  });

  it('does not use unrelated candidates as fallback seeds', async () => {
    const a = row('alpha');
    const b = row('beta');
    const result = await rerankGraphCandidates(
      'r',
      entries(a, b),
      [a],
      [b],
      'explain unrelated behavior',
      intent,
      false,
    );
    expect(result.seeds).toBe(0);
    expect(mock).not.toHaveBeenCalled();
  });

  it('adapts lexical and semantic weights and respects explicit overrides', () => {
    const lexical = row('lexical');
    const semantic = row('semantic');
    const behavior = { intent: 'nl-conceptual' as const, confidence: 0.8, matchedKeywords: [] };
    const exactRatio = graphRerankPolicy('CacheStore', intent).bm25Ratio;
    const behaviorRatio = graphRerankPolicy('how does caching work', behavior).bm25Ratio;
    expect(exactRatio).toBeGreaterThan(behaviorRatio);
    expect(graphRerankPolicy('кто вызывает cache', intent).bm25Ratio).toBe(0.65);
    expect(
      graphRerankPolicy('почему ошибка cache', {
        intent: 'nl-conceptual',
        confidence: 0.5,
        matchedKeywords: [],
      }).bm25Ratio,
    ).toBe(0.6);
    expect(graphRerankPolicy('who calls cache and why error', intent).bm25Ratio).toBe(0.5);
    const adaptive = applyEnsemble('nl-conceptual', [lexical], [semantic], 2, 0.8, [], [], [], {
      bm25Ratio: exactRatio,
    });
    expect(adaptive[0][0]).toBe('lexical');
    process.env.ONTOINDEX_INTENT_WEIGHTS_JSON = JSON.stringify({
      'nl-conceptual': { bm25: 0.1, vec: 0.6, graph: 0 },
    });
    try {
      const overridden = applyEnsemble('nl-conceptual', [lexical], [semantic], 2, 0.8, [], [], [], {
        bm25Ratio: exactRatio,
      });
      expect(overridden[0][0]).toBe('semantic');
      expect(graphRerankPolicy('how does caching work', behavior)).toMatchObject({
        graphDisabled: true,
        lexicalWeightsExplicit: true,
      });
    } finally {
      delete process.env.ONTOINDEX_INTENT_WEIGHTS_JSON;
    }
  });

  it('discounts paths through a highly connected node', async () => {
    const seed = row('seed');
    const specific = row('specific');
    const common = row('common');
    mock.mockImplementation(async (_repo, sql, params: any) => {
      if (!sql.includes('(n)-[r:CodeRelation]->')) return [];
      if (params.nodeIds.includes('seed'))
        return [
          { fromId: 'seed', toId: 'narrow', edgeType: 'CALLS' },
          { fromId: 'seed', toId: 'hub', edgeType: 'CALLS' },
        ];
      if (params.nodeIds.includes('hub'))
        return [
          { fromId: 'narrow', toId: 'specific', edgeType: 'CALLS' },
          { fromId: 'hub', toId: 'common', edgeType: 'CALLS' },
          ...Array.from({ length: 19 }, (_, i) => ({
            fromId: 'hub',
            toId: `extra${i}`,
            edgeType: 'CALLS',
          })),
        ];
      return [];
    });
    const result = await rerankGraphCandidates(
      'r',
      entries(seed, specific, common),
      [seed],
      [],
      'who calls seed',
      intent,
      false,
    );
    const scores = new Map(result.entries.map(([id, value]) => [id, value.score]));
    expect(scores.get('specific')!).toBeGreaterThan(scores.get('common')!);
  });
});
