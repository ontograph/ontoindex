import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import type { ContextParams, ContextRuntime } from './context.js';
import { sourceLine } from '../shared/response-source-lines.js';
import { countContext } from './context-perf.js';

const execFileAsync = promisify(execFile);
const exec: typeof execFileAsync = ((...args: Parameters<typeof execFileAsync>) => {
  if (args[0] === 'git') countContext('git');
  return execFileAsync(...args);
}) as typeof execFileAsync;
interface Snapshot {
  repo: string;
  matches: Record<string, unknown>[];
  expires: number;
  timer?: NodeJS.Timeout;
  skipped: string[];
  source: 'working-tree' | 'committed-index';
  indexedCommit?: string;
  generationId?: string | null;
  warnings: string[];
  bytes: number;
  positions: Map<string, string>;
}
interface Position {
  snapshot: Snapshot;
  offset: number;
  skippedOffset: number;
}
const cursors = new Map<string, Position>();
const snapshots = new Set<Snapshot>();
const MAX_RETAINED_BYTES = 64_000_000;
const MAX_SNAPSHOT_BYTES = 16_000_000;
const MAX_CURSORS = 10_000;
function remove(snapshot: Snapshot): void {
  if (snapshot.timer) clearTimeout(snapshot.timer);
  snapshots.delete(snapshot);
  for (const cursor of snapshot.positions.values()) cursors.delete(cursor);
}
function touch(snapshot: Snapshot): void {
  snapshot.expires = Date.now() + 30 * 60_000;
  if (snapshot.timer) clearTimeout(snapshot.timer);
  snapshot.timer = setTimeout(() => remove(snapshot), 30 * 60_000);
  snapshot.timer.unref();
}
function prune(): void {
  for (const snapshot of snapshots) if (snapshot.expires < Date.now()) remove(snapshot);
}
function position(snapshot: Snapshot, offset: number, skippedOffset: number): string {
  const key = `${offset}:${skippedOffset}`;
  const existing = snapshot.positions.get(key);
  if (existing) return existing;
  if (cursors.size >= MAX_CURSORS)
    throw new Error('Find cursor capacity reached; retry after cursors expire.');
  const cursor = 'ctx-find-v1-' + randomUUID();
  snapshot.positions.set(key, cursor);
  cursors.set(cursor, { snapshot, offset, skippedOffset });
  return cursor;
}
const safe = (p: string) =>
  !!p &&
  !p.includes('\\') &&
  !p.includes('\0') &&
  !path.posix.isAbsolute(p) &&
  !p
    .split('/')
    .some(
      (s) =>
        !s ||
        s === '.' ||
        s === '..' ||
        ['.git', '.ontoindex', '.ssh', '.aws', 'secret', 'secrets'].includes(s.toLowerCase()),
    ) &&
  !/(^|\/)\.env(?:\.[^/]+)?$/i.test(p) &&
  !/\.(?:pem|key|p12|pfx|jks|keystore|mobileprovision)$/i.test(p) &&
  !/(^|\/)(?:id_rsa|id_ed25519|credentials\.json|service-account(?:-key)?\.json|\.npmrc|\.pypirc|\.netrc|\.dockerconfigjson)$/i.test(
    p,
  );
export const isSafeFindScope = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 1024 && safe(value);

async function readSafe(root: string, file: string): Promise<string | null> {
  let current = root;
  for (const part of file.split('/')) {
    current = path.join(current, part);
    if ((await fs.lstat(current)).isSymbolicLink()) return null;
  }
  const resolved = await fs.realpath(current);
  if (!resolved.startsWith(root + path.sep)) return null;
  const handle = await fs.open(
    current,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 2_000_000) return null;
    const data = await handle.readFile();
    countContext('readBytes', data.length);
    const after = await handle.stat();
    if (
      stat.size !== after.size ||
      stat.mtimeMs !== after.mtimeMs ||
      stat.ctimeMs !== after.ctimeMs
    )
      throw new Error('File changed during search.');
    if (data.includes(0)) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } finally {
    await handle.close();
  }
}

function page(
  repo: string,
  cursor: string,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
): Record<string, unknown> {
  prune();
  const input = cursors.get(cursor);
  if (!input || input.snapshot.repo !== repo)
    throw new Error('Find cursor expired or belongs to another repository.');
  const state = input.snapshot;
  let { offset, skippedOffset } = input;
  touch(state);
  const matches: Record<string, unknown>[] = [];
  const skippedPaths: string[] = [];
  const envelope = {
    action: 'find',
    source: state.source,
    ...(state.indexedCommit
      ? { indexedCommit: state.indexedCommit, generationId: state.generationId }
      : {}),
    matches,
    skippedFiles: state.skipped.length,
    skippedPaths,
    continuationCursor: cursor,
    warnings: [
      ...state.warnings,
      ...(state.skipped.length
        ? [
            'Some large, binary, unsafe or unreadable files were skipped; inspect the listed paths separately.',
          ]
        : []),
    ],
    budget: {
      requestedBytes,
      requestedTokens,
      effectiveBytes: budget,
      returnedBytes: 999999,
      estimatedTokens: 999999,
      truncated: true,
    },
  };
  while (offset < state.matches.length) {
    const next = state.matches[offset];
    matches.push(next);
    if (Buffer.byteLength(JSON.stringify(envelope)) > budget) {
      matches.pop();
      break;
    }
    offset++;
  }
  if (!matches.length && offset < state.matches.length)
    throw new Error('Find result does not fit the requested budget; increase it.');
  if (offset === state.matches.length)
    while (skippedOffset < state.skipped.length) {
      skippedPaths.push(state.skipped[skippedOffset]);
      if (Buffer.byteLength(JSON.stringify(envelope)) > budget) {
        skippedPaths.pop();
        break;
      }
      skippedOffset++;
    }
  if (!matches.length && !skippedPaths.length && skippedOffset < state.skipped.length)
    throw new Error('Skipped path does not fit the requested budget; increase it.');
  const more = offset < state.matches.length || skippedOffset < state.skipped.length;
  if (more) envelope.continuationCursor = position(state, offset, skippedOffset);
  else delete (envelope as { continuationCursor?: string }).continuationCursor;
  envelope.budget.truncated = more;
  for (let i = 0; i < 3; i++) {
    envelope.budget.returnedBytes = Buffer.byteLength(JSON.stringify(envelope));
    envelope.budget.estimatedTokens = Math.ceil(envelope.budget.returnedBytes / 4);
  }
  return Object.assign(envelope, {
    [Symbol.for('ontoindex.context.pageRetry')]: {
      retry: async (nextBudget: number) =>
        page(repo, cursor, nextBudget, requestedBytes, requestedTokens),
      // The first page may need repacking until the wire size is known. After a
      // complete one-page delivery no client can ever use this private cursor.
      release:
        !more && !input.offset && !input.skippedOffset ? async () => remove(state) : undefined,
    },
  });
}

export async function findContext(
  root: string,
  params: ContextParams,
  runtime: ContextRuntime,
  budget: number,
  committed?: { commit: string; generationId: string | null },
): Promise<Record<string, unknown>> {
  const requestedBytes = params.budget_bytes ?? 16_000;
  const requestedTokens = params.token_budget ?? 4_000;
  if (params.cursor) return page(root, params.cursor, budget, requestedBytes, requestedTokens);
  if (
    params.paths !== undefined &&
    (!Array.isArray(params.paths) ||
      !params.paths.length ||
      params.paths.length > 20 ||
      params.paths.some((p) => !isSafeFindScope(p)) ||
      params.scope !== undefined ||
      params.within_symbol !== undefined)
  )
    throw new Error(
      'Use 1 to 20 safe paths without scope or symbol. Example: {action:"find",pattern:"name",paths:["src/a.ts","lib"]}.',
    );
  const gitRoot = (
    await exec('git', ['rev-parse', '--show-toplevel'], { cwd: root, timeout: 10000 })
  ).stdout.trim();
  if ((await fs.realpath(gitRoot)) !== root)
    throw new Error('Git root differs from the requested repository root.');
  if (params.scope === '/') throw new Error('scope must be a repository-relative path, not /.');
  const scope = params.scope?.replace(/\/$/, '');
  if (scope && !safe(scope)) throw new Error('Unsafe scope.');
  let symbol: Record<string, unknown> | undefined;
  if (params.within_symbol) {
    const response = (await runtime.callTool('context', {
      repo: root,
      name: params.within_symbol,
      ...(committed ? { read_mode: 'committed' } : {}),
      ...(scope ? { file_path: scope } : {}),
      include_content: false,
    })) as Record<string, unknown>;
    symbol = response?.symbol as Record<string, unknown> | undefined;
    if (
      response?.status !== 'found' ||
      !symbol ||
      typeof symbol.filePath !== 'string' ||
      !safe(symbol.filePath) ||
      !Number.isInteger(symbol.startLine) ||
      !Number.isInteger(symbol.endLine)
    )
      throw new Error(
        'Symbol scope could not be resolved unambiguously to a safe file and line range.',
      );
    symbol = {
      ...symbol,
      startLine: sourceLine(
        symbol.startLine as number,
        symbol.filePath,
        symbol.type ?? symbol.kind,
      ),
      endLine: sourceLine(symbol.endLine as number, symbol.filePath, symbol.type ?? symbol.kind),
    };
  }
  const raw = (
    await exec(
      'git',
      committed
        ? ['ls-tree', '-r', '-z', committed.commit]
        : ['ls-files', '-co', '--exclude-standard', '-z'],
      { cwd: root, timeout: 30000, maxBuffer: 8_000_000 },
    )
  ).stdout;
  const entries = committed
    ? raw
        .split('\0')
        .map((s) => s.match(/^100(?:644|755) blob [0-9a-f]+\t([\s\S]+)$/)?.[1])
        .filter((s): s is string => !!s)
    : raw.split('\0');
  // --exclude-standard already excludes ignored untracked files. Workspace ignore rules cannot hide tracked blobs.
  const scopes = params.paths ?? (scope ? [scope] : undefined);
  const files = [...new Set(entries.filter(safe))].filter(
    (f) =>
      (!scopes || scopes.some((s) => f === s || f.startsWith(s + '/'))) &&
      (!symbol || f === symbol.filePath) &&
      (!params.extensions ||
        params.extensions.some((e) => f.endsWith(e.startsWith('.') ? e : '.' + e))) &&
      (!params.filenames || params.filenames.includes(path.posix.basename(f))),
  );
  if (files.length > 10000) throw new Error('Search exceeds 10000 files; narrow scope.');
  const patterns = params.patterns ?? [params.pattern!];
  const matches: Record<string, unknown>[] = [];
  const skipped: string[] = [];
  let scannedBytes = 0;
  let retainedBytes = 0;
  const warnings: string[] = [];
  const deadline = Date.now() + 30_000;
  async function* readBatches(): AsyncGenerator<{
    file: string;
    content: string;
    regexLines?: Set<number>;
  }> {
    let batch: { file: string; content: string; regexLines?: Set<number> }[] = [];
    let batchBytes = 0;
    const flush = async (items = batch): Promise<void> => {
      if (!params.regex || !items.length) return;
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-find-'));
      let split = false;
      try {
        const writes = await Promise.allSettled(
          items.map((item, index) =>
            fs.writeFile(path.join(directory, String(index)), item.content, { mode: 0o600 }),
          ),
        );
        const failure = writes.find((item) => item.status === 'rejected');
        if (failure) throw failure.reason;
        countContext('regexBatches');
        const out = await exec(
          'git',
          [
            'grep',
            '--no-index',
            '--no-color',
            '--no-heading',
            '--no-column',
            '-n',
            '-I',
            '-E',
            ...patterns.flatMap((p) => ['-e', p]),
            '--',
            ...items.map((_, index) => String(index)),
          ],
          { cwd: directory, timeout: 3000, maxBuffer: 8_000_000 },
        );
        for (const item of items) item.regexLines = new Set();
        for (const record of out.stdout.split('\n')) {
          if (!record) continue;
          const match = /^(\d+):(\d+):/.exec(record);
          if (!match || !items[Number(match[1])]) throw new Error('Invalid Git grep output.');
          items[Number(match[1])].regexLines!.add(Number(match[2]));
        }
      } catch (error) {
        if ((error as { code?: number }).code === 1)
          for (const item of items) item.regexLines = new Set();
        else if (
          (error as { code?: string }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' &&
          items.length > 1
        )
          split = true;
        else throw new Error(`Regex search failed or timed out: ${String(error)}`);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
      if (split) {
        const middle = Math.floor(items.length / 2);
        await flush(items.slice(0, middle));
        await flush(items.slice(middle));
      }
    };
    for (const file of files) {
      if (Date.now() > deadline) throw new Error('Search exceeded 30 seconds; narrow scope.');
      let content: string | null;
      try {
        if (committed) {
          const object = `${committed.commit}:${file}`;
          const size = Number(
            (
              await exec('git', ['cat-file', '-s', object], { cwd: root, timeout: 10000 })
            ).stdout.trim(),
          );
          if (!Number.isSafeInteger(size) || size > 2_000_000) content = null;
          else {
            const data = (
              await exec('git', ['show', object], {
                cwd: root,
                timeout: 10000,
                maxBuffer: 2_100_000,
                encoding: 'buffer',
              })
            ).stdout;
            countContext('readBytes', data.length);
            content = data.includes(0)
              ? null
              : new TextDecoder('utf-8', { fatal: true }).decode(data);
          }
        } else content = await readSafe(root, file);
      } catch {
        content = null;
      }
      if (content === null) {
        skipped.push(file);
        continue;
      }
      scannedBytes += Buffer.byteLength(content);
      if (scannedBytes > 64_000_000) throw new Error('Search exceeds 64 MB; narrow scope.');
      const size = Buffer.byteLength(content);
      if (batch.length && (batch.length >= 32 || batchBytes + size > 4_000_000)) {
        await flush();
        yield* batch;
        batch = [];
        batchBytes = 0;
      }
      batch.push({ file, content });
      batchBytes += size;
      if (!params.regex) {
        yield* batch;
        batch = [];
        batchBytes = 0;
      }
    }
    await flush();
    yield* batch;
  }
  for await (const { file, content, regexLines } of readBatches()) {
    if (Date.now() > deadline) throw new Error('Search exceeded 30 seconds; narrow scope.');
    const lines = content.split('\n');
    const firstMatch = matches.length;
    for (let i = 0; i < lines.length; i++) {
      const line = i + 1;
      if (symbol && (line < (symbol.startLine as number) || line > (symbol.endLine as number)))
        continue;
      if (!(regexLines ? regexLines.has(line) : patterns.some((p) => lines[i].includes(p))))
        continue;
      const around = params.context_lines ?? 1;
      const start = Math.max(1, line - around, symbol ? (symbol.startLine as number) : 1);
      const end = Math.min(
        lines.length,
        line + around,
        symbol ? (symbol.endLine as number) : lines.length,
      );
      const context = lines
        .slice(start - 1, end)
        .map((text, n) => ({
          line: start + n,
          text: text.slice(0, 400),
          textComplete: text.length <= 400,
        }))
        .filter((item) => item.line !== line);
      const match = {
        path: file,
        line,
        text: lines[i].slice(0, 400),
        textComplete: lines[i].length <= 400,
        context,
        ...(symbol
          ? {
              symbol: {
                name: symbol.name,
                uid: symbol.uid,
                startLine: symbol.startLine,
                endLine: symbol.endLine,
              },
            }
          : {}),
        read: {
          action: 'read',
          path: file,
          start_line: start,
          end_line: end,
          ...(committed ? { read_mode: 'committed' } : {}),
        },
      };
      retainedBytes += Buffer.byteLength(JSON.stringify(match)) * 4;
      if (retainedBytes > MAX_SNAPSHOT_BYTES)
        throw new Error('Search result exceeds retained snapshot capacity; narrow scope.');
      matches.push(match);
      if (matches.length > 10000) throw new Error('Search exceeds 10000 matches; narrow scope.');
    }
    if (!symbol && matches.length > firstMatch && committed) {
      try {
        const outline = (await runtime.callTool('repomap', {
          repo: root,
          focus: [file],
          format: 'outline',
          focus_only: true,
          token_budget: 3000,
          ...(committed ? { read_mode: 'committed' } : {}),
        })) as Record<string, unknown>;
        const candidates = Array.isArray(outline?.symbols)
          ? (outline.symbols as Record<string, unknown>[])
          : [];
        const ranges = candidates
          .filter((s) => typeof s.startLine === 'number' && typeof s.endLine === 'number')
          .map((s) => ({
            name: s.name,
            uid: s.uid,
            startLine: sourceLine(s.startLine as number, file, s.type ?? s.kind),
            endLine: sourceLine(s.endLine as number, file, s.type ?? s.kind),
          }));
        for (const match of matches.slice(firstMatch)) {
          const line = match.line as number;
          const enclosing = ranges
            .filter((s) => s.startLine <= line && s.endLine >= line)
            .sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
          if (enclosing) match.symbol = enclosing;
        }
        if (
          outline?.next_focus_offset !== undefined &&
          !warnings.includes('Some symbol outlines are incomplete.')
        )
          warnings.push('Some symbol outlines are incomplete.');
      } catch {
        if (!warnings.includes('Some indexed symbol context is unavailable.'))
          warnings.push('Some indexed symbol context is unavailable.');
      }
    } else if (
      !symbol &&
      matches.length > firstMatch &&
      !warnings.includes('Symbol context omitted for workspace text search.')
    ) {
      warnings.push('Symbol context omitted for workspace text search.');
    }
  }
  prune();
  // Account for symbol enrichment, skipped paths, and allocation overhead conservatively.
  const bytes = Buffer.byteLength(JSON.stringify({ matches, skipped, warnings })) * 4 + 4096;
  if (
    bytes > MAX_SNAPSHOT_BYTES ||
    snapshots.size >= 100 ||
    [...snapshots].reduce((sum, item) => sum + item.bytes, 0) + bytes > MAX_RETAINED_BYTES
  )
    throw new Error('Find snapshot capacity reached; narrow scope or retry after cursors expire.');
  const state: Snapshot = {
    repo: root,
    matches,
    skipped,
    expires: Date.now() + 30 * 60_000,
    source: committed ? 'committed-index' : 'working-tree',
    indexedCommit: committed?.commit,
    generationId: committed?.generationId,
    warnings,
    bytes,
    positions: new Map(),
  };
  snapshots.add(state);
  try {
    return page(root, position(state, 0, 0), budget, requestedBytes, requestedTokens);
  } catch (error) {
    remove(state);
    throw error;
  }
}
