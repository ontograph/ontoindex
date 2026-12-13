import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

type Row = Record<string, unknown>;
type Evidence = { path: string; fingerprint: string };
type ContextReceipt = { key: string; generation: string; files: Evidence[] };
type Task = {
  query?: string;
  files: Evidence[];
  symbols: Array<{ name: string; path: string }>;
  relationships: Array<{
    from: string;
    name: string;
    type: string;
    direction: string;
    path: string;
  }>;
  tests: Evidence[];
  reads: Evidence[];
  changes: Evidence[];
  completedReads: Array<Evidence & { symbol?: string }>;
  incomplete: boolean;
  guidancePaths: Set<string>;
  guidanceSymbols: Set<string>;
  checks: Array<{ path: string; exitCode?: number; signal?: string; source: 'client-reported' }>;
  decisions: string[];
  openIssues: string[];
  generation?: string;
  contextReceipts: ContextReceipt[];
  pageReceipt?: { digest: string; files: Evidence[] };
  usage: {
    bytes: number;
    calls: number;
    tools: Record<string, number>;
    queries: Set<string>;
    repeatedSearches: number;
    emptySearches: number;
    noNewInformation: number;
    lines: Set<string>;
    duplicateLines: number;
    reusedResponses: number;
    errors: number;
    budget?: number;
  };
  touched: number;
};

const TTL = 30 * 60_000;
const MAX_TASKS = 64;
const MAX_ITEMS = 8;
const MAX_NOTES = 10;
const MAX_FILE_BYTES = 1_000_000;
const DEFAULT_TASK_BUDGET = 20_000;
const record = (value: unknown): Row | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : undefined;
const list = (value: unknown): Row[] =>
  Array.isArray(value) ? value.map(record).filter((v): v is Row => !!v) : [];
function contextGeneration(row: Row): string | undefined {
  const graph = record(row.graph);
  if (!graph) return;
  const read = record(row.readContext);
  const revision = graph?.generationId ?? graph?.indexedCommit;
  if (
    read?.mode === 'workspace' &&
    (typeof read.generation === 'string' || typeof read.inputDigest === 'string')
  )
    return JSON.stringify([revision, read.generation, read.inputDigest]);
  return typeof revision === 'string' && revision ? revision : undefined;
}
function containsReuse(value: unknown, depth = 0): boolean {
  if (depth > 12 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => containsReuse(item, depth + 1));
  const item = value as Row;
  return (
    !!record(item.repeatedSource) ||
    !!item.repeatedEvidence ||
    !!record(item.repeatRead) ||
    Object.values(item).some((child) => containsReuse(child, depth + 1))
  );
}

/** Ranking is query-dependent presentation, not a change to the evidence itself. */
function receiptIdentity(field: string, item: Row): Row {
  const identity = { ...item };
  delete identity.rank;
  if (
    field === 'symbols' &&
    typeof identity.reason === 'string' &&
    /^Ranked \d+ (?:for the query by OntoIndex retrieval|using query, file, and graph evidence)\.$/.test(
      identity.reason,
    )
  )
    delete identity.reason;
  return identity;
}

const evidenceKeys = [
  'files',
  'symbols',
  'relationships',
  'tests',
  'excerpts',
  'topProcesses',
] as const;
// Hash only what was delivered, not a cursor or a retry's transport counters.
// Never acknowledge a page that already contains substituted or partial records.
function pageDigest(row: Row): string | undefined {
  const generation = contextGeneration(row);
  if (
    !generation ||
    record(row.graph)?.status !== 'available' ||
    row.repeatedEvidence ||
    typeof row.query !== 'string' ||
    !list(row.files).length ||
    !list(row.excerpts).length
  )
    return;
  const groups = evidenceKeys.map((key) => list(row[key]));
  if (
    groups
      .flat()
      .some(
        (item) =>
          item.repeatedSource ||
          item.repeatedEvidence ||
          item.warning ||
          item.warnings ||
          item.error ||
          item.limitations ||
          item.part,
      )
  )
    return;
  // Counts of omitted items describe the continuation. They are always sent
  // afresh with its new cursor, even when the visible evidence is identical.
  return createHash('sha256')
    .update(
      JSON.stringify([row.query, generation, row.graph, row.capabilities, row.warnings, groups]),
    )
    .digest('hex');
}

async function fingerprint(root: string, value: unknown): Promise<Evidence | undefined> {
  if (typeof value !== 'string' || value.length > 1024 || path.isAbsolute(value)) return;
  const resolved = path.resolve(root, value);
  if (!resolved.startsWith(`${root}${path.sep}`)) return;
  try {
    const real = await fs.realpath(resolved);
    if (!real.startsWith(`${root}${path.sep}`)) return;
    const stat = await fs.stat(real);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return;
    return {
      path: value,
      fingerprint: createHash('sha256')
        .update(await fs.readFile(real))
        .digest('hex'),
    };
  } catch {
    return;
  }
}

function words(query: string): Set<string> {
  const stop = new Set([
    'the',
    'and',
    'for',
    'with',
    'from',
    'this',
    'that',
    'how',
    'what',
    'where',
    'function',
    'code',
  ]);
  return new Set(
    (query.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? [])
      .filter((word) => !stop.has(word))
      .slice(0, 30),
  );
}

/** Owned by one MCP server instance; never keyed solely by a client-supplied ID. */
export class TaskMemory {
  private readonly tasks = new Map<string, Task>();

  private get(root: string, id: string, create: boolean): Task | undefined {
    const now = Date.now();
    for (const [key, task] of this.tasks) if (now - task.touched >= TTL) this.tasks.delete(key);
    const key = JSON.stringify([root, id]);
    let task = this.tasks.get(key);
    if (!task && create) {
      while (this.tasks.size >= MAX_TASKS) this.tasks.delete(this.tasks.keys().next().value!);
      task = {
        files: [],
        symbols: [],
        relationships: [],
        tests: [],
        reads: [],
        changes: [],
        completedReads: [],
        incomplete: false,
        guidancePaths: new Set(),
        guidanceSymbols: new Set(),
        checks: [],
        decisions: [],
        openIssues: [],
        contextReceipts: [],
        touched: now,
        usage: {
          bytes: 0,
          calls: 0,
          tools: {},
          queries: new Set(),
          repeatedSearches: 0,
          emptySearches: 0,
          noNewInformation: 0,
          lines: new Set(),
          duplicateLines: 0,
          reusedResponses: 0,
          errors: 0,
        },
      };
      this.tasks.set(key, task);
    }
    if (task) {
      task.touched = now;
      this.tasks.delete(key);
      this.tasks.set(key, task);
    }
    return task;
  }

  reset(root: string, id: string): Row {
    this.tasks.delete(JSON.stringify([root, id]));
    return { version: 1, action: 'reset', cleared: true, scope: 'mcp-session' };
  }

  private async revalidate(root: string, task: Task): Promise<void> {
    for (const key of ['files', 'tests', 'reads', 'changes'] as const) {
      const current = await Promise.all(
        task[key].map(async (item) => {
          const fresh = await fingerprint(root, item.path);
          return fresh?.fingerprint === item.fingerprint ? item : undefined;
        }),
      );
      task[key] = current.filter((item): item is Evidence => !!item);
    }
    const valid = new Set([...task.files, ...task.reads].map((item) => item.path));
    task.symbols = task.symbols.filter((item) => valid.has(item.path));
    task.relationships = task.relationships.filter(
      (item) => valid.has(item.path) && task.symbols.some((symbol) => symbol.name === item.from),
    );
    task.completedReads = (
      await Promise.all(
        task.completedReads.map(async (item) => {
          const current = await fingerprint(root, item.path);
          return current?.fingerprint === item.fingerprint ? item : undefined;
        }),
      )
    ).filter((item): item is Evidence & { symbol?: string } => !!item);
  }

  /** Suggestions are leads, derived only from delivered and still-current workspace evidence. */
  async guidance(root: string, id: string, query?: string): Promise<Row | undefined> {
    const task = this.get(root, id, false);
    if (!task) return;
    if (query !== undefined) {
      const prior = words(task.query ?? '');
      if (![...words(query)].some((word) => prior.has(word))) return;
    }
    await this.revalidate(root, task);
    const covered = (file: string, symbol?: string) =>
      task.completedReads.some(
        (read) => read.path === file && (!read.symbol || read.symbol === symbol),
      );
    const relevantSymbols = task.symbols.filter(
      (item) =>
        task.guidancePaths.has(item.path) &&
        task.guidanceSymbols.has(JSON.stringify([item.path, item.name])),
    );
    const targets = relevantSymbols
      .filter((item) => !covered(item.path, item.name))
      .map((item) => ({ path: item.path, symbol: item.name }));
    const symbolPaths = new Set(relevantSymbols.map((item) => item.path));
    const files = task.files
      .filter(
        (item) =>
          task.guidancePaths.has(item.path) && !symbolPaths.has(item.path) && !covered(item.path),
      )
      .map((item) => ({ path: item.path }));
    const remaining = [...targets, ...files].slice(0, 3);
    const advice: string[] = [];
    if (remaining.length)
      advice.push('Read targets together with gn_context action=read, format=auto and targets.');
    if (task.incomplete)
      advice.push(
        'Evidence was incomplete; inspect warnings and follow any delivered continuation.',
      );
    if (task.usage.repeatedSearches || task.usage.reusedResponses)
      advice.push('Avoid repeating delivered evidence; use force_read to retrieve it again.');
    if (this.budgetMode(root, id) === 'tight' || this.budgetMode(root, id) === 'critical')
      advice.push('Task budget is low; narrow the next read.');
    if (!advice.length) return;
    return {
      ...(remaining.length ? { targets: remaining } : {}),
      advice,
      remainingTokens: this.remaining(root, id),
    };
  }

  async resume(root: string, id: string, decisions?: string[], issues?: string[]): Promise<Row> {
    const task = this.get(root, id, true)!;
    await this.revalidate(root, task);
    return {
      version: 1,
      action: 'resume',
      scope: 'mcp-session',
      query: task.query,
      files: task.files.map((x) => x.path),
      symbols: task.symbols,
      relationships: task.relationships,
      tests: task.tests.map((x) => x.path),
      reads: task.reads.map((x) => x.path),
      changes: task.changes.map((x) => x.path),
      checks: task.checks,
      decisions: decisions?.slice(-MAX_NOTES) ?? task.decisions,
      openIssues: issues?.slice(-MAX_NOTES) ?? task.openIssues,
      statistics: this.statistics(root, id),
      guidance: await this.guidance(root, id),
      evidence:
        'Paths were delivered on the first response page; their current workspace contents match the fingerprints recorded after delivery. Symbols and test candidates are retrieval leads; relationships were observed in a delivered graph response and should be rechecked before editing.',
      limitations:
        'Session memory expires after 30 minutes idle or when the MCP session ends; changed or unavailable files are omitted. Continuation pages, committed file evidence and activity outside MCP are not recorded. Check outcomes are client-reported.',
    };
  }

  statistics(root: string, id: string): Row {
    const task = this.get(root, id, true)!;
    const u = task.usage;
    const budget = u.budget ?? DEFAULT_TASK_BUDGET;
    const estimated = Math.ceil(u.bytes / 4);
    return {
      deliveredBytes: u.bytes,
      estimatedTokens: estimated,
      taskBudgetTokens: budget,
      budgetSource: u.budget === undefined ? 'default' : 'custom',
      budgetMode: this.budgetMode(root, id),
      remainingTokens: Math.max(0, budget - estimated),
      calls: u.calls,
      tools: u.tools,
      uniqueSourceLines: u.lines.size,
      duplicateSourceLines: u.duplicateLines,
      repeatedSearches: u.repeatedSearches,
      emptySearches: u.emptySearches,
      callsWithoutNewSourceLines: u.noNewInformation,
      reusedResponses: u.reusedResponses,
      errors: u.errors,
      candidateFiles: task.files.map((item) => item.path),
      candidateTests: task.tests.map((item) => item.path),
      accounting:
        'Estimated tokens are UTF-8 response bytes divided by four; source-line counts cover confirmed complete lines only.',
    };
  }

  setBudget(root: string, id: string, budget: unknown): void {
    if (
      typeof budget === 'number' &&
      Number.isSafeInteger(budget) &&
      budget >= 1000 &&
      budget <= 10_000_000
    )
      this.get(root, id, true)!.usage.budget = budget;
  }

  budgetMode(root: string, id: string): 'normal' | 'compact' | 'tight' | 'critical' {
    const usage = this.get(root, id, true)!.usage;
    const ratio = Math.ceil(usage.bytes / 4) / (usage.budget ?? DEFAULT_TASK_BUDGET);
    return ratio < 0.4 ? 'normal' : ratio < 0.7 ? 'compact' : ratio < 0.9 ? 'tight' : 'critical';
  }

  remaining(root: string, id: string): number {
    const usage = this.get(root, id, true)!.usage;
    return Math.max(0, (usage.budget ?? DEFAULT_TASK_BUDGET) - Math.ceil(usage.bytes / 4));
  }

  account(
    root: string,
    id: string,
    tool: string,
    args: Row,
    text: string,
    lines: Array<{ path: string; line: number; text: string }>,
    result: unknown,
    isError = false,
  ): void {
    const u = this.get(root, id, true)!.usage;
    u.bytes += Buffer.byteLength(text, 'utf8');
    u.calls++;
    if (isError) u.errors++;
    if (containsReuse(result)) u.reusedResponses++;
    u.tools[tool] = (u.tools[tool] ?? 0) + 1;
    let added = 0;
    for (const line of lines) {
      const key = createHash('sha256')
        .update(JSON.stringify([line.path, line.line, line.text]))
        .digest('hex');
      if (u.lines.has(key)) u.duplicateLines++;
      else if (u.lines.size < 40_000) {
        u.lines.add(key);
        added++;
      }
    }
    if (!added) u.noNewInformation++;
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const findPatterns =
      args.action === 'find' && !args.cursor
        ? typeof args.pattern === 'string'
          ? [args.pattern]
          : Array.isArray(args.patterns)
            ? args.patterns
            : []
        : [];
    if (
      (query || findPatterns.length) &&
      (tool === 'search' ||
        (tool === 'gn_context' && ['context', 'find'].includes(String(args.action))))
    ) {
      const key = findPatterns.length
        ? JSON.stringify([
            tool,
            'find',
            findPatterns,
            args.scope ?? null,
            args.regex ?? false,
            args.extensions ?? null,
            args.filenames ?? null,
            args.within_symbol ?? null,
          ])
        : JSON.stringify([tool, args.action, query]);
      if (u.queries.has(key)) u.repeatedSearches++;
      else if (u.queries.size < 1000) u.queries.add(key);
      const r = record(result);
      const arrays = ['files', 'symbols', 'results', 'matches'].filter((field) =>
        Array.isArray(r?.[field]),
      );
      if (arrays.length && arrays.every((field) => (r![field] as unknown[]).length === 0))
        u.emptySearches++;
    }
  }

  commitNotes(root: string, id: string, decisions?: string[], issues?: string[]): void {
    const task = this.get(root, id, true)!;
    if (decisions) task.decisions = decisions.slice(-MAX_NOTES);
    if (issues) task.openIssues = issues.slice(-MAX_NOTES);
  }

  async rerank(root: string, id: string, query: string, result: unknown): Promise<void> {
    const task = this.get(root, id, false);
    const row = record(result);
    if (!task?.query || !row || !Array.isArray(row.files)) return;
    const previous = words(task.query);
    const shared = [...words(query)].filter((word) => previous.has(word));
    if (shared.length < 2 && !shared.some((word) => word.length >= 5)) return;
    const generation = contextGeneration(row);
    if (task.generation && generation && task.generation !== generation) return;
    await this.revalidate(root, task);
    const prior = new Set(task.files.map((item) => item.path));
    // Reorder only current, independently retrieved evidence; never hide a result.
    const files = row.files as Row[];
    // At most one position of promotion keeps the current retrieval dominant.
    for (let i = 1; i < files.length; i++) {
      if (prior.has(String(files[i].path)) && !prior.has(String(files[i - 1].path))) {
        [files[i - 1], files[i]] = [files[i], files[i - 1]];
      }
    }
    files.forEach((file, i) => {
      file.rank = i + 1;
    });
  }

  private async contextReceipt(
    root: string,
    task: Task,
    row: Row,
    field: string,
    item: Row,
  ): Promise<ContextReceipt | undefined> {
    const graph = record(row.graph);
    const generation = contextGeneration(row);
    if (
      graph?.status !== 'available' ||
      !generation ||
      item.truncated ||
      item.part ||
      item.repeatedEvidence ||
      typeof item.path !== 'string'
    )
      return;
    if (
      (field === 'relationships' || field === 'symbols') &&
      Array.isArray(row.warnings) &&
      row.warnings.some(
        (warning) =>
          typeof warning === 'string' &&
          /relationships.*truncated|symbol context unavailable/i.test(warning),
      )
    )
      return;
    const paths = [item.path];
    if (field === 'relationships') {
      const sources = [
        ...new Set(
          [...list(row.symbols), ...task.symbols]
            .filter((symbol) => symbol.name === item.from && typeof symbol.path === 'string')
            .map((symbol) => symbol.path as string),
        ),
      ];
      if (sources.length !== 1) return;
      paths.push(sources[0]);
    }
    const files = await Promise.all([...new Set(paths)].map((file) => fingerprint(root, file)));
    if (files.some((file) => !file)) return;
    return {
      key: createHash('sha256')
        .update(JSON.stringify([field, receiptIdentity(field, item)]))
        .digest('hex'),
      generation,
      files: files as Evidence[],
    };
  }

  async suppressContext(
    root: string,
    id: string,
    result: unknown,
    args: Row = {},
  ): Promise<unknown> {
    const task = this.get(root, id, false);
    const row = record(result);
    if (
      !task ||
      !row ||
      row.action !== 'context' ||
      args.force_read === true ||
      args.cursor ||
      args.read_mode === 'committed'
    )
      return result;
    const output = { ...row };
    const previous = task.pageReceipt;
    if (previous && pageDigest(row) === previous.digest) {
      const current = await Promise.all(previous.files.map((file) => fingerprint(root, file.path)));
      if (current.every((file, i) => file && file.fingerprint === previous.files[i].fingerprint)) {
        const counts = Object.fromEntries(evidenceKeys.map((key) => [key, list(row[key]).length]));
        for (const key of evidenceKeys) output[key] = [];
        output.files = list(row.files).map(({ path, rank }) => ({ path, rank }));
        const navigation = record(output.navigation);
        if (navigation && Array.isArray(navigation.checks))
          output.navigation = { ...navigation, checks: [] };
        output.repeatedEvidence = {
          noNewEvidence: true,
          counts,
          force_read: true,
          next: row.continuationCursor ? 'Follow continuationCursor.' : 'Read a path or symbol.',
        };
        return output;
      }
    }
    let reused = false;
    let items = 0;
    let repeated = 0;
    for (const field of ['files', 'symbols', 'relationships', 'tests']) {
      if (!Array.isArray(row[field])) continue;
      output[field] = await Promise.all(
        (row[field] as unknown[]).map(async (value) => {
          items++;
          const item = record(value);
          if (!item) return value;
          const receipt = await this.contextReceipt(root, task, row, field, item);
          if (
            !receipt ||
            !task.contextReceipts.some(
              (previous) =>
                previous.key === receipt.key &&
                previous.generation === receipt.generation &&
                JSON.stringify(previous.files) === JSON.stringify(receipt.files),
            )
          )
            return value;
          reused = true;
          repeated++;
          if (field === 'files')
            return {
              path: item.path,
              rank: item.rank,
              source: item.source,
              ...Object.fromEntries(
                ['warning', 'warnings', 'limitations']
                  .filter((key) => item[key] !== undefined)
                  .map((key) => [key, item[key]]),
              ),
              repeatedEvidence: true,
            };
          return {
            ...Object.fromEntries(
              [
                'uid',
                'fromUid',
                'name',
                'kind',
                'path',
                'startLine',
                'endLine',
                'from',
                'type',
                'direction',
                'warning',
                'warnings',
                'limitations',
              ]
                .filter((key) => item[key] !== undefined)
                .map((key) => [key, item[key]]),
            ),
            repeatedEvidence: true,
          };
        }),
      );
    }
    if (reused) {
      const otherEvidence = ['excerpts', 'topProcesses'].some(
        (field) => Array.isArray(row[field]) && (row[field] as unknown[]).length > 0,
      );
      const noNewEvidence = items > 0 && repeated === items && !otherEvidence;
      output.repeatedEvidence = {
        force_read: true,
        ...(noNewEvidence ? { noNewEvidence: true } : {}),
        next: row.continuationCursor ? 'Follow continuationCursor.' : 'Read a path or symbol.',
      };
    }
    return output;
  }

  async recordContext(root: string, id: string, result: unknown): Promise<void> {
    const row = record(result);
    if (!row || row.action !== 'context') return;
    const task = this.get(root, id, true)!;
    if (!row.repeatedEvidence) {
      const digest = pageDigest(row);
      task.pageReceipt = undefined;
      if (digest) {
        const paths = [
          ...new Set(
            evidenceKeys.flatMap((key) => list(row[key]).map((item) => item.path)).filter(Boolean),
          ),
        ];
        if (paths.length && paths.length <= 24) {
          const known = [...task.files, ...task.tests];
          const files = await Promise.all(
            paths.map(
              (file) => known.find((item) => item.path === file) ?? fingerprint(root, file),
            ),
          );
          if (files.every((file): file is Evidence => !!file)) task.pageReceipt = { digest, files };
        }
      }
    }
    for (const field of ['files', 'symbols', 'relationships', 'tests']) {
      for (const item of list(row[field])) {
        const receipt = await this.contextReceipt(root, task, row, field, item);
        if (!receipt) continue;
        task.contextReceipts = [
          ...task.contextReceipts.filter((old) => old.key !== receipt.key),
          receipt,
        ].slice(-256);
      }
    }
  }

  async delivered(root: string, id: string, args: Row, result: unknown): Promise<void> {
    const row = record(result);
    if (!row) return;
    const task = this.get(root, id, true)!;
    const generation = contextGeneration(row);
    if (typeof generation === 'string') {
      if (task.generation && task.generation !== generation) {
        task.files = [];
        task.symbols = [];
        task.relationships = [];
        task.tests = [];
        task.reads = [];
        task.changes = [];
        task.completedReads = [];
        task.guidancePaths.clear();
        task.guidanceSymbols.clear();
        task.contextReceipts = [];
      }
      task.generation = generation;
    }
    const collect = async (rows: Row[]): Promise<Evidence[]> => {
      const entries = (
        await Promise.all(rows.slice(0, MAX_ITEMS).map((item) => fingerprint(root, item.path)))
      ).filter((item): item is Evidence => !!item);
      return [...new Map(entries.map((item) => [item.path, item])).values()];
    };
    const captured =
      typeof args.path === 'string' &&
      args.path.startsWith('capture:') &&
      row.outcomeSource === 'capture-metadata';
    const exitCode = captured ? row.exitCode : args.exit_code;
    const signal = captured ? row.signal : args.signal;
    if (
      args.action === 'output' &&
      typeof args.path === 'string' &&
      (Number.isSafeInteger(exitCode) || typeof signal === 'string')
    ) {
      task.checks.push({
        path: args.path.slice(0, 256),
        ...(Number.isSafeInteger(exitCode) ? { exitCode: exitCode as number } : {}),
        ...(typeof signal === 'string' ? { signal: signal.slice(0, 64) } : {}),
        source: 'client-reported',
      });
      task.checks = task.checks.slice(-MAX_ITEMS);
      return;
    }
    // Workspace fingerprints cannot validate content read from a committed tree.
    if (args.read_mode === 'committed') {
      if (args.action === 'context' && typeof args.query === 'string')
        task.query = args.query.slice(0, 512);
      return;
    }
    if (args.action === 'context') {
      if (
        typeof args.query === 'string' &&
        task.query &&
        ![...words(args.query)].some((word) => words(task.query!).has(word))
      ) {
        task.guidancePaths.clear();
        task.guidanceSymbols.clear();
        task.incomplete = false;
      }
      if (typeof args.query === 'string') task.query = args.query.slice(0, 512);
      task.incomplete ||=
        Boolean(row.continuationCursor) || (Array.isArray(row.warnings) && row.warnings.length > 0);
      const merge = (old: Evidence[], next: Evidence[]) =>
        [...new Map([...old, ...next].map((item) => [item.path, item])).values()].slice(-MAX_ITEMS);
      const relations = list(row.relationships);
      task.files = merge(task.files, await collect([...list(row.files), ...relations]));
      for (const item of [...list(row.files), ...list(row.symbols)])
        if (typeof item.path === 'string' && task.files.some((file) => file.path === item.path))
          task.guidancePaths.add(item.path);
      while (task.guidancePaths.size > MAX_ITEMS)
        task.guidancePaths.delete(task.guidancePaths.values().next().value!);
      task.tests = merge(task.tests, await collect(list(row.tests)));
      const valid = new Set(task.files.map((item) => item.path));
      const symbols = list(row.symbols)
        .filter(
          (item) =>
            typeof item.name === 'string' && typeof item.path === 'string' && valid.has(item.path),
        )
        .map((item) => ({ name: String(item.name).slice(0, 128), path: String(item.path) }));
      for (const symbol of symbols)
        task.guidanceSymbols.add(JSON.stringify([symbol.path, symbol.name]));
      while (task.guidanceSymbols.size > MAX_ITEMS)
        task.guidanceSymbols.delete(task.guidanceSymbols.values().next().value!);
      task.symbols = [
        ...new Map(
          [...task.symbols, ...symbols].map((item) => [JSON.stringify(item), item]),
        ).values(),
      ].slice(-MAX_ITEMS);
      const observed = relations
        .filter(
          (item) =>
            ['from', 'name', 'type', 'direction', 'path'].every(
              (key) => typeof item[key] === 'string',
            ) &&
            valid.has(String(item.path)) &&
            task.symbols.some((symbol) => symbol.name === item.from),
        )
        .map((item) => ({
          from: String(item.from).slice(0, 128),
          name: String(item.name).slice(0, 128),
          type: String(item.type).slice(0, 64),
          direction: String(item.direction).slice(0, 32),
          path: String(item.path),
        }));
      task.relationships = [
        ...new Map(
          [...task.relationships, ...observed].map((item) => [JSON.stringify(item), item]),
        ).values(),
      ].slice(-MAX_ITEMS);
    } else if (args.action === 'read' && row.status !== 'unchanged') {
      task.reads = [
        ...new Map(
          [...task.reads, ...(await collect([row, ...list(row.results)]))].map((item) => [
            item.path,
            item,
          ]),
        ).values(),
      ].slice(-MAX_ITEMS);
      const entries =
        Array.isArray(row.results) && !row.continuationCursor ? list(row.results) : [row];
      for (const entry of entries) {
        const target =
          Array.isArray(args.targets) && Number.isSafeInteger(entry.targetIndex)
            ? (record(args.targets[entry.targetIndex as number]) ?? {})
            : args;
        const complete =
          (!target.path || target.path === entry.path) &&
          !row.continuationCursor &&
          !entry.continuationCursor &&
          !entry.repeatedSource &&
          !entry.repeatRead &&
          !entry.truncated &&
          (target.format === 'full' ||
            entry.format === 'full' ||
            (entry.format === 'symbol' &&
              typeof target.symbol === 'string' &&
              !(Array.isArray(entry.warnings) && entry.warnings.length)) ||
            (Array.isArray(args.targets) &&
              entry.format === undefined &&
              !(Array.isArray(entry.warnings) && entry.warnings.length))) &&
          !target.start_line &&
          !target.end_line &&
          !target.literal &&
          !target.symbol_uid &&
          ((typeof entry.linesText === 'string' && entry.linesText.length > 0) ||
            (Array.isArray(entry.lines) && entry.lines.length > 0));
        const file = complete ? await fingerprint(root, entry.path) : undefined;
        if (
          file &&
          record(entry.provenance)?.sha256 === file.fingerprint &&
          record(entry.provenance)?.readMode === 'workspace'
        ) {
          const symbol = typeof target.symbol === 'string' ? target.symbol : undefined;
          const entry = { ...file, ...(symbol ? { symbol } : {}) };
          task.completedReads = [
            ...task.completedReads.filter(
              (old) => old.path !== entry.path || old.symbol !== entry.symbol,
            ),
            entry,
          ].slice(-MAX_ITEMS);
        }
      }
    } else if (args.action === 'changes') {
      task.changes = [
        ...new Map(
          [...task.changes, ...(await collect(list(row.files)))].map((item) => [item.path, item]),
        ).values(),
      ].slice(-MAX_ITEMS);
    }
  }
}
