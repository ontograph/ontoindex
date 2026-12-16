import { executeParameterized } from '../lbug/pool-adapter.js';
import { queryRowValue } from '../lbug/query-row.js';
import type { IntentClassification } from './intent-classifier.js';
import type { EnrichedSymbolRow, RRFTraceEntry } from './symbol-merge.js';

type Entry = [string, { score: number; data: EnrichedSymbolRow; trace?: RRFTraceEntry[] }];

function classifyGraphQuery(query: string, intent: IntentClassification) {
  const q = query.toLowerCase();
  return {
    q,
    exact: !/\s/.test(q) && /^[\w./:@-]+$/u.test(q),
    interaction:
      (intent.confidence >= 0.7 &&
        (intent.intent === 'calls-of' || intent.intent === 'cross-file-impact')) ||
      /кто вызыва|вызыва(?:ет|ют)|вызов|зависит от|зависимост|влияни|изменени.*(?:связ|взаимодейств)|затрон/iu.test(
        q,
      ),
    failure:
      /\b(error|fail(?:ure|ed)?|exception|bug|crash|timeout|cause|debug)\b|ошиб|сбо[йя]|исключени|причин|отладк|падени/iu.test(
        q,
      ),
    behavior:
      (intent.intent === 'nl-conceptual' && intent.confidence >= 0.7) ||
      /как (?:работ|устроен|происходит)|поведени|бизнес.процесс/iu.test(q),
    protectsTests: /\b(test|tests|testing|spec|specs)\b|тест|испытани/iu.test(q),
    protectsDocs: /\b(doc|docs|documentation|readme|guide)\b|документац|документ|руководств/iu.test(
      q,
    ),
    protectsConfig: /\b(config|configuration|setting|settings)\b|конфигурац|настройк/iu.test(q),
  };
}

export function graphRerankPolicy(
  query: string,
  intent: IntentClassification,
): {
  bm25Ratio: number;
  graphDisabled: boolean;
  lexicalWeightsExplicit: boolean;
} {
  const { exact, interaction, failure, behavior } = classifyGraphQuery(query, intent);
  const bm25Ratio = exact
    ? 0.8
    : Number(interaction) + Number(failure) + Number(behavior) > 1
      ? 0.5
      : interaction
        ? 0.65
        : failure
          ? 0.6
          : behavior
            ? 0.4
            : 0.5;
  const effectiveIntent = intent.confidence < 0.7 ? 'ambiguous' : intent.intent;
  let override: Record<string, unknown> | undefined;
  try {
    override = JSON.parse(process.env.ONTOINDEX_INTENT_WEIGHTS_JSON ?? '{}')?.[effectiveIntent];
  } catch {
    /* use defaults */
  }
  return {
    bm25Ratio,
    graphDisabled: override?.graph === 0,
    lexicalWeightsExplicit: typeof override?.bm25 === 'number' || typeof override?.vec === 'number',
  };
}

/** Reorders only retrieved candidates. Work is bounded independently of repository size. */
export async function rerankGraphCandidates(
  repoId: string,
  entries: Entry[],
  lexical: EnrichedSymbolRow[],
  semantic: EnrichedSymbolRow[],
  query: string,
  intent: IntentClassification,
  diagnostics: boolean,
): Promise<{ entries: Entry[]; seeds: number; succeeded: number; failed: number }> {
  const candidates = entries.filter(([, item]) => item.data.nodeId).slice(0, 50);
  const candidateIds = new Set(candidates.map(([, item]) => item.data.nodeId!));
  const semanticIds = new Set(
    semantic
      .slice(0, 10)
      .map((row) => row.nodeId)
      .filter(Boolean),
  );
  const agreed = lexical.slice(0, 10).filter((row) => row.nodeId && semanticIds.has(row.nodeId));
  const queryWords: string[] = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
  const terms = new Set(
    queryWords.filter(
      (word) =>
        word.length >= 4 &&
        !/^(?:what|where|when|does|with|from|this|that|calls|how|какие|какой|работает|вызывает)$/.test(
          word,
        ),
    ),
  );
  const supported = (row: EnrichedSymbolRow, other: EnrichedSymbolRow[]) => {
    const name = (row.name ?? '').toLowerCase();
    const words = new Set(
      `${row.name ?? ''} ${row.filePath}`
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .match(/[\p{L}\p{N}_]+/gu) ?? [],
    );
    const overlap = [...terms].filter((term) => words.has(term)).length;
    const sharedFile =
      row.filePath &&
      other.some(
        (item) => item.filePath === row.filePath && item.nodeId && item.nodeId !== row.nodeId,
      );
    const semanticRow = row as EnrichedSymbolRow & { semanticScore?: number; distance?: number };
    const confident =
      (typeof semanticRow.semanticScore === 'number' && semanticRow.semanticScore >= 0.85) ||
      (typeof semanticRow.distance === 'number' &&
        semanticRow.distance <= 0.15 &&
        semanticRow.distance >= 0);
    return (name.length >= 4 && terms.has(name)) || overlap >= 2 || !!sharedFile || confident;
  };
  const seedRows = agreed.length
    ? agreed
    : [
        ...lexical.slice(0, 10).filter((row) => supported(row, semantic)),
        ...semantic.slice(0, 10).filter((row) => supported(row, lexical)),
      ];
  const seeds = [
    ...new Set(
      seedRows.map((row) => row.nodeId).filter((id): id is string => !!id && candidateIds.has(id)),
    ),
  ].slice(0, 8);
  if (!seeds.length) return { entries, seeds: 0, succeeded: 0, failed: 0 };

  const { q, interaction, failure, behavior, protectsTests, protectsDocs, protectsConfig } =
    classifyGraphQuery(query, intent);
  const direction = interaction ? 'incoming' : 'outgoing';
  const evidence = new Map<string, Map<string, number>>();
  const next = new Map<string, Map<string, number>>();
  let succeeded = 0;
  let failed = 0;

  async function visit(frontier: Map<string, Map<string, number>>, depth: number): Promise<void> {
    const nodeIds = [...frontier.keys()];
    if (!nodeIds.length) return;
    for (const incoming of [false, true]) {
      let rows: Record<string, unknown>[];
      try {
        rows = await executeParameterized(
          repoId,
          incoming
            ? `MATCH (n)-[r:CodeRelation]->(m) WHERE m.id IN $nodeIds AND r.type IN $edgeTypes RETURN m.id AS fromId, n.id AS toId, r.type AS edgeType LIMIT 240`
            : `MATCH (n)-[r:CodeRelation]->(m) WHERE n.id IN $nodeIds AND r.type IN $edgeTypes RETURN n.id AS fromId, m.id AS toId, r.type AS edgeType LIMIT 240`,
          { nodeIds, edgeTypes: ['CALLS', 'IMPORTS', 'REFERENCES'] },
        );
        succeeded++;
      } catch {
        failed++;
        continue;
      }
      const degrees = new Map<string, number>();
      for (const row of rows) {
        const id = queryRowValue(row, 'fromId', 0) as string | undefined;
        if (id) degrees.set(id, (degrees.get(id) ?? 0) + 1);
      }
      const perNode = new Map<string, number>();
      for (const row of rows) {
        const id = queryRowValue(row, 'fromId', 0) as string | undefined;
        const toId = queryRowValue(row, 'toId', 1) as string | undefined;
        const edge = queryRowValue(row, 'edgeType', 2) as string | undefined;
        if (!id || !toId || !frontier.has(id)) continue;
        const count = (perNode.get(id) ?? 0) + 1;
        perNode.set(id, count);
        if (count > 30) continue;
        const hubDiscount = 1 / Math.sqrt(Math.max(1, (degrees.get(id) ?? 1) / 4));
        const edgeWeight = edge === 'CALLS' ? 1 : edge === 'IMPORTS' ? 0.35 : 0.2;
        const directionWeight = (incoming ? 'incoming' : 'outgoing') === direction ? 1 : 0.55;
        for (const [source, pathWeight] of frontier.get(id)!) {
          if (toId === source) continue;
          const weight = (pathWeight * edgeWeight * directionWeight * hubDiscount) / depth;
          if (candidateIds.has(toId)) {
            const sources = evidence.get(toId) ?? new Map<string, number>();
            sources.set(source, Math.max(sources.get(source) ?? 0, weight));
            evidence.set(toId, sources);
          }
          if (depth === 1 && !seeds.includes(toId)) {
            const sources = next.get(toId) ?? new Map<string, number>();
            sources.set(source, Math.max(sources.get(source) ?? 0, weight));
            next.set(toId, sources);
          }
        }
      }
    }
  }
  await visit(new Map(seeds.map((seed) => [seed, new Map([[seed, 1]])])), 1);
  await visit(new Map([...next].slice(0, 4)), 2);
  if (!evidence.size) return { entries, seeds: seeds.length, succeeded, failed };

  const graphWeight = interaction ? 0.22 : failure ? 0.18 : behavior ? 0.14 : 0.08;
  const ranked = entries
    .map(([key, item], index) => {
      const row = item.data;
      const sources = evidence.get(row.nodeId ?? '');
      const strength = sources
        ? Math.min(1, [...sources.values()].reduce((a, b) => a + b, 0) / 2)
        : 0;
      let factor = 1 + graphWeight * strength;
      const path = row.filePath.toLowerCase();
      const name = (row.name ?? '').toLowerCase();
      const meaningfulQuery = interaction || failure || behavior;
      if (meaningfulQuery && strength === 0 && name !== q.trim()) {
        if (
          !protectsTests &&
          /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\./.test(path)
        )
          factor *= 0.94;
        if (
          !protectsDocs &&
          /(?:^|\/)(?:docs?|examples?|templates?)(?:\/|$)|\.(?:md|mdx|rst)$/.test(path)
        )
          factor *= 0.94;
        if (
          !protectsConfig &&
          /(?:^|\/)(?:config|configuration)(?:\/|\.)|(?:^|\/)\.[^/]+rc(?:\.|$)/.test(path)
        )
          factor *= 0.96;
        if (/^(?:import|reference|comment|declaration)$/i.test(row.type ?? '')) factor *= 0.94;
      }
      const score = item.score * factor;
      const trace =
        diagnostics && score !== item.score
          ? [
              ...(item.trace ?? []),
              {
                source: 'graph' as const,
                rank: index + 1,
                rawScore: strength,
                weight: graphWeight,
                contribution: score - item.score,
              },
            ]
          : item.trace;
      return [key, { ...item, score, ...(trace ? { trace } : {}) }] as Entry;
    })
    .sort((a, b) => b[1].score - a[1].score);
  return { entries: ranked, seeds: seeds.length, succeeded, failed };
}
