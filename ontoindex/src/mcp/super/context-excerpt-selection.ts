import { behaviorSignals, dependencyLine } from './context-behavior.js';

type ExcerptRow = Record<string, unknown>;
export const LEXICAL_COMPANION_REASON = 'Contains a verified lexical search window.';

/** Promote an already verified search window while retaining displaced rows. */
export function selectLexicalCompanion(
  excerpts: ExcerptRow[],
  window: ExcerptRow | undefined,
  hint: { path: string; anchor: number; text: string } | undefined,
  protectedPair: boolean,
): boolean {
  const [first, second] = excerpts;
  if (
    !first ||
    !second ||
    protectedPair ||
    !hint ||
    !window ||
    first.path !== second.path ||
    hint.path === first.path ||
    window.path !== hint.path ||
    first.part ||
    first.truncated
  )
    return false;
  const anchor = `${hint.anchor}: ${hint.text}`;
  if (typeof window.content !== 'string' || !window.content.split('\n').includes(anchor))
    return false;
  let index = excerpts.findIndex(
    (item, position) =>
      position > 1 &&
      item.path === hint.path &&
      !item.part &&
      !item.truncated &&
      typeof item.content === 'string' &&
      item.content.split('\n').includes(anchor),
  );
  if (index < 0) {
    excerpts.push(window);
    index = excerpts.length - 1;
  }
  const [selected] = excerpts.splice(index, 1);
  excerpts.splice(1, 0, {
    ...selected,
    ...(selected.reason ? { originalReason: selected.reason } : {}),
    reason: LEXICAL_COMPANION_REASON,
  });
  return true;
}

/** Prefer a rule body to its bare invocation only when multiple signals agree. */
export function preferRuleDefinition(
  excerpts: ExcerptRow[],
  terms: string[],
  protectedPair: boolean,
): void {
  const [use, definition] = excerpts;
  if (
    protectedPair ||
    !use ||
    !definition ||
    use.path === definition.path ||
    use.part ||
    use.truncated ||
    definition.part ||
    definition.truncated ||
    typeof use.content !== 'string' ||
    typeof definition.content !== 'string'
  )
    return;
  const code = (text: string) =>
    text
      .split('\n')
      .map((line) => line.replace(/^\d+:\s?/, ''))
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*|#|import\b|from\b)/.test(line))
      .join('\n');
  const caller = code(use.content);
  const body = code(definition.content);
  const declaration = body.match(/\b(?:function|def|func|fn)\s+([A-Za-z_$][\w$]{3,})\s*\(/);
  if (
    !declaration ||
    !/\b(?:if|switch|case|match)\b/.test(body) ||
    /\b(?:if|switch|case|match)\b/.test(caller)
  )
    return;
  const name = declaration[1].replace(/[$]/g, '\\$&');
  const callOnly = caller
    .split('\n')
    .filter((line) => !new RegExp(`\\b(?:function|def|func|fn)\\s+${name}\\s*\\(`).test(line))
    .join('\n');
  if (!new RegExp(`\\b${name}\\s*\\(`).test(callOnly)) return;
  const needles = [...new Set(terms.map((term) => term.toLowerCase().slice(0, 6)))].filter(
    (term) => term.length >= 3,
  );
  if (needles.filter((term) => body.toLowerCase().includes(term)).length < 2) return;
  excerpts[0] = definition;
  excerpts[1] = use;
}

/** Select an implementation-oriented anchor from the already-read source sample. */
export function selectContextExcerptAnchor(
  lines: Array<Record<string, unknown>>,
  terms: string[],
  behaviorEnabled = process.env.ONTOINDEX_NAVIGATION_V2 === '1',
): Record<string, unknown> | undefined {
  const needles = [...new Set(terms.map((term) => term.toLowerCase().slice(0, 6)))].filter(
    (term) => term.length >= 3,
  );
  if (!needles.length) return undefined;
  const evidence = lines.map((line) => {
    const text = String(line.text ?? '').toLowerCase();
    const matches = needles.filter((term) => text.includes(term));
    const incidental = /^\s*(?:\/\/|\/\*|\*|#|import\b|from\s+\S+\s+import\b)/.test(text);
    const declaration = /\b(?:function|class|def|func|fn|const|let|async)\b/.test(text);
    const behavior = /\b(?:if|else|return|throw|catch|case|await|yield)\b|\?\?|=>/.test(text);
    return { matches, incidental, declaration, behavior };
  });
  // Terms repeated throughout a large symbol are less useful for locating the
  // specific behavior than terms appearing in only a few code lines.
  const frequencies = new Map<string, number>();
  if (behaviorEnabled) {
    for (const row of evidence) {
      if (row.incidental) continue;
      for (const term of row.matches) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    }
  }
  let best: Record<string, unknown> | undefined;
  let bestScore = 0;
  for (let i = 0; i < lines.length; i++) {
    const item = evidence[i];
    if (!item.matches.length) continue;
    const nearby = evidence.slice(Math.max(0, i - 1), i + 6);
    const coverage = new Set(nearby.filter((row) => !row.incidental).flatMap((row) => row.matches));
    const specificity =
      behaviorEnabled && !item.incidental
        ? item.matches.reduce(
            (sum, term) => sum + 2 / Math.sqrt(Math.max(1, frequencies.get(term) ?? 0)),
            0,
          )
        : 0;
    const score =
      item.matches.length * (item.incidental ? 1 : 3) +
      coverage.size * 2 +
      specificity * 2 +
      (item.declaration && !item.incidental ? 2 : 0) +
      (behaviorEnabled && item.behavior && !item.incidental ? 3 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = lines[i];
    }
  }
  return best;
}

type LexicalFile = {
  path: string;
  pathTerms: string[];
  contentTerms: string[];
  exactIdentifiers?: string[];
};

export function namedFileMatcher(query: string): (path: string) => boolean {
  const namedFiles = new Set(
    (query.match(/[\p{L}\p{N}_-]+\.[\p{L}\p{N}_-]+/gu) ?? []).map((s) => s.toLowerCase()),
  );
  const words = (value: string): string[] =>
    (
      value
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z\d])([A-Z])/g, '$1 $2')
        .match(/[\p{L}\p{N}]+/gu) ?? []
    ).map((word) => word.toLowerCase());
  const queryWords = words(query);
  return (path) => {
    const filename = path.split('/').pop() ?? '';
    if (namedFiles.has(filename.toLowerCase())) return true;
    const parts = words(filename.replace(/\.[^.]+$/, ''));
    return (
      parts.length >= 2 &&
      queryWords.some((_, index) =>
        parts.every((part, offset) => queryWords[index + offset] === part),
      )
    );
  };
}

/** Use the existing lexical ranking only when path and content both support it. */
export function selectAdditionalLexicalPath(
  lexical: LexicalFile[],
  excerpts: Array<Record<string, unknown>>,
  query: string,
): string | undefined {
  if ((query.match(/[\p{L}\p{N}_]+/gu) ?? []).length < 3) return undefined;
  const isNamedFile = namedFileMatcher(query);
  let best: string | undefined;
  let bestConfidence = 0;
  for (const match of lexical) {
    if (!match.contentTerms.length || excerpts.some((excerpt) => excerpt.path === match.path))
      continue;
    const shared = match.pathTerms.filter((term) => match.contentTerms.includes(term)).length;
    const named = isNamedFile(match.path);
    const exact = Boolean(match.exactIdentifiers?.length && match.pathTerms.length);
    const strong = match === lexical[0] && match.contentTerms.length >= 3;
    if (!named && !exact && shared < 2 && !strong) continue;
    const confidence = (named ? 8 : 0) + (exact ? 4 : 0) + Math.min(shared, 3) + (strong ? 3 : 0);
    if (confidence > bestConfidence) {
      best = match.path;
      bestConfidence = confidence;
    }
  }
  return best;
}

type Row = Record<string, unknown>;
export type RankingHistory = {
  reads: Array<{ path: string; fingerprint: string; symbol?: string }>;
  changes: Array<{ path: string; fingerprint: string }>;
};
export const ALTERNATIVE_REASON = 'Similar score; verify this alternative.';

/** Remove repeated complete source lines without touching continuation parts. */
export function dedupeContextExcerpts(excerpts: Row[]): Row[] {
  const covered = new Map<string, Set<number>>();
  const result: Row[] = [];
  for (const excerpt of excerpts) {
    if (
      excerpt.part ||
      excerpt.truncated ||
      typeof excerpt.path !== 'string' ||
      typeof excerpt.content !== 'string'
    ) {
      result.push(excerpt);
      continue;
    }
    const lines = excerpt.content.split('\n');
    const numbers = lines.map((line) => /^(\d+): /.exec(line)?.[1]).map(Number);
    if (
      numbers.some(
        (number, i) => !Number.isSafeInteger(number) || number !== Number(excerpt.startLine) + i,
      ) ||
      numbers[numbers.length - 1] !== Number(excerpt.endLine)
    ) {
      result.push(excerpt);
      continue;
    }
    const key = `${excerpt.path}\0${excerpt.source ?? ''}\0${excerpt.indexedCommit ?? ''}`;
    const seen = covered.get(key) ?? new Set<number>();
    // A CALLS excerpt carries an endpoint identity, not just source lines.
    // Transfer it only to one complete covering block with compatible identity.
    const identityKeys = ['relatedUid', 'calledByUid', 'callsUid'] as const;
    if (identityKeys.some((field) => excerpt[field] !== undefined)) {
      const covering = result.find(
        (row) =>
          !row.part &&
          !row.truncated &&
          row.path === excerpt.path &&
          row.source === excerpt.source &&
          row.indexedCommit === excerpt.indexedCommit &&
          Number(row.startLine) <= numbers[0] &&
          Number(row.endLine) >= numbers[numbers.length - 1] &&
          typeof row.content === 'string' &&
          row.content
            .split('\n')
            .slice(
              numbers[0] - Number(row.startLine),
              numbers[numbers.length - 1] - Number(row.startLine) + 1,
            )
            .join('\n') === excerpt.content &&
          identityKeys.every((field) => row[field] === undefined || row[field] === excerpt[field]),
      );
      if (covering) {
        for (const field of identityKeys) {
          if (excerpt[field] !== undefined) covering[field] = excerpt[field];
        }
        continue;
      }
      // Partial overlaps or conflicting endpoints cannot be merged without
      // changing the relationship's source evidence.
      result.push(excerpt);
      numbers.forEach((number) => seen.add(number));
      covered.set(key, seen);
      continue;
    }
    let first = 0;
    while (first < numbers.length) {
      while (first < numbers.length && seen.has(numbers[first])) first++;
      if (first === numbers.length) break;
      let end = first + 1;
      while (end < numbers.length && !seen.has(numbers[end])) end++;
      result.push(
        first === 0 && end === lines.length
          ? excerpt
          : {
              ...excerpt,
              startLine: numbers[first],
              endLine: numbers[end - 1],
              content: lines.slice(first, end).join('\n'),
            },
      );
      numbers.slice(first, end).forEach((number) => seen.add(number));
      first = end;
    }
    covered.set(key, seen);
  }
  return result;
}

export function historyBias(
  history: RankingHistory | undefined,
  snapshots: Map<string, { sha256: string }>,
  symbols: Row[],
  edges: Row[],
) {
  const valid = (r: { path: string; fingerprint: string }) =>
    snapshots.get(r.path)?.sha256 === r.fingerprint;
  const reads = history?.reads.filter(valid) ?? [];
  const changed = new Set(history?.changes.filter(valid).map((c) => c.path));
  const recent = new Set([...changed, ...reads.filter((r) => !r.symbol).map((r) => r.path)]);
  const methods = new Set<unknown>();
  for (const read of reads) {
    if (!read.symbol) continue;
    const matches = symbols.filter((s) => s.path === read.path && s.name === read.symbol);
    if (matches.length === 1 && typeof matches[0].uid === 'string') methods.add(matches[0].uid);
  }
  const neighbors = new Set<unknown>();
  if (recent.size || methods.size) {
    const paths = new Map(symbols.map((s) => [s.uid, s.path]));
    for (const edge of edges) {
      if (String(edge.type).toLowerCase() !== 'calls') continue;
      const from = paths.get(edge.fromUid);
      if (typeof from !== 'string' || typeof edge.path !== 'string' || from === edge.path) continue;
      if (recent.has(from) || methods.has(edge.fromUid)) neighbors.add(edge.path);
      if (recent.has(edge.path) || methods.has(edge.uid)) neighbors.add(from);
    }
  }
  return (e: Row) => {
    if (changed.has(String(e.path))) return 1;
    const studied = reads.some((read) => {
      if (read.path !== e.path) return false;
      if (!read.symbol) return true;
      const matches = symbols.filter((s) => s.path === e.path && s.name === read.symbol);
      return (
        matches.length === 1 &&
        Number(matches[0].startLine) <= Number(e.startLine) &&
        Number(matches[0].endLine) >= Number(e.endLine)
      );
    });
    return studied ? -2 : neighbors.has(e.path) ? 1 : 0;
  };
}

type Selection = {
  verified: Map<Row, number>;
  symbols: Row[];
  edges: Row[];
  bias: (row: Row) => number;
  assess?: (best: Row, score: number, gap: number | undefined) => void;
};

/** Rank graph and verified source candidates together. Only move complete blocks. */
export function promoteContextExcerpt(
  excerpts: Array<Record<string, unknown>>,
  files: Array<Record<string, unknown>>,
  query: string,
  terms: string[],
  selection?: Selection,
): Row | undefined {
  if ((query.match(/[\p{L}\p{N}_]+/gu) ?? []).length < 3 || excerpts.length < 2) return;
  const needles = [...new Set(terms.map((term) => term.toLowerCase().slice(0, 6)))].filter(
    (term) => term.length >= 3,
  );
  const queryWords: string[] = query.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? [];
  const identifiers = new Set(
    queryWords
      .filter((word) => /[a-z\d][A-Z]|_/.test(word) && word.length >= 4)
      .map((word) => word.toLowerCase()),
  );
  const ranks = new Map(files.map((file, index) => [file.path, index]));
  const signals = selection && behaviorSignals(query);
  const related = new Set(
    selection?.edges
      .filter((e) => String(e.type).toLowerCase() === 'calls')
      .flatMap((e) => [e.fromUid, e.uid]),
  );
  const queryFiles = new Set(
    (query.match(/[\p{L}\p{N}_-]+\.[\p{L}\p{N}_-]+/gu) ?? []).map((s) => s.toLowerCase()),
  );
  const isNamedFile = namedFileMatcher(query);
  const queryPaths = new Set(
    (query.match(/[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)+/gu) ?? []).map((p) =>
      p.replace(/^\.\//, '').toLowerCase(),
    ),
  );
  const scopedNames = new Set([...queryPaths].map((p) => p.split('/').pop()));
  const matched = new Set<Row>();
  const score = (excerpt: Record<string, unknown>): number => {
    // A long-line part must stay in its original continuation sequence.
    if (excerpt.part || excerpt.truncated) return -Infinity;
    const lines = String(excerpt.content ?? '')
      .split('\n')
      .map((line) => line.replace(/^\d+:\s?/, ''));
    const code = lines.filter(
      (line) =>
        (signals?.init && dependencyLine.test(line)) ||
        !/^\s*(?:\/\/|\/\*|\*|#|import\b|from\s+\S+\s+import\b)/.test(line),
    );
    const text = code.join('\n').toLowerCase();
    const words = new Set(text.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? []);
    const coverage = needles.filter((term) => text.includes(term)).length;
    if (coverage >= 2) matched.add(excerpt);
    const exact = [...identifiers].filter((identifier) => words.has(identifier));
    const declarations = code
      .filter((line) => /\b(?:function|class|def|func|fn|const|let|async)\b/.test(line))
      .join(' ')
      .toLowerCase();
    const declarationWords = new Set(declarations.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? []);
    const path = String(excerpt.path ?? '').toLowerCase();
    const pathCoverage = needles.filter((term) => path.includes(term)).length;
    const rank = ranks.get(excerpt.path);
    // Verified clusters can be located by a nearby explanatory comment.
    // Count each extra term once, only beside matching executable code.
    const allText =
      coverage && selection?.verified.has(excerpt) ? lines.join(' ').toLowerCase() : '';
    const extra = allText
      ? needles.filter((k) => !text.includes(k) && allText.includes(k)).length
      : 0;
    const base = path.split('/').pop() ?? '';
    const explicit = queryPaths.has(path) || (!scopedNames.has(base) && queryFiles.has(base));
    const behavior = signals ? code.reduce((v, line) => Math.max(v, signals.score(line)), 0) : 0;
    const structural = selection?.symbols.some(
      (s) =>
        s.path === excerpt.path &&
        related.has(s.uid) &&
        Number(s.startLine) <= Number(excerpt.endLine) &&
        Number(s.endLine) >= Number(excerpt.startLine),
    );
    return (
      (selection
        ? (explicit ? 100 : 0) +
          (selection.verified.get(excerpt) ?? 0) +
          (rank === 0 && isNamedFile(String(excerpt.path)) && structural ? 5 : 0) +
          Math.min(extra, 3) +
          (coverage ? behavior + Number(structural) : 0) +
          (!explicit && !exact.length ? selection.bias(excerpt) : 0)
        : 0) +
      coverage +
      Math.min(pathCoverage, 4) +
      // Several type names in a reference list are weak evidence. Keep
      // the full weight for explicit declarations and single identifiers.
      (selection && exact.length > 1 ? exact.length : exact.length * 3) +
      exact.filter((identifier) => declarationWords.has(identifier)).length * 5 +
      (coverage && isNamedFile(String(excerpt.path ?? '')) ? 6 : 0) +
      (typeof rank === 'number' ? 2 / (rank + 1) : 0)
    );
  };
  const ranked = excerpts.map((item, index) => {
    const relevance = score(item);
    const cost =
      selection && process.env.ONTOINDEX_BLOCK_RANKING === '1'
        ? Math.min(2, Buffer.byteLength(String(item.content ?? ''), 'utf8') / 760)
        : 0;
    return { item, index, score: relevance, rankScore: relevance - cost };
  });
  const first = ranked[0];
  ranked.sort((a, b) => b.rankScore - a.rankScore);
  const best = ranked[0];
  if (selection?.assess && Number.isFinite(best.score)) {
    const second = ranked.find(
      ({ item, score }) =>
        item !== best.item &&
        Number.isFinite(score) &&
        (item.path !== best.item.path ||
          Number(item.endLine) < Number(best.item.startLine) ||
          Number(item.startLine) > Number(best.item.endLine)),
    );
    selection.assess(best.item, best.score, second ? best.score - second.score : undefined);
  }
  // A complete item can precede a split line; never move its parts relative to one another.
  if (best.index && best.rankScore > first.rankScore + (selection ? 0 : 2))
    excerpts.unshift(excerpts.splice(best.index, 1)[0]);
  if (!selection || !Number.isFinite(best.score)) return;
  // A small margin justifies one different hypothesis, not a duplicate.
  const runner = ranked.find(
    ({ item, score }) =>
      item !== best.item &&
      matched.has(item) &&
      score >= Math.max(3, best.score - 2) &&
      !identifiers.size &&
      !queryFiles.size &&
      item.content !== best.item.content &&
      (item.path !== best.item.path ||
        Number(item.endLine) < Number(best.item.startLine) - 1 ||
        Number(item.startLine) > Number(best.item.endLine) + 1),
  );
  return runner?.item;
}

/** Promote a same-name test only when it also matches the task. */
export function prioritizeMatchingTest(
  tests: Array<Record<string, unknown>>,
  lexical: Array<{ path: string; pathTerms: string[]; contentTerms: string[] }>,
  leadPath: unknown,
): Array<Record<string, unknown>> {
  if (typeof leadPath !== 'string') return tests;
  const stem = leadPath
    .split('/')
    .pop()
    ?.replace(/\.[^.]+$/, '')
    .toLowerCase();
  if (!stem) return tests;
  const priority = new Set(
    lexical
      .filter((match) => {
        const name = match.path
          .split('/')
          .pop()
          ?.replace(/\.[^.]+$/, '')
          .replace(/\.(?:test|spec)$/i, '')
          .toLowerCase();
        return name === stem && (match.pathTerms.length > 0 || match.contentTerms.length > 0);
      })
      .map((match) => match.path),
  );
  return [...tests].sort(
    (a, b) => Number(priority.has(String(b.path))) - Number(priority.has(String(a.path))),
  );
}
