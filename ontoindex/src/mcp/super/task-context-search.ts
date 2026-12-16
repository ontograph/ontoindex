import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import fs from 'node:fs/promises';
import { countContext } from './context-perf.js';
import { implementationWindow, type ImplementationWindow } from './context-window.js';
import { handlerWindow, possibleCall } from './context-call-site.js';

const exec = promisify(execFile);
const STOP = new Set(
  'the a an and or to of in on for with from by is are be as after before when while its it this that user existing correct including into using keep under over their your how what где как для или что это при после через чтобы если нужно файл файлы код проект задача который которая которые'.split(
    ' ',
  ),
);

/** Break prose and identifiers into searchable pieces, retaining distinctive words. */
export function taskSearchTerms(query: string): string[] {
  const split = (value: string): string[] =>
    value
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const normalize = (pieces: string[]) => [
    ...new Set(
      pieces
        .filter((word) => word.length >= 3 || /^[A-Z]{2}$/.test(word))
        .map((word) => word.toLowerCase())
        .filter((word) => !STOP.has(word)),
    ),
  ];
  const terms = normalize(split(query));
  if (terms.length <= 20) return terms;
  const identifiers = query.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? [];
  const distinctive = normalize(
    identifiers.filter((word) => /[a-z\d][A-Z]|_/.test(word)).flatMap(split),
  );
  // Keep the search bounded while sampling the whole description. Within each
  // quarter prefer longer terms; IDF from actual repository matches is applied
  // later. Identifier components get a small reservation, not the entire tail.
  const selected = new Set(distinctive.slice(0, 4));
  for (let quarter = 0; quarter < 4; quarter++) {
    const start = Math.floor((terms.length * quarter) / 4);
    const end = Math.floor((terms.length * (quarter + 1)) / 4);
    const candidates = terms.slice(start, end).sort((a, b) => b.length - a.length);
    for (const term of candidates.slice(0, 4)) selected.add(term);
  }
  for (const term of terms) {
    if (selected.size >= 20) break;
    selected.add(term);
  }
  return terms.filter((term) => selected.has(term)).slice(0, 20);
}

// Small, domain-independent programming vocabulary. Keep original words too:
// aliases are retrieval hints, not translations or proof of relevance.
const PROGRAMMING_ALIASES: Array<[RegExp, string[]]> = [
  [/^провер/iu, ['validate', 'verify', 'check']],
  [/^ошиб/iu, ['error', 'exception']],
  [/^обработ/iu, ['handle', 'handler', 'process']],
  [/^загруз/iu, ['load', 'fetch']],
  [/^сохран/iu, ['save', 'persist', 'store']],
  [/^созда/iu, ['create', 'build']],
  [/^удален/iu, ['delete', 'remove']],
  [/^поиск/iu, ['search', 'find']],
  [/^вызыва|^вызов/iu, ['call', 'invoke']],
  [/^зависим/iu, ['dependency', 'depend']],
  [/^пользоват/iu, ['user']],
  [/^запрос/iu, ['request', 'query']],
  [/^ответ/iu, ['response']],
  [/^данн/iu, ['data']],
  [/^памят/iu, ['memory']],
  [/^контекст/iu, ['context']],
  [/^функци/iu, ['function']],
  [/^настро/iu, ['config', 'setting']],
  [/^тест/iu, ['test']],
];

export function expandedTaskSearchTerms(query: string): string[] {
  const terms = taskSearchTerms(query);
  const aliases = terms.flatMap((term) =>
    PROGRAMMING_ALIASES.flatMap(([pattern, words]) => (pattern.test(term) ? words : [])),
  );
  return [...new Set([...terms, ...aliases])].slice(0, 32);
}

const stem = (word: string) => (word.length > 6 ? word.slice(0, 6) : word);

// Share only commands that are still running. In particular, workspace results must
// not survive an operation: tracked and untracked files can change at any time.
const inFlight = new Map<string, Promise<string>>();
const MAX_IN_FLIGHT = 256;
function runGit(root: string, args: string[]): Promise<string> {
  const key = JSON.stringify([root, args]);
  const current = inFlight.get(key);
  if (current) return current;
  countContext('git');
  const pending = exec('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30000,
  }).then((result) => result.stdout);
  if (inFlight.size < MAX_IN_FLIGHT) {
    inFlight.set(key, pending);
    void pending.then(
      () => {
        if (inFlight.get(key) === pending) inFlight.delete(key);
      },
      () => {
        if (inFlight.get(key) === pending) inFlight.delete(key);
      },
    );
  }
  return pending;
}

interface Match {
  path: string;
  score: number;
  pathTerms: string[];
  contentTerms: string[];
  exactIdentifiers?: string[];
  relatedSource?: string;
  anchorLine?: number;
}
export interface TaskSearchResult {
  window?: ImplementationWindow;
  alternative?: ImplementationWindow;
  handler?: ImplementationWindow;
  invocation?: ReturnType<typeof possibleCall>;
  files: Match[];
  tests: Match[];
  warnings: string[];
  terms: string[];
}

/** Search the requested Git snapshot independently of the graph index. */
export async function searchTaskFiles(
  root: string,
  query: string,
  commit?: string,
  safePath: (value: string) => boolean = () => true,
  adaptive = true,
): Promise<TaskSearchResult> {
  const terms = expandedTaskSearchTerms(query);
  const longQuery = taskSearchTerms(query).length === 20;
  const warnings: string[] = [];
  const run = (args: string[]) => runGit(root, args);
  // Within this search, identical needles have identical results even when they
  // originate from different terms or a related-test lookup.
  const lookups = new Map<string, Promise<Set<string>>>();
  const grep = (needle: string): Promise<Set<string>> => {
    const key = needle;
    const cached = lookups.get(key);
    if (cached) return cached;
    const args = [
      'grep',
      '-l',
      '-z',
      '-i',
      '-F',
      ...(commit ? [] : ['--untracked', '--exclude-standard']),
      '-e',
      needle,
      ...(commit ? [commit] : []),
      '--',
    ];
    const pending = run(args).then(
      (raw) =>
        new Set(
          raw
            .split('\0')
            .filter(Boolean)
            .map((value) =>
              commit && value.startsWith(`${commit}:`) ? value.slice(commit.length + 1) : value,
            ),
        ),
      (error) => {
        if ((error as { code?: number }).code === 1) return new Set<string>();
        throw error;
      },
    );
    lookups.set(key, pending);
    void pending.catch(() => {
      if (lookups.get(key) === pending) lookups.delete(key);
    });
    return pending;
  };
  let paths: string[];
  let largeSnapshot = false;
  let namesOnly = false;
  try {
    const gitRoot = (await run(['rev-parse', '--show-toplevel'])).trim();
    if ((await fs.realpath(gitRoot)) !== (await fs.realpath(root)))
      throw new Error('Git root differs from the requested repository root');
    const [raw, removed] = await Promise.all([
      commit
        ? run(['ls-tree', '-r', '-l', '-z', commit]).catch((error) => {
            if ((error as { code?: string }).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
              throw error;
            largeSnapshot = true;
            namesOnly = true;
            return run(['ls-tree', '-r', '--name-only', '-z', commit]);
          })
        : run(['ls-files', '-co', '--exclude-standard', '-z']),
      commit ? '' : run(['ls-files', '--deleted', '-z']),
    ]);
    const deleted = new Set(removed.split('\0'));
    const listed =
      commit && !namesOnly
        ? raw
            .split('\0')
            .map((entry) => {
              const tab = entry.indexOf('\t');
              if (tab < 0) return '';
              const metadata = entry.slice(0, tab).trim().split(/\s+/);
              if (Number(metadata[3]) > 4 * 1024 * 1024) largeSnapshot = true;
              return entry.slice(tab + 1);
            })
            .join('\0')
        : raw;
    paths = [
      ...new Set(
        listed.split('\0').filter((file) => Boolean(file) && safePath(file) && !deleted.has(file)),
      ),
    ];
    if (!commit) {
      let next = 0;
      await Promise.all(
        Array.from({ length: 32 }, async () => {
          while (next < paths.length && !largeSnapshot) {
            const file = paths[next++];
            const stat = await fs.lstat(path.join(root, file)).catch(() => undefined);
            if (stat && stat.size > 4 * 1024 * 1024) largeSnapshot = true;
          }
        }),
      );
    }
  } catch (error) {
    return {
      files: [],
      tests: [],
      terms,
      warnings: [
        `Independent file search unavailable: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  // Attribute complete matching lines to every needle. Binary output, unusual
  // encodings and large result sets are left to the original Git lookups.
  // A location is a hint, never a source receipt. The caller must re-read
  // and validate the window against its own snapshot before showing it.
  const anchors = new Map<string, number>();
  // Offsets into the existing, size-limited grep response. Only rescore
  // shortlisted files, and never expose grep output as source.
  let grepOutput = '';
  const spans = new Map<string, { start: number; end: number }>();
  const prefetch = async (needles: string[], collectAnchors = false, restrictPaths?: string[]) => {
    // Only batch needles whose attribution we can reproduce with ASCII folding.
    const unique = [...new Set(needles)].filter(
      (n) => (restrictPaths || !lookups.has(n)) && /^[a-zA-Z0-9_.-]+$/.test(n),
    );
    if (unique.length < 2) return;
    const folded = unique.map((needle) => [needle, needle.toLowerCase()] as const);
    try {
      const raw = await run([
        'grep',
        '--no-color',
        '--no-heading',
        '--no-column',
        '-n',
        '-z',
        '-i',
        '-F',
        ...(commit ? [] : ['--untracked', '--exclude-standard']),
        ...unique.flatMap((n) => ['-e', n]),
        ...(commit ? [commit] : []),
        '--',
        ...(restrictPaths ?? []),
      ]);
      const found = new Map(unique.map((n) => [n, new Set<string>()]));
      // Stream records from the bounded stdout string. A binary diagnostic or
      // an ambiguous encoding must never be treated as an empty match set.
      const best = new Map<string, { line: number; score: number }>();
      const clusters = new Map<string, { line: number; score: number }>();
      // git grep emits each file in line order. Prefer clusters of distinct
      // terms over isolated declarations, without another filesystem scan.
      let previousFile = '';
      const recent = new Map<string, number>();
      let start = 0;
      while (start < raw.length) {
        const end = raw.indexOf('\n', start);
        if (end < 0) return;
        const match = /^([^\0]+)\0(\d+)\0([^\0]*)$/.exec(raw.slice(start, end));
        start = end + 1;
        if (!match || /[\u0130\u0131\u017f\u212a\ufffd]/u.test(match[3])) return;
        const file =
          commit && match[1].startsWith(commit + ':')
            ? match[1].slice(commit.length + 1)
            : match[1];
        const line = match[3].toLowerCase();
        const number = Number(match[2]);
        const candidate =
          collectAnchors &&
          line.length <= 2048 &&
          !/^\s*(?:\/\/|\/\*|\*|#|import\b|from\s+\S+\s+import\b)/.test(line);
        if (collectAnchors) {
          const span = spans.get(file);
          if (span) span.end = end + 1;
          else spans.set(file, { start: end - match[0].length, end: end + 1 });
        }
        if (previousFile !== file) {
          recent.clear();
          previousFile = file;
        }
        let hits = 0;
        for (const [needle, term] of folded) {
          if (!line.includes(term)) continue;
          found.get(needle)!.add(file);
          if (candidate) recent.set(term, number);
          hits++;
        }
        if (!hits) return;
        if (candidate) {
          for (const [term, position] of recent) if (number - position > 6) recent.delete(term);
          // The prefix already has its own sample. Only promote a cluster
          // beyond it, and only at an implementation or control-flow line.
          const behavior = /\b(?:return|throw|if|function|def|fn|func|await)\b|=>/.test(line);
          const cluster = number > 200 && behavior ? Math.max(0, recent.size - hits) : 0;
          const score = hits * 2 + Number(behavior);
          if (score > (best.get(file)?.score ?? 0)) best.set(file, { line: number, score });
          const boosted = score + cluster * 2;
          if (cluster && boosted > (clusters.get(file)?.score ?? 0))
            clusters.set(file, { line: number, score: boosted });
        }
      }
      if (collectAnchors) grepOutput = raw;
      for (const [file, hint] of best) {
        const cluster = clusters.get(file);
        // Keep the original center if the same +/-8 line sample already
        // covers the cluster. Recentring can lose the enclosing declaration.
        anchors.set(
          file,
          // Multiple terms on a single line are stronger evidence than
          // unrelated hits spread across several neighboring statements.
          cluster &&
            hint.score < 4 &&
            cluster.score > hint.score &&
            Math.abs(cluster.line - hint.line) > 8
            ? cluster.line
            : hint.line,
        );
      }
      if (!restrictPaths)
        for (const [needle, files] of found) lookups.set(needle, Promise.resolve(files));
    } catch (error) {
      if (!restrictPaths && (error as { code?: number }).code === 1)
        for (const needle of unique) lookups.set(needle, Promise.resolve(new Set()));
      // Other failures retain the per-needle warnings and timeout behavior.
    }
  };
  // Search distinctive word stems. Stems allow common inflections without claiming semantic equivalence.
  const matches = new Map<string, Set<string>>();
  const words: string[] = query.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? [];
  const identifiers = [
    ...new Set(words.filter((word) => /[a-z\d][A-Z]|_/.test(word) && word.length >= 4)),
  ].slice(0, 8);
  if (!largeSnapshot) await prefetch([...terms.map(stem), ...identifiers], true);
  for (let offset = 0; offset < terms.length; offset += 4) {
    await Promise.all(
      terms.slice(offset, offset + 4).map(async (term) => {
        const needle = stem(term);
        try {
          matches.set(term, await grep(needle));
        } catch (error) {
          if ((error as { code?: number }).code !== 1)
            warnings.push(
              `Content search for "${term}" failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          matches.set(term, new Set());
        }
      }),
    );
  }
  const exactMatches = new Map<string, Set<string>>();
  await Promise.all(
    identifiers.map(async (identifier) => {
      try {
        exactMatches.set(identifier, await grep(identifier));
      } catch (error) {
        warnings.push(
          `Content search for "${identifier}" failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),
  );
  const total = Math.max(paths.length, 1);
  const scored: Match[] = [];
  for (const file of paths) {
    const name = file
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      .toLowerCase();
    const pathTerms = terms.filter((term) => name.includes(stem(term)));
    const basename = path.posix.basename(name);
    const basenameTerms = pathTerms.filter((term) => basename.includes(stem(term)));
    const contentTerms = terms.filter((term) => matches.get(term)?.has(file));
    if (!pathTerms.length && !contentTerms.length) continue;
    const weight = (term: string) =>
      Math.log(1 + total / (1 + (matches.get(term)?.size ?? 0))) *
      (longQuery ? Math.min(1, term.length / 6) : 1);
    const exactIdentifiers = identifiers.filter(
      (identifier) =>
        exactMatches.get(identifier)?.has(file) ||
        file.toLowerCase().includes(identifier.toLowerCase()),
    );
    const exactScore = identifiers.reduce(
      (sum, identifier) =>
        sum +
        (exactMatches.get(identifier)?.has(file) ? 5 : 0) +
        (file.toLowerCase().includes(identifier.toLowerCase()) ? 8 : 0),
      0,
    );
    const score =
      (pathTerms.reduce((sum, term) => sum + 2.5 * weight(term), 0) +
        basenameTerms.reduce((sum, term) => sum + weight(term), 0) +
        contentTerms.reduce((sum, term) => sum + weight(term), 0) +
        exactScore) *
      (/\.(?:md|json|jsonl|html|css|map)$/i.test(file) ? 0.65 : 1);
    scored.push({
      path: file,
      score,
      pathTerms,
      contentTerms,
      ...(exactIdentifiers.length ? { exactIdentifiers } : {}),
      ...(anchors.has(file) ? { anchorLine: anchors.get(file) } : {}),
    });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const isTest = (file: string) =>
    /(^|\/)(?:test|tests|spec|specs)(\/|$)|\.(?:test|spec)\.[^/]+$/i.test(file);
  const files = scored.filter((item) => !isTest(item.path));
  if (largeSnapshot && files.length) {
    const finalists = files.slice(0, 40);
    await prefetch(
      [...terms.map(stem), ...identifiers],
      true,
      finalists.map((file) => `:(literal)${file.path}`),
    );
    for (const file of finalists) {
      const anchor = anchors.get(file.path);
      if (anchor !== undefined) file.anchorLine = anchor;
    }
  }
  const sourceNames = [
    ...new Set(
      files
        .slice(0, 5)
        .map((item) => path.posix.basename(item.path).replace(/\.[^.]+$/, ''))
        .filter((name) => name.length >= 5),
    ),
  ];
  const testMatches = new Map(
    scored.filter((item) => isTest(item.path)).map((item) => [item.path, item]),
  );
  if (!largeSnapshot) await prefetch(sourceNames);
  for (const sourceName of sourceNames) {
    let references = new Set<string>();
    try {
      references = await grep(sourceName);
    } catch (error) {
      if ((error as { code?: number }).code !== 1)
        warnings.push(
          `Test reference search for "${sourceName}" failed: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    for (const file of paths) {
      if (
        !isTest(file) ||
        (!file.toLowerCase().includes(sourceName.toLowerCase()) && !references.has(file))
      )
        continue;
      const existing = testMatches.get(file) ?? {
        path: file,
        score: 0,
        pathTerms: [],
        contentTerms: [],
      };
      if (!existing.relatedSource)
        testMatches.set(file, {
          ...existing,
          score: existing.score + 3,
          relatedSource: sourceName,
        });
    }
  }
  const tests = [...testMatches.values()].sort(
    (a, b) => b.score - a.score || a.path.localeCompare(b.path),
  );
  if (files.length > 40 || tests.length > 30)
    warnings.push(
      `Independent search omitted ${Math.max(0, files.length - 40)} file and ${Math.max(0, tests.length - 30)} test candidates after ranking.`,
    );
  function* matchingLines(file: string) {
    const span = spans.get(file);
    if (!span) return;
    const records = grepOutput.slice(span.start, span.end);
    for (const match of records.matchAll(/([^\0\n]+)\0(\d+)\0([^\n]*)\n/g)) {
      if (match[1] !== (commit ? commit + ':' + file : file)) continue;
      yield { line: Number(match[2]), text: match[3] };
    }
  }
  const finalists = files.slice(0, 40);
  const shortlist: ImplementationWindow[] = [];
  let window = grepOutput
    ? implementationWindow(finalists, terms, query, matchingLines, adaptive ? shortlist : undefined)
    : undefined;
  // Rarity helps choose a file. Inside the selected file, an exact code
  // identifier should not lose to incidental words rare in other files.
  const selected = finalists.find((file) => file.path === window?.path);
  if (selected?.exactIdentifiers?.length) {
    window = implementationWindow([selected], terms, query, matchingLines) ?? window;
  }
  const handler = window && handlerWindow(window, query, matchingLines(window.path));
  return {
    files: finalists,
    tests: tests.slice(0, 30),
    warnings,
    terms,
    ...(window ? { window } : {}),
    ...(shortlist.length && !selected?.exactIdentifiers?.length && !handler
      ? { alternative: shortlist[0] }
      : {}),
    ...(handler
      ? { handler }
      : window
        ? {
            invocation: possibleCall(
              window,
              finalists.map((f) => f.path),
              matchingLines,
            ),
          }
        : {}),
  };
}
