import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import fs from 'node:fs/promises';

const exec = promisify(execFile);
const STOP = new Set(
  'the a an and or to of in on for with from by is are be as after before when while its it this that user existing correct including into using keep under over their your how what где как для или что это при после через чтобы если нужно файл файлы код проект задача который которая которые'.split(
    ' ',
  ),
);

/** Break prose and identifiers into searchable pieces, retaining distinctive words. */
export function taskSearchTerms(query: string): string[] {
  const pieces: string[] =
    query
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  return [
    ...new Set(
      pieces
        .filter((word) => word.length >= 3 || /^[A-Z]{2}$/.test(word))
        .map((word) => word.toLowerCase())
        .filter((word) => !STOP.has(word)),
    ),
  ].slice(0, 20);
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
}
export interface TaskSearchResult {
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
): Promise<TaskSearchResult> {
  const terms = expandedTaskSearchTerms(query);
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
  try {
    const gitRoot = (await run(['rev-parse', '--show-toplevel'])).trim();
    if ((await fs.realpath(gitRoot)) !== (await fs.realpath(root)))
      throw new Error('Git root differs from the requested repository root');
    const raw = commit
      ? await run(['ls-tree', '-r', '--name-only', '-z', commit])
      : await run(['ls-files', '-co', '--exclude-standard', '-z']);
    const deleted = new Set(commit ? [] : (await run(['ls-files', '--deleted', '-z'])).split('\0'));
    paths = [
      ...new Set(
        raw.split('\0').filter((file) => Boolean(file) && safePath(file) && !deleted.has(file)),
      ),
    ];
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
  // Search distinctive word stems. Stems allow common inflections without claiming semantic equivalence.
  const matches = new Map<string, Set<string>>();
  const words: string[] = query.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? [];
  const identifiers = [
    ...new Set(words.filter((word) => /[a-z\d][A-Z]|_/.test(word) && word.length >= 4)),
  ].slice(0, 8);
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
    const contentTerms = terms.filter((term) => matches.get(term)?.has(file));
    if (!pathTerms.length && !contentTerms.length) continue;
    const weight = (term: string) => Math.log(1 + total / (1 + (matches.get(term)?.size ?? 0)));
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
        contentTerms.reduce((sum, term) => sum + weight(term), 0) +
        exactScore) *
      (/\.(?:md|json|jsonl|html|css|map)$/i.test(file) ? 0.65 : 1);
    scored.push({
      path: file,
      score,
      pathTerms,
      contentTerms,
      ...(exactIdentifiers.length ? { exactIdentifiers } : {}),
    });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const isTest = (file: string) =>
    /(^|\/)(?:test|tests|spec|specs)(\/|$)|\.(?:test|spec)\.[^/]+$/i.test(file);
  const files = scored.filter((item) => !isTest(item.path));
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
  return { files: files.slice(0, 40), tests: tests.slice(0, 30), warnings, terms };
}
