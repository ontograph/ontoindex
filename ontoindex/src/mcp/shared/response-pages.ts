import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MCP_RESPONSE_MAX_BYTES = 48 * 1024;
const PAGE_TTL_MS = 15 * 60 * 1000;
const MAX_STORED_RESULTS = 64;
const MAX_STORED_BYTES = 64 * 1024 * 1024;
const CURSOR_PREFIX = 'gn-result-v1';

interface StoredResponsePage {
  version: 1;
  id: string;
  tool: string;
  requestHash: string;
  resultHash: string;
  createdAt: number;
  expiresAt: number;
  identity: Record<string, string>;
  text: string;
}

interface CursorState {
  id: string;
  offset: number;
  token: string;
}

export interface ResponsePageEnvelope {
  truncated: true;
  responsePage: {
    version: 1;
    encoding: 'utf8-json-text';
    offset: number;
    returnedBytes: number;
    totalBytes: number;
    sha256: string;
    identity: Record<string, string>;
    nextCursor?: string;
  };
  chunk: string;
  budgetRaisedTo?: number;
}

export async function pageMcpResponse(input: {
  tool: string;
  args: Record<string, unknown>;
  text?: string;
  identityText?: string;
  cursor?: string;
  maxBytes?: number;
  responseBudgetBytes?: number;
  isError?: boolean;
}): Promise<{ text: string; paged: boolean }> {
  const requestedMaxBytes = input.maxBytes;
  const maxBytes =
    typeof requestedMaxBytes === 'number' &&
    Number.isFinite(requestedMaxBytes) &&
    requestedMaxBytes > 0
      ? Math.max(1, Math.floor(requestedMaxBytes))
      : MCP_RESPONSE_MAX_BYTES;
  const args = withoutCursor(input.args);
  if (input.cursor && input.responseBudgetBytes !== undefined) {
    args.response_budget_bytes = input.responseBudgetBytes;
  }
  const requestHash = digest(stableJson({ tool: input.tool, args }));

  if (input.cursor) {
    const cursor = parseCursor(input.cursor);
    const stored = await readStored(cursor.id);
    validateStored(stored, input.tool, requestHash, cursor);
    const page = buildPage(stored, cursor.offset, maxBytes);
    return {
      text: JSON.stringify(page),
      paged: true,
    };
  }

  let text = input.text ?? '';
  if (input.responseBudgetBytes !== undefined) {
    text = applyLogicalResponseBudget(
      text,
      input.tool,
      input.responseBudgetBytes,
      input.isError ?? false,
    );
  }
  if (serializedMcpToolResultBytes(text, input.isError ?? false) <= maxBytes) {
    return { text, paged: false };
  }

  const now = Date.now();
  const stored: StoredResponsePage = {
    version: 1,
    id: randomUUID(),
    tool: input.tool,
    requestHash,
    resultHash: digest(text),
    createdAt: now,
    expiresAt: now + PAGE_TTL_MS,
    identity: extractIdentity(input.identityText ?? text),
    text,
  };
  await writeStored(stored);
  const page = buildPage(stored, 0, maxBytes);
  return {
    text: JSON.stringify(page),
    paged: true,
  };
}

/** Validate the opt-in logical response budget before any backend work starts. */
export function validateResponseBudget(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error('response_budget_bytes must be a positive safe integer.');
  }
  return value;
}

const EXPLORE_DETAIL_FIELDS = ['topProcesses', 'topSymbols', 'clusters', 'taskPack'] as const;
const CONTEXT_DETAIL_FIELDS = [
  'excerpts',
  'relationships',
  'tests',
  'symbols',
  'files',
  'lines',
  'topProcesses',
] as const;
const RESULT_DETAIL_FIELDS = ['results', 'evidence'] as const;
const SEARCH_DETAIL_FIELDS = [
  'results',
  'evidence',
  'processes',
  'process_symbols',
  'definitions',
] as const;

/** Remove only whole, recognized detail collections; unknown or diagnostic-rich shapes fail closed. */
export function applyLogicalResponseBudget(
  text: string,
  tool: string,
  requestedBytes: number,
  isError = false,
): string {
  const originalBytes = serializedMcpToolResultBytes(text, isError);
  if (originalBytes <= requestedBytes) return text;
  const fullSizeHint = ` Requested ${requestedBytes} bytes; this response cannot be projected and needs at least ${originalBytes} bytes (its full size).`;
  let value: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    value = parsed as Record<string, unknown>;
  } catch {
    throw new Error(
      `response_budget_bytes cannot fit this non-JSON response without losing diagnostics. Requested ${requestedBytes} bytes; the response needs ${originalBytes} bytes.`,
    );
  }

  let candidates: readonly string[] | undefined =
    tool === 'gn_context'
      ? CONTEXT_DETAIL_FIELDS
      : tool === 'gn_explore'
        ? EXPLORE_DETAIL_FIELDS
        : tool === 'search'
          ? SEARCH_DETAIL_FIELDS
          : tool === 'inspect' || tool === 'impact' || tool === 'audit'
            ? RESULT_DETAIL_FIELDS
            : undefined;
  if (!candidates)
    throw new Error(
      'response_budget_bytes is too small for a safe response projection.' + fullSizeHint,
    );

  const isEnvelope =
    value.envelopeVersion === '1' &&
    typeof value.tool === 'string' &&
    Array.isArray(value.evidence) &&
    Array.isArray(value.capabilitiesUsed) &&
    Array.isArray(value.capabilitiesMissing) &&
    Array.isArray(value.warnings) &&
    value.freshness !== undefined &&
    value.targetContext !== undefined;
  if (isEnvelope) candidates = RESULT_DETAIL_FIELDS;
  const isRepoWrapper =
    typeof value.repoLabel === 'string' &&
    typeof value.repoPath === 'string' &&
    value.result !== undefined;
  const isKnownOrdinary = Boolean(candidates?.some((field) => isDetailCollection(value[field])));
  if (!isEnvelope && !isRepoWrapper && !isKnownOrdinary) {
    throw new Error(
      'response_budget_bytes is too small for a safe response projection.' + fullSizeHint,
    );
  }
  if (isEnvelope && value.status !== 'ok') {
    throw new Error(
      'response_budget_bytes is too small to preserve the response diagnostics.' + fullSizeHint,
    );
  }

  let smallestProjectionBytes = Infinity;
  let smallestProjection: string | undefined;
  const recordProjectionSize = (
    projectedBytes: number,
    projectionValue: Record<string, unknown>,
    fields: string[],
  ): void => {
    // Include the raised-budget diagnostics when measuring the effective budget.
    let retryBytes = projectedBytes;
    while (true) {
      const retryProjection = withBudgetMetadata(
        projectionValue,
        requestedBytes,
        originalBytes,
        fields,
        isError,
        retryBytes,
      );
      const actualBytes = serializedMcpToolResultBytes(retryProjection, isError);
      if (actualBytes <= retryBytes) {
        if (retryBytes < smallestProjectionBytes) {
          smallestProjectionBytes = retryBytes;
          smallestProjection = retryProjection;
        }
        break;
      }
      retryBytes = actualBytes;
    }
  };
  const originalValue = { ...value };
  const omittedFields: string[] = [];
  for (const field of candidates) {
    const detail = value[field];
    if (!isDetailCollection(detail) || detailHasDiagnostics(detail)) continue;
    delete value[field];
    omittedFields.push(field);
    const projected = withBudgetMetadata(
      value,
      requestedBytes,
      originalBytes,
      omittedFields,
      isError,
    );
    const projectedBytes = serializedMcpToolResultBytes(projected, isError);
    if (projectedBytes <= requestedBytes) return projected;
    recordProjectionSize(projectedBytes, value, omittedFields);
  }
  // Repository identity wrappers retain their identity while only known result detail is removed.
  if (
    isRepoWrapper &&
    value.result &&
    typeof value.result === 'object' &&
    !Array.isArray(value.result)
  ) {
    const wrapped = value.result as Record<string, unknown>;
    const wrappedCandidates = wrapped.envelopeVersion === '1' ? RESULT_DETAIL_FIELDS : candidates;
    const nextValue = { ...originalValue, result: { ...wrapped } };
    const nextOmitted: string[] = [];
    for (const field of wrappedCandidates) {
      const detail = wrapped[field];
      if (!isDetailCollection(detail) || detailHasDiagnostics(detail)) continue;
      delete (nextValue.result as Record<string, unknown>)[field];
      nextOmitted.push(`result.${field}`);
      const projected = withBudgetMetadata(
        nextValue,
        requestedBytes,
        originalBytes,
        nextOmitted,
        isError,
      );
      const projectedBytes = serializedMcpToolResultBytes(projected, isError);
      if (projectedBytes <= requestedBytes) return projected;
      recordProjectionSize(projectedBytes, nextValue, nextOmitted);
    }
  }
  if (smallestProjection !== undefined && smallestProjectionBytes <= MCP_RESPONSE_MAX_BYTES) {
    return smallestProjection;
  }
  throw new Error(
    'response_budget_bytes is too small to preserve the response diagnostics.' +
      fullSizeHint +
      (smallestProjection !== undefined
        ? ` The smallest safe projection needs ${smallestProjectionBytes} bytes, above the ${MCP_RESPONSE_MAX_BYTES}-byte ceiling.`
        : ''),
  );
}

function isDetailCollection(value: unknown): value is unknown[] | Record<string, unknown> {
  return Array.isArray(value) || Boolean(value && typeof value === 'object');
}

function withBudgetMetadata(
  value: Record<string, unknown>,
  requestedBytes: number,
  originalBytes: number,
  omittedFields: string[],
  isError: boolean,
  effectiveBytes?: number,
): string {
  const result = { ...value };
  const raisedBudget =
    effectiveBytes === undefined
      ? {}
      : {
          effectiveBytes,
          warning: `response_budget_bytes ${requestedBytes} was below the smallest safe projection ${effectiveBytes}; returned the smallest safe projection.`,
        };
  let returnedBytes = 0;
  let text = '';
  for (let i = 0; i < 8; i++) {
    result.responseBudget = {
      requestedBytes,
      originalBytes,
      returnedBytes: returnedBytes || 0,
      truncated: true,
      omittedFields: [...omittedFields],
      ...raisedBudget,
    };
    text = JSON.stringify(result, null, 2);
    const actual = serializedMcpToolResultBytes(text, isError);
    if (actual === returnedBytes) return text;
    returnedBytes = actual;
  }
  result.responseBudget = {
    requestedBytes,
    originalBytes,
    returnedBytes,
    truncated: true,
    omittedFields: [...omittedFields],
    ...raisedBudget,
  };
  return JSON.stringify(result, null, 2);
}

function detailHasDiagnostics(value: unknown): boolean {
  const pending = [value];
  let visited = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== 'object') continue;
    for (const [key, child] of Object.entries(current)) {
      if (++visited > 5000) return true;
      if (
        /^(warnings?|errors?|candidates|ambiguity|contextCompleteness|freshness|capabilitiesMissing|recoverable|limits)$/i.test(
          key,
        )
      )
        return true;
      if (key === 'status' && !['ok', 'found', 'success'].includes(String(child))) return true;
      if ((key === 'found' || key === 'success') && child !== true) return true;
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  return false;
}

function buildPage(
  stored: StoredResponsePage,
  offset: number,
  maxBytes: number,
): ResponsePageEnvelope {
  const totalBytes = Buffer.byteLength(stored.text, 'utf8');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > totalBytes) {
    throw new Error('Invalid response cursor offset.');
  }

  const source = Buffer.from(stored.text, 'utf8');
  let low = Math.min(source.length, offset + 1);
  let high = source.length;
  let best: ResponsePageEnvelope | undefined;
  while (low <= high) {
    const requestedEnd = Math.floor((low + high) / 2);
    const safeEnd = utf8Boundary(source, offset, requestedEnd);
    const candidate = createPageEnvelope(stored, source, offset, safeEnd, totalBytes);
    if (serializedMcpToolResultBytes(JSON.stringify(candidate)) <= maxBytes) {
      best = candidate;
      low = requestedEnd + 1;
    } else {
      high = requestedEnd - 1;
    }
  }
  if (!best || best.responsePage.returnedBytes === 0) {
    const firstEnd = utf8Boundary(source, offset, Math.min(source.length, offset + 1));
    if (firstEnd <= offset) {
      throw new Error('MCP response byte limit is too small for the paging envelope.');
    }
    const firstPage = createPageEnvelope(stored, source, offset, firstEnd, totalBytes);
    let raisedTo = serializedMcpToolResultBytes(JSON.stringify(firstPage));
    let raisedPage = { ...firstPage, budgetRaisedTo: raisedTo };
    while (true) {
      const actualBytes = serializedMcpToolResultBytes(JSON.stringify(raisedPage));
      if (actualBytes === raisedTo) break;
      raisedTo = actualBytes;
      raisedPage = { ...firstPage, budgetRaisedTo: raisedTo };
    }
    return raisedPage;
  }
  return best;
}

export function serializedMcpToolResultBytes(text: string, isError = false): number {
  return Buffer.byteLength(
    JSON.stringify({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }),
    'utf8',
  );
}

/** Bound error text without storing requests or depending on the paging filesystem. */
export function boundMcpErrorText(
  format: (message: string) => string,
  message: string,
  maxBytes = MCP_RESPONSE_MAX_BYTES,
  serializedBytes: (text: string) => number = (text) => serializedMcpToolResultBytes(text, true),
): string {
  const text = format(message);
  if (serializedBytes(text) <= maxBytes) return text;
  let low = 0;
  let high = Math.min(message.length, maxBytes);
  let best = 'Error: tool response exceeded the byte limit.';
  while (low <= high) {
    const length = Math.floor((low + high) / 2);
    const end = length > 0 && /[\uD800-\uDBFF]/.test(message[length - 1]) ? length - 1 : length;
    const candidate = format(message.slice(0, end) + '… [truncated]');
    if (serializedBytes(candidate) <= maxBytes) {
      best = candidate;
      low = length + 1;
    } else {
      high = length - 1;
    }
  }
  return best;
}

function utf8Boundary(source: Buffer, offset: number, requestedEnd: number): number {
  if (requestedEnd >= source.length) return source.length;
  let end = requestedEnd;
  while (end > offset && (source[end] & 0b1100_0000) === 0b1000_0000) end--;
  if (end > offset) return end;
  end = requestedEnd;
  while (end < source.length && (source[end] & 0b1100_0000) === 0b1000_0000) end++;
  return end;
}

function createPageEnvelope(
  stored: StoredResponsePage,
  source: Buffer,
  offset: number,
  end: number,
  totalBytes: number,
): ResponsePageEnvelope {
  const nextCursor = end < source.length ? encodeCursor(stored, end) : undefined;
  return {
    truncated: true,
    responsePage: {
      version: 1,
      encoding: 'utf8-json-text',
      offset,
      returnedBytes: end - offset,
      totalBytes,
      sha256: stored.resultHash,
      identity: stored.identity,
      ...(nextCursor ? { nextCursor } : {}),
    },
    chunk: source.subarray(offset, end).toString('utf8'),
  };
}

function encodeCursor(stored: StoredResponsePage, offset: number): string {
  const token = digest(`${stored.id}\0${offset}\0${stored.requestHash}\0${stored.resultHash}`);
  return `${CURSOR_PREFIX}:${stored.id}:${offset}:${token}`;
}

function parseCursor(value: string): CursorState {
  const match = /^gn-result-v1:([0-9a-f-]+):(\d+):([0-9a-f]{64})$/.exec(value);
  if (!match) throw new Error('Invalid response cursor.');
  return { id: match[1], offset: Number.parseInt(match[2], 10), token: match[3] };
}

function validateStored(
  stored: StoredResponsePage,
  tool: string,
  requestHash: string,
  cursor: CursorState,
): void {
  if (stored.expiresAt <= Date.now()) throw new Error('Response cursor expired.');
  if (stored.tool !== tool || stored.requestHash !== requestHash) {
    throw new Error('Response cursor does not match this tool request.');
  }
  const expected = digest(
    `${stored.id}\0${cursor.offset}\0${stored.requestHash}\0${stored.resultHash}`,
  );
  if (cursor.token !== expected) throw new Error('Response cursor integrity check failed.');
}

function withoutCursor(args: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...args };
  delete copy.response_cursor;
  return copy;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function extractIdentity(text: string): Record<string, string> {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const identity: Record<string, string> = {};
    const freshness = asRecord(value.freshness);
    const targetContext = asRecord(value.targetContext);
    const graphAuthority = asRecord(targetContext?.graphAuthority);

    // Keep repository identity sourced as one pair. The root is the established
    // response contract; nested context and freshness are fallbacks for newer
    // capability envelopes that omit those root fields.
    const rootRepo = repoIdentity(value);
    const targetRepo = targetContext?.scope === 'global' ? undefined : repoIdentity(targetContext);
    const freshnessRepo = repoIdentity(freshness);
    const repo = isCompleteRepoIdentity(rootRepo)
      ? rootRepo
      : isCompleteRepoIdentity(targetRepo)
        ? targetRepo
        : isCompleteRepoIdentity(freshnessRepo)
          ? freshnessRepo
          : rootRepo;
    if (repo.repoLabel) identity.repoLabel = repo.repoLabel;
    if (repo.repoPath) identity.repoPath = repo.repoPath;

    copyString(freshness, identity, 'graphGenerationId');
    copyString(freshness, identity, 'graphManifestDigest');
    copyString(targetContext, identity, 'graphIndexId');
    copyString(graphAuthority, identity, 'generationId');
    copyString(graphAuthority, identity, 'manifestDigest');
    return identity;
  } catch {
    return {};
  }
}

function repoIdentity(source: Record<string, unknown> | undefined): {
  repoLabel?: string;
  repoPath?: string;
} {
  const identity: Record<string, string> = {};
  copyString(source, identity, 'repoLabel');
  if (!identity.repoLabel) copyString(source, identity, 'repoKey');
  copyString(source, identity, 'repoPath');
  return { repoLabel: identity.repoLabel ?? identity.repoKey, repoPath: identity.repoPath };
}

function isCompleteRepoIdentity(
  identity: { repoLabel?: string; repoPath?: string } | undefined,
): identity is { repoLabel: string; repoPath: string } {
  return Boolean(identity?.repoLabel && identity.repoPath);
}

function copyString(
  source: Record<string, unknown> | undefined,
  target: Record<string, string>,
  key: string,
): void {
  const value = source?.[key];
  if (typeof value === 'string' && value) target[key] = value;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function storeDir(): string {
  return (
    process.env.ONTOINDEX_MCP_RESULT_DIR ?? path.join(os.homedir(), '.ontoindex', 'mcp-results')
  );
}

async function writeStored(stored: StoredResponsePage): Promise<void> {
  const dir = storeDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const serialized = JSON.stringify(stored);
  const incomingBytes = Buffer.byteLength(serialized, 'utf8');
  if (incomingBytes > MAX_STORED_BYTES)
    throw new Error('MCP response exceeds the persisted result limit.');
  await cleanupExpired(dir, incomingBytes, 1);
  const finalPath = path.join(dir, `${stored.id}.json`);
  const tempPath = `${finalPath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tempPath, finalPath);
  await cleanupExpired(dir, 0, 0, finalPath);
}

async function readStored(id: string): Promise<StoredResponsePage> {
  const filePath = path.join(storeDir(), `${id}.json`);
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8')) as StoredResponsePage;
  } catch {
    throw new Error('Response cursor is unknown or expired.');
  }
}

async function cleanupExpired(
  dir: string,
  incomingBytes = 0,
  incomingCount = 0,
  protectedPath?: string,
): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const now = Date.now();
  const files = (
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map(async (entry) => {
          const filePath = path.join(dir, entry.name);
          const stat = await fs.stat(filePath).catch(() => null);
          return stat ? { filePath, mtimeMs: stat.mtimeMs, size: stat.size } : null;
        }),
    )
  ).filter((file): file is { filePath: string; mtimeMs: number; size: number } => Boolean(file));

  const retained = files.filter((file) => now - file.mtimeMs <= PAGE_TTL_MS);
  await Promise.all(
    files
      .filter((file) => now - file.mtimeMs > PAGE_TTL_MS)
      .map((file) => fs.rm(file.filePath, { force: true })),
  );

  retained.sort((left, right) => {
    if (left.filePath === protectedPath) return 1;
    if (right.filePath === protectedPath) return -1;
    return left.mtimeMs - right.mtimeMs;
  });
  let totalBytes = retained.reduce((sum, file) => sum + file.size, 0);
  while (
    retained.length + incomingCount > MAX_STORED_RESULTS ||
    totalBytes + incomingBytes > MAX_STORED_BYTES
  ) {
    const oldest = retained.shift();
    if (!oldest) break;
    totalBytes -= oldest.size;
    await fs.rm(oldest.filePath, { force: true });
  }
}
