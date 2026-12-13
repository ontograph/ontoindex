import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveContainedMetadataPath } from '../local/path-util.js';

const cursors = new Map<string, { state: State; expires: number }>();
const SCAN_BYTES = 64 * 1024;
const LINE_BYTES = 128;
type State = {
  repo: string;
  path: string;
  offset: number;
  line: number;
  size: number;
  mtime: number;
  ctime: number;
  ino: number;
  exit: number | null;
  signal: string | null;
  outcomeSource?: string;
  captureWarning?: string;
  fragment?: boolean;
};

/** Resolve only captures created by the local CLI for this exact repository. */
export async function capturePath(
  repo: string,
  value: string,
): Promise<{
  file: string;
  outcome?: {
    exitCode: number | null;
    signal: string | null;
    logError?: string | null;
    omittedBytes?: number;
    spawnError?: string | null;
  };
}> {
  const match =
    /^capture:([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.exec(value);
  if (!match) throw new Error('Invalid capture handle.');
  const directory = path.join(
    process.platform === 'win32' ? os.tmpdir() : '/tmp',
    `ontoindex-capture-${match[1]}`,
  );
  const stat = await fs.lstat(directory);
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new Error('Capture directory is not private.');
  const metadata = await fs.open(
    path.join(directory, 'repo'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metaStat = await metadata.stat();
    if (
      !metaStat.isFile() ||
      metaStat.size > 4096 ||
      (metaStat.mode & 0o077) !== 0 ||
      (process.getuid && metaStat.uid !== process.getuid())
    )
      throw new Error('Invalid capture metadata.');
    if ((await metadata.readFile('utf8')) !== (await fs.realpath(repo)))
      throw new Error('Capture belongs to another repository.');
  } finally {
    await metadata.close();
  }
  let outcome;
  try {
    const handle = await fs.open(
      path.join(directory, 'outcome.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = await handle.stat();
      if (
        !st.isFile() ||
        st.size > 4096 ||
        (st.mode & 0o077) !== 0 ||
        (process.getuid && st.uid !== process.getuid())
      )
        throw new Error('Invalid capture outcome.');
      const parsed = JSON.parse(await handle.readFile('utf8'));
      if (
        (parsed.exitCode !== null && !Number.isSafeInteger(parsed.exitCode)) ||
        (parsed.signal !== null &&
          (typeof parsed.signal !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(parsed.signal)))
      )
        throw new Error('Invalid capture outcome.');
      outcome = parsed;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { file: path.join(directory, 'output.log'), outcome };
}

function encode(state: State): string {
  for (const [key, value] of cursors) if (value.expires <= Date.now()) cursors.delete(key);
  if (cursors.size >= 1024) cursors.delete(cursors.keys().next().value!);
  const key = `ctx-output-v1-${randomUUID()}`;
  cursors.set(key, { state, expires: Date.now() + 30 * 60 * 1000 });
  return key;
}

function decode(cursor: string, repo: string): State {
  const entry = cursors.get(cursor);
  if (!entry || entry.expires <= Date.now())
    throw new Error('Invalid or expired output continuation cursor.');
  const { state } = entry;
  if (state.repo !== repo) throw new Error('Output cursor belongs to another repository.');
  entry.expires = Date.now() + 30 * 60 * 1000;
  return state;
}

function classify(line: string): { kind: string; index: number } | undefined {
  const zeroFailures = /\b0\s+(?:tests?\s+)?(?:failed|failures?|errors?)\b/i.exec(line);
  if (zeroFailures && !/\b[1-9]\d*\s+(?:tests?\s+)?(?:failed|failures?|errors?)\b/i.test(line))
    return { kind: 'summary', index: zeroFailures.index };
  for (const [kind, pattern] of [
    ['error', /\b(error|errors|exception|fatal|fail(?:ed|ure|ures)?|not ok)\b/i],
    ['warning', /\b(warn(?:ing|ings)?|deprecated)\b/i],
    ['skipped', /\b(skip(?:ped)?|pending|todo)\b/i],
    ['summary', /\b(tests?|suites?|passed|exit(?:ed)?|signal|timed?\s*out)\b/i],
  ] as const) {
    const match = pattern.exec(line);
    if (match) return { kind, index: match.index };
  }
  return undefined;
}

/** Read an existing log only; never execute a command. Pages are bound to file identity. */
export async function compactOutput(
  repo: string,
  params: { path?: string; cursor?: string; exit_code?: number; signal?: string },
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
): Promise<Record<string, unknown>> {
  let state: State | undefined = params.cursor ? decode(params.cursor, repo) : undefined;
  const requestedPath = state?.path ?? params.path!;
  const capture = requestedPath.startsWith('capture:');
  if (
    !capture &&
    (path.isAbsolute(requestedPath) ||
      requestedPath.split(/[\\/]/).includes('..') ||
      requestedPath.length > 256)
  )
    throw new Error(
      'Output path must be a repository-relative path of at most 256 characters without traversal.',
    );
  const captured = capture ? await capturePath(repo, requestedPath) : undefined;
  const file = captured?.file ?? (await resolveContainedMetadataPath(repo, requestedPath));
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Output path must name a regular text file.');
    if (capture && ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())))
      throw new Error('Capture log is not private.');
    if (
      state &&
      (state.size !== stat.size ||
        state.mtime !== stat.mtimeMs ||
        state.ctime !== stat.ctimeMs ||
        state.ino !== stat.ino)
    )
      throw new Error('Output file changed since the previous page; start again.');
    state ??= {
      repo,
      path: requestedPath,
      offset: 0,
      line: 1,
      size: stat.size,
      mtime: stat.mtimeMs,
      ctime: stat.ctimeMs,
      ino: stat.ino,
      exit: captured?.outcome ? captured.outcome.exitCode : (params.exit_code ?? null),
      signal: captured?.outcome ? captured.outcome.signal : (params.signal ?? null),
      ...(captured?.outcome
        ? {
            outcomeSource: 'capture-metadata',
            ...(captured.outcome.logError || captured.outcome.omittedBytes
              ? {
                  captureWarning: `Capture incomplete: ${String(captured.outcome.logError ?? 'write error').slice(0, 100)}; omitted bytes: ${captured.outcome.omittedBytes ?? 'unknown'}.`,
                }
              : {}),
            ...(captured.outcome.spawnError
              ? {
                  captureWarning: `Command spawn error: ${String(captured.outcome.spawnError).slice(0, 100)}`,
                }
              : {}),
          }
        : capture
          ? {
              captureWarning:
                'Capture outcome metadata unavailable; status is client-reported or unknown.',
            }
          : {}),
    };
    const start = state.offset;
    const buffer = Buffer.alloc(Math.min(SCAN_BYTES, stat.size - start));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    if (buffer.subarray(0, bytesRead).includes(0))
      throw new Error('Output file is binary, not text.');
    const entries: Array<{ line: number; kind: string; text: string; truncated?: boolean }> = [];
    let position = 0;
    let lineNo = state.line;
    let fragmented = false;
    let entriesBytes = 2;
    while (position < bytesRead) {
      const newline = buffer.indexOf(10, position);
      const end = newline < 0 || newline >= bytesRead ? bytesRead : newline;
      const piece = buffer.subarray(position, end);
      const lineText = piece.toString('utf8');
      const match = classify(lineText);
      const next = end < bytesRead ? end + 1 : end;
      if (match) {
        const matchByte = Buffer.byteLength(lineText.slice(0, match.index));
        const previewStart = Math.max(0, matchByte - 32);
        const text = piece
          .subarray(previewStart, previewStart + LINE_BYTES)
          .toString('utf8')
          .replace(/\r$/, '');
        const entry = {
          line: lineNo,
          kind: match.kind,
          text,
          ...(piece.length > LINE_BYTES ? { truncated: true } : {}),
        };
        const entryBytes = Buffer.byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 0);
        // Reserve room for metadata and a continuation.
        if (entriesBytes + entryBytes > Math.max(160, budget - 850) && entries.length) break;
        entries.push(entry);
        entriesBytes += entryBytes;
      }
      position = next;
      if (end < bytesRead) lineNo++;
      else if (start + end < stat.size) fragmented = true;
    }
    const after = await handle.stat();
    if (
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    )
      throw new Error('Output file changed while reading; start again.');
    const nextState = { ...state, offset: start + position, line: lineNo, fragment: fragmented };
    const complete = nextState.offset >= stat.size;
    const result = {
      action: 'output',
      path: requestedPath,
      exitCode: state.exit,
      signal: state.signal,
      status: 'unknown',
      ...(state.outcomeSource ? { outcomeSource: state.outcomeSource } : {}),
      diagnostics: entries,
      scannedBytes: position,
      totalBytes: stat.size,
      complete,
      ...(complete ? {} : { continuationCursor: encode(nextState) }),
      warnings: [
        'Heuristic; other text omitted. Inspect the captured log for details.',
        ...(state.captureWarning ? [state.captureWarning] : []),
        ...(fragmented || state.fragment
          ? ['A line crosses the scan boundary; fragments are classified separately.']
          : []),
        ...(entries.some((entry) => entry.truncated) ? ['Some lines are truncated.'] : []),
      ],
      budget: {
        requestedBytes,
        requestedTokens,
        effectiveBytes: budget,
        returnedBytes: 0,
        estimatedTokens: 0,
        truncated: !complete,
        ...(requestedBytes > 40000 || requestedTokens > 10000
          ? {
              corrections: {
                ...(requestedBytes > 40000
                  ? { budget_bytes: { requested: requestedBytes, used: 40000 } }
                  : {}),
                ...(requestedTokens > 10000
                  ? { token_budget: { requested: requestedTokens, used: 10000 } }
                  : {}),
              },
            }
          : {}),
      },
    };
    for (let i = 0; i < 6; i++) {
      result.budget.returnedBytes = Buffer.byteLength(JSON.stringify(result));
      result.budget.estimatedTokens = Math.ceil(result.budget.returnedBytes / 4);
    }
    if (Buffer.byteLength(JSON.stringify(result)) > budget)
      throw new Error('Output metadata exceeds the requested budget; increase it.');
    return result;
  } finally {
    await handle.close();
  }
}
