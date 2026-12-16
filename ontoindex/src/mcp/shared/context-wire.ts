import { createHash } from 'node:crypto';

type Row = Record<string, unknown>;

function row(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

/** Compact complete source lines; fragments retain their explicit byte coordinates. */
export function compactReadLines(value: unknown, compactAutomatic = false): unknown {
  const result = row(value);
  if (!result || result.action !== 'read') return value;
  if (Array.isArray(result.results)) {
    return {
      ...result,
      results: result.results.map((entry) => compactReadLines(entry, compactAutomatic)),
    };
  }
  if (compactAutomatic && result.format === 'signatures' && Array.isArray(result.symbols)) {
    const provenance = row(result.provenance);
    const symbols = result.symbols.map((value) => {
      const symbol = row(value);
      if (!symbol) return value;
      const copy = { ...symbol };
      if (copy.path === result.path) delete copy.path;
      if (copy.source === provenance?.source) delete copy.source;
      if (copy.indexedCommit === provenance?.indexedCommit) delete copy.indexedCommit;
      const compact = row(compactReadLines({ ...copy, action: 'read' }));
      if (!compact) return copy;
      delete compact.action;
      return compact;
    });
    return {
      ...result,
      symbols,
      symbolDefaults: {
        path: result.path,
        source: provenance?.source,
        ...(provenance?.indexedCommit ? { indexedCommit: provenance.indexedCommit } : {}),
      },
    };
  }
  if (!Array.isArray(result.lines)) return value;
  const blocks: string[] = [];
  const parts: unknown[] = [];
  for (const item of result.lines) {
    const line = row(item);
    if (
      line &&
      Number.isSafeInteger(line.line) &&
      typeof line.text === 'string' &&
      !line.part &&
      !line.text.includes('\n')
    ) {
      blocks.push(`${line.line}|${line.text}`);
    } else {
      parts.push(item);
    }
  }
  return { ...result, lines: parts, linesText: blocks.join('\n') };
}

/** Keep UIDs and line numbers. Drop duplicate labels only when a matching
 * symbol or relationship on the delivered page provides the same value. */
function compactPaths(result: Row, paths: unknown): unknown {
  if (!Array.isArray(paths)) return paths;
  const nodes = new Map<string, Row>();
  for (const list of [result.relationships, result.symbols]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const node = row(item);
      if (typeof node?.uid === 'string' && node.uid) nodes.set(node.uid, node);
    }
  }
  function endpoint(value: unknown): unknown {
    const node = row(value);
    if (!node || typeof node.uid !== 'string') return value;
    const ref = nodes.get(node.uid);
    if (!ref) return value;
    const copy = { ...node };
    for (const key of ['path', 'name']) {
      if (typeof ref[key] === 'string' && ref[key] === node[key]) delete copy[key];
    }
    return copy;
  }
  return paths.map((path) =>
    Array.isArray(path)
      ? path.map((value) => {
          const edge = row(value);
          return edge ? { ...edge, from: endpoint(edge.from), to: endpoint(edge.to) } : value;
        })
      : path,
  );
}

/** Keep check identities while avoiding source text already present on this page. */
export function compactContextChecks(value: unknown): unknown {
  const result = row(value);
  const navigation = row(result?.navigation);
  if (
    result?.action !== 'context' ||
    !Array.isArray(result.excerpts) ||
    !Array.isArray(navigation?.checks)
  )
    return value;
  const checks = navigation.checks.map((value) => {
    const check = row(value);
    if (
      !check ||
      typeof check.path !== 'string' ||
      !Number.isSafeInteger(check.line) ||
      typeof check.text !== 'string'
    )
      return value;
    const duplicate = (result.excerpts as unknown[]).some((value) => {
      const excerpt = row(value);
      if (
        !excerpt ||
        excerpt.path !== check.path ||
        excerpt.part ||
        excerpt.truncated ||
        excerpt.repeatedSource ||
        typeof excerpt.content !== 'string'
      )
        return false;
      return excerpt.content.split('\n').some((line) => {
        const match = /^(\d+): (.*)$/.exec(line);
        return (
          !!match && Number(match[1]) === check.line && match[2].trim().slice(0, 180) === check.text
        );
      });
    });
    if (!duplicate || check.text.length <= 16) return value;
    const { text: _text, ...rest } = check;
    return { ...rest, textFromExcerpt: true };
  });
  const page = { ...result };
  if (Array.isArray(page.files))
    page.files = page.files.map((value) => {
      const file = row(value);
      if (!file || typeof file.reason !== 'string') return value;
      const named = /^Contains (.+)\.$/.exec(file.reason)?.[1];
      const duplicateSymbol =
        named &&
        Array.isArray(page.symbols) &&
        page.symbols.some((value) => {
          const symbol = row(value);
          return symbol?.path === file.path && (symbol.name === named || symbol.uid === named);
        });
      if (
        !(file.source === 'task-lexical-search' && file.reason === 'Query terms matched.') &&
        !duplicateSymbol
      )
        return value;
      const { reason: _reason, ...rest } = file;
      return rest;
    });
  // Keep expanded search terms when the user cannot recover them from the query.
  const query = typeof page.query === 'string' ? page.query.toLowerCase() : '';
  if (
    query &&
    Array.isArray(page.searchTerms) &&
    page.searchTerms.every((term) => typeof term === 'string' && query.includes(term.toLowerCase()))
  )
    delete page.searchTerms;
  // The caller already supplied this exact text. A forced request retains it.
  delete page.query;
  return {
    ...page,
    navigation: { ...navigation, checks, paths: compactPaths(result, navigation.paths) },
  };
}

/** Per-server receipt state: only an uninterrupted chain of delivered pages is reusable. */
export class DeliveredReadTracker {
  private readonly complete = new Map<string, number>();
  private readonly versions = new Map<
    string,
    {
      key: string;
      first: number;
      hashes: string[];
    }
  >();

  // Only fully disclosed, whole text lines from one selector can serve as
  // a baseline. No source text is retained. A delivered delta can be chained.
  prepareDelta(key: string, read: Row) {
    const identity = JSON.parse(key) as unknown[];
    if (
      identity[10] !== 'workspace' ||
      !identity[13] ||
      !['full', 'symbol'].includes(String(identity[2])) ||
      read.continuationCursor ||
      read.repeatedSource ||
      read.truncated ||
      (Array.isArray(read.warnings) && read.warnings.length) ||
      (Array.isArray(read.lines) && read.lines.length) ||
      typeof read.linesText !== 'string' ||
      !read.linesText
    )
      return;
    identity[12] = null; // Group by repo, task, path, selector and source, not revision.
    const selector = JSON.stringify(identity);
    const lines = read.linesText.split('\n');
    if (lines.length > 1024) return;
    const first = Number(lines[0].split('|', 1)[0]);
    if (
      !Number.isSafeInteger(first) ||
      first < 1 ||
      lines.some((line, i) => !line.startsWith(String(first + i) + '|'))
    )
      return;
    const hashes = lines.map((line) =>
      createHash('sha256')
        .update(line.slice(line.indexOf('|') + 1))
        .digest('base64'),
    );
    const before = this.versions.get(selector);
    const delivered = () => {
      const prior = this.versions.get(selector);
      // A revert is a change relative to the most recently delivered version.
      if (prior && prior.key !== key) this.complete.delete(prior.key);
      this.versions.delete(selector);
      this.versions.set(selector, { key, first, hashes });
      if (this.versions.size > 64) this.versions.delete(this.versions.keys().next().value!);
    };
    if (!before || before.key === key || (this.complete.get(before.key) ?? 0) <= Date.now())
      return { delivered };
    const previous = before.hashes;
    let prefix = 0,
      suffix = 0;
    const common = Math.min(previous.length, hashes.length);
    while (prefix < common && previous[prefix] === hashes[prefix]) prefix++;
    while (
      suffix < common - prefix &&
      previous[previous.length - 1 - suffix] === hashes[hashes.length - 1 - suffix]
    )
      suffix++;
    if (!prefix && !suffix) return { delivered };
    const delta = {
      ...read,
      linesText: lines.slice(prefix, lines.length - suffix).join('\n'),
      repeatedSource: {
        baseSha256: JSON.parse(before.key)[12],
        previousStartLine: before.first,
        startLine: first,
        unchangedPrefix: prefix,
        unchangedSuffix: suffix,
        removedLines: previous.length - prefix - suffix,
        instruction:
          'Replace the previous middle with linesText. Use force_read: true for all lines.',
      },
    };
    return { delivered, delta };
  }
  private readonly external = new Map<string, number>();
  private readonly pending = new Map<string, { key: string; expires: number }>();
  private readonly ttl = 30 * 60 * 1000;
  private readonly maxEntries = 1024;

  private prune(now: number): void {
    for (const [key, expires] of this.complete) if (expires <= now) this.complete.delete(key);
    for (const [key, expires] of this.external) if (expires <= now) this.external.delete(key);
    for (const [key, value] of this.pending) if (value.expires <= now) this.pending.delete(key);
    while (this.complete.size > this.maxEntries)
      this.complete.delete(this.complete.keys().next().value!);
    while (this.external.size > this.maxEntries)
      this.external.delete(this.external.keys().next().value!);
    while (this.pending.size > this.maxEntries)
      this.pending.delete(this.pending.keys().next().value!);
  }

  key(args: Row, result: Row, repoPath: string): string | undefined {
    const provenance = row(result.provenance);
    const format = String(result.format);
    if (
      !repoPath ||
      args.action !== 'read' ||
      !['full', 'symbol', 'slice', 'focus'].includes(format) ||
      (format !== 'full' && result.status !== 'found') ||
      result.status === 'unchanged' ||
      typeof result.path !== 'string' ||
      typeof provenance?.sha256 !== 'string' ||
      result.binary === true
    )
      return;
    return JSON.stringify([
      repoPath,
      result.path,
      result.format,
      args.symbol ?? null,
      args.symbol_uid ?? null,
      args.start_line ?? null,
      args.end_line ?? null,
      args.literal ?? null,
      args.context_lines ?? null,
      provenance.source,
      provenance.readMode,
      provenance.indexedCommit ?? null,
      provenance.sha256,
      args.task_id ?? null,
    ]);
  }

  has(key: string): boolean {
    const now = Date.now();
    this.prune(now);
    if (this.complete.has(key)) {
      this.complete.delete(key);
      this.complete.set(key, now + this.ttl);
      return true;
    }
    const identity = JSON.parse(key) as unknown[];
    if (
      identity[9] === 'working-tree' &&
      (identity[10] ?? 'workspace') === 'workspace' &&
      this.external.has(JSON.stringify([identity[0], identity[13], identity[1], identity[12]]))
    )
      return true;
    if (identity[2] !== 'symbol' && identity[2] !== 'slice' && identity[2] !== 'focus')
      return false;
    identity[2] = 'full';
    identity[3] = identity[4] = identity[5] = identity[6] = identity[7] = identity[8] = null;
    const fullKey = JSON.stringify(identity);
    if (!this.complete.has(fullKey)) return false;
    this.complete.delete(fullKey);
    this.complete.set(fullKey, now + this.ttl);
    return true;
  }

  externalRead(repo: string, taskId: string, file: string, sha256: string): void {
    const now = Date.now();
    this.prune(now);
    this.external.set(JSON.stringify([repo, taskId, file, sha256]), now + this.ttl);
    this.prune(now);
  }

  delivered(
    key: string | undefined,
    incoming: unknown,
    outgoing: unknown,
    repoPath?: string,
    taskId?: unknown,
  ): void {
    const now = Date.now();
    this.prune(now);
    if (typeof incoming === 'string') {
      const previous = this.pending.get(incoming);
      if (!previous) return;
      const identity = JSON.parse(previous.key) as unknown[];
      if (repoPath !== undefined && (identity[0] !== repoPath || identity[13] !== (taskId ?? null)))
        return;
      this.pending.delete(incoming);
      key = previous.key;
    }
    if (!key) return;
    if (typeof outgoing === 'string') this.pending.set(outgoing, { key, expires: now + this.ttl });
    else this.complete.set(key, now + this.ttl);
    this.prune(now);
  }

  reset(repoPath: string, taskId: unknown, readMode: string): void {
    const matches = (key: string) => {
      const identity = JSON.parse(key) as unknown[];
      return (
        identity[0] === repoPath &&
        identity[13] === (taskId ?? null) &&
        (identity[10] ?? 'workspace') === readMode
      );
    };
    for (const key of this.complete.keys()) if (matches(key)) this.complete.delete(key);
    for (const [selector, value] of this.versions)
      if (matches(value.key)) this.versions.delete(selector);
    if (readMode === 'workspace')
      for (const key of this.external.keys()) {
        const identity = JSON.parse(key) as unknown[];
        if (identity[0] === repoPath && identity[1] === taskId) this.external.delete(key);
      }
    for (const [cursor, value] of this.pending) if (matches(value.key)) this.pending.delete(cursor);
  }
}

/** Modes are bound to delivered cursors, the exact repository and task in this server session. */
export class TaskCursorModes {
  private readonly entries = new Map<string, { mode: string; expires: number }>();
  private key(repo: string, task: string, action: unknown, cursor: string): string {
    return JSON.stringify([repo, task, action, cursor]);
  }
  get(repo: string, task: string, action: unknown, cursor: string): string | undefined {
    const key = this.key(repo, task, action, cursor);
    const entry = this.entries.get(key);
    if (!entry || entry.expires <= Date.now()) {
      this.entries.delete(key);
      return;
    }
    return entry.mode;
  }
  set(repo: string, task: string, action: unknown, cursor: unknown, mode: string): void {
    if (typeof cursor !== 'string') return;
    const now = Date.now();
    for (const [key, entry] of this.entries) if (entry.expires <= now) this.entries.delete(key);
    this.entries.set(this.key(repo, task, action, cursor), { mode, expires: now + 30 * 60_000 });
    while (this.entries.size > 4096) this.entries.delete(this.entries.keys().next().value!);
  }
  reset(repo: string, task: string, mode: string): void {
    for (const [key, entry] of this.entries) {
      const identity = JSON.parse(key) as unknown[];
      if (identity[0] === repo && identity[1] === task && entry.mode === mode)
        this.entries.delete(key);
    }
  }
}

/** Only complete, actually delivered lines may suppress a later cross-tool excerpt. */
export class DeliveredSourceLines {
  private readonly lines = new Map<string, { digest: string; tool: string; expires: number }>();
  private key(scope: string, file: string, line: number): string {
    return JSON.stringify([scope, file, line]);
  }
  private digest(text: string): string {
    return createHash('sha256').update(text).digest('hex');
  }

  extract(tool: string, value: unknown): Array<{ path: string; line: number; text: string }> {
    const result = row(value);
    if (!result || result.responsePage || result.status === 'ambiguous') return [];
    if (tool === 'inspect') {
      const symbol = row(result.symbol);
      if (
        result.status !== 'found' ||
        result.truncated === true ||
        !symbol ||
        symbol.truncated === true ||
        typeof symbol.filePath !== 'string' ||
        typeof symbol.content !== 'string' ||
        !Number.isSafeInteger(symbol.startLine)
      )
        return [];
      const lines = symbol.content.replace(/\n$/, '').split('\n');
      if (
        !Number.isSafeInteger(symbol.endLine) ||
        (symbol.endLine as number) - (symbol.startLine as number) + 1 !== lines.length
      )
        return [];
      return lines.map((text, i) => ({
        path: symbol.filePath as string,
        line: (symbol.startLine as number) + i,
        text,
      }));
    }
    if (tool === 'search') {
      const entries = [
        ...(Array.isArray(result.definitions) ? result.definitions : []),
        ...(Array.isArray(result.process_symbols) ? result.process_symbols : []),
      ];
      return entries.flatMap((entry) => {
        const symbol = row(entry);
        if (
          !symbol ||
          symbol.truncated === true ||
          typeof symbol.filePath !== 'string' ||
          typeof symbol.content !== 'string' ||
          !Number.isSafeInteger(symbol.startLine) ||
          !Number.isSafeInteger(symbol.endLine)
        )
          return [];
        const lines = symbol.content.replace(/\n$/, '').split('\n');
        if ((symbol.endLine as number) - (symbol.startLine as number) + 1 !== lines.length)
          return [];
        return lines.map((text, i) => ({
          path: symbol.filePath as string,
          line: (symbol.startLine as number) + i,
          text,
        }));
      });
    }
    if (tool !== 'gn_context') return [];
    if (result.action === 'read' && Array.isArray(result.results)) {
      return result.results.flatMap((item) => {
        const entry = row(item);
        if (!entry || entry.error || (entry.status && entry.status !== 'found')) return [];
        return this.extract(tool, { ...entry, action: 'read' });
      });
    }
    if (
      result.action === 'find' &&
      (result.source === 'working-tree' || result.source === 'committed-index') &&
      Array.isArray(result.matches)
    ) {
      return result.matches.flatMap((item) => {
        const match = row(item);
        if (!match || typeof match.path !== 'string') return [];
        const candidates = [
          match,
          ...(Array.isArray(match.context)
            ? match.context.map(row).filter((v): v is Row => !!v)
            : []),
        ];
        return candidates.flatMap((entry) =>
          entry.textComplete === true &&
          !entry.repeatedSource &&
          Number.isSafeInteger(entry.line) &&
          typeof entry.text === 'string'
            ? [{ path: match.path as string, line: entry.line as number, text: entry.text }]
            : [],
        );
      });
    }
    if (result.action === 'read' && typeof result.path === 'string') {
      const structured = Array.isArray(result.lines)
        ? result.lines.flatMap((item) => {
            const line = row(item);
            return line &&
              !line.part &&
              Number.isSafeInteger(line.line) &&
              typeof line.text === 'string'
              ? [{ path: result.path as string, line: line.line as number, text: line.text }]
              : [];
          })
        : [];
      const compact =
        typeof result.linesText === 'string' && result.linesText
          ? result.linesText.split('\n').flatMap((item) => {
              const match = /^(\d+)\|(.*)$/.exec(item);
              return match
                ? [{ path: result.path as string, line: Number(match[1]), text: match[2] }]
                : [];
            })
          : [];
      return [...structured, ...compact];
    }
    if (result.action === 'context' && Array.isArray(result.excerpts))
      return result.excerpts.flatMap((item) => {
        const excerpt = row(item);
        if (
          !excerpt ||
          excerpt.part ||
          excerpt.truncated ||
          excerpt.repeatedSource ||
          typeof excerpt.path !== 'string' ||
          typeof excerpt.content !== 'string'
        )
          return [];
        return excerpt.content.split('\n').flatMap((line) => {
          const match = /^(\d+): (.*)$/.exec(line);
          return match
            ? [{ path: excerpt.path as string, line: Number(match[1]), text: match[2] }]
            : [];
        });
      });
    return [];
  }

  suppress(
    scope: string,
    tool: string,
    value: unknown,
    onPageLines?: Map<string, string>,
  ): unknown {
    const result = row(value);
    if (!result) return value;
    const now = Date.now();
    const seen = (file: string, line: number, text: string) => {
      const key = this.key(scope, file, line);
      if (onPageLines?.get(key) === text) return true;
      const prior = this.lines.get(key);
      return !!prior && prior.expires > now && prior.digest === this.digest(text);
    };
    if (tool === 'gn_context' && result.action === 'read' && Array.isArray(result.results)) {
      let taskId: unknown;
      try {
        const parts = JSON.parse(scope);
        taskId = Array.isArray(parts) && parts.length === 3 ? parts[1] : undefined;
      } catch {
        return value;
      }
      if (typeof taskId !== 'string' || !taskId.trim()) return value;
      // Coalesce overlapping slices on the delivered page, without changing
      // target indexes, cursor positions, or receipts for discarded attempts.
      const pageLines = new Map<string, string>();
      return {
        ...result,
        results: result.results.map((item) => {
          const entry = row(item);
          // Explicit full and symbol reads request disclosure. A slice is the
          // only batch entry that can safely use the ordinary slice policy.
          if (
            !entry ||
            entry.error ||
            entry.status !== 'found' ||
            (entry.format !== 'slice' &&
              !(entry.format === undefined && row(entry.range)?.source === 'requested-line-range'))
          )
            return item;
          const source = { ...entry, action: 'read' };
          const candidate = this.suppress(scope, tool, source, pageLines);
          // Compare the actual compact wire form, not the larger intermediate
          // structured lines. Tiny repeats cost less than recovery metadata.
          const wireSize = (input: unknown) => {
            const value = row(input);
            const compact = typeof value?.linesText === 'string' ? input : compactReadLines(input);
            return Buffer.byteLength(JSON.stringify(compact), 'utf8');
          };
          const selected = wireSize(candidate) < wireSize(entry) ? candidate : item;
          for (const line of this.extract(tool, selected === item ? source : selected))
            pageLines.set(this.key(scope, line.path, line.line), line.text);
          return selected;
        }),
      };
    }
    if (tool === 'inspect') {
      const lines = this.extract(tool, value);
      const symbol = row(result.symbol);
      if (!symbol || !lines.length || !lines.every((line) => seen(line.path, line.line, line.text)))
        return value;
      return {
        ...result,
        symbol: {
          ...symbol,
          content: '',
          repeatedSource: {
            reused: true,
            instruction:
              'Repeat inspect with force_read: true and include_content: true to read this source again.',
          },
        },
      };
    }
    if (tool === 'search') {
      const suppressSymbols = (items: unknown[]) =>
        items.map((item) => {
          const symbol = row(item);
          if (!symbol) return item;
          const lines = this.extract('search', { definitions: [symbol] });
          if (!lines.length || !lines.every((line) => seen(line.path, line.line, line.text)))
            return item;
          return {
            ...symbol,
            content: '',
            repeatedSource: {
              reused: true,
              instruction:
                'Use force_read: true and include_content: true to read this source again.',
            },
          };
        });
      return {
        ...result,
        ...(Array.isArray(result.definitions)
          ? { definitions: suppressSymbols(result.definitions) }
          : {}),
        ...(Array.isArray(result.process_symbols)
          ? { process_symbols: suppressSymbols(result.process_symbols) }
          : {}),
      };
    }
    if (
      tool === 'gn_context' &&
      result.action === 'find' &&
      (result.source === 'working-tree' || result.source === 'committed-index') &&
      Array.isArray(result.matches)
    ) {
      // Repeated recovery instructions dominate dense find results. A single
      // response-level instruction applies to every marked line and pointer.
      let reused = false;
      const onPage = new Set<string>();
      const matches = result.matches.map((item) => {
        const match = row(item);
        if (!match || typeof match.path !== 'string') return item;
        const suppressLine = (entry: Row, isMatch = false): Row => {
          if (
            entry.textComplete !== true ||
            !Number.isSafeInteger(entry.line) ||
            typeof entry.text !== 'string'
          )
            return entry;
          const identity = JSON.stringify([match.path, entry.line, entry.text]);
          const previouslySeen = seen(match.path as string, entry.line as number, entry.text);
          const duplicate = previouslySeen || onPage.has(identity);
          onPage.add(identity);
          if (!duplicate || (!previouslySeen && isMatch)) return entry;
          const { text: _text, textComplete: _complete, ...rest } = entry;
          const candidate = { ...rest, text: '', repeatedSource: { reused: true } };
          // Do not exchange a short source line for a larger marker.
          if (JSON.stringify(candidate).length >= JSON.stringify(entry).length) return entry;
          reused = true;
          return candidate;
        };
        return {
          ...suppressLine(match, true),
          ...(Array.isArray(match.context)
            ? {
                context: match.context.map((entry) => {
                  const value = row(entry);
                  return value ? suppressLine(value) : entry;
                }),
              }
            : {}),
        };
      });
      const compact = {
        ...result,
        matches,
        ...(reused
          ? {
              repeatedSource: {
                instruction:
                  'Use the read pointer with force_read: true to read marked source again.',
              },
            }
          : {}),
      };
      return reused &&
        Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(result))
        ? compact
        : value;
    }
    if (
      tool === 'gn_context' &&
      result.action === 'read' &&
      typeof result.path === 'string' &&
      Array.isArray(result.lines)
    ) {
      const ranges: Array<{ startLine: number; endLine: number }> = [];
      const remaining = result.lines.filter((item) => {
        const line = row(item);
        if (
          !line ||
          line.part ||
          !Number.isSafeInteger(line.line) ||
          typeof line.text !== 'string' ||
          !seen(result.path as string, line.line as number, line.text)
        )
          return true;
        const number = line.line as number;
        const last = ranges[ranges.length - 1];
        if (last && last.endLine + 1 === number) last.endLine = number;
        else ranges.push({ startLine: number, endLine: number });
        return false;
      });
      if (ranges.length) {
        const candidate = {
          ...result,
          lines: remaining,
          repeatedSource: {
            ranges,
            instruction: 'Use force_read: true to read this source again.',
          },
        };
        return process.env.ONTOINDEX_TASK_DEDUP !== '1' ||
          Buffer.byteLength(JSON.stringify(compactReadLines(candidate))) <
            Buffer.byteLength(JSON.stringify(compactReadLines(result)))
          ? candidate
          : value;
      }
    }
    if (
      tool === 'gn_context' &&
      result.action === 'read' &&
      typeof result.path === 'string' &&
      typeof result.linesText === 'string' &&
      result.linesText
    ) {
      const ranges: Array<{ startLine: number; endLine: number }> = [];
      const remaining = result.linesText.split('\n').filter((item) => {
        const match = /^(\d+)\|(.*)$/.exec(item);
        if (!match || !seen(result.path as string, Number(match[1]), match[2])) return true;
        const line = Number(match[1]);
        const last = ranges[ranges.length - 1];
        if (last && last.endLine + 1 === line) last.endLine = line;
        else ranges.push({ startLine: line, endLine: line });
        return false;
      });
      if (ranges.length) {
        const candidate = {
          ...result,
          linesText: remaining.join('\n'),
          repeatedSource: {
            ranges,
            instruction: 'Use force_read: true to read this source again.',
          },
        };
        return process.env.ONTOINDEX_TASK_DEDUP !== '1' ||
          Buffer.byteLength(JSON.stringify(candidate)) < Buffer.byteLength(JSON.stringify(result))
          ? candidate
          : value;
      }
      return value;
    }
    if (result.action !== 'context' || !Array.isArray(result.excerpts)) return value;
    const sourceExcerpts = result.excerpts;
    const navigation = row(result.navigation);
    const checks = Array.isArray(navigation?.checks)
      ? navigation.checks.filter((item) => {
          const check = row(item);
          if (
            !check ||
            typeof check.path !== 'string' ||
            !Number.isSafeInteger(check.line) ||
            typeof check.text !== 'string'
          )
            return true;
          return !sourceExcerpts.some((entry) => {
            const excerpt = row(entry);
            if (
              !excerpt ||
              excerpt.path !== check.path ||
              typeof excerpt.content !== 'string' ||
              excerpt.part ||
              excerpt.truncated
            )
              return false;
            return excerpt.content.split('\n').some((line) => {
              const match = /^(\d+): (.*)$/.exec(line);
              return (
                !!match &&
                Number(match[1]) === check.line &&
                match[2].trim().slice(0, 180) === check.text &&
                seen(check.path as string, check.line as number, match[2])
              );
            });
          });
        })
      : undefined;
    const excerpts = result.excerpts.map((item) => {
      const excerpt = row(item);
      if (
        !excerpt ||
        excerpt.part ||
        excerpt.truncated ||
        typeof excerpt.path !== 'string' ||
        typeof excerpt.content !== 'string'
      )
        return item;
      const parts = excerpt.content.split('\n');
      if (
        !parts.length ||
        !parts.every((part) => {
          const match = /^(\d+): (.*)$/.exec(part);
          if (!match) return false;
          return seen(excerpt.path as string, Number(match[1]), match[2]);
        })
      )
        return item;
      return {
        ...excerpt,
        content: '',
        repeatedSource: {
          reused: true,
          instruction:
            'Use gn_context action read, format slice, this path and line range, and force_read: true to read this source again.',
        },
      };
    });
    return {
      ...result,
      excerpts,
      ...(checks && navigation ? { navigation: { ...navigation, checks } } : {}),
    };
  }

  delivered(scope: string, tool: string, value: unknown): void {
    const now = Date.now();
    for (const [key, item] of this.lines) if (item.expires <= now) this.lines.delete(key);
    for (const line of this.extract(tool, value).slice(0, 4000)) {
      const key = this.key(scope, line.path, line.line);
      this.lines.delete(key);
      this.lines.set(key, { digest: this.digest(line.text), tool, expires: now + 30 * 60_000 });
    }
    while (this.lines.size > 4000) this.lines.delete(this.lines.keys().next().value!);
  }

  reset(scope: string): void {
    for (const key of this.lines.keys())
      if ((JSON.parse(key) as unknown[])[0] === scope) this.lines.delete(key);
  }
}
