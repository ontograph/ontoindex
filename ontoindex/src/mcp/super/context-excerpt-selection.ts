/** Select an implementation-oriented anchor from the already-read source sample. */
export function selectContextExcerptAnchor(
  lines: Array<Record<string, unknown>>,
  terms: string[],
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
  let best: Record<string, unknown> | undefined;
  let bestScore = 0;
  for (let i = 0; i < lines.length; i++) {
    const item = evidence[i];
    if (!item.matches.length) continue;
    const nearby = evidence.slice(Math.max(0, i - 1), i + 6);
    const coverage = new Set(nearby.filter((row) => !row.incidental).flatMap((row) => row.matches));
    const score =
      item.matches.length * (item.incidental ? 1 : 3) +
      coverage.size * 2 +
      (item.declaration && !item.incidental ? 2 : 0) +
      (process.env.ONTOINDEX_NAVIGATION_V2 === '1' && item.behavior && !item.incidental ? 3 : 0);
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

function namedFileMatcher(query: string): (path: string) => boolean {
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

/** Promote one already-read implementation window for a descriptive task. */
export function promoteContextExcerpt(
  excerpts: Array<Record<string, unknown>>,
  files: Array<Record<string, unknown>>,
  query: string,
  terms: string[],
): void {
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
  const isNamedFile = namedFileMatcher(query);
  const score = (excerpt: Record<string, unknown>): number => {
    // A long-line part must stay in its original continuation sequence.
    if (excerpt.part || excerpt.truncated) return -Infinity;
    const lines = String(excerpt.content ?? '')
      .split('\n')
      .map((line) => line.replace(/^\d+:\s?/, ''));
    const code = lines.filter(
      (line) => !/^\s*(?:\/\/|\/\*|\*|#|import\b|from\s+\S+\s+import\b)/.test(line),
    );
    const text = code.join('\n').toLowerCase();
    const words = new Set(text.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? []);
    const coverage = needles.filter((term) => text.includes(term)).length;
    const exact = [...identifiers].filter((identifier) => words.has(identifier));
    const declarations = code
      .filter((line) => /\b(?:function|class|def|func|fn|const|let|async)\b/.test(line))
      .join(' ')
      .toLowerCase();
    const declarationWords = new Set(declarations.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? []);
    const path = String(excerpt.path ?? '').toLowerCase();
    const pathCoverage = needles.filter((term) => path.includes(term)).length;
    const rank = ranks.get(excerpt.path);
    return (
      coverage +
      Math.min(pathCoverage, 4) +
      exact.length * 3 +
      exact.filter((identifier) => declarationWords.has(identifier)).length * 5 +
      (coverage && isNamedFile(String(excerpt.path ?? '')) ? 6 : 0) +
      (typeof rank === 'number' ? 2 / (rank + 1) : 0)
    );
  };
  let best = 0;
  const initialScore = score(excerpts[0]);
  let bestScore = initialScore;
  for (let i = 1; i < excerpts.length; i++) {
    const candidate = score(excerpts[i]);
    if (candidate > bestScore) {
      best = i;
      bestScore = candidate;
    }
  }
  if (best && bestScore > initialScore + 2) excerpts.unshift(excerpts.splice(best, 1)[0]);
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
