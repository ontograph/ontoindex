/** Compact, advisory navigation evidence. No absence here proves absence in the project. */
type Item = Record<string, unknown>;
type Input = {
  query: string;
  files: Item[];
  symbols: Item[];
  relationships: Item[];
  tests: Item[];
  excerpts: Item[];
  warnings: string[];
};
type Intent = 'bugfix' | 'feature' | 'refactor' | 'review' | 'diagnostic' | 'unknown';
type Node = { uid: string; name?: string; path?: string; line?: number };
type Edge = { from: Node; to: Node; type: string };
type Check = {
  kind: 'condition' | 'alternative' | 'error' | 'scenario';
  path: string;
  line: number;
  text: string;
  verification?: 'unverified';
  source?: 'caller';
};

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const positiveLine = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined;
const record = (v: unknown): Item | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Item) : undefined;

export function taskIntent(query: string): Intent {
  const q = query.toLowerCase();
  const words = q.match(/[\p{L}\p{N}_]+/gu) || [];
  const has = (pattern: RegExp) => words.some((word) => pattern.test(word));
  if (
    process.env.ONTOINDEX_NAVIGATION_V2 === '1' &&
    has(/^(review\w*|audit\w*|ревью|проверить|проверь|аудит|проанализировать)$/u)
  )
    return 'review';
  if (has(/^(fix|fixing|fixed|исправить|исправь|исправление|исправляем)$/u)) return 'bugfix';
  if (
    has(
      /^(refactor\w*|restructure\w*|simplif\w*|cleanup|рефакторинг|рефакторить|переработать|упростить)$/u,
    )
  )
    return 'refactor';
  if (
    has(
      /^(diagnos\w*|investigat\w*|debug\w*|why|trace|почему|диагностика|диагностировать|разобраться|исследовать)$/u,
    )
  )
    return 'diagnostic';
  if (
    has(
      process.env.ONTOINDEX_NAVIGATION_V2 === '1'
        ? /^(add|adding|implement\w*|feature|support|introduce\w*|create|build|добавить|добавь|добавление|реализовать|создать|внедрить|поддержка|поддержку)$/u
        : /^(add|adding|implement\w*|feature|support|introduce\w*|добавить|добавь|добавление|реализовать|внедрить|поддержка|поддержку)$/u,
    )
  )
    return 'feature';
  if (
    has(/^(bug|broken|regression|incorrect|баг|баги|ошибка|ошибки|ошибку|ошибок|поломка)$/u) ||
    /(?:^|[^\p{L}\p{N}_])не\s+работает(?:$|[^\p{L}\p{N}_])/u.test(q)
  )
    return 'bugfix';
  return 'unknown';
}

function uidPath(uid: string): string | undefined {
  // Graph UIDs use Kind:path:name. Keep only the explicit path component.
  const match = /^[^:]+:([^:]+):/.exec(uid) || /^File:([^:]+)$/.exec(uid);
  return match?.[1] || undefined;
}

function nodesFor(input: Input): (uid: string) => Node {
  const byUid = new Map<string, Node>();
  for (const item of input.symbols.slice(0, 200)) {
    const uid = str(item.uid) || str(item.id);
    if (!uid) continue;
    const path = str(item.path) || str(item.filePath) || uidPath(uid);
    const line = positiveLine(item.startLine);
    byUid.set(uid, {
      uid,
      ...(str(item.name) && { name: str(item.name) }),
      ...(path && { path }),
      ...(line && { line }),
    });
  }
  return (uid) => byUid.get(uid) || { uid, ...(uidPath(uid) && { path: uidPath(uid) }) };
}

function graphPaths(input: Input): Edge[][] {
  const node = nodesFor(input);
  const edges = new Map<string, Edge>();
  const add = (value: Item) => {
    let from = str(value.callerUid),
      to = str(value.calleeUid);
    if (!from && !to && (value.direction === 'incoming' || value.direction === 'outgoing')) {
      from = str(value.direction === 'incoming' ? value.uid : value.fromUid);
      to = str(value.direction === 'incoming' ? value.fromUid : value.uid);
    }
    const type = (str(value.type) || 'CALLS').toUpperCase();
    if (!from || !to || type !== 'CALLS') return;
    edges.set(`${from}\0${to}\0${type}`, { from: node(from), to: node(to), type });
  };
  for (const rel of input.relationships.slice(0, 200)) {
    if (str(rel.type).toUpperCase() === 'CALLS') add(rel);
    if (Array.isArray(rel.chainEdges))
      for (const raw of rel.chainEdges.slice(0, 10)) {
        const edge = record(raw);
        if (edge && str(edge.type).toUpperCase() === 'CALLS') add(edge);
      }
  }
  const sorted = [...edges.values()].sort((a, b) =>
    `${a.from.uid}\0${a.to.uid}`.localeCompare(`${b.from.uid}\0${b.to.uid}`, 'en'),
  );
  const outgoing = new Map<string, Edge[]>();
  for (const edge of sorted) {
    const list = outgoing.get(edge.from.uid) || [];
    list.push(edge);
    outgoing.set(edge.from.uid, list);
  }
  const symbolRanks = new Map<string, number>();
  input.symbols.slice(0, 200).forEach((symbol, index) => {
    const uid = str(symbol.uid) || str(symbol.id);
    if (uid && !symbolRanks.has(uid)) symbolRanks.set(uid, positiveLine(symbol.rank) ?? index + 1);
  });
  const rank = (uid: string) => symbolRanks.get(uid) ?? Number.MAX_SAFE_INTEGER;
  const comparePaths = (a: Edge[], b: Edge[]) => {
    const score = (path: Edge[]) => {
      const positions = [path[0].from.uid, ...path.map((edge) => edge.to.uid)];
      const best = Math.min(...positions.map(rank));
      return [best, path.length === 2 && rank(path[0].to.uid) === best ? 0 : 1];
    };
    const sa = score(a),
      sb = score(b);
    return (
      sa[0] - sb[0] || sa[1] - sb[1] || JSON.stringify(a).localeCompare(JSON.stringify(b), 'en')
    );
  };
  const paths: Edge[][] = [];
  const used = new Set<Edge>();
  for (const first of sorted)
    for (const second of outgoing.get(first.to.uid) || []) {
      if (first.from.uid === second.to.uid) continue;
      const candidate = [first, second];
      if (paths.length === 4 && comparePaths(candidate, paths[3]) >= 0) continue;
      paths.push(candidate);
      paths.sort(comparePaths);
      if (paths.length > 4) paths.pop();
    }
  for (const path of paths) for (const edge of path) used.add(edge);
  if (paths.length === 4) return paths;
  for (const edge of sorted) {
    if (!used.has(edge)) paths.push([edge]);
  }
  return paths.sort((a, b) => b.length - a.length || comparePaths(a, b)).slice(0, 4);
}

function checksFor(input: Input, intent: Intent): Check[] {
  const found: Check[] = [];
  const callers = new Set(
    graphPaths(input)
      .flat()
      .map((edge) => edge.from.uid),
  );
  for (const excerpt of input.excerpts.slice(0, 80)) {
    const path = str(excerpt.path) || str(excerpt.filePath);
    const start = positiveLine(excerpt.startLine);
    if (!path || !start || typeof excerpt.content !== 'string') continue;
    const lines = excerpt.content.split('\n').slice(0, 100);
    const isTest = input.tests.some((test) => test.path === path);
    for (let i = 0; i < lines.length; i++) {
      const numbered = /^\s*(\d+):\s?(.*)$/.exec(lines[i]);
      const line = numbered ? Number(numbered[1]) : start + i;
      const text = (numbered ? numbered[2] : lines[i]).trim();
      if (!Number.isSafeInteger(line) || line < 1 || !text || /^(\/\/|\*|#)/.test(text)) continue;
      const kind =
        isTest &&
        /\b(?:it|test|describe)\s*\(\s*['"`]|\b(?:expect|assert(?:Equal|Equals|True|False|Throws)?)\s*\(/i.test(
          text,
        )
          ? 'scenario'
          : /\b(throw|catch|raise|panic|error|fail(?:ed|ure)?|reject)\b/i.test(text)
            ? 'error'
            : /\b(else|otherwise|fallback|default)\b/i.test(text)
              ? 'alternative'
              : /\b(if|unless|when|case|assert|guard)\b|\?\?/i.test(text)
                ? 'condition'
                : undefined;
      const caller = input.symbols.some(
        (symbol) =>
          callers.has(str(symbol.uid)) &&
          symbol.path === path &&
          Number(symbol.startLine) <= line &&
          Number(symbol.endLine) >= line,
      );
      if (kind)
        found.push({
          kind,
          path,
          line,
          text: text.slice(0, 180),
          ...(kind === 'scenario' ? { verification: 'unverified' as const } : {}),
          ...(caller ? { source: 'caller' as const } : {}),
        });
    }
  }
  const weights: Record<Intent, Check['kind'][]> = {
    bugfix: ['scenario', 'error', 'alternative', 'condition'],
    diagnostic: ['scenario', 'error', 'condition', 'alternative'],
    feature: ['scenario', 'condition', 'alternative', 'error'],
    refactor: ['scenario', 'alternative', 'condition', 'error'],
    review: ['scenario', 'condition', 'error', 'alternative'],
    unknown: ['scenario', 'condition', 'error', 'alternative'],
  };
  const seen = new Set<string>();
  return found
    .sort(
      (a, b) =>
        weights[intent].indexOf(a.kind) - weights[intent].indexOf(b.kind) ||
        a.path.localeCompare(b.path, 'en') ||
        a.line - b.line ||
        a.text.localeCompare(b.text, 'en'),
    )
    .filter((c) => {
      const key = `${c.path}\0${c.line}\0${c.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 6);
}

export function buildContextNavigation(input: Input): Record<string, unknown> {
  const intent = taskIntent(input.query);
  const paths = graphPaths(input);
  const checks = checksFor(input, intent);
  const unknowns: string[] = [];
  if (!paths.some((path) => path.length === 2))
    unknowns.push('No connected two-edge CALLS path was supplied; the wider call path is unknown.');
  if (!checks.length)
    unknowns.push('No located conditions or error handling were found in supplied excerpts.');
  else if (process.env.ONTOINDEX_NAVIGATION_V2 === '1') {
    if (!checks.some((check) => check.kind === 'error'))
      unknowns.push('Inspect error handling; no candidate was found in supplied excerpts.');
    if (!checks.some((check) => check.kind === 'alternative'))
      unknowns.push('Inspect alternative paths; none were found in supplied excerpts.');
  } else if (!checks.some((check) => check.kind === 'error'))
    unknowns.push('No error handling candidate was found in supplied excerpts.');
  else if (!checks.some((check) => check.kind === 'alternative'))
    unknowns.push('No alternative-path candidate was found in supplied excerpts.');
  if (!input.tests.length)
    unknowns.push('No related tests were supplied; test coverage is unknown.');
  else unknowns.push('Related test candidates do not establish coverage or passing status.');
  if (input.warnings.length)
    unknowns.push('Input has retrieval warnings; evidence may be incomplete.');
  const strategy: Record<Intent, string> = {
    bugfix: 'Trace the failing path and error handling; find a regression test.',
    feature: 'Inspect the extension point, alternative paths and related tests.',
    refactor: 'Trace callers and preserve existing behavior and error paths.',
    review: 'Trace affected callers, branches, error handling and related tests.',
    diagnostic: 'Trace the observed path and compare alternatives and errors.',
    unknown: 'Inspect the relevant implementation and its callers before editing.',
  };
  return {
    intent,
    ...(process.env.ONTOINDEX_NAVIGATION_V2 === '1' ? { strategy: strategy[intent] } : {}),
    paths,
    checks,
    unknowns,
  };
}
