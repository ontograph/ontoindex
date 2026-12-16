import { contextIntent } from './context-intent.js';
import { behaviorSignals } from './context-behavior.js';

type Row = Record<string, unknown>;
type LexicalMatch = {
  path: string;
  score?: number;
  pathTerms: string[];
  contentTerms: string[];
  exactIdentifiers?: string[];
};
type RankingEvidence = { symbols?: Row[]; relationships?: Row[]; tests?: Row[] };

/** Fuse independent file rankings while retaining one row and one rank per path. */
export function rankContextFiles(
  files: Row[],
  lexical: LexicalMatch[],
  query: string,
  evidence: RankingEvidence = {},
): Row[] {
  const rows = new Map<string, { row: Row; score: number }>();
  const words = new Set((query.match(/[\p{L}\p{N}_]+/gu) ?? []).map((s) => s.toLowerCase()));
  const queryPaths = new Set(
    (query.match(/[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)+/gu) ?? []).map((s) => s.toLowerCase()),
  );
  const queryFiles = new Set(
    (query.match(/[\p{L}\p{N}_-]+\.[\p{L}\p{N}_-]+/gu) ?? []).map((s) => s.toLowerCase()),
  );
  const lexicalByPath = new Map(lexical.map((match) => [match.path, match]));
  const intent = contextIntent(query);
  const bestLexicalScore = lexical[0]?.score ?? 0;
  const symbols = evidence.symbols ?? [];
  const relationships = evidence.relationships ?? [];
  const named = new Set(
    symbols
      .filter((symbol) => typeof symbol.name === 'string' && words.has(symbol.name.toLowerCase()))
      .map((symbol) => symbol.uid),
  );
  for (const [i, row] of files.entries()) {
    if (typeof row.path !== 'string') continue;
    const previous = rows.get(row.path);
    if (!previous) rows.set(row.path, { row, score: 1 / (60 + i + 1) });
  }
  // Rather than counting the same graph signal twice, only corroborate
  // candidates absent from the original graph ranking.
  const calls = new Set<string>();
  const symbolFiles = new Map(
    symbols.filter((item) => typeof item.uid === 'string').map((item) => [item.uid, item.path]),
  );
  for (const edge of relationships) {
    if (
      typeof edge.path === 'string' &&
      !rows.has(edge.path) &&
      String(edge.type).toLowerCase() === 'calls' &&
      (edge.direction === 'incoming' || edge.direction === 'outgoing') &&
      symbolFiles.has(edge.fromUid) &&
      symbolFiles.get(edge.fromUid) !== edge.path
    )
      calls.add(edge.path);
  }
  for (const [i, match] of lexical.entries()) {
    const previous = rows.get(match.path);
    const score = 1 / (60 + i + 1);
    if (previous) previous.score += score;
    else
      rows.set(match.path, {
        row: { path: match.path, source: 'task-lexical-search', reason: 'Query terms matched.' },
        score,
      });
  }
  // Only surface relationship paths for an explicitly named graph symbol: a
  // random neighbor of a loosely matched result is not evidence of relevance.
  if (intent === 'usage' || intent === 'impact') {
    for (const edge of relationships) {
      if (
        edge.direction !== 'incoming' ||
        !named.has(edge.fromUid) ||
        typeof edge.path !== 'string'
      )
        continue;
      if (intent === 'usage' && String(edge.type).toLowerCase() !== 'calls') continue;
      if (!rows.has(edge.path))
        rows.set(edge.path, {
          row: {
            path: edge.path,
            source: 'graph-index',
            reason: `Incoming ${String(edge.type)} relationship to a named symbol.`,
          },
          score: 0,
        });
    }
  }
  if (intent === 'tests') {
    for (const test of evidence.tests ?? []) {
      if (typeof test.path === 'string' && !rows.has(test.path))
        rows.set(test.path, { row: test, score: 0 });
    }
  }
  for (const [file, value] of rows) {
    const filename = file.split('/').pop()?.toLowerCase();
    const basename = filename?.replace(/\.[^.]+$/, '');
    const match = lexicalByPath.get(file);
    if (basename && query.trim().toLowerCase() === basename) value.score += 0.04;
    else if (basename && words.has(basename)) value.score += 0.004;
    if (filename && queryFiles.has(filename)) value.score += 0.06;
    if (queryPaths.has(file.toLowerCase())) value.score += 0.08;
    if (match?.pathTerms.length) value.score += 0.004 * Math.min(match.pathTerms.length, 5);
    if (match?.exactIdentifiers?.length) value.score += 0.02;
    // Reciprocal ranks alone discard the difference between a strong lexical
    // match and a weak one. Retain the relative IDF evidence for multi-term queries.
    if (match?.score && bestLexicalScore > 0 && match.contentTerms.length >= 2) {
      const strength = Math.min(1, match.score / bestLexicalScore);
      const coverage = Math.min(1, match.contentTerms.length / Math.max(3, words.size));
      value.score += 0.035 * strength * coverage;
      if (calls.has(file)) value.score += 0.006;
    }
    const fileSymbols = symbols.filter((symbol) => symbol.path === file);
    if (
      (intent === 'definition' || intent === 'general') &&
      fileSymbols.some((symbol) => named.has(symbol.uid))
    )
      value.score += 0.035;
    if (
      (intent === 'usage' || intent === 'impact') &&
      relationships.some(
        (edge) =>
          edge.path === file &&
          edge.direction === 'incoming' &&
          named.has(edge.fromUid) &&
          (intent === 'impact' || String(edge.type).toLowerCase() === 'calls'),
      )
    )
      value.score += 0.045;
    if (intent === 'tests' && (evidence.tests ?? []).some((test) => test.path === file))
      value.score += 0.035;
    if (
      intent === 'error' &&
      fileSymbols.some((symbol) =>
        /(?:error|exception|fail|catch|handle)/i.test(String(symbol.name)),
      )
    )
      value.score += 0.015;
    if (
      /\.(?:md|json|jsonl|html|css|map)$/i.test(file) &&
      !queryPaths.has(file.toLowerCase()) &&
      !(basename && words.has(basename))
    )
      value.score *= 0.65;
  }
  return [...rows.values()]
    .sort((a, b) => b.score - a.score || String(a.row.path).localeCompare(String(b.row.path)))
    .map(({ row }, i) => ({ ...row, rank: i + 1 }));
}

/** Put executable and exact-name matches ahead of passive declarations. */
export function rankContextSymbols(
  symbols: Row[],
  files: Row[],
  query: string,
  relationships: Row[] = [],
  excerpts?: Row[],
): Row[] {
  const names = new Set((query.match(/[\p{L}\p{N}_]+/gu) ?? []).map((s) => s.toLowerCase()));
  const intent = contextIntent(query);
  const named = new Set(
    symbols
      .filter((row) => typeof row.name === 'string' && names.has(row.name.toLowerCase()))
      .map((row) => row.uid),
  );
  const fileRanks = new Map(files.map((file, i) => [file.path, i + 1]));
  const signals = excerpts && behaviorSignals(query);
  const evidence = (row: Row) => {
    if (!signals) return 0;
    let best = 0;
    for (const excerpt of excerpts ?? []) {
      if (
        excerpt.path !== row.path ||
        excerpt.part ||
        excerpt.truncated ||
        Number(excerpt.endLine) < Number(row.startLine) ||
        Number(excerpt.startLine) > Number(row.endLine)
      )
        continue;
      for (const line of String(excerpt.content ?? '').split('\n')) {
        const code = line.replace(/^\d+:\s?/, '');
        if (/^\s*(?:\/\/|\/\*|\*|#)/.test(code)) continue;
        best = Math.max(best, signals.score(code));
      }
    }
    return Math.min(best, 3) * 0.001;
  };
  const unique = [...new Map(symbols.map((row) => [row.uid, row])).values()];
  return unique
    .sort((a, b) => {
      const score = (row: Row) =>
        1 / (60 + Number(row.rank || 1)) +
        1 / (60 + (fileRanks.get(row.path) ?? files.length + 1)) +
        (typeof row.name === 'string' && names.has(row.name.toLowerCase()) ? 0.02 : 0) +
        evidence(row) +
        (relationships.some(
          (edge) =>
            (edge.fromUid === row.uid || (excerpts && edge.uid === row.uid)) &&
            String(edge.type).toLowerCase() === 'calls',
        )
          ? 0.002
          : 0) +
        ((intent === 'usage' || intent === 'impact') &&
        relationships.some(
          (edge) =>
            edge.uid === row.uid &&
            edge.direction === 'incoming' &&
            named.has(edge.fromUid) &&
            (intent === 'impact' || String(edge.type).toLowerCase() === 'calls'),
        )
          ? 0.025
          : 0) +
        (intent === 'error' && /(?:error|exception|fail|catch|handle)/i.test(String(row.name))
          ? 0.015
          : 0) +
        (/^(function|method|constructor)$/i.test(String(row.kind)) ? 0.005 : 0);
      return score(b) - score(a) || String(a.uid).localeCompare(String(b.uid));
    })
    .map((row, i) => ({
      ...row,
      rank: i + 1,
      reason: `Ranked ${i + 1} using query, file, and graph evidence.`,
    }));
}

/** Mark only connected, explicitly identified CALLS edges as partial chains. */
export function markContextChains(rows: Row[]): Row[] {
  const calls = rows.filter(
    (row) =>
      String(row.type).toLowerCase() === 'calls' &&
      typeof row.fromUid === 'string' &&
      typeof row.uid === 'string',
  );
  const edges = calls.map((row) =>
    row.direction === 'incoming'
      ? { row, from: row.uid as string, to: row.fromUid as string }
      : { row, from: row.fromUid as string, to: row.uid as string },
  );
  for (const first of edges) {
    const second = edges.find(
      (edge) =>
        edge.from === first.to &&
        edge.to !== first.from &&
        edge.to !== edge.from &&
        first.from !== first.to,
    );
    if (!second) continue;
    const leader = {
      ...first.row,
      callerUid: first.from,
      calleeUid: first.to,
      chain: [first.from, first.to, second.to],
      chainEvidence: 'partial',
      chainEdges: [first, second].map((edge) => ({
        type: 'CALLS',
        callerUid: edge.from,
        calleeUid: edge.to,
        observedFromUid: edge.row.fromUid,
        observedDirection: edge.row.direction,
      })),
    };
    const next = {
      ...second.row,
      callerUid: second.from,
      calleeUid: second.to,
      chainEvidence: 'partial',
    };
    return [leader, next, ...rows.filter((row) => row !== first.row && row !== second.row)];
  }
  return rows;
}

const categorySizes = new WeakMap<
  Row,
  Map<string, { array: unknown[]; length: number; bytes: number; lastBytes: number }>
>();

/** Choose the most overrepresented retained category; preserve its leader. */
export function contextTrimCategory(
  result: Row,
  preferredFiles = 1,
  preferredExcerpts = 1,
): string | undefined {
  let sizes = categorySizes.get(result);
  if (!sizes) {
    sizes = new Map();
    categorySizes.set(result, sizes);
  }
  const sizeOf = (key: string) => {
    const array = result[key];
    if (!Array.isArray(array)) return 0;
    const previous = sizes!.get(key);
    const lastBytes = array.length
      ? Buffer.byteLength(JSON.stringify(array[array.length - 1]), 'utf8')
      : 0;
    const bytes =
      previous?.array === array && previous.length === array.length + 1
        ? previous.bytes - previous.lastBytes - (array.length ? 1 : 0)
        : previous?.array === array && previous.length === array.length
          ? previous.bytes
          : Buffer.byteLength(JSON.stringify(array), 'utf8');
    sizes!.set(key, { array, length: array.length, bytes, lastBytes });
    return bytes;
  };
  const groups = [
    { keys: ['files'], weight: 0.3 },
    { keys: ['symbols'], weight: 0.25 },
    { keys: ['relationships'], weight: 0.15 },
    { keys: ['tests'], weight: 0.15 },
    { keys: ['excerpts'], weight: 0.15 },
  ];
  return groups
    .map((group) => {
      const candidates = group.keys.filter(
        (key) =>
          Array.isArray(result[key]) &&
          (result[key] as unknown[]).length >
            (key === 'files' ? preferredFiles : key === 'excerpts' ? preferredExcerpts : 1),
      );
      const size = group.keys.reduce((sum, key) => sum + sizeOf(key), 0);
      candidates.sort((a, b) => sizeOf(b) - sizeOf(a));
      return { key: candidates[0], ratio: size / group.weight };
    })
    .filter((group) => group.key)
    .sort((a, b) => b.ratio - a.ratio)[0]?.key;
}
