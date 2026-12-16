import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants as fsConstants, createWriteStream, readFileSync, rmSync } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';
import { gnExplore, type ExploreReport } from './explore.js';
import { mapLimited } from './map-limited.js';
import { countContext, profileContext, timeContext } from './context-perf.js';
import { searchTaskFiles } from './task-context-search.js';
import { implementationWindow, verifiedWindow } from './context-window.js';
import { guidedWindow } from './context-guided-window.js';
import { structuralWindow } from './context-structural-window.js';
import { behaviorSignals, dependencyLine } from './context-behavior.js';
import {
  takeCaller,
  HANDLER,
  POSSIBLE_CALL,
  declaredName,
  isCompanion,
  selectCaller,
} from './context-call-site.js';
import {
  historyBias,
  dedupeContextExcerpts,
  LEXICAL_COMPANION_REASON,
  preferRuleDefinition,
  selectLexicalCompanion,
  type RankingHistory,
  ALTERNATIVE_REASON,
  prioritizeMatchingTest,
  promoteContextExcerpt,
  selectAdditionalLexicalPath,
  selectContextExcerptAnchor,
} from './context-excerpt-selection.js';
import { normalizeContextAuto } from './context-auto.js';
import { compactOpenSlice } from './context-open-slice.js';
import { findContext, isFileListing, isSafeFindScope } from './context-find.js';
import { compactOutput } from './context-output.js';
import { declarationHeader } from './declaration-header.js';
import { ContextGraphRequired, probingContextSource } from './context-admission.js';
import type { DefinitionIndex, LocalDefinition } from './workspace-symbols.js';
import {
  getBatchRead,
  saveBatchRead,
  type BatchTarget,
  type BatchReadState,
} from './batch-read-cursors.js';
import {
  contextTrimCategory,
  markContextChains,
  rankContextFiles,
  rankContextSymbols,
} from './context-ranking.js';
import { buildContextNavigation } from './context-navigation.js';
import {
  resolveContainedRepoPath,
  normalizeRepoRelativePath,
} from '../local/backend-repo-paths.js';
import { resolveContainedRealPath } from '../local/path-util.js';
import { sourceLine } from '../shared/response-source-lines.js';
import { readActiveGenerationMeta } from '../../storage/repo-manager.js';

const execFileAsync = promisify(execFile);
const WINDOW_REASON = 'Nearby query terms in source.';
const DEPENDENCY_REASON = 'Dependency setup on startup failure; verify relevance.';
const RANKED_FILE_REASON = 'Source from highest-ranked file.';
const pairedReason = (reason: unknown) =>
  isCompanion(reason) ||
  reason === ALTERNATIVE_REASON ||
  reason === DEPENDENCY_REASON ||
  reason === RANKED_FILE_REASON ||
  reason === LEXICAL_COMPANION_REASON;
const DEFAULT_BUDGET_BYTES = 16_000;
const MIN_BUDGET_BYTES = 1_024;
const MAX_BUDGET_BYTES = 40_000;
const DEFAULT_TOKEN_BUDGET = 4_000;
const DEFAULT_CONTEXT_TOKEN_BUDGET = 2_000;
const MIN_TOKEN_BUDGET = 256;
const MAX_TOKEN_BUDGET = 10_000;
const SOURCE_LINE_PART_BYTES = 128;
const SNAPSHOT_TTL_MS = 30 * 60 * 1000;
const CHANGE_SPOOL_PREFIX = 'ontoindex-context-changes-';
const PACKAGE_SPOOL_PREFIX = 'ontoindex-context-pages-';
const READ_SNAPSHOT_PREFIX = 'ontoindex-context-read-';
const PROCESS_START_HASH = getProcessStartHash(process.pid) ?? 'unknown';
const CONTINUATION_ARRAYS = [
  'excerpts',
  'relationships',
  'tests',
  'symbols',
  'files',
  'lines',
  'binaryChunks',
  'topProcesses',
] as const;

interface ContextRepo {
  id: string;
  name?: string;
  repoPath: string;
  storagePath?: string;
  lastCommit?: string;
}

export interface ContextRuntime {
  resolveRepo(repoId: string): Promise<ContextRepo>;
  callTool(method: string, params: unknown): Promise<unknown>;
  getPinnedCommittedGeneration?(repoId: string): string | undefined;
}

export interface ContextDispatchOptions {
  automaticSnapshotId?: string;
  repackContext?: boolean;
  reserveEvidence?: boolean;
  maxDiscoveryBytes?: number;
  rankingHistory?: (root: string, id: string, query: string) => RankingHistory | undefined;
}

export interface ContextParams {
  action:
    | 'auto'
    | 'symbol'
    | 'find'
    | 'context'
    | 'read'
    | 'changes'
    | 'output'
    | 'resume'
    | 'reset'
    | 'artifact'
    | 'batch'
    | 'handoff';
  request?: Record<string, unknown>;
  operations?: Record<string, unknown>[];
  pattern?: string;
  patterns?: string[];
  file_glob?: string;
  depth?: number;
  regex?: boolean;
  scope?: string;
  extensions?: string[];
  filenames?: string[];
  within_symbol?: string;
  direction?: 'upstream' | 'downstream';
  exit_code?: number;
  signal?: string;
  task_id?: string;
  task_budget_tokens?: number;
  anchored?: boolean;
  expected_sha256?: string;
  decisions?: string[];
  open_issues?: string[];
  api_version?: number;
  query?: string;
  path?: string;
  paths?: string[];
  symbol?: string;
  symbol_uid?: string;
  format?:
    | 'auto'
    | 'outline'
    | 'symbol'
    | 'full'
    | 'slice'
    | 'signatures'
    | 'focus'
    | 'diff'
    | 'related';
  start_line?: number;
  end_line?: number;
  literal?: string;
  context_lines?: number;
  force_read?: boolean;
  targets?: BatchTarget[];
  base_ref?: string;
  snapshot_id?: string;
  track_reads?: boolean;
  known_read_receipt?: string;
  cursor?: string;
  read_mode?: 'committed' | 'workspace';
  budget_bytes?: number;
  token_budget?: number;
}

/** Defaults vary with the requested scope; explicit limits remain authoritative. */
export function defaultContextTokenBudget(params: ContextParams): number {
  if (params.action === 'context') return DEFAULT_CONTEXT_TOKEN_BUDGET;
  if (params.api_version === 1) return DEFAULT_TOKEN_BUDGET;
  if (params.action === 'output') return 2_000;
  if (params.action === 'read' && !params.cursor) {
    if (
      params.literal !== undefined ||
      params.start_line !== undefined ||
      params.format === 'focus' ||
      params.format === 'slice'
    )
      return 1_500;
    if (
      !params.symbol &&
      !params.symbol_uid &&
      !params.targets &&
      params.format !== 'related' &&
      params.format !== 'symbol' &&
      params.format !== 'full'
    )
      return 3_000;
  }
  return DEFAULT_TOKEN_BUDGET;
}

/** Target for an initial discovery page. User budgets remain hard upper bounds. */
export function adaptiveContextTokenBudget(params: ContextParams): number {
  const query = params.query?.trim() ?? '';
  if (
    /(?:\b(?:dependenc(?:y|ies)|call\s*(?:graph|chain)|impact|transitive|data\s*flow|cross[- ](?:repo|service))\b|зависимост\p{L}*|цепочк\p{L}*|влияни\p{L}*)/iu.test(
      query,
    )
  )
    return 3_000;
  if (
    /(?:\b(?:architecture|architectural|design|overview|structure|components)\b|архитектур\p{L}*|структур\p{L}*|обзор)/iu.test(
      query,
    )
  )
    return 1_250;
  if (
    /(?:\b(?:errors?|exceptions?|failures?|debug|diagnos\w*)\b|ошиб\p{L}*|исключени\p{L}*|сбо\p{L}*)/iu.test(
      query,
    )
  )
    return 1_000;
  if (/(?:^|\s|[`"'])(?:[\w.-]+\/)+[\w.-]+/u.test(query)) return 500;
  if (
    /^[`"']?(?:[\p{L}_$][\p{L}\p{N}_$.]*\(\)|[\p{L}_$][\p{L}\p{N}$]*[_.$][\p{L}\p{N}_$.]*|[a-z]+[A-Z][\p{L}\p{N}_$]*)[`"']?$/u.test(
      query,
    ) ||
    /(?:\b(?:method|function|symbol)|метод\p{L}*|функци\p{L}*)\s+[`"']?[\p{L}_$][\p{L}\p{N}_$.]*/iu.test(
      query,
    )
  )
    return 400;
  return 750;
}

function guidedDiscovery(params: ContextParams): boolean {
  return (
    process.env.ONTOINDEX_GUIDED_TOOLS === '1' &&
    params.action === 'context' &&
    params.api_version !== 1 &&
    !params.force_read
  );
}

/** Cap only the first page. The spool keeps the full arrays in the same order. */
function limitDiscoveryRows(page: Record<string, unknown>): void {
  const truncation = asRecord(page.truncation);
  if (!truncation) return;
  const excerpts = Array.isArray(page.excerpts) ? page.excerpts : [];
  const pair = pairedReason(asRecord(excerpts[1])?.reason);
  const limits = {
    files: pair ? 5 : 3,
    symbols: 2,
    relationships: 2,
    tests: 1,
    excerpts: 2,
    topProcesses: excerpts.length ? 0 : 1,
  };
  // Avoid introducing a cursor when it costs more than the omitted rows.
  let saved = 0;
  for (const [field, limit] of Object.entries(limits)) {
    const rows = page[field];
    if (!Array.isArray(rows)) continue;
    for (let i = limit; i < rows.length && saved < 320; i++)
      saved += Buffer.byteLength(JSON.stringify(rows[i]));
  }
  if (saved < 320) return;
  for (const [field, limit] of Object.entries(limits)) {
    const rows = page[field];
    if (!Array.isArray(rows) || rows.length <= limit) continue;
    truncation[field] = Number(truncation[field] ?? 0) + rows.length - limit;
    page[field] = rows.slice(0, limit);
  }
}

/** Remove only mechanically generated explanations, preserving source and evidence. */
function compactContextReasons(result: Record<string, unknown>): void {
  // Search terms and generated process scores are diagnostic details. The
  // original context request with force_read restores them.
  delete result.searchTerms;
  if (Array.isArray(result.topProcesses))
    result.topProcesses = result.topProcesses.map((value: unknown) => {
      const item = asRecord(value);
      if (
        !item ||
        typeof item.reason !== 'string' ||
        !/^Ranked process for the query; retrieval score .+\.$/.test(item.reason)
      )
        return value;
      const { reason: _reason, ...rest } = item;
      return rest;
    });
  for (const items of [result.files, result.tests]) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (item?.reason === 'Related graph node is in a conventional test/spec path.')
        item.reason = 'Graph test candidate.';
    }
  }
  if (Array.isArray(result.symbols))
    for (const item of result.symbols) {
      if (
        item?.calls?.scope ===
        'direct CALLS edges in this symbol-context response; no transitive call graph claim'
      )
        item.calls.scope = 'Direct CALLS in this response only.';
    }
  if (Array.isArray(result.tests))
    for (const test of result.tests) {
      if (
        test.source === 'task-lexical-search' &&
        typeof test.reason === 'string' &&
        test.reason.startsWith('Heuristic test candidate;')
      )
        test.reason = 'Lexical test candidate; unverified.';
    }
  for (const key of ['symbols', 'relationships', 'excerpts'] as const) {
    if (!Array.isArray(result[key])) continue;
    result[key] = (result[key] as unknown[]).map((value) => {
      const item = asRecord(value);
      if (!item || typeof item.reason !== 'string') return value;
      const generated =
        /^(?:Ranked \d+ using query, file, and graph evidence\.|(?:incoming|outgoing) \S+ graph relationship from .+\.|Source excerpt around ranked symbol .+\.|Direct outgoing CALLS relationship from .+\.)$/.test(
          item.reason,
        );
      if (!generated) return value;
      const { reason: _reason, ...rest } = item;
      return rest;
    });
  }
}

interface ReadSnapshot {
  anchored?: boolean;
  id: string;
  repoPath: string;
  filePath: string;
  directory: string;
  contentPath: string;
  binary: boolean;
  byteLength: number;
  totalLines: number;
  lineCheckpoints: Array<{ line: number; offset: number }>;
  sha256: string;
  source: 'working-tree' | 'committed-index';
  indexedCommit?: string;
  createdAt: number;
  lastAccessAt: number;
  activeReaders: number;
  expiryTimer?: NodeJS.Timeout;
  pendingReceipt?: string;
  issuedReceipt?: string;
  repeatNotice?: string;
  snapshotDiffPlan?: SnapshotDiffPlan;
  readPlan?: {
    format: 'symbol' | 'slice' | 'focus';
    startLine: number;
    endLine: number;
    startByte: number;
    endByte: number;
    symbol?: Record<string, unknown>;
    selector: string;
    warnings: string[];
  };
}

interface ReadPageCursorState {
  snapshotId: string;
  kind: 'text' | 'binary';
  byteOffset: number;
  line: number;
  partIndex: number;
  partByteOffset: number;
  linePartCount: number;
}

interface SnapshotDiffCursorState {
  baseSnapshotId: string;
  currentSnapshotId: string;
  phase: 'removed' | 'added';
  deleted: boolean;
  prefixLines: number;
  suffixLines: number;
  beforeStartByte: number;
  beforeEndByte: number;
  afterStartByte: number;
  afterEndByte: number;
  totalRemovedParts: number;
  totalAddedParts: number;
  removedEmitted: number;
  addedEmitted: number;
  byteOffset: number;
  line: number;
  partIndex: number;
  partByteOffset: number;
  linePartCount: number;
}

type SnapshotDiffPlan = Omit<
  SnapshotDiffCursorState,
  | 'currentSnapshotId'
  | 'phase'
  | 'byteOffset'
  | 'line'
  | 'partIndex'
  | 'partByteOffset'
  | 'linePartCount'
  | 'removedEmitted'
  | 'addedEmitted'
>;

interface CommittedIndexSource {
  commit: string;
  generationId: string | null;
}

type PackageOffsetKey = (typeof CONTINUATION_ARRAYS)[number] | 'removedLines' | 'addedLines';

interface PackageCursorState {
  spoolId: string;
  offsets: Partial<Record<PackageOffsetKey, number>>;
}

interface PackageDiskSpool {
  id: string;
  repoPath: string;
  action: 'context' | 'read' | 'changes';
  directory: string;
  metadata: Record<string, unknown>;
  arrayPaths: Partial<Record<PackageOffsetKey, string>>;
  arrayBytes: Partial<Record<PackageOffsetKey, number>>;
  createdAt: number;
  lastAccessAt: number;
  activeReaders: number;
  expiryTimer?: NodeJS.Timeout;
}

interface GitChangeSpool {
  id: string;
  repoPath: string;
  directory: string;
  manifestPath: string;
  patchPath: string;
  baseRef: string;
  baseCommit: string;
  headCommit: string;
  pathFilters: string[];
  fileCount: number;
  untrackedCount: number;
  unsafeCount: number;
  totalPatchBytes: number;
  totalPatchParts: number;
  patchPartBytes: number;
  manifestBytes: number;
  createdAt: number;
  lastAccessAt: number;
  activeReaders: number;
  expiryTimer?: NodeJS.Timeout;
}

interface GitChangeManifestEntry {
  path: string;
  status: string;
  offset: number;
  length: number;
  untracked: boolean;
}

interface GitChangeCursorState {
  spoolId: string;
  manifestOffset: number;
  patchOffset: number;
  partIndex: number;
  completedFiles: number;
  returnedParts: number;
  pendingUtf8Tail?: string;
}

const readSnapshots = new Map<string, ReadSnapshot>();
const readReceipts = new Map<string, string>();

/** Server-local references to complete source reads; the snapshot store owns their lifetime. */
export class AutomaticReadBaselines {
  private readonly snapshots = new Map<string, string>();
  private readonly pending = new Map<string, { key: string; snapshotId: string }>();

  private key(repo: string, task: unknown, mode: string, file: string): string {
    return JSON.stringify([repo, task ?? null, mode, file]);
  }

  get(repo: string, task: unknown, mode: string, file: string): string | undefined {
    const key = this.key(repo, task, mode, file);
    const id = this.snapshots.get(key);
    const snapshot = id ? readSnapshots.get(id) : undefined;
    if (
      !snapshot ||
      snapshot.repoPath !== repo ||
      snapshot.filePath !== file ||
      snapshot.source !== 'working-tree' ||
      mode !== 'workspace' ||
      snapshot.lastAccessAt + SNAPSHOT_TTL_MS <= Date.now()
    ) {
      this.snapshots.delete(key);
      return undefined;
    }
    return id;
  }

  record(
    repo: string,
    task: unknown,
    mode: string,
    file: string | undefined,
    result: Record<string, unknown>,
    incomingCursor?: string,
  ): void {
    if (
      mode !== 'workspace' ||
      result.action !== 'read' ||
      result.format !== 'full' ||
      result.binary === true ||
      result.repeatedSource ||
      typeof result.snapshotId !== 'string'
    )
      return;
    let key: string;
    if (incomingCursor) {
      const previous = this.pending.get(incomingCursor);
      if (!previous || previous.snapshotId !== result.snapshotId) return;
      const identity = JSON.parse(previous.key) as unknown[];
      if (identity[0] !== repo || identity[1] !== (task ?? null) || identity[2] !== mode) return;
      this.pending.delete(incomingCursor);
      key = previous.key;
      file = identity[3] as string;
    } else {
      if (!file || asRecord(result.range)?.startLine !== 1) return;
      key = this.key(repo, task, mode, file);
    }
    const snapshot = readSnapshots.get(result.snapshotId);
    if (
      !snapshot ||
      snapshot.repoPath !== repo ||
      snapshot.filePath !== file ||
      snapshot.source !== 'working-tree'
    )
      return;
    if (typeof result.continuationCursor === 'string') {
      this.pending.set(result.continuationCursor, { key, snapshotId: snapshot.id });
      while (this.pending.size > 1024) this.pending.delete(this.pending.keys().next().value!);
      return;
    }
    this.snapshots.delete(key);
    this.snapshots.set(key, snapshot.id);
    while (this.snapshots.size > 1024) this.snapshots.delete(this.snapshots.keys().next().value!);
  }

  reset(repo: string, task: unknown, mode: string): void {
    for (const key of this.snapshots.keys()) {
      const identity = JSON.parse(key) as unknown[];
      if (identity[0] === repo && identity[1] === (task ?? null) && identity[2] === mode)
        this.snapshots.delete(key);
    }
    for (const [cursor, pending] of this.pending) {
      const identity = JSON.parse(pending.key) as unknown[];
      if (identity[0] === repo && identity[1] === (task ?? null) && identity[2] === mode)
        this.pending.delete(cursor);
    }
  }
}
let reservedTemporaryBytes = 0;
const packageSpools = new Map<string, PackageDiskSpool>();
const changeSpools = new Map<string, GitChangeSpool>();
const changeCursorSecret = randomBytes(32);
const readPageCursorSecret = randomBytes(32);

process.on('exit', () => {
  for (const spool of changeSpools.values()) {
    try {
      rmSync(spool.directory, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; the next process prunes this PID-owned spool.
    }
  }
  for (const spool of packageSpools.values()) {
    try {
      rmSync(spool.directory, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; the next process prunes this PID-owned spool.
    }
  }
  for (const snapshot of readSnapshots.values()) {
    try {
      rmSync(snapshot.directory, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; the next process prunes this PID-owned spool.
    }
  }
});

function normalizeReadPaths(params: ContextParams): ContextParams {
  if (params.action !== 'read' || params.paths === undefined || params.cursor) return params;
  if (!Array.isArray(params.paths) || params.targets !== undefined || params.path !== undefined)
    throw new Error('read paths must be an array and cannot be combined with path or targets.');
  const { paths, ...rest } = params;
  return { ...rest, targets: paths.map((path) => ({ path })) };
}

export function validateContextParams(params: ContextParams): void {
  params = normalizeContextAuto(normalizeReadPaths(params));
  if (
    params.force_read !== undefined &&
    (typeof params.force_read !== 'boolean' || !['read', 'context', 'find'].includes(params.action))
  )
    throw new Error('force_read must be a boolean on read, find or context.');
  if (
    params.task_budget_tokens !== undefined &&
    (!Number.isSafeInteger(params.task_budget_tokens) ||
      params.task_budget_tokens < 1000 ||
      params.task_budget_tokens > 10_000_000 ||
      params.action === 'reset')
  )
    throw new Error(
      'task_budget_tokens must be an integer from 1000 through 10000000 and cannot accompany reset.',
    );
  if (
    params.anchored !== undefined &&
    (typeof params.anchored !== 'boolean' || params.action !== 'read' || params.cursor)
  )
    throw new Error('anchored must be a boolean on an initial read.');
  if (
    params.expected_sha256 !== undefined &&
    (!params.anchored ||
      params.read_mode === 'committed' ||
      typeof params.expected_sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(params.expected_sha256))
  )
    throw new Error(
      'expected_sha256 requires anchored workspace source and a lowercase SHA-256 digest.',
    );
  if (
    params.anchored &&
    (params.targets ||
      params.known_read_receipt ||
      params.track_reads ||
      !['full', 'slice', 'focus', 'symbol', 'auto'].includes(
        params.format ?? (params.api_version === 1 ? 'outline' : 'auto'),
      ))
  )
    throw new Error('anchored requires a single source read without a receipt.');
  if (params.api_version !== undefined && params.api_version !== 1) {
    throw new Error(
      `Unsupported gn_context api_version: ${params.api_version}; supported version is 1.`,
    );
  }
  const taskOperation = ['artifact', 'batch', 'handoff'].includes(params.action);
  if (taskOperation) {
    if (
      typeof params.task_id !== 'string' ||
      params.task_id.includes('\0') ||
      params.api_version !== undefined ||
      Object.keys(params).some(
        (k) =>
          ![
            'repo',
            'action',
            'task_id',
            'task_budget_tokens',
            'budget_bytes',
            'token_budget',
            'response_budget_bytes',
            params.action === 'batch' ? 'operations' : 'request',
            ...(params.action === 'handoff' ? ['read_mode'] : []),
          ].includes(k),
      )
    )
      throw new Error('Task operations require task_id and their own request or operations only.');
    if (params.action === 'batch') {
      if (
        !Array.isArray(params.operations) ||
        !params.operations.length ||
        params.operations.length > 8
      )
        throw new Error('batch requires 1 to 8 operations.');
    } else if (
      !params.request ||
      typeof params.request !== 'object' ||
      Array.isArray(params.request) ||
      typeof params.request.op !== 'string'
    )
      throw new Error('A request object with op is required.');
  } else if (params.request !== undefined || params.operations !== undefined) {
    throw new Error('request and operations require artifact, batch or handoff.');
  }
  if (
    !taskOperation &&
    !['symbol', 'find', 'context', 'read', 'changes', 'output', 'resume', 'reset'].includes(
      params.action,
    )
  ) {
    throw new Error('Invalid gn_context action.');
  }
  if (
    params.read_mode !== undefined &&
    !['context', 'read', 'find', 'symbol', 'resume', 'reset', 'handoff'].includes(params.action)
  ) {
    throw new Error(
      'read_mode is supported for context, read, find, symbol, resume, reset or handoff.',
    );
  }
  if (params.action === 'find') {
    const listing = isFileListing(params);
    if (!params.cursor && !listing && params.pattern === undefined && params.patterns === undefined)
      throw new Error('find requires pattern, patterns or file_glob.');
    if (
      params.file_glob !== undefined &&
      (typeof params.file_glob !== 'string' ||
        !params.file_glob ||
        params.file_glob.length > 256 ||
        /[\\\0{}]/.test(params.file_glob) ||
        /[?*+@!]\(/.test(params.file_glob) ||
        params.file_glob.startsWith('/') ||
        params.file_glob.split('/').some((s) => !s || s === '.' || s === '..') ||
        (params.file_glob.match(/\*/g)?.length ?? 0) > 16)
    )
      throw new Error('file_glob requires a safe relative glob without brace or extglob syntax.');
    if (
      listing &&
      (params.regex !== undefined ||
        params.within_symbol !== undefined ||
        params.context_lines !== undefined)
    )
      throw new Error('regex, within_symbol and context_lines require pattern or patterns.');
    if (
      params.depth !== undefined &&
      (!listing ||
        !Number.isInteger(params.depth) ||
        params.depth < 1 ||
        params.depth > 20 ||
        params.paths !== undefined)
    )
      throw new Error(
        'depth requires a file_glob listing, one optional scope, and an integer from 1 through 20.',
      );
    if (
      params.query !== undefined ||
      params.path !== undefined ||
      params.symbol !== undefined ||
      params.symbol_uid !== undefined ||
      params.literal !== undefined ||
      params.start_line !== undefined ||
      params.end_line !== undefined ||
      params.targets !== undefined ||
      params.format !== undefined
    )
      throw new Error('find accepts search selectors, not read or context selectors.');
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
    const patterns = params.patterns ?? (params.pattern !== undefined ? [params.pattern] : []);
    if (
      !Array.isArray(patterns) ||
      (!params.cursor && !listing && patterns.length < 1) ||
      patterns.length > 20 ||
      patterns.some((p) => typeof p !== 'string' || !p || p.length > 1024 || /[\r\n\0]/.test(p))
    )
      throw new Error(
        'find patterns must contain 1 to 20 non-empty single-line strings of at most 1024 characters.',
      );
    if (params.regex !== undefined && typeof params.regex !== 'boolean')
      throw new Error('regex must be a boolean.');
    if (
      params.context_lines !== undefined &&
      (!Number.isSafeInteger(params.context_lines) ||
        params.context_lines < 0 ||
        params.context_lines > (params.api_version === undefined ? 100 : 10))
    )
      throw new Error('find context_lines must be from 0 through 10.');
    for (const list of [params.extensions, params.filenames])
      if (
        list !== undefined &&
        (!Array.isArray(list) ||
          !list.length ||
          list.length > 50 ||
          list.some((v) => typeof v !== 'string' || !v || v.length > 255 || /[/\\\0]/.test(v)))
      )
        throw new Error('extensions and filenames must contain 1 to 50 simple names.');
    if (
      params.scope !== undefined &&
      (typeof params.scope !== 'string' || !params.scope || params.scope.length > 1024)
    )
      throw new Error('scope must be a repository-relative path.');
    if (
      params.within_symbol !== undefined &&
      (typeof params.within_symbol !== 'string' ||
        !params.within_symbol.trim() ||
        params.within_symbol.length > 1024)
    )
      throw new Error('within_symbol must be a symbol name.');
  } else if (params.action === 'symbol' && params.depth !== undefined) {
    throw new Error(
      'depth is not supported on symbol; use {action:"symbol",symbol:"name",direction:"upstream"} or call impact with maxDepth.',
    );
  } else if (
    params.pattern !== undefined ||
    params.patterns !== undefined ||
    params.file_glob !== undefined ||
    params.depth !== undefined ||
    params.regex !== undefined ||
    (params.scope !== undefined && params.action !== 'context' && params.action !== 'symbol') ||
    params.extensions !== undefined ||
    params.filenames !== undefined ||
    params.within_symbol !== undefined
  )
    throw new Error('Search selectors require action=find.');
  if (
    (params.action === 'context' || params.action === 'symbol') &&
    params.scope !== undefined &&
    (typeof params.scope !== 'string' ||
      params.scope.length > 1024 ||
      (params.scope !== '.' && params.scope !== '/' && !normalizeSafePath(params.scope)))
  )
    throw new Error('scope must be a safe repository-relative path.');
  if (
    params.action === 'symbol' &&
    (Boolean(params.symbol) === Boolean(params.symbol_uid) ||
      params.path ||
      params.query ||
      (params.symbol !== undefined &&
        (typeof params.symbol !== 'string' || !params.symbol.trim())) ||
      (params.symbol_uid !== undefined &&
        (typeof params.symbol_uid !== 'string' || !params.symbol_uid.trim())))
  )
    throw new Error('symbol lookup requires one exact symbol name or UID.');
  if (
    params.direction !== undefined &&
    (params.action !== 'symbol' || !['upstream', 'downstream'].includes(params.direction))
  )
    throw new Error('direction requires an exact symbol lookup and upstream or downstream.');
  if (params.task_budget_tokens !== undefined && !params.task_id)
    throw new Error('task_budget_tokens requires task_id.');
  if (
    params.task_id !== undefined &&
    (typeof params.task_id !== 'string' || !params.task_id.trim() || params.task_id.length > 128)
  )
    throw new Error('task_id must be a non-empty string of at most 128 characters.');
  for (const [name, value] of [
    ['decisions', params.decisions],
    ['open_issues', params.open_issues],
  ] as const) {
    if (
      value !== undefined &&
      (params.action !== 'resume' ||
        !Array.isArray(value) ||
        value.length > 10 ||
        value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 256))
    )
      throw new Error(
        `${name} requires resume and at most 10 non-empty strings of at most 256 characters.`,
      );
  }
  if (params.action === 'output') {
    if (!params.cursor && (typeof params.path !== 'string' || !params.path.trim()))
      throw new Error('output requires path.');
    if (params.exit_code !== undefined && !Number.isSafeInteger(params.exit_code))
      throw new Error('exit_code must be an integer.');
    if (
      params.signal !== undefined &&
      (typeof params.signal !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(params.signal))
    )
      throw new Error('signal must be a signal name.');
  } else if (params.exit_code !== undefined || params.signal !== undefined)
    throw new Error('exit_code and signal are only supported for output.');
  if (
    params.action === 'context' &&
    !params.cursor &&
    (typeof params.query !== 'string' || !params.query.trim())
  ) {
    throw new Error('gn_context action "context" requires query.');
  }
  if (params.action === 'read') {
    if (params.query !== undefined || params.paths !== undefined)
      throw new Error(
        'read accepts path or targets, not query or paths. Example: {action:"read",targets:[{path:"a.ts"}]}.',
      );
    if (
      !params.cursor &&
      !params.targets &&
      params.format !== 'diff' &&
      (typeof params.path !== 'string' || !params.path.trim())
    )
      throw new Error('gn_context action "read" requires path.');
    if (params.targets !== undefined) {
      if (
        !Array.isArray(params.targets) ||
        params.targets.length < 1 ||
        params.targets.length > 20 ||
        !['symbol', 'auto'].includes(params.format ?? '') ||
        params.path ||
        params.paths ||
        params.symbol ||
        params.symbol_uid ||
        params.literal !== undefined ||
        params.start_line !== undefined ||
        params.end_line !== undefined ||
        params.context_lines !== undefined ||
        params.track_reads ||
        params.known_read_receipt
      )
        throw new Error(
          'targets require 1 to 20 independent reads without conflicting selectors or receipts. Example: {action:"read",targets:[{path:"a.ts",start_line:1,end_line:2}]}.',
        );
      for (const target of params.targets) {
        if (
          !target ||
          typeof target !== 'object' ||
          Object.keys(target).some(
            (key) => !['path', 'symbol', 'symbol_uid', 'start_line', 'end_line'].includes(key),
          ) ||
          typeof target.path !== 'string' ||
          !target.path.trim() ||
          target.path.length > 1024 ||
          (target.symbol !== undefined &&
            (typeof target.symbol !== 'string' ||
              !target.symbol.trim() ||
              target.symbol.length > 1024)) ||
          (target.symbol_uid !== undefined &&
            (typeof target.symbol_uid !== 'string' ||
              !target.symbol_uid.trim() ||
              target.symbol_uid.length > 1024)) ||
          (target.symbol !== undefined && target.symbol_uid !== undefined)
        )
          throw new Error(
            'Each target requires a path and at most one non-empty symbol or symbol_uid.',
          );
        const hasSymbol = target.symbol !== undefined || target.symbol_uid !== undefined;
        const hasRange = target.start_line !== undefined || target.end_line !== undefined;
        if ((hasSymbol && hasRange) || (params.format === 'symbol' && !hasSymbol))
          throw new Error(
            'Use either a symbol or range per target; format=symbol requires symbols. Example: {action:"read",targets:[{path:"a.ts",start_line:1,end_line:2}]}.',
          );
        if (
          hasRange &&
          (!Number.isSafeInteger(target.start_line) ||
            target.start_line! < 1 ||
            (target.end_line !== undefined &&
              (!Number.isSafeInteger(target.end_line) || target.end_line < target.start_line!)))
        )
          throw new Error(
            'Each target line range requires a positive start_line and, if supplied, end_line >= start_line.',
          );
      }
    }
    if (
      !params.cursor &&
      params.format === 'diff' &&
      (!params.snapshot_id?.trim() || params.path || params.paths?.length || params.read_mode)
    )
      throw new Error('format=diff requires snapshot_id and does not accept a path or read_mode.');
    if (params.track_reads !== undefined && typeof params.track_reads !== 'boolean')
      throw new Error('track_reads must be a boolean.');
    if (
      params.known_read_receipt !== undefined &&
      (typeof params.known_read_receipt !== 'string' || !params.known_read_receipt.trim())
    )
      throw new Error('known_read_receipt must be a non-empty string.');
    if (
      params.symbol_uid !== undefined &&
      (typeof params.symbol_uid !== 'string' || !params.symbol_uid.trim())
    )
      throw new Error('symbol_uid must be a non-empty string.');
    if (params.force_read !== undefined && typeof params.force_read !== 'boolean')
      throw new Error('force_read must be a boolean.');
    if (
      params.format !== undefined &&
      ![
        'auto',
        'outline',
        'symbol',
        'full',
        'slice',
        'signatures',
        'focus',
        'diff',
        'related',
      ].includes(params.format)
    ) {
      throw new Error(
        'gn_context read format must be auto, outline, symbol, full, slice, signatures, focus, diff, or related.',
      );
    }
    const automatic =
      params.format === 'auto' || (params.format === undefined && params.api_version !== 1);
    if (
      (params.format === 'focus' || (automatic && params.literal !== undefined)) &&
      (typeof params.literal !== 'string' ||
        !params.literal ||
        params.literal.length > 1024 ||
        /[\r\n]/.test(params.literal))
    )
      throw new Error(
        'format=focus requires a non-empty single-line literal of at most 1024 characters.',
      );
    if (
      params.context_lines !== undefined &&
      (!Number.isSafeInteger(params.context_lines) ||
        params.context_lines < 0 ||
        params.context_lines > 100)
    )
      throw new Error('context_lines must be an integer from 0 through 100.');
    if (
      params.format !== 'focus' &&
      !automatic &&
      (params.literal !== undefined || params.context_lines !== undefined)
    )
      throw new Error('literal and context_lines require format=focus.');
    if (automatic && params.context_lines !== undefined && params.literal === undefined)
      throw new Error('context_lines requires literal.');
    if (
      (params.format === 'slice' ||
        (automatic && (params.start_line !== undefined || params.end_line !== undefined))) &&
      (!Number.isSafeInteger(params.start_line) ||
        params.start_line! < 1 ||
        (params.end_line !== undefined &&
          (!Number.isSafeInteger(params.end_line) || params.end_line < params.start_line!)))
    )
      throw new Error(
        'format=slice requires a positive integer start_line and, if supplied, end_line >= start_line.',
      );
    if (
      params.format !== 'slice' &&
      !automatic &&
      (params.start_line !== undefined || params.end_line !== undefined)
    )
      throw new Error('start_line and end_line require format=slice.');
    if (
      automatic &&
      [
        params.literal !== undefined,
        params.start_line !== undefined,
        Boolean(params.symbol || params.symbol_uid),
      ].filter(Boolean).length > 1
    )
      throw new Error('Auto read accepts only one of literal, line range, or symbol.');
    if (
      ['symbol', 'related'].includes(params.format ?? 'outline') &&
      !params.targets &&
      !params.symbol?.trim() &&
      !params.symbol_uid?.trim()
    ) {
      throw new Error('gn_context format "symbol" or "related" requires symbol or symbol_uid.');
    }
    if (params.symbol && params.symbol_uid) throw new Error('Pass symbol or symbol_uid, not both.');
    if (params.symbol && !automatic && !['symbol', 'related'].includes(params.format ?? ''))
      throw new Error(
        'symbol requires read format=symbol or related; omit format to select automatically.',
      );
    if (params.symbol_uid && !automatic && !['symbol', 'related'].includes(params.format ?? ''))
      throw new Error('symbol_uid requires read format=symbol or related.');
    if (
      (params.track_reads || params.known_read_receipt) &&
      !automatic &&
      !['full', 'symbol'].includes(params.format ?? 'outline')
    ) {
      throw new Error('Read receipts require read format=full or format=symbol.');
    }
    if (
      automatic &&
      (params.track_reads || params.known_read_receipt) &&
      (params.literal !== undefined || params.start_line !== undefined)
    )
      throw new Error('Read receipts require a full or symbol read.');
  }
  if (
    params.action !== 'read' &&
    (params.track_reads !== undefined ||
      params.known_read_receipt ||
      (params.symbol_uid && params.action !== 'symbol'))
  ) {
    throw new Error('Read receipts and symbol_uid are only supported for action=read.');
  }
  if (params.action === 'changes') {
    if (!params.cursor) {
      const hasSnapshot = Boolean(params.snapshot_id?.trim());
      const hasBase = Boolean(params.base_ref?.trim());
      if (hasSnapshot === hasBase) {
        throw new Error(
          'gn_context action "changes" requires exactly one of snapshot_id or base_ref.',
        );
      }
      if (hasSnapshot && (params.path || params.paths?.length)) {
        throw new Error(
          'Path filters are only supported with base_ref; a read snapshot names one file.',
        );
      }
      if (params.path && params.paths?.length) throw new Error('Pass path or paths, not both.');
      if (params.paths && (params.paths.length === 0 || params.paths.length > 20)) {
        throw new Error('paths must contain between 1 and 20 repository-relative paths.');
      }
    }
  }
  if (params.cursor) {
    if (
      params.query ||
      params.path ||
      params.paths !== undefined ||
      params.symbol ||
      params.symbol_uid ||
      params.start_line !== undefined ||
      params.end_line !== undefined ||
      params.targets !== undefined ||
      params.literal !== undefined ||
      params.context_lines !== undefined ||
      params.force_read !== undefined ||
      params.track_reads !== undefined ||
      params.known_read_receipt ||
      params.format ||
      params.base_ref ||
      params.snapshot_id ||
      params.read_mode ||
      params.exit_code !== undefined ||
      params.signal !== undefined ||
      params.pattern !== undefined ||
      params.patterns !== undefined ||
      params.file_glob !== undefined ||
      params.depth !== undefined ||
      params.regex !== undefined ||
      params.scope !== undefined ||
      params.extensions !== undefined ||
      params.filenames !== undefined ||
      params.within_symbol !== undefined
    ) {
      throw new Error(
        'A continuation cursor may be combined only with repo, action, task_id, budget_bytes, and token_budget.',
      );
    }
  }
  const budget = params.budget_bytes ?? DEFAULT_BUDGET_BYTES;
  if (
    !Number.isSafeInteger(budget) ||
    budget < MIN_BUDGET_BYTES ||
    (params.api_version === 1 && budget > MAX_BUDGET_BYTES)
  ) {
    throw new Error(
      `budget_bytes must be an integer from ${MIN_BUDGET_BYTES} through ${MAX_BUDGET_BYTES}.`,
    );
  }
  const tokenBudget = params.token_budget ?? DEFAULT_TOKEN_BUDGET;
  if (
    !Number.isSafeInteger(tokenBudget) ||
    tokenBudget < MIN_TOKEN_BUDGET ||
    (params.api_version === 1 && tokenBudget > MAX_TOKEN_BUDGET)
  ) {
    throw new Error(
      `token_budget must be an integer from ${MIN_TOKEN_BUDGET} through ${MAX_TOKEN_BUDGET}.`,
    );
  }
}

export async function gnContext(
  repoId: string,
  params: ContextParams,
  runtime: ContextRuntime,
  options?: ContextDispatchOptions,
): Promise<Record<string, unknown>> {
  return profileContext(params.action, () => {
    const measured: ContextRuntime = {
      resolveRepo: (id) => runtime.resolveRepo(id),
      getPinnedCommittedGeneration: runtime.getPinnedCommittedGeneration?.bind(runtime),
      callTool: (method, args) => {
        countContext('graphCalls');
        return timeContext('graph.' + method, () => runtime.callTool(method, args));
      },
    };
    return timeContext('dispatch', () => executeContext(repoId, params, measured, options));
  });
}

async function executeContext(
  repoId: string,
  params: ContextParams,
  runtime: ContextRuntime,
  options?: ContextDispatchOptions,
): Promise<Record<string, unknown>> {
  // Open-ended slices retain their full range in the snapshot cursor.
  const compactSlice = compactOpenSlice(params as unknown as Record<string, unknown>);
  params = normalizeContextAuto(normalizeReadPaths(params));
  validateContextParams(params);
  const releaseCursorProtection = protectActiveContextCursor(params);
  try {
    const repo = await runtime.resolveRepo(repoId);
    const repoPath = await fs.realpath(repo.repoPath);
    const requestedBytes = params.budget_bytes ?? DEFAULT_BUDGET_BYTES;
    const requestedTokens = params.token_budget ?? defaultContextTokenBudget(params);
    const budget = Math.min(
      requestedBytes,
      MAX_BUDGET_BYTES,
      Math.min(requestedTokens, MAX_TOKEN_BUDGET) * 4,
    );
    if (params.action === 'find')
      return findContext(
        repoPath,
        params,
        runtime,
        budget,
        params.read_mode === 'committed'
          ? await resolveCommittedIndexSource(repo, repoPath, runtime)
          : undefined,
      );
    if (params.action === 'symbol') {
      const scope =
        params.scope && params.scope !== '.' && params.scope !== '/'
          ? normalizeSafePath(params.scope)
          : null;
      const source = {
        repo: repoPath,
        ...(params.read_mode === 'committed' ? { read_mode: 'committed' } : {}),
      };
      let result: unknown;
      if (scope) {
        const found = asRecord(
          await runtime.callTool('context', {
            ...source,
            scope,
            ...(params.symbol_uid ? { uid: params.symbol_uid } : { name: params.symbol }),
            include_content: false,
          }),
        );
        const uid = asRecord(found?.symbol)?.uid;
        result =
          params.direction && typeof uid === 'string'
            ? await runtime.callTool('impact', {
                ...source,
                direction: params.direction,
                target_uid: uid,
              })
            : found;
        const prune = (value: unknown): unknown => {
          if (Array.isArray(value)) return value.map(prune).filter((item) => item !== undefined);
          const row = asRecord(value);
          if (!row) return value;
          const file = row.filePath ?? row.path;
          if (typeof file === 'string' && file !== scope && !file.startsWith(`${scope}/`))
            return undefined;
          return Object.fromEntries(
            Object.entries(row)
              .filter(
                ([key]) =>
                  ![
                    'affected_processes',
                    'affected_modules',
                    'processes_affected',
                    'modules_affected',
                  ].includes(key),
              )
              .map(([key, item]) => [key, prune(item)]),
          );
        };
        result = prune(result);
      } else
        result = params.direction
          ? await runtime.callTool('impact', {
              ...source,
              direction: params.direction,
              ...(params.symbol_uid
                ? { target_uid: params.symbol_uid }
                : { target: params.symbol }),
            })
          : await runtime.callTool('context', {
              ...source,
              ...(params.symbol_uid ? { uid: params.symbol_uid } : { name: params.symbol }),
              include_content: false,
            });
      const symbolError = asRecord(result)?.error;
      const missingSymbol =
        symbolError === `Symbol '${params.symbol ?? params.symbol_uid}' not found` ||
        symbolError === `Target '${params.symbol ?? params.symbol_uid}' not found`;
      if (typeof symbolError === 'string' && !missingSymbol) throw new Error(symbolError);
      if (Buffer.byteLength(JSON.stringify(result)) > budget - 300)
        throw new Error(
          'Symbol result exceeds budget; increase budget or specify a path with action=read.',
        );
      return {
        action: 'symbol',
        source: params.read_mode === 'committed' ? 'committed-index' : 'workspace-graph',
        result,
        ...(missingSymbol
          ? {
              error: {
                code: 'SYMBOL_NOT_FOUND',
                field: params.symbol_uid ? 'symbol_uid' : 'symbol',
              },
            }
          : {}),
        ...(params.direction
          ? { direction: params.direction }
          : { next: 'Use impact for change consequences.' }),
      };
    }
    if (params.action === 'auto') throw new Error('auto could not be resolved.');
    if (params.action === 'output')
      return compactOutput(repoPath, params, budget, requestedBytes, requestedTokens);
    if (
      params.action === 'resume' ||
      params.action === 'reset' ||
      params.action === 'handoff' ||
      params.action === 'artifact' ||
      params.action === 'batch'
    )
      throw new Error('Task operations require an MCP session.');
    const packageAction = params.action;
    await pruneGitChangeSpools();
    if (params.cursor) {
      if (params.action === 'read' && params.cursor.startsWith('ctx-batch-v1-'))
        return buildBatchRead(
          repo,
          repoPath,
          getBatchRead(params.cursor, repoPath),
          runtime,
          budget,
          requestedBytes,
          requestedTokens,
        );
      if (params.action === 'changes' && params.cursor.startsWith('ctx-change-v1-'))
        return continueGitChanges(repoPath, params.cursor, budget, requestedBytes, requestedTokens);
      if (params.action === 'changes' && params.cursor.startsWith('ctx-snapshot-diff-v1-'))
        return continueSnapshotDiffPage(
          repoPath,
          params.cursor,
          budget,
          requestedBytes,
          requestedTokens,
        );
      if (params.action === 'read' && params.cursor.startsWith('ctx-read-page-v1-'))
        return continueFullReadPage(
          repoPath,
          params.cursor,
          budget,
          requestedBytes,
          requestedTokens,
        );
      return continuePackage(repoPath, params, budget, requestedBytes, requestedTokens);
    }
    if (params.action === 'read' && params.targets)
      return buildBatchRead(
        repo,
        repoPath,
        {
          repoPath,
          targets: params.targets,
          index: 0,
          localSymbols: probingContextSource(),
          readMode: params.read_mode,
          forceRead: params.force_read === true,
          format: params.format === 'auto' ? 'auto' : 'symbol',
          memo: new Map(),
          cursors: new Map(),
        },
        runtime,
        budget,
        requestedBytes,
        requestedTokens,
      );
    if (
      options?.automaticSnapshotId &&
      !params.anchored &&
      params.action === 'read' &&
      params.api_version !== 1 &&
      (params.format === undefined || params.format === 'auto') &&
      !params.cursor &&
      !params.force_read &&
      !params.symbol &&
      !params.symbol_uid &&
      !params.literal &&
      params.start_line === undefined &&
      !params.track_reads &&
      !params.known_read_receipt &&
      params.read_mode !== 'committed'
    ) {
      const base = readSnapshots.get(options.automaticSnapshotId);
      if (
        base &&
        base.repoPath === repoPath &&
        base.filePath === params.path &&
        base.source === 'working-tree' &&
        base.lastAccessAt + SNAPSHOT_TTL_MS > Date.now()
      ) {
        const result = await buildSnapshotDiffPage(
          repoPath,
          base.id,
          Math.max(MIN_BUDGET_BYTES, budget - 300),
          requestedBytes,
          requestedTokens,
        );
        if (result.changed === false)
          return unchangedRead(base, params, budget, requestedBytes, requestedTokens, true);
        result.automaticDiff = true;
        result.fullSource = {
          action: 'read',
          path: base.filePath,
          format: 'full',
          read_mode: 'workspace',
        };
        (result.budget as Record<string, unknown>).effectiveBytes = budget;
        updateBudgetMetrics(result);
        return result;
      }
    }
    let autoRelated = false;
    let automaticSnapshot: ReadSnapshot | undefined;
    if (
      params.action === 'read' &&
      (params.format === 'auto' || (params.format === undefined && params.api_version !== 1))
    ) {
      let format: NonNullable<ContextParams['format']>;
      if (params.literal !== undefined) format = 'focus';
      else if (params.start_line !== undefined) format = 'slice';
      else if (params.symbol || params.symbol_uid) {
        autoRelated =
          !params.anchored &&
          !params.track_reads &&
          !params.known_read_receipt &&
          !params.force_read;
        format = autoRelated ? 'related' : 'symbol';
      } else if (
        params.anchored ||
        params.track_reads ||
        params.known_read_receipt ||
        params.force_read
      )
        format = 'full';
      else {
        const snapshot =
          params.read_mode === 'committed'
            ? await createCommittedReadSnapshot(repo, repoPath, params.path as string, runtime)
            : await createWorkspaceReadSnapshot(repoPath, params.path as string);
        const small =
          !snapshot.binary &&
          snapshot.byteLength <= Math.min(8_000, Math.floor(budget / 2)) &&
          snapshot.totalLines <= 120;
        if (small)
          return buildFullRead(
            repo,
            repoPath,
            { ...params, format: 'full' },
            runtime,
            budget,
            requestedBytes,
            requestedTokens,
            snapshot,
          );
        automaticSnapshot = snapshot;
        format = 'signatures';
      }
      params = { ...params, format };
    }
    if (params.action === 'read' && params.format === 'related')
      return buildRelatedRead(
        repo,
        repoPath,
        params,
        runtime,
        budget,
        requestedBytes,
        requestedTokens,
        autoRelated,
      );
    if (params.action === 'read' && params.format === 'diff') {
      return buildSnapshotDiffPage(
        repoPath,
        params.snapshot_id as string,
        budget,
        requestedBytes,
        requestedTokens,
      );
    }
    if (params.action === 'changes' && params.snapshot_id)
      return buildSnapshotDiffPage(
        repoPath,
        params.snapshot_id,
        budget,
        requestedBytes,
        requestedTokens,
      );
    if (params.action === 'changes' && params.base_ref)
      return buildGitChanges(repoPath, params, budget, requestedBytes, requestedTokens);
    if (params.action === 'read' && (params.format ?? 'outline') === 'full')
      return buildFullRead(
        repo,
        repoPath,
        params,
        runtime,
        budget,
        requestedBytes,
        requestedTokens,
      );
    if (params.action === 'read' && params.format === 'symbol')
      return buildSymbolRead(
        repo,
        repoPath,
        params,
        runtime,
        budget,
        requestedBytes,
        requestedTokens,
        probingContextSource() ? new Map<string, DefinitionIndex>() : undefined,
      );
    if (params.action === 'read' && (params.format === 'slice' || params.format === 'focus'))
      return buildSliceRead(
        repo,
        repoPath,
        params,
        runtime,
        compactSlice ? Math.min(budget, 4000) : budget,
        requestedBytes,
        requestedTokens,
      );
    const result =
      params.action === 'context'
        ? await buildContext(
            repo,
            repoPath,
            params,
            runtime,
            params.task_id &&
              !params.scope &&
              params.api_version !== 1 &&
              !params.force_read &&
              params.read_mode !== 'committed'
              ? options?.rankingHistory?.(
                  repoPath,
                  params.task_id + '\0workspace',
                  params.query as string,
                )
              : undefined,
          )
        : params.action === 'read'
          ? await buildRead(repo, repoPath, params, runtime, automaticSnapshot)
          : await buildChanges(repo, repoPath, params);
    const complete = structuredClone(result);
    const guided = guidedDiscovery(params);
    const compact =
      params.action === 'context' &&
      params.api_version !== 1 &&
      !params.force_read &&
      options?.repackContext;
    const pack = async (nextBudget: number, copy = structuredClone(complete)) => {
      const cursorReserve = params.action === 'context' ? 260 : 120;
      const fit = (value: Record<string, unknown>, fileCount: number) => {
        if (guided) limitDiscoveryRows(value);
        if (compact) compactContextReasons(value);
        if (params.action === 'context' && params.api_version !== 1)
          value.navigation = {
            unknowns: ['Evidence may be incomplete.'],
            reserve: 'x'.repeat(Math.min(200, Math.max(0, Math.floor((nextBudget - 2048) / 5)))),
          };
        value.continuationCursor = `ctx-page-v2-${'0'.repeat(cursorReserve)}`;
        return fitPackageBudget(
          value,
          nextBudget,
          requestedBytes,
          requestedTokens,
          fileCount,
          params.action === 'context' && params.api_version !== 1,
        );
      };
      let fitted = fit(copy, compact && !guided ? 5 : 1);
      let continuationSource = complete;
      const originalExcerpts = Array.isArray(complete.excerpts) ? complete.excerpts : [];
      const originalFiles = Array.isArray(complete.files) ? complete.files : [];
      const firstPath = asRecord(originalExcerpts[0])?.path;
      const secondPath = asRecord(originalExcerpts[1])?.path;
      if (
        params.action === 'context' &&
        params.api_version !== 1 &&
        pairedReason(asRecord(originalExcerpts[1])?.reason) &&
        typeof firstPath === 'string' &&
        typeof secondPath === 'string' &&
        firstPath !== secondPath &&
        Array.isArray(fitted.excerpts) &&
        fitted.excerpts.length < 2 &&
        originalFiles.some((file) => asRecord(file)?.path === firstPath) &&
        originalFiles.some((file) => asRecord(file)?.path === secondPath)
      ) {
        const preferred = new Set([firstPath, secondPath]);
        const alternative = structuredClone(complete);
        alternative.files = [
          ...originalFiles.filter((file) => preferred.has(String(asRecord(file)?.path))),
          ...originalFiles.filter((file) => !preferred.has(String(asRecord(file)?.path))),
        ];
        try {
          const retried = fit(structuredClone(alternative), 2);
          if (
            Array.isArray(retried.excerpts) &&
            retried.excerpts.length >= 2 &&
            Array.isArray(retried.files) &&
            retried.files.slice(0, 2).length === 2
          ) {
            fitted = retried;
            continuationSource = alternative;
          }
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !/^budget_bytes is too small to preserve gn_context diagnostics/.test(error.message)
          )
            throw error;
        }
      }
      // If the leading source window was displaced by earlier file cards,
      // retry with its own card first. Store that same order for continuation.
      if (
        params.action === 'context' &&
        params.api_version !== 1 &&
        typeof firstPath === 'string' &&
        (!Array.isArray(fitted.excerpts) || fitted.excerpts.length === 0) &&
        originalFiles.some((file) => asRecord(file)?.path === firstPath)
      ) {
        const alternative = structuredClone(complete);
        alternative.files = [
          ...originalFiles.filter((file) => asRecord(file)?.path === firstPath),
          ...originalFiles.filter((file) => asRecord(file)?.path !== firstPath),
        ];
        try {
          const retried = fit(structuredClone(alternative), 1);
          if (Array.isArray(retried.excerpts) && retried.excerpts.length > 0) {
            fitted = retried;
            continuationSource = alternative;
          }
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !/^budget_bytes is too small to preserve gn_context diagnostics/.test(error.message)
          )
            throw error;
        }
      }
      updateReadRange(fitted);
      const page = await addContinuationIfNeeded(
        repoPath,
        packageAction,
        continuationSource,
        fitted,
      );
      if (params.action === 'context' && params.api_version !== 1)
        addPageNavigation(page, guided && params.task_id ? 180 : 0);
      return page;
    };
    // Keep diagnostics and at least one usable item. Relax only the soft target,
    // reusing the same retrieval rather than repeating an expensive graph read.
    let target = budget;
    const ceiling = compact ? (options?.maxDiscoveryBytes ?? budget) : budget;
    if (
      compact &&
      options?.reserveEvidence &&
      Array.isArray(complete.excerpts) &&
      complete.excerpts.length
    ) {
      // Size a minimal useful page before writing any continuation. Keep the
      // soft cap for terse lookups and never exceed the actual caller limit.
      const secondReason = asRecord(complete.excerpts[1])?.reason;
      const companion = pairedReason(secondReason);
      const sample: Record<string, unknown> = { ...complete, topProcesses: [] };
      for (const field of ['files', 'excerpts', 'symbols', 'relationships', 'tests']) {
        const values = complete[field];
        if (Array.isArray(values))
          sample[field] = structuredClone(
            values.slice(
              0,
              field === 'files' ? (companion ? 5 : 3) : field === 'excerpts' && companion ? 2 : 1,
            ),
          );
      }
      compactContextReasons(sample);
      const leaders = Buffer.byteLength(JSON.stringify(sample)) + 560; // cursor and budget counters
      // A linked block also needs the navigation reserve used by pack().
      const minimum = companion ? leaders + 200 : Math.min(leaders, target + 1280);
      target = Math.min(ceiling, Math.max(target, minimum));
    }
    let fitted: Record<string, unknown>;
    for (;;) {
      try {
        fitted = await pack(target, target === budget ? result : structuredClone(complete));
        const missingExcerpt =
          Array.isArray(complete.excerpts) &&
          complete.excerpts.length > 0 &&
          (!Array.isArray(fitted.excerpts) || fitted.excerpts.length === 0);
        const missingRelationship =
          params.api_version !== 1 &&
          Array.isArray(complete.relationships) &&
          complete.relationships.length > 0 &&
          (!Array.isArray(fitted.relationships) || fitted.relationships.length === 0);
        if (compact && target < ceiling && (missingExcerpt || missingRelationship)) {
          if (typeof fitted.continuationCursor === 'string') {
            const spool = packageSpools.get(decodePackageCursor(fitted.continuationCursor).spoolId);
            if (spool && spool.activeReaders === 0) {
              packageSpools.delete(spool.id);
              if (spool.expiryTimer) clearTimeout(spool.expiryTimer);
              await fs.rm(spool.directory, { recursive: true, force: true });
            }
          }
          target = Math.min(ceiling, Math.ceil(target * 1.25));
          continue;
        }
        break;
      } catch (error) {
        if (
          target >= ceiling ||
          !(error instanceof Error) ||
          !/^(?:budget_bytes is too small to preserve gn_context diagnostics|The first gn_context item cannot fit)/.test(
            error.message,
          )
        )
          throw error;
        target = Math.min(ceiling, Math.ceil(target * 1.25));
      }
    }
    if (params.action === 'context' && options?.repackContext) {
      let previousCursor = fitted.continuationCursor;
      const retry = async (nextBudget: number) => {
        if (typeof previousCursor === 'string') {
          const spool = packageSpools.get(decodePackageCursor(previousCursor).spoolId);
          if (spool && spool.activeReaders === 0) {
            packageSpools.delete(spool.id);
            if (spool.expiryTimer) clearTimeout(spool.expiryTimer);
            await fs.rm(spool.directory, { recursive: true, force: true });
          }
        }
        previousCursor = undefined;
        const page = await pack(nextBudget);
        previousCursor = page.continuationCursor;
        return page;
      };
      Object.assign(fitted, { [Symbol.for('ontoindex.context.pageRetry')]: { retry } });
    }
    return fitted;
  } finally {
    releaseCursorProtection();
  }
}

function protectActiveContextCursor(params: ContextParams): () => void {
  const protectedReads = new Set<ReadSnapshot>();
  const releaseReaders: Array<() => void> = [];
  const protectRead = (snapshot: ReadSnapshot | undefined): void => {
    if (
      !snapshot ||
      protectedReads.has(snapshot) ||
      (snapshot.activeReaders === 0 && snapshot.lastAccessAt + SNAPSHOT_TTL_MS <= Date.now())
    )
      return;
    protectedReads.add(snapshot);
    snapshot.activeReaders += 1;
    touchReadSnapshot(snapshot);
    releaseReaders.push(() => {
      snapshot.activeReaders = Math.max(0, snapshot.activeReaders - 1);
      touchReadSnapshot(snapshot);
    });
  };
  const protectPackage = (spool: PackageDiskSpool | undefined): void => {
    if (!spool || (spool.activeReaders === 0 && spool.lastAccessAt + SNAPSHOT_TTL_MS <= Date.now()))
      return;
    spool.activeReaders += 1;
    spool.lastAccessAt = Date.now();
    schedulePackageSpoolExpiry(spool);
    releaseReaders.push(() => {
      spool.activeReaders = Math.max(0, spool.activeReaders - 1);
      schedulePackageSpoolExpiry(spool);
    });
    protectRead(
      typeof spool.metadata.snapshotId === 'string'
        ? readSnapshots.get(spool.metadata.snapshotId)
        : undefined,
    );
  };
  const protectGit = (spool: GitChangeSpool | undefined): void => {
    if (!spool || (spool.activeReaders === 0 && spool.lastAccessAt + SNAPSHOT_TTL_MS <= Date.now()))
      return;
    spool.activeReaders += 1;
    spool.lastAccessAt = Date.now();
    scheduleGitChangeSpoolExpiry(spool);
    releaseReaders.push(() => {
      spool.activeReaders = Math.max(0, spool.activeReaders - 1);
      scheduleGitChangeSpoolExpiry(spool);
    });
  };

  try {
    if (params.cursor?.startsWith('ctx-page-v2-')) {
      const state = decodePackageCursor(params.cursor);
      protectPackage(packageSpools.get(state.spoolId));
    } else if (params.cursor?.startsWith('ctx-read-page-v1-')) {
      const state = decodeReadPageCursor(params.cursor);
      protectRead(readSnapshots.get(state.snapshotId));
    } else if (params.cursor?.startsWith('ctx-snapshot-diff-v1-')) {
      const state = decodeSnapshotDiffCursor(params.cursor);
      protectRead(readSnapshots.get(state.baseSnapshotId));
      protectRead(readSnapshots.get(state.currentSnapshotId));
    } else if (params.cursor?.startsWith('ctx-change-v1-')) {
      const state = decodeGitChangeCursor(params.cursor);
      protectGit(changeSpools.get(state.spoolId));
    } else if (
      (params.action === 'changes' || (params.action === 'read' && params.format === 'diff')) &&
      params.snapshot_id
    ) {
      protectRead(readSnapshots.get(params.snapshot_id));
    } else if (params.action === 'read' && params.known_read_receipt) {
      protectRead(readSnapshots.get(readReceipts.get(params.known_read_receipt) ?? ''));
    }
  } catch (error) {
    for (const release of releaseReaders.reverse()) release();
    throw error;
  }
  return () => {
    for (const release of releaseReaders.reverse()) release();
  };
}

function addPageNavigation(page: Record<string, unknown>, reserve = 0): void {
  const rows = (key: string): Record<string, unknown>[] =>
    Array.isArray(page[key])
      ? (page[key] as unknown[])
          .map(asRecord)
          .filter((row): row is Record<string, unknown> => !!row)
      : [];
  const navigation = buildContextNavigation({
    query: String(page.query ?? ''),
    files: rows('files'),
    symbols: rows('symbols'),
    relationships: rows('relationships'),
    tests: rows('tests'),
    excerpts: rows('excerpts'),
    warnings: Array.isArray(page.warnings)
      ? page.warnings.filter((item): item is string => typeof item === 'string')
      : [],
  });
  const budget = asRecord(page.budget);
  if (!budget || typeof budget.effectiveBytes !== 'number') return;
  const fallback = page.navigation;
  page.navigation = navigation;
  // Navigation is derived from the returned page and must never displace its evidence.
  while (Buffer.byteLength(JSON.stringify(page), 'utf8') + 24 + reserve > budget.effectiveBytes) {
    let removable = ['unknowns', 'checks', 'paths'].find(
      (key) => Array.isArray(navigation[key]) && (navigation[key] as unknown[]).length > 1,
    );
    if (!removable)
      removable = ['checks', 'paths'].find(
        (key) => Array.isArray(navigation[key]) && (navigation[key] as unknown[]).length > 0,
      );
    if (!removable) {
      page.navigation = {
        unknowns: Array.isArray(asRecord(fallback)?.unknowns)
          ? asRecord(fallback)?.unknowns
          : ['Evidence may be incomplete.'],
      };
      updateBudgetMetrics(page);
      return;
    }
    (navigation[removable] as unknown[]).pop();
  }
  updateBudgetMetrics(page);
}

async function buildContext(
  repo: ContextRepo,
  repoPath: string,
  params: ContextParams,
  runtime: ContextRuntime,
  history?: RankingHistory,
): Promise<Record<string, unknown>> {
  const warnings: string[] = [];
  const scope =
    params.scope && params.scope !== '.' && params.scope !== '/'
      ? normalizeSafePath(params.scope)
      : null;
  const inScope = (value: unknown) => {
    const file = normalizeSafePath(value);
    return !!file && (!scope || file === scope || file.startsWith(`${scope}/`));
  };
  let committedSource: CommittedIndexSource | undefined;
  if (params.read_mode === 'committed') {
    try {
      committedSource = await resolveCommittedIndexSource(repo, repoPath, runtime);
    } catch (error) {
      warnings.push(`Committed source excerpts unavailable: ${errorText(error)}.`);
    }
  }
  // Git search and graph discovery are independent once the source is pinned.
  const explore = async () => {
    let report: ExploreReport;

    try {
      countContext('graphCalls');
      report = await timeContext('explore', () =>
        gnExplore(
          repo.id,
          {
            query: params.query as string,
            depth: 'balanced',
            includeSkeletons: false,
            includeCitations: false,
            profile: 'retrieval-diagnostics',
            ...(params.read_mode ? { read_mode: params.read_mode as 'committed' } : {}),
          },
          'context',
        ),
      );
      warnings.push(...report.warnings);
    } catch (error) {
      graphFailed = true;
      warnings.push(`Graph retrieval failed: ${errorText(error)}.`);
      report = { topSymbols: [], topProcesses: [], warnings: [] } as unknown as ExploreReport;
    }
    if (scope) {
      report.topSymbols = report.topSymbols.filter((symbol) => inScope(symbol.filePath));
      report.topProcesses = [];
    }
    const rankedSymbols = report.topSymbols;
    const details = await timeContext('rankedSymbols', () =>
      mapLimited(rankedSymbols, 2, async (ranked) => {
        if (!normalizeSafePath(ranked.filePath)) return {};
        try {
          return {
            detail: asRecord(
              await runtime.callTool('context', {
                repo: repoPath,
                uid: ranked.nodeId,
                include_content: false,
                ...(params.read_mode === 'committed' ? { read_mode: 'committed' } : {}),
              }),
            ),
          };
        } catch (error) {
          return {
            warning: `Symbol context unavailable for ${ranked.name || ranked.nodeId}: ${errorText(error)}.`,
          };
        }
      }),
    );
    return { report, details };
  };
  let graphFailed = false;
  const [lexical, { report, details }] = await Promise.all([
    timeContext('lexical', async () =>
      params.read_mode === 'committed' && !committedSource
        ? {
            files: [],
            tests: [],
            terms: [],
            warnings: [
              'Independent committed search skipped because the indexed commit could not be verified.',
            ],
          }
        : searchTaskFiles(
            repoPath,
            params.query as string,
            committedSource?.commit,
            inScope,
            params.api_version !== 1,
          ),
    ),
    explore(),
  ]);
  if (scope && (params.read_mode !== 'committed' || committedSource)) {
    const known = new Set(report.topSymbols.map((item) => item.nodeId));
    const focus = lexical.files
      .slice(0, 5)
      .map((item) => item.path)
      .filter(inScope);
    if (focus.length) {
      try {
        const outline = asRecord(
          await runtime.callTool('repomap', {
            repo: repoPath,
            focus,
            focus_only: true,
            format: 'outline',
            token_budget: 4000,
            ...(params.read_mode === 'committed' ? { read_mode: 'committed' } : {}),
          }),
        );
        if (outline?.error) throw new Error(String(outline.error));
        for (const value of Array.isArray(outline?.symbols) ? outline.symbols : []) {
          const item = asRecord(value);
          if (
            !item ||
            typeof item.uid !== 'string' ||
            typeof item.filePath !== 'string' ||
            !inScope(item.filePath) ||
            known.has(item.uid)
          )
            continue;
          known.add(item.uid);
          const ranked = {
            nodeId: item.uid,
            name: String(item.name ?? ''),
            filePath: item.filePath,
            cluster: '',
            coChangedFiles: [],
          };
          report.topSymbols.push(ranked);
          try {
            details.push({
              detail: asRecord(
                await runtime.callTool('context', {
                  repo: repoPath,
                  uid: item.uid,
                  include_content: false,
                  ...(params.read_mode === 'committed' ? { read_mode: 'committed' } : {}),
                }),
              ),
            });
          } catch (error) {
            details.push({
              warning: `Symbol context unavailable for ${ranked.name || ranked.nodeId}: ${errorText(error)}.`,
            });
          }
        }
        if (outline?.next_focus_offset !== undefined)
          warnings.push('Scoped graph outline was limited; use read for more symbols.');
      } catch (error) {
        warnings.push(`Scoped graph outline unavailable: ${errorText(error)}.`);
      }
    }
  }
  const rankedSymbols = report.topSymbols;
  const files: Array<Record<string, unknown>> = [];
  const symbols: Array<Record<string, unknown>> = [];
  const relationships: Array<Record<string, unknown>> = [];
  const tests: Array<Record<string, unknown>> = [];
  const excerpts: Array<Record<string, unknown>> = [];
  const additionalExcerpts: Array<Record<string, unknown>> = [];
  const localWindows = new Set<Record<string, unknown>>();
  const guidedSources = guidedDiscovery(params) ? new Map<string, string[]>() : undefined;
  let omittedUnsafePaths = 0;
  const candidateFiles = new Set(
    rankedSymbols.map((symbol) => normalizeSafePath(symbol.filePath)).filter(Boolean),
  );
  const sourceSnapshots = new Map<string, ReadSnapshot>();
  warnings.push(...lexical.warnings);
  let implementation: Record<string, unknown> | undefined;
  let alternative: Record<string, unknown> | undefined;
  let dependencies: Record<string, unknown> | undefined;
  let handler: Record<string, unknown> | undefined;
  let invocation: Record<string, unknown> | undefined;
  const snapshotFor = async (file: string) => {
    const current = sourceSnapshots.get(file);
    if (current) return current;
    const source = committedSource
      ? await createCommittedReadSnapshot(repo, repoPath, file, runtime, committedSource)
      : await createWorkspaceReadSnapshot(repoPath, file);
    source.activeReaders++;
    touchReadSnapshot(source);
    sourceSnapshots.set(file, source);
    return source;
  };

  try {
    for (const [rankIndex, ranked] of rankedSymbols.entries()) {
      const safePath = normalizeSafePath(ranked.filePath);
      if (!safePath) {
        omittedUnsafePaths += 1;
        continue;
      }
      if (!files.some((file) => file.path === safePath)) {
        files.push({
          path: safePath,
          rank: rankIndex + 1,
          reason: `Contains ${ranked.name || ranked.nodeId}.`,
          source: 'graph-index',
        });
      }
      const symbolBase = {
        uid: ranked.nodeId,
        name: ranked.name,
        kind: ranked.nodeId.split(':', 1)[0],
        path: safePath,
        rank: rankIndex + 1,
        reason: `Ranked ${rankIndex + 1} for the query by OntoIndex retrieval.`,
        source: 'graph-index',
      };

      const { detail, warning } = details[rankIndex];
      if (warning) warnings.push(warning);
      const resolved = asRecord(detail?.symbol);
      const startLine = graphSourceLine(
        resolved?.startLine,
        safePath,
        resolved?.type ?? resolved?.kind,
      );
      const endLine = graphSourceLine(
        resolved?.endLine,
        safePath,
        resolved?.type ?? resolved?.kind,
      );
      symbols.push({
        ...symbolBase,
        ...(startLine ? { startLine } : {}),
        ...(endLine ? { endLine } : {}),
        ...(scope ? {} : { calls: summarizeCallEvidence(detail) }),
      });

      if (detail) {
        for (const [direction, rows] of [
          ['incoming', detail.incoming],
          ['outgoing', detail.outgoing],
        ] as const) {
          for (const [relationType, items] of Object.entries(asRecord(rows) ?? {})) {
            if (!Array.isArray(items)) continue;
            for (const item of items) {
              const related = asRecord(item);
              if (!related) continue;
              const relatedPath = normalizeSafePath(related.filePath);
              if (!relatedPath || !inScope(relatedPath)) continue;
              const row = {
                from: ranked.name || ranked.nodeId,
                fromUid: ranked.nodeId,
                direction,
                type: relationType,
                name: related.name,
                uid: related.uid,
                path: relatedPath,
                reason: `${direction} ${relationType} graph relationship from ${ranked.name || ranked.nodeId}.`,
              };
              relationships.push(row);
              if (isConventionalTestPath(relatedPath)) {
                tests.push({
                  path: relatedPath,
                  symbol: row.from,
                  reason: 'Related graph node is in a conventional test/spec path.',
                });
              }
            }
          }
        }
        if (
          detail.contextCompleteness &&
          asRecord(detail.contextCompleteness)?.truncated === true
        ) {
          warnings.push(
            `Relationships for ${ranked.name || ranked.nodeId} were truncated by the symbol-context limit.`,
          );
        }
        if (resolved && startLine && (params.read_mode !== 'committed' || committedSource)) {
          try {
            let source = sourceSnapshots.get(safePath);
            if (!source) {
              source = committedSource
                ? await createCommittedReadSnapshot(
                    repo,
                    repoPath,
                    safePath,
                    runtime,
                    committedSource,
                  )
                : await createWorkspaceReadSnapshot(repoPath, safePath);
              source.activeReaders += 1;
              touchReadSnapshot(source);
              sourceSnapshots.set(safePath, source);
            }
            if (source.binary) {
              warnings.push(`Source excerpt unavailable for ${safePath}: source is binary.`);
              continue;
            }
            const firstLine = Math.max(1, startLine - 2);
            const lastLine = Math.min(
              source.totalLines,
              Math.max(startLine + 8, Math.min(endLine || startLine, startLine + 15)),
            );
            const excerpt = await readSnapshotLines(source, firstLine, lastLine, 2);
            const excerptText = excerpt.lines
              .map((line) => `${line.line}: ${line.text}`)
              .join('\n');
            const excerptBase = {
              path: safePath,
              startLine: firstLine,
              endLine: lastLine,
              source: source.source,
              ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
              reason: `Source excerpt around ranked symbol ${ranked.name || ranked.nodeId}.`,
            };
            // Search a bounded portion of the symbol body for task terms. The
            // declaration alone often misses the behavior the task describes.
            const bodyEnd = Math.min(source.totalLines, endLine || startLine, startLine + 199);
            if (
              (params.api_version !== 1 || process.env.ONTOINDEX_NAVIGATION_V2 === '1') &&
              bodyEnd > lastLine &&
              lexical.terms.length
            ) {
              const body = await readSnapshotLines(source, startLine, bodyEnd, 1);
              const anchor = selectContextExcerptAnchor(
                body.lines,
                lexical.terms,
                params.api_version !== 1 || process.env.ONTOINDEX_NAVIGATION_V2 === '1',
              );
              const anchorLine = Number(anchor?.line);
              if (Number.isSafeInteger(anchorLine) && anchorLine > lastLine) {
                const start = Math.max(startLine, anchorLine - 1);
                const end = Math.min(bodyEnd, start + 3);
                const window = await readSnapshotLines(source, start, end, 1);
                if (!window.truncated && window.lines.every((line) => !line.part)) {
                  excerpts.push({
                    ...excerptBase,
                    startLine: start,
                    endLine: end,
                    reason: `Task-matching window inside ${ranked.name || ranked.nodeId}; verify relevance.`,
                    content: window.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
                  });
                }
              }
              const alternative = body.lines.find((candidate) => {
                const text = String(candidate.text ?? '').trim();
                return (
                  Number(candidate.line) > lastLine &&
                  !/^(?:\/\/|\/\*|\*|#)/.test(text) &&
                  /\b(?:else|catch|throw|fallback|default|raise|reject)\b/i.test(text)
                );
              });
              const alternativeLine = Number(alternative?.line);
              if (
                Number.isSafeInteger(alternativeLine) &&
                (!Number.isSafeInteger(anchorLine) || Math.abs(alternativeLine - anchorLine) > 3)
              ) {
                const start = Math.max(startLine, alternativeLine - 1);
                const end = Math.min(bodyEnd, start + 3);
                const window = await readSnapshotLines(source, start, end, 1);
                if (!window.truncated && window.lines.every((line) => !line.part)) {
                  excerpts.push({
                    ...excerptBase,
                    startLine: start,
                    endLine: end,
                    reason:
                      'Potential alternative or error path in the ranked symbol; verify relevance.',
                    content: window.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
                  });
                }
              }
            }
            if (params.api_version !== 1) {
              // Keep a useful contiguous window as the first pageable item, even
              // when another line in the original window is long. Preserve the
              // leading whitespace/comments later in the continuation.
              const firstUseful = excerpt.lines.findIndex(
                (line) =>
                  typeof line.text === 'string' &&
                  /\S/.test(line.text) &&
                  !/^\s*(?:\/\/|\/\*|\*|#)/.test(line.text),
              );
              const split = firstUseful > 0 ? firstUseful : 0;
              const groups = [excerpt.lines.slice(split), excerpt.lines.slice(0, split)];
              for (const [groupIndex, group] of groups.entries()) {
                for (let i = 0; i < group.length; ) {
                  const part = group[i];
                  const block = part.part
                    ? [part]
                    : group
                        .slice(i, i + 4)
                        .slice(
                          0,
                          group.slice(i, i + 4).findIndex((line) => !!line.part) < 0
                            ? 4
                            : group.slice(i, i + 4).findIndex((line) => !!line.part),
                        );
                  i += block.length;
                  const item = {
                    ...excerptBase,
                    startLine: block[0].line,
                    endLine: block[block.length - 1].line,
                    ...(part.part ? { line: part.line, part: part.part } : {}),
                    content: block.map((line) => `${line.line}: ${line.text}`).join('\n'),
                    ...(excerpt.truncated ? { truncated: true } : {}),
                  };
                  (groupIndex === 0 ? excerpts : additionalExcerpts).push(item);
                }
              }
              if (excerpt.truncated)
                warnings.push(
                  `Context excerpt on a long source line was capped for ${safePath}; use gn_context(action: "read", format: "full") to continue.`,
                );
            } else if (
              !excerpt.truncated &&
              excerpt.lines.every((line) => !line.part) &&
              Buffer.byteLength(excerptText, 'utf8') <= SOURCE_LINE_PART_BYTES * 8
            ) {
              excerpts.push({ ...excerptBase, content: excerptText });
            } else {
              for (const line of excerpt.lines) {
                excerpts.push({
                  ...excerptBase,
                  line: line.line,
                  ...(line.part ? { part: line.part } : {}),
                  content: `${line.line}: ${line.text}`,
                  ...(excerpt.truncated ? { truncated: true } : {}),
                });
              }
              if (excerpt.truncated)
                warnings.push(
                  `Context excerpt on a long source line was capped for ${safePath}; use gn_context(action: "read", format: "full") to continue.`,
                );
            }
            // Keep additional implementation windows independently pageable.
            if (params.api_version !== 1 && rankIndex < 2 && endLine && endLine > lastLine) {
              for (
                let first = lastLine + 1;
                first <= Math.min(endLine, startLine + 47);
                first += 12
              ) {
                const last = Math.min(endLine, source.totalLines, first + 11, startLine + 47);
                if (first > last) break;
                const part = await readSnapshotLines(source, first, last, 2);
                additionalExcerpts.push({
                  ...excerptBase,
                  startLine: first,
                  endLine: last,
                  content: part.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
                  ...(part.truncated || part.lines.some((line) => line.part)
                    ? { truncated: true }
                    : {}),
                });
              }
            }
          } catch (error) {
            warnings.push(`Source excerpt unavailable for ${safePath}: ${errorText(error)}.`);
          }
        }
      }
    }
    // Include direct callers and callees, resolving each identity again before
    // reading its source. Relationship rows alone do not carry trusted ranges.
    const relatedSeen = new Set(rankedSymbols.map((item) => item.nodeId));
    const selected: Array<Record<string, unknown> & { uid: string; path: string }> = [];
    const calls = relationships.filter(
      (relation) => String(relation.type).toLowerCase() === 'calls',
    );
    const hierarchy = relationships.filter((relation) =>
      /^(?:extends|implements|overrides|method_overrides|method_implements)$/i.test(
        String(relation.type),
      ),
    );
    const imports = relationships.filter(
      (relation) =>
        String(relation.type).toLowerCase() === 'imports' &&
        relation.direction === 'outgoing' &&
        typeof relation.uid === 'string' &&
        !relation.uid.startsWith('File:'),
    );
    const direct =
      params.api_version === 1
        ? calls.filter((relation) => relation.direction === 'outgoing')
        : [
            calls.find((relation) => relation.direction === 'incoming'),
            calls.find((relation) => relation.direction === 'outgoing'),
            ...hierarchy,
            ...imports,
            ...calls,
          ];
    for (const relation of direct) {
      if (selected.length >= 3) break;
      if (
        !relation ||
        (relation.direction !== 'incoming' && relation.direction !== 'outgoing') ||
        typeof relation.uid !== 'string' ||
        relation.uid.startsWith('File:') ||
        typeof relation.path !== 'string' ||
        relatedSeen.has(relation.uid)
      )
        continue;
      relatedSeen.add(relation.uid);
      if (params.read_mode === 'committed' && !committedSource) continue;
      selected.push({ ...relation, uid: relation.uid, path: relation.path });
    }
    // Resolve in parallel, then consume in rank order so that snapshots,
    // warnings and pagination stay deterministic.
    const resolvedCalls = await mapLimited(selected, 2, async (relation) => {
      try {
        const detail = asRecord(
          await runtime.callTool('context', {
            repo: repoPath,
            uid: relation.uid,
            file_path: relation.path,
            include_content: false,
            ...(params.read_mode === 'committed' ? { read_mode: 'committed' } : {}),
          }),
        );
        return { detail };
      } catch (error) {
        return {
          warning: `Related source excerpt unavailable for ${relation.path}: ${errorText(error)}.`,
        };
      }
    });
    for (const [index, relation] of selected.entries()) {
      const { detail, warning } = resolvedCalls[index];
      if (warning) {
        warnings.push(warning);
        continue;
      }
      try {
        const symbol = asRecord(detail?.symbol);
        if (
          detail?.status !== 'found' ||
          symbol?.uid !== relation.uid ||
          normalizeSafePath(symbol.filePath) !== relation.path
        ) {
          warnings.push(`Related symbol unavailable or identity mismatch for ${relation.path}.`);
          continue;
        }
        const start = graphSourceLine(symbol.startLine, relation.path, symbol.type ?? symbol.kind);
        if (!start) {
          warnings.push(`Related source location unavailable for ${relation.path}.`);
          continue;
        }
        const indexedEnd = graphSourceLine(
          symbol.endLine,
          relation.path,
          symbol.type ?? symbol.kind,
        );
        let source = sourceSnapshots.get(relation.path);
        if (!source) {
          source = committedSource
            ? await createCommittedReadSnapshot(
                repo,
                repoPath,
                relation.path,
                runtime,
                committedSource,
              )
            : await createWorkspaceReadSnapshot(repoPath, relation.path);
          source.activeReaders += 1;
          touchReadSnapshot(source);
          sourceSnapshots.set(relation.path, source);
        }
        if (source.binary || start > source.totalLines) {
          warnings.push(
            `Related source excerpt unavailable for ${relation.path}: ${source.binary ? 'source is binary' : 'indexed location is outside source'}.`,
          );
          continue;
        }
        const end = Math.min(source.totalLines, Math.max(start, indexedEnd ?? start), start + 15);
        const excerpt = await readSnapshotLines(source, start, end, 2);
        excerpts.push({
          path: relation.path,
          startLine: start,
          endLine: end,
          source: source.source,
          ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
          relatedUid: relation.uid,
          ...(String(relation.type).toLowerCase() !== 'calls'
            ? {}
            : relation.direction === 'outgoing'
              ? { calledByUid: relation.fromUid }
              : { callsUid: relation.fromUid }),
          reason: `Direct ${relation.direction} ${relation.type} relationship for ${relation.from}.`,
          content: excerpt.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
          ...(excerpt.truncated ? { truncated: true } : {}),
        });
        if (
          String(relation.type).toLowerCase() === 'calls' &&
          relation.direction === 'incoming' &&
          typeof relation.from === 'string'
        ) {
          const endBody = Math.min(source.totalLines, indexedEnd ?? start, start + 199);
          const body = await readSnapshotLines(source, start, endBody, 1);
          const name = relation.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const call = body.lines.find(
            (line) =>
              !line.part &&
              !/^\s*(?:\/\/|\*|#)/.test(String(line.text)) &&
              new RegExp(`\\b${name}\\s*\\(`).test(String(line.text)),
          );
          if (call) {
            const first = Math.max(start, Number(call.line) - 1),
              last = Math.min(endBody, Number(call.line) + 2);
            const usage = await readSnapshotLines(source, first, last, 1);
            excerpts.push({
              path: relation.path,
              startLine: first,
              endLine: last,
              source: source.source,
              ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
              reason: `Possible call site for ${relation.from} in a graph-linked caller; verify the binding.`,
              content: usage.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
              ...(usage.truncated ? { truncated: true } : {}),
            });
          }
        }
      } catch (error) {
        warnings.push(
          `Related source excerpt unavailable for ${relation.path}: ${errorText(error)}.`,
        );
      }
    }
    // Expand a small file-import neighborhood only for dependency/API tasks.
    // The graph edge is advisory for workspace changes; the declaration is read
    // from the same pinned snapshot as the rest of the response.
    if (params.api_version !== 1 && (params.read_mode !== 'committed' || committedSource)) {
      try {
        const { loadImportEdges } = await import('./context-imports.js');
        const candidates = [
          ...new Set(
            rankedSymbols
              .map((item) => normalizeSafePath(item.filePath))
              .filter((item): item is string => !!item),
          ),
        ].slice(0, 3);
        const seeds: string[] = [];
        let missingImportSource = false;
        for (const candidate of candidates) {
          try {
            const source = await snapshotFor(candidate);
            if (source.binary) continue;
            const head = await readSnapshotLines(source, 1, Math.min(source.totalLines, 150), 1);
            if (head.lines.some((line) => !line.part && dependencyLine.test(String(line.text))))
              seeds.push(candidate);
          } catch {
            if (!warnings.some((warning) => warning.includes(candidate)))
              missingImportSource = true;
          }
        }
        if (missingImportSource) warnings.push('Some import sources are unavailable.');
        const edges = seeds.length ? await loadImportEdges(repo.id, seeds) : [];
        const workspaceDefinitions = edges.length
          ? (await import('./workspace-symbols.js')).workspaceDefinitions
          : undefined;
        const moduleCounts = new Map<string, number>();
        for (const edge of edges) {
          const to = normalizeSafePath(edge.to);
          if (!to) continue;
          const key = `${edge.from}\0${path.basename(to).replace(/\.[^.]+$/, '')}`;
          moduleCounts.set(key, (moduleCounts.get(key) ?? 0) + 1);
        }
        let expanded = 0;
        for (const edge of edges.slice(0, 6)) {
          if (expanded >= 3) break;
          const from = normalizeSafePath(edge.from),
            to = normalizeSafePath(edge.to);
          if (!from || !to || !inScope(to) || !seeds.includes(from)) continue;
          try {
            const origin = await snapshotFor(from),
              target = await snapshotFor(to);
            if (origin.binary || target.binary || target.byteLength > 1_000_000) continue;
            const head = await readSnapshotLines(origin, 1, Math.min(origin.totalLines, 150), 1);
            const base = path.basename(to).replace(/\.[^.]+$/, '');
            if (!base || moduleCounts.get(`${from}\0${base}`) !== 1) continue;
            const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const moduleName = new RegExp(`(?:^|[/\\\\])${escapedBase}(?:\\.[\\w]+)?["'\x60]`);
            const importText = head.lines
              .filter(
                (line) =>
                  !line.part &&
                  dependencyLine.test(String(line.text)) &&
                  moduleName.test(String(line.text)),
              )
              .map((line) => String(line.text))
              .join('\n');
            if (!importText) continue;
            if (!workspaceDefinitions) break;
            const definitions = await workspaceDefinitions(to, target.contentPath);
            for (const [name, definition] of definitions) {
              if (
                !definition ||
                name.length < 2 ||
                !new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(importText)
              )
                continue;
              const end = Math.min(
                target.totalLines,
                definition.endLine,
                definition.startLine + 15,
              );
              const excerpt = await readSnapshotLines(target, definition.startLine, end, 2);
              excerpts.push({
                path: to,
                startLine: definition.startLine,
                endLine: end,
                source: target.source,
                ...(target.indexedCommit ? { indexedCommit: target.indexedCommit } : {}),
                reason: `Definition of ${name} in an indexed import of ${from}; verify the import binding.`,
                content: excerpt.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
                ...(excerpt.truncated ? { truncated: true } : {}),
              });
              expanded++;
              break;
            }
          } catch (error) {
            warnings.push(`Imported source unavailable for ${to}: ${errorText(error)}.`);
          }
        }
        if (edges.length > 6) warnings.push('Import expansion was limited to six candidate files.');
      } catch (error) {
        warnings.push(`Import relationships unavailable: ${errorText(error)}.`);
      }
    }
    for (const match of lexical.tests) {
      tests.push({
        path: match.path,
        reason: `Heuristic test candidate; ${match.pathTerms.length || match.contentTerms.length ? `query word stems matched ${match.pathTerms.length ? `path (${match.pathTerms.join(', ')})` : ''}${match.pathTerms.length && match.contentTerms.length ? '; ' : ''}${match.contentTerms.length ? `content (${match.contentTerms.join(', ')})` : ''}. ` : ''}${process.env.ONTOINDEX_NAVIGATION_V2 === '1' && match.exactIdentifiers?.length ? `Exact task identifiers matched (${match.exactIdentifiers.join(', ')}). ` : ''}${match.relatedSource ? `Path or content mentions selected source name ${match.relatedSource}. ` : ''}Relationship to the task is not verified.`,
        source: 'task-lexical-search',
      });
    }
    const testPath = lexical.tests[0]?.path;
    if (
      params.api_version !== 1 &&
      testPath &&
      (params.read_mode !== 'committed' || committedSource)
    ) {
      try {
        let source = sourceSnapshots.get(testPath);
        if (!source) {
          source = committedSource
            ? await createCommittedReadSnapshot(repo, repoPath, testPath, runtime, committedSource)
            : await createWorkspaceReadSnapshot(repoPath, testPath);
          source.activeReaders += 1;
          touchReadSnapshot(source);
          sourceSnapshots.set(testPath, source);
        }
        if (!source.binary && source.totalLines) {
          const sample = await readSnapshotLines(source, 1, Math.min(source.totalLines, 200), 1);
          const needles = lexical.terms.map((term) => term.slice(0, 6));
          const match = sample.lines.find((line) =>
            needles.some((term) => String(line.text).toLowerCase().includes(term)),
          );
          if (match) {
            const start = Math.max(1, Number(match.line) - 2);
            const end = Math.min(source.totalLines, start + 7);
            const window = await readSnapshotLines(source, start, end, 1);
            excerpts.push({
              path: testPath,
              startLine: start,
              endLine: end,
              source: source.source,
              ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
              reason: 'Heuristic test candidate near a query match; verify its relevance.',
              content: window.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
              ...(window.truncated || window.lines.some((line) => line.part)
                ? { truncated: true }
                : {}),
            });
          }
          const boundary = sample.lines.find(
            (line) =>
              !line.part &&
              /\b(?:it|test|describe)\s*\(\s*['"`][^'"`]*(?:empty|invalid|missing|error|fail|boundary|limit|zero|timeout|пуст|ошиб|границ|некоррект|отсутств)/iu.test(
                String(line.text),
              ) &&
              (!match || Math.abs(Number(line.line) - Number(match.line)) > 8),
          );
          if (boundary) {
            const start = Number(boundary.line),
              end = Math.min(source.totalLines, start + 7);
            const window = await readSnapshotLines(source, start, end, 1);
            excerpts.push({
              path: testPath,
              startLine: start,
              endLine: end,
              source: source.source,
              ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
              reason:
                'Potential boundary scenario in a heuristic test candidate; verify relevance.',
              content: window.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
              ...(window.truncated ? { truncated: true } : {}),
            });
          }
          const assertion =
            match &&
            sample.lines.find(
              (line) =>
                !line.part &&
                Number(line.line) >= Number(match.line) &&
                Number(line.line) <= Number(match.line) + 35 &&
                /\b(?:expect|assert(?:Equal|Equals|True|False|Throws)?)\s*\(/i.test(
                  String(line.text),
                ),
            );
          if (assertion && Number(assertion.line) > Number(match!.line) + 5) {
            const start = Math.max(1, Number(assertion.line) - 2);
            const end = Math.min(source.totalLines, Number(assertion.line) + 2);
            const window = await readSnapshotLines(source, start, end, 1);
            excerpts.push({
              path: testPath,
              startLine: start,
              endLine: end,
              source: source.source,
              ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
              reason:
                'Assertion near a query match in a heuristic test candidate; verify relevance.',
              content: window.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
              ...(window.truncated || window.lines.some((line) => line.part)
                ? { truncated: true }
                : {}),
            });
          }
        }
      } catch (error) {
        warnings.push(`Test source excerpt unavailable for ${testPath}: ${errorText(error)}.`);
      }
    }
    // Graph lookup may not resolve a symbol (for example without embeddings).
    // Reserve a small, verifiable source window from the strongest lexical file.
    const leadingFiles = rankContextFiles(files, lexical.files, params.query as string, {
      symbols,
      relationships,
      tests,
    });
    const rankedLead = leadingFiles[0]?.path;
    const additional = selectAdditionalLexicalPath(lexical.files, excerpts, params.query as string);
    const lead =
      excerpts.some((item) => item.path === rankedLead) && rankedSymbols.length
        ? (additional ?? rankedLead)
        : rankedLead;
    const hint = lexical.files.find((file) => file.path === lead)?.anchorLine;
    const covered = excerpts.some(
      (item) =>
        item.path === lead &&
        (!hint || (Number(item.startLine) <= hint && hint <= Number(item.endLine))),
    );
    if (
      typeof lead === 'string' &&
      !covered &&
      (params.read_mode !== 'committed' || committedSource)
    ) {
      try {
        const source = await snapshotFor(lead);
        if (!source.binary && source.totalLines) {
          const sampleStart = hint && hint <= source.totalLines ? Math.max(1, hint - 8) : 1;
          const sample = await readSnapshotLines(
            source,
            sampleStart,
            Math.min(source.totalLines, sampleStart + (sampleStart === 1 ? 199 : 16)),
            1,
          );
          let best = selectContextExcerptAnchor(
            sample.lines,
            lexical.terms,
            params.api_version !== 1 || process.env.ONTOINDEX_NAVIGATION_V2 === '1',
          );
          if (!best && sampleStart > 1) {
            // A grep match can lie outside the visible prefix of a long line.
            const fallback = await readSnapshotLines(
              source,
              1,
              Math.min(source.totalLines, 200),
              1,
            );
            best = selectContextExcerptAnchor(
              fallback.lines,
              lexical.terms,
              params.api_version !== 1 || process.env.ONTOINDEX_NAVIGATION_V2 === '1',
            );
          }
          if (best) {
            const start = Math.max(1, Number(best.line) - 1);
            const end = Math.min(source.totalLines, start + 7);
            const window = await readSnapshotLines(source, start, end, 1);
            excerpts.unshift({
              path: lead,
              startLine: start,
              endLine: end,
              source: source.source,
              ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
              reason: 'Source window near a lexical match; verify its relevance.',
              content: window.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
              ...(window.truncated ? { truncated: true } : {}),
            });
          }
        }
      } catch (error) {
        warnings.push(`Source excerpt unavailable for ${lead}: ${errorText(error)}.`);
      }
    }

    // Search only the leading files again, against their pinned snapshots.
    // This catches relevant blocks outside the graph symbol's initial range.
    if (
      params.api_version !== 1 &&
      lexical.terms.length >= (guidedSources ? 1 : 3) &&
      (params.read_mode !== 'committed' || committedSource)
    ) {
      for (const row of leadingFiles.slice(0, 5)) {
        const file = row.path;
        if (typeof file !== 'string' || normalizeSafePath(file) !== file) continue;
        try {
          const source = await snapshotFor(file);
          if (source.binary || source.byteLength > 512 * 1024) continue;
          const text = await fs.readFile(source.contentPath, 'utf8');
          countContext('readBytes', source.byteLength);
          const lower = text.toLowerCase();
          const match = lexical.files.find((candidate) => candidate.path === file) ?? {
            path: file,
            contentTerms: lexical.terms.filter((term) =>
              lower.includes(term.toLowerCase().slice(0, 6)),
            ),
          };
          const sampleLines = guidedSources && sourceLines(text).slice(0, 4096);
          if (sampleLines) guidedSources.set(file, sampleLines);
          const hint = implementationWindow([match], lexical.terms, params.query as string, () =>
            (sampleLines ?? sourceLines(text).slice(0, 4096)).map((line, index) => ({
              line: index + 1,
              text: line,
            })),
          );
          if (!hint) continue;
          const refined = await structuralWindow(
            file,
            text,
            params.query as string,
            lexical.terms,
            hint,
          );
          const sample = await readSnapshotLines(
            source,
            refined.start,
            Math.min(refined.end, source.totalLines),
            6,
          );
          const block = verifiedWindow(refined, sample.lines);
          if (block) {
            const candidate = {
              path: file,
              ...block,
              source: source.source,
              ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
              reason: WINDOW_REASON,
            };
            excerpts.push(candidate);
            localWindows.add(candidate);
            if (refined.signature) {
              const { start, end } = refined.signature;
              const signature = await readSnapshotLines(source, start, end, 2);
              if (
                !signature.truncated &&
                signature.lines.length === end - start + 1 &&
                signature.lines.every((line) => !line.part)
              ) {
                excerpts.push({
                  path: file,
                  startLine: start,
                  endLine: end,
                  source: source.source,
                  ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
                  reason: 'Signature of the enclosing method.',
                  content: signature.lines.map((line) => `${line.line}: ${line.text}`).join('\n'),
                });
              }
            }
          }
        } catch (error) {
          warnings.push(`Source excerpt unavailable for ${file}: ${errorText(error)}.`);
        }
      }
    }

    // Treat search locations as hints only. Verify against the same immutable
    // source used by the rest of the package, including committed reads.
    if (params.api_version !== 1 && (params.read_mode !== 'committed' || committedSource)) {
      let hint = 'window' in lexical ? lexical.window : undefined;
      const other = 'alternative' in lexical ? lexical.alternative : undefined;
      if (other && normalizeSafePath(other.path) === other.path) {
        try {
          const source = await snapshotFor(other.path);
          if (!source.binary && other.anchor <= source.totalLines) {
            const sample = await readSnapshotLines(
              source,
              Math.max(1, other.anchor - 3),
              Math.min(source.totalLines, other.anchor + 3),
              3,
            );
            const block = verifiedWindow(other, sample.lines);
            if (block)
              alternative = {
                path: other.path,
                ...block,
                source: source.source,
                ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
                reason: WINDOW_REASON,
              };
          }
        } catch (error) {
          warnings.push(`Source excerpt unavailable for ${other.path}: ${errorText(error)}.`);
        }
      }
      const fallback = lexical.files[0];
      const file =
        hint?.path ??
        (fallback?.exactIdentifiers?.length && !fallback.anchorLine ? fallback.path : undefined);
      if (file && normalizeSafePath(file) === file) {
        try {
          const source = await snapshotFor(file);
          if (!source.binary && !hint && source.byteLength <= 512 * 1024) {
            // Binary diagnostics or excessive grep output can leave only a
            // file-level match. Scan one bounded snapshot for an exact name.
            const content = await fs.readFile(source.contentPath, 'utf8');
            countContext('readBytes', source.byteLength);
            hint = implementationWindow([fallback], lexical.terms, params.query as string, () =>
              sourceLines(content).map((text, index) => ({ line: index + 1, text })),
            );
          }
          if (!source.binary && hint && hint.anchor <= source.totalLines) {
            const end = Math.min(hint.end, source.totalLines);
            const sample = await readSnapshotLines(source, hint.start, end, 6);
            const verified = verifiedWindow(hint, sample.lines);
            if (verified)
              implementation = {
                path: file,
                ...verified,
                source: source.source,
                ...(source.indexedCommit ? { indexedCommit: source.indexedCommit } : {}),
                reason: WINDOW_REASON,
              };
            // A missing dependency may never match the query. Inspect just
            // the first import group on a startup or loading failure.
            if (verified && behaviorSignals(params.query as string).checkDependencies) {
              const prefix = await readSnapshotLines(source, 1, Math.min(source.totalLines, 80), 2);
              const first = prefix.lines.find(
                (l) => !l.part && dependencyLine.test(String(l.text)),
              );
              if (first) {
                const start = Number(first.line);
                const group = prefix.lines.filter(
                  (l) => Number(l.line) >= start && Number(l.line) < start + 8,
                );
                const stop = group.findIndex((l) => l.part || !dependencyLine.test(String(l.text)));
                const lines = stop < 0 ? group : group.slice(0, stop);
                const end = start + lines.length - 1;
                if (lines.length && end < verified.startLine) {
                  const block = verifiedWindow(
                    { path: file, start, end, anchor: start, text: String(first.text) },
                    lines,
                  );
                  if (block)
                    dependencies = { ...implementation, ...block, reason: DEPENDENCY_REASON };
                }
              }
            }
            const candidate = 'handler' in lexical ? lexical.handler : undefined;
            if (
              verified &&
              candidate &&
              candidate.path === file &&
              candidate.anchor <= source.totalLines
            ) {
              const lines = await readSnapshotLines(
                source,
                candidate.start,
                Math.min(candidate.end, source.totalLines),
                2,
              );
              const block = verifiedWindow(candidate, lines.lines);
              if (block) handler = { ...implementation, ...block, reason: HANDLER };
            }
            const possible = 'invocation' in lexical ? lexical.invocation : undefined;
            if (
              verified &&
              possible &&
              declaredName(verified.content) === possible.name &&
              normalizeSafePath(possible.window.path) === possible.window.path
            ) {
              const where = possible.window;
              try {
                const caller = await snapshotFor(where.path);
                if (!caller.binary && where.anchor <= caller.totalLines) {
                  const lines = await readSnapshotLines(
                    caller,
                    where.start,
                    Math.min(where.end, caller.totalLines),
                    2,
                  );
                  const block = verifiedWindow(where, lines.lines);
                  if (block)
                    invocation = {
                      path: where.path,
                      ...block,
                      source: caller.source,
                      ...(caller.indexedCommit ? { indexedCommit: caller.indexedCommit } : {}),
                      reason: POSSIBLE_CALL,
                    };
                }
              } catch (error) {
                warnings.push(`Source excerpt unavailable for ${where.path}: ${errorText(error)}.`);
              }
            }
          }
        } catch (error) {
          warnings.push(`Source excerpt unavailable for ${file}: ${errorText(error)}.`);
        }
      }
    }
  } finally {
    await Promise.all(
      [...sourceSnapshots.values()].map(async (snapshot) => {
        snapshot.activeReaders = Math.max(0, snapshot.activeReaders - 1);
        await removeReadSnapshot(snapshot);
      }),
    );
  }

  if (omittedUnsafePaths > 0)
    warnings.push(
      `${omittedUnsafePaths} graph paths were omitted by the repository path safety filter.`,
    );
  const retrievalWarnings = report.retrievalDiagnostics?.warnings ?? [];
  warnings.push(...retrievalWarnings);
  const embeddingDiagnostic = report.retrievalDiagnostics?.embeddings;
  const embeddingUnavailable = embeddingDiagnostic
    ? embeddingDiagnostic.status === 'unavailable'
    : [...warnings, report.retrievalDiagnostics?.vectorBackend?.fallbackReason ?? ''].some(
        (warning) =>
          /embedding.*(missing|unavailable|not populated)|vector.*(missing|unavailable|not populated)|no seed vectors/i.test(
            warning,
          ),
      );
  const graphStatus = graphFailed
    ? 'unavailable'
    : report.topSymbols.length > 0 || report.topProcesses.length > 0
      ? warnings.some((warning) =>
          /query primitive failed|index freshness stale|graph.*unavailable/i.test(warning),
        )
        ? 'degraded'
        : 'available'
      : 'degraded';
  if (
    graphStatus === 'degraded' &&
    report.topSymbols.length === 0 &&
    report.topProcesses.length === 0
  ) {
    warnings.push(
      'Graph retrieval returned no symbols or processes; no ranked graph evidence is included.',
    );
  }
  if (
    !embeddingUnavailable &&
    !embeddingDiagnostic &&
    !report.retrievalDiagnostics?.vectorBackend
  ) {
    warnings.push(
      'Embedding availability was not reported; graph and lexical retrieval do not require embeddings.',
    );
  }

  const rankedFiles = rankContextFiles(files, lexical.files, params.query as string, {
    symbols,
    relationships,
    tests,
  });
  const orderedSymbols = rankContextSymbols(
    symbols,
    rankedFiles,
    params.query as string,
    relationships,
    params.api_version === 1 ? undefined : excerpts,
  );
  const orderedRelationships = markContextChains(
    dedupeRecords(relationships, (row) => `${row.fromUid}:${row.direction}:${row.type}:${row.uid}`),
  );
  if (params.api_version !== 1) {
    const leadUid = orderedSymbols[0]?.uid;
    // Keep an actual direct edge of the leading symbol before unrelated chains.
    // Short rows give the first page a better chance to retain source as well.
    orderedRelationships.sort((a, b) => {
      const score = (row: Record<string, unknown>) =>
        row.fromUid === leadUid && String(row.type).toLowerCase() === 'calls' ? 0 : 1;
      return (
        score(a) - score(b) ||
        Buffer.byteLength(JSON.stringify(a)) - Buffer.byteLength(JSON.stringify(b))
      );
    });
  }
  const fileRanks = new Map(rankedFiles.map((file, index) => [file.path, index]));
  excerpts.sort(
    (a, b) => (fileRanks.get(a.path) ?? Infinity) - (fileRanks.get(b.path) ?? Infinity),
  );
  excerpts.push(...additionalExcerpts);
  const verified = new Map<Record<string, unknown>, number>();
  if (params.api_version !== 1) {
    for (const window of localWindows) verified.set(window, 3);
    for (const block of [implementation, alternative]) {
      if (!block || !fileRanks.has(block.path)) continue;
      // Preserve a useful block already present at the same location.
      const existing = excerpts.find(
        (e) =>
          e.path === block.path &&
          !e.part &&
          !e.truncated &&
          (e.content === block.content ||
            (Number(e.startLine) <= Number(block.startLine) &&
              Number(e.endLine) >= Number(block.endLine))),
      );
      if (!existing) excerpts.push(block);
      verified.set(existing ?? block, block === implementation ? 5 : 2);
    }
  }
  let selectionAdvice: Record<string, unknown> | undefined;
  const runner = promoteContextExcerpt(
    excerpts,
    rankedFiles,
    params.query as string,
    lexical.terms,
    params.api_version === 1
      ? undefined
      : {
          verified,
          symbols,
          edges: relationships,
          bias: historyBias(history, sourceSnapshots, symbols, relationships),
          ...(process.env.ONTOINDEX_BLOCK_RANKING === '1'
            ? {
                assess: (best: Record<string, unknown>, score: number, gap: number | undefined) => {
                  if (
                    (score < 5 || (gap !== undefined && gap <= 2)) &&
                    typeof best.path === 'string'
                  )
                    selectionAdvice = {
                      confidence: 'low',
                      advice: 'Inspect the source before relying on this candidate.',
                      nextAction: { action: 'read', path: best.path, start_line: best.startLine },
                    };
                },
              }
            : {}),
        },
  );
  if (params.api_version !== 1 && excerpts.length) {
    const namedFiles = new Set(
      (
        (params.query as string).match(
          /[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)+|[\p{L}\p{N}_-]+\.[\p{L}\p{N}_-]+/gu,
        ) ?? []
      ).map((name) => name.replace(/^\.\//, '').toLowerCase()),
    );
    const explicit = excerpts.findIndex((item) => {
      const file = String(item.path ?? '').toLowerCase();
      return (
        !item.part &&
        !item.truncated &&
        (namedFiles.has(file) || namedFiles.has(file.split('/').pop() ?? ''))
      );
    });
    if (explicit > 0) excerpts.unshift(excerpts.splice(explicit, 1)[0]);
    const first = excerpts[0];
    const index = rankedFiles.findIndex((f) => f.path === first.path);
    if (index < 0 && typeof first.path === 'string') {
      rankedFiles.splice(Math.min(2, rankedFiles.length), 0, {
        path: first.path,
        source: first.source,
        reason: 'Contains selected source evidence.',
      });
    } else if (index >= 3) {
      rankedFiles.splice(2, 0, ...rankedFiles.splice(index, 1));
    }
    rankedFiles.forEach((f, i) => {
      f.rank = i + 1;
    });
    if (
      handler &&
      first.path === handler.path &&
      typeof first.content === 'string' &&
      'window' in lexical &&
      lexical.window &&
      first.content.split('\n').includes(lexical.window.anchor + ': ' + lexical.window.text)
    ) {
      excerpts.splice(1, 0, handler);
    } else {
      const index = selectCaller(excerpts, symbols, relationships, lexical.terms);
      const rankedFileExcerpt =
        first.path === rankedFiles[0]?.path
          ? -1
          : excerpts.findIndex(
              (item, position) =>
                position > 0 &&
                item.path === rankedFiles[0]?.path &&
                !item.part &&
                !item.truncated &&
                typeof item.content === 'string' &&
                item.content.trim().length > 0,
            );
      if (
        invocation &&
        (index < 0 || excerpts[index].path === first.path) &&
        'invocation' in lexical &&
        lexical.invocation &&
        first.path === implementation?.path &&
        !first.part &&
        !first.truncated &&
        typeof first.content === 'string' &&
        declaredName(first.content) === lexical.invocation.name
      ) {
        excerpts.splice(1, 0, invocation);
      } else if (index > 0) {
        const caller = takeCaller(excerpts, index);
        excerpts.splice(1, 0, caller);
      } else if (
        dependencies?.path === first.path &&
        dependencies &&
        Number(dependencies.endLine) < Number(first.startLine)
      ) {
        excerpts.splice(1, 0, dependencies);
      } else if (rankedFileExcerpt > 0) {
        const [selected] = excerpts.splice(rankedFileExcerpt, 1);
        excerpts.splice(1, 0, {
          ...selected,
          ...(selected.reason ? { originalReason: selected.reason } : {}),
          reason: RANKED_FILE_REASON,
        });
      } else if (
        runner &&
        typeof runner.content === 'string' &&
        Buffer.byteLength(runner.content) <= 760
      ) {
        excerpts.splice(excerpts.indexOf(runner), 1);
        excerpts.splice(1, 0, {
          ...runner,
          reason: ALTERNATIVE_REASON,
          ...(process.env.ONTOINDEX_BLOCK_RANKING === '1'
            ? { nextAction: { action: 'read', path: runner.path, start_line: runner.startLine } }
            : {}),
        });
      }
    }
    const second = excerpts[1];
    const hint = 'window' in lexical ? lexical.window : undefined;
    const coversSymbol = (excerpt: Record<string, unknown>, symbol: Record<string, unknown>) =>
      excerpt.path === symbol.path &&
      Number(symbol.startLine) <= Number(excerpt.endLine) &&
      Number(symbol.endLine) >= Number(excerpt.startLine);
    const connectedPair =
      second &&
      relationships.some((edge) => {
        if (String(edge.type).toLowerCase() !== 'calls') return false;
        const from = symbols.find((symbol) => symbol.uid === edge.fromUid);
        const to = symbols.find((symbol) => symbol.uid === edge.uid);
        return (
          from &&
          to &&
          ((coversSymbol(first, from) && coversSymbol(second, to)) ||
            (coversSymbol(first, to) && coversSymbol(second, from)))
        );
      });
    const protectedPair =
      namedFiles.size > 0 ||
      Boolean(
        second &&
        (connectedPair ||
          (pairedReason(second.reason) && second.reason !== RANKED_FILE_REASON) ||
          second.calledByUid ||
          second.callsUid ||
          second.relatedUid ||
          first.calledByUid ||
          first.callsUid ||
          first.relatedUid),
      );
    const selectedLexical = selectLexicalCompanion(excerpts, implementation, hint, protectedPair);
    const identifiers = ((params.query as string).match(/\b[A-Za-z_$][\w$]*\b/g) ?? []).filter(
      (name) => /[a-z\d][A-Z]|_/.test(name),
    );
    const requestedFirst = identifiers.some(
      (name) =>
        String(first.content ?? '').includes(name) && !String(second?.content ?? '').includes(name),
    );
    if (!selectedLexical)
      preferRuleDefinition(excerpts, lexical.terms, protectedPair || requestedFirst);
    const changedLead = excerpts[0] !== first;
    // Keep graph endpoints and adjacent call-site evidence intact. Choose a
    // stronger range only after file ranking and companion selection.
    const previous = excerpts[0];
    if (
      guidedSources &&
      typeof previous.path === 'string' &&
      !previous.part &&
      !previous.truncated &&
      !previous.calledByUid &&
      !previous.callsUid &&
      !previous.relatedUid &&
      !connectedPair &&
      !second?.calledByUid &&
      !second?.callsUid &&
      !second?.relatedUid &&
      !isCompanion(excerpts[1]?.reason)
    ) {
      const sample = guidedSources.get(previous.path);
      const block =
        sample &&
        Number(previous.endLine) <= sample.length &&
        guidedWindow(
          previous.path,
          sample,
          params.query as string,
          lexical.terms,
          symbols,
          String(previous.content ?? ''),
        );
      if (block && block.content !== previous.content) {
        const [displaced] = excerpts.splice(0, 1, {
          path: previous.path,
          source: previous.source,
          ...(previous.indexedCommit ? { indexedCommit: previous.indexedCommit } : {}),
          reason: WINDOW_REASON,
          ...block,
        });
        excerpts.splice(pairedReason(excerpts[1]?.reason) ? 2 : 1, 0, displaced);
      }
    }
    excerpts.splice(0, excerpts.length, ...dedupeContextExcerpts(excerpts));
    const lead = excerpts[0];
    if (changedLead && lead && typeof lead.path === 'string') {
      const position = rankedFiles.findIndex((file) => file.path === lead.path);
      if (position < 0)
        rankedFiles.splice(Math.min(2, rankedFiles.length), 0, {
          path: lead.path,
          source: lead.source,
          reason: 'Contains selected source evidence.',
        });
      else if (position >= 3) rankedFiles.splice(2, 0, ...rankedFiles.splice(position, 1));
      rankedFiles.forEach((file, i) => {
        file.rank = i + 1;
      });
    }
    const companion = excerpts[1];
    if (companion && pairedReason(companion.reason) && typeof companion.path === 'string') {
      const position = rankedFiles.findIndex((file) => file.path === companion.path);
      if (position < 0) {
        rankedFiles.splice(Math.min(4, rankedFiles.length), 0, {
          path: companion.path,
          source: companion.source,
          reason: 'Contains selected source evidence.',
        });
      } else if (position >= 5) {
        rankedFiles.splice(4, 0, ...rankedFiles.splice(position, 1));
      }
      rankedFiles.forEach((file, i) => {
        file.rank = i + 1;
      });
    }
  }
  return {
    version: 1,
    action: 'context',
    query: params.query,
    searchTerms: lexical.terms,
    graph: {
      status: graphStatus,
      readMode: params.read_mode ?? 'workspace',
      ...(committedSource
        ? { indexedCommit: committedSource.commit, generationId: committedSource.generationId }
        : repo.lastCommit
          ? { indexedCommit: repo.lastCommit }
          : {}),
      ...(params.read_mode === 'committed'
        ? {
            source: committedSource ? 'committed-index' : 'unverified-indexed-source',
            sourceProvenance: committedSource ? 'commit' : 'unverified',
          }
        : { source: 'prepared-workspace' }),
    },
    capabilities: {
      graph: graphStatus,
      embeddings: embeddingUnavailable ? 'unavailable' : (embeddingDiagnostic?.status ?? 'unknown'),
      embeddingsRequired: false,
      ...(embeddingDiagnostic?.reason ? { embeddingsReason: embeddingDiagnostic.reason } : {}),
      ...(report.retrievalDiagnostics?.lanes
        ? {
            retrievalSources: report.retrievalDiagnostics.lanes
              .filter((lane) => lane.executed)
              .map((lane) => lane.name),
          }
        : {}),
      ...(params.api_version !== 1 && report.retrievalDiagnostics?.graph
        ? {
            retrievalGraph: {
              status: report.retrievalDiagnostics.graph.status,
              mergeRankingChanged: report.retrievalDiagnostics.graph.impacted,
              nonzeroContributionCount: report.retrievalDiagnostics.graph.nonzeroContributionCount,
            },
          }
        : {}),
    },
    ...(!scope && params.api_version !== 1 && report.retrievalDiagnostics
      ? params.force_read
        ? { retrievalDiagnostics: report.retrievalDiagnostics }
        : report.retrievalDiagnostics.lanes || report.retrievalDiagnostics.embeddings
          ? { diagnosticsHint: 'Use force_read: true for retrieval diagnostics.' }
          : {}
      : {}),
    topProcesses: report.topProcesses.map((process, index) => ({
      name: process.name,
      rank: index + 1,
      reason: `Ranked process for the query; retrieval score ${process.relevanceScore}.`,
      keySymbols: process.keySymbols,
    })),
    files: rankedFiles,
    symbols: orderedSymbols,
    relationships: orderedRelationships,
    tests: prioritizeMatchingTest(
      dedupeRecords(tests, (row) => `${row.path}`),
      lexical.tests,
      rankedFiles[0]?.path,
    ),
    excerpts,
    ...(selectionAdvice ? { selectionAdvice } : {}),
    warnings: uniqueStrings(warnings),
    truncation: {
      files: Math.max(0, candidateFiles.size - files.length),
      symbols: Math.max(0, report.topSymbols.length - symbols.length),
      relationships: 0,
      tests: 0,
      excerpts: Math.max(0, symbols.length - excerpts.length),
      relationshipLimitReached: false,
    },
  };
}

async function prepareAnchors(snapshot: ReadSnapshot, params: ContextParams): Promise<void> {
  if (!params.anchored) return;
  if (snapshot.binary || (params.expected_sha256 && snapshot.sha256 !== params.expected_sha256)) {
    await removeReadSnapshot(snapshot);
    throw new Error(
      snapshot.binary
        ? 'Anchors require text source.'
        : 'SOURCE_CHANGED: re-read current source before editing.',
    );
  }
  snapshot.anchored = true;
}

async function buildFullRead(
  repo: ContextRepo,
  repoPath: string,
  params: ContextParams,
  runtime: ContextRuntime,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
  existingSnapshot?: ReadSnapshot,
): Promise<Record<string, unknown>> {
  const snapshot =
    existingSnapshot ??
    (params.read_mode === 'committed'
      ? await createCommittedReadSnapshot(repo, repoPath, params.path as string, runtime)
      : await createWorkspaceReadSnapshot(repoPath, params.path as string));
  await prepareAnchors(snapshot, params);
  snapshot.activeReaders += 1;
  touchReadSnapshot(snapshot);
  let redundant = false;
  try {
    const known = matchingReadReceipt(snapshot, params);
    if (known) {
      redundant = true;
      return unchangedRead(known, params, budget, requestedBytes, requestedTokens);
    }
    prepareReadReceipt(snapshot, params);
    return await buildFullReadPage(
      snapshot,
      {
        snapshotId: snapshot.id,
        kind: snapshot.binary ? 'binary' : 'text',
        byteOffset: 0,
        line: 1,
        partIndex: 0,
        partByteOffset: 0,
        linePartCount: 0,
      },
      budget,
      requestedBytes,
      requestedTokens,
    );
  } finally {
    snapshot.activeReaders = Math.max(0, snapshot.activeReaders - 1);
    if (redundant) await removeReadSnapshot(snapshot);
    else touchReadSnapshot(snapshot);
  }
}

function prepareReadReceipt(snapshot: ReadSnapshot, params: ContextParams): void {
  if (params.track_reads || params.known_read_receipt) {
    snapshot.pendingReceipt = `ctx-read-receipt-v1-${randomUUID()}`;
  }
  if (params.known_read_receipt) {
    snapshot.repeatNotice =
      'The prior read receipt could not be reused for this source and scope; current source is returned.';
  }
}

function matchingReadReceipt(
  snapshot: ReadSnapshot,
  params: ContextParams,
): ReadSnapshot | undefined {
  if (!params.known_read_receipt || params.force_read) return undefined;
  const known = readSnapshots.get(readReceipts.get(params.known_read_receipt) ?? '');
  if (
    !known ||
    known.issuedReceipt !== params.known_read_receipt ||
    (known.activeReaders === 0 && known.lastAccessAt + SNAPSHOT_TTL_MS <= Date.now()) ||
    known.repoPath !== snapshot.repoPath ||
    known.filePath !== snapshot.filePath ||
    known.source !== snapshot.source ||
    known.indexedCommit !== snapshot.indexedCommit ||
    known.sha256 !== snapshot.sha256 ||
    known.binary !== snapshot.binary
  )
    return undefined;
  const oldPlan = known.readPlan;
  const newPlan = snapshot.readPlan;
  if (Boolean(oldPlan) !== Boolean(newPlan)) return undefined;
  if (
    oldPlan &&
    newPlan &&
    (oldPlan.selector !== newPlan.selector ||
      oldPlan.startByte !== newPlan.startByte ||
      oldPlan.endByte !== newPlan.endByte)
  )
    return undefined;
  touchReadSnapshot(known);
  return known;
}

function unchangedRead(
  known: ReadSnapshot,
  params: ContextParams,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
  automatic = false,
): Record<string, unknown> {
  const result = {
    ...readSnapshotEnvelope(
      known,
      known.readPlan?.format ?? 'full',
      known.source === 'committed-index' ? 'committed' : 'workspace',
    ),
    status: 'unchanged',
    readReceipt: params.known_read_receipt,
    ...(known.readPlan
      ? {
          symbol: known.readPlan.symbol,
          range: { startLine: known.readPlan.startLine, endLine: known.readPlan.endLine },
        }
      : {}),
    repeatRead: {
      reused: true,
      originalAvailable: true,
      instruction: automatic
        ? 'Use force_read: true to read the original source again.'
        : 'Omit known_read_receipt to read the original source again.',
    },
    ...(known.binary ? { binaryChunks: [] } : { lines: [] }),
  };
  return fitPackageBudget(result, budget, requestedBytes, requestedTokens);
}

async function continueFullReadPage(
  repoPath: string,
  cursor: string,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
  compactForBatch = false,
): Promise<Record<string, unknown>> {
  const state = decodeReadPageCursor(cursor);
  const snapshot = readSnapshots.get(state.snapshotId);
  if (!snapshot)
    throw new Error(
      'Read continuation cursor is unknown or expired; call gn_context(action: "read") again.',
    );
  if (snapshot.repoPath !== repoPath)
    throw new Error('Read continuation cursor belongs to a different repository.');
  if ((snapshot.binary ? 'binary' : 'text') !== state.kind)
    throw new Error('Read continuation cursor does not match its source snapshot.');

  snapshot.activeReaders += 1;
  touchReadSnapshot(snapshot);
  try {
    return await buildFullReadPage(
      snapshot,
      state,
      budget,
      requestedBytes,
      requestedTokens,
      compactForBatch,
    );
  } finally {
    snapshot.activeReaders = Math.max(0, snapshot.activeReaders - 1);
    touchReadSnapshot(snapshot);
  }
}

// Hash the whole UTF-8 line (except LF) once, on its first part. Bound memory even for generated single-line files.
async function lineAnchor(input: FileHandle, start: number, end: number): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(8192);
  while (start < end) {
    const { bytesRead } = await input.read(buffer, 0, Math.min(end - start, buffer.length), start);
    if (!bytesRead) throw new Error('Incomplete source snapshot.');
    const data = buffer.subarray(0, bytesRead);
    const lf = data.indexOf(10);
    hash.update(lf < 0 ? data : data.subarray(0, lf));
    if (lf >= 0) break;
    start += bytesRead;
  }
  return hash.digest('hex').slice(0, 16);
}

async function buildFullReadPage(
  snapshot: ReadSnapshot,
  initialState: ReadPageCursorState,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
  compactForBatch = false,
): Promise<Record<string, unknown>> {
  const plan = snapshot.readPlan;
  const endByte = plan?.endByte ?? snapshot.byteLength;
  const endLine = plan?.endLine ?? snapshot.totalLines;
  const result: Record<string, unknown> = {
    version: 1,
    action: 'read',
    format: plan?.format ?? 'full',
    ...(snapshot.anchored ? { anchored: true } : {}),
    path: snapshot.filePath,
    provenance: {
      source: snapshot.source,
      sha256: snapshot.sha256,
      readMode: snapshot.source === 'committed-index' ? 'committed' : 'workspace',
      ...(snapshot.indexedCommit ? { indexedCommit: snapshot.indexedCommit } : {}),
    },
    snapshotId: snapshot.id,
    snapshotVersion: 1,
    totalLines: snapshot.totalLines,
    byteLength: snapshot.byteLength,
    binary: snapshot.binary,
    warnings: [
      ...(plan?.warnings ?? []),
      ...(snapshot.repeatNotice ? [snapshot.repeatNotice] : []),
    ],
    truncation: snapshot.binary
      ? { omittedBinaryChunks: 0 }
      : { omittedLines: 0, omittedLineParts: 0 },
    ...(plan ? { status: 'found', ...(plan.symbol ? { symbol: plan.symbol } : {}) } : {}),
    ...(snapshot.binary
      ? {
          status: 'binary',
          range: { startByte: initialState.byteOffset, endByte: initialState.byteOffset },
          binaryChunks: [],
        }
      : {
          range: {
            startLine: initialState.line,
            endLine: initialState.line,
            ...(plan
              ? {
                  source:
                    plan.format === 'symbol' ? 'indexed-symbol-range' : 'requested-line-range',
                }
              : {}),
          },
          lines: [],
        }),
  };

  // The enclosing batch already identifies the action and format. Keep source,
  // provenance, snapshot identity, warnings, truncation and the exact range.
  if (compactForBatch) {
    delete result.version;
    delete result.format;
    delete result.snapshotVersion;
    delete result.totalLines;
    delete result.byteLength;
    delete result.binary;
  }

  let page = fitPackageBudget(structuredClone(result), budget, requestedBytes, requestedTokens);
  let state = initialState;
  let returnedCount = 0;
  const input = state.byteOffset >= endByte ? undefined : await fs.open(snapshot.contentPath, 'r');
  try {
    while (input && state.byteOffset < endByte) {
      const next =
        state.kind === 'binary'
          ? await readNextBinaryChunk(input, snapshot, state)
          : await readNextTextPart(input, snapshot, state, endByte);
      if (!next) break;
      const hasMore = next.state.byteOffset < endByte;
      const candidate = structuredClone(page);
      const arrayName = snapshot.binary ? 'binaryChunks' : 'lines';
      const candidateItems = candidate[arrayName] as Array<Record<string, unknown>>;
      if (snapshot.anchored && state.partIndex === 0)
        next.value.hash = next.value.part
          ? await lineAnchor(input, state.byteOffset, endByte)
          : createHash('sha256')
              .update(next.value.text as string)
              .digest('hex')
              .slice(0, 16);
      candidateItems.push(next.value);
      // The internal cursor is replaced by the batch cursor before delivery.
      // Reserve a small marker here; keep the real cursor only in server state.
      if (hasMore)
        candidate.continuationCursor = compactForBatch ? 'batch' : encodeReadPageCursor(next.state);
      else delete candidate.continuationCursor;
      if (!hasMore && snapshot.pendingReceipt) candidate.readReceipt = snapshot.pendingReceipt;
      setReadPageTruncation(candidate, snapshot, next.state, hasMore, endLine);
      updateReadRange(candidate);

      const completeCandidate = structuredClone(candidate);
      const fitted = fitPackageBudget(candidate, budget, requestedBytes, requestedTokens);
      const fittedCount = Array.isArray(fitted[arrayName]) ? fitted[arrayName].length : 0;
      if (fittedCount !== returnedCount + 1) {
        if (returnedCount === 0) {
          const minimum = completeCandidate;
          minimum.budget = {
            requestedBytes,
            requestedTokens,
            effectiveBytes: budget,
            estimatedTokens: 0,
            returnedBytes: 0,
            truncated: hasMore,
          };
          const minimumBytes = Buffer.byteLength(JSON.stringify(minimum), 'utf8');
          throw new Error(
            `The first source item cannot fit within budget_bytes=${budget}; its minimum response is ${minimumBytes} bytes.`,
          );
        }
        break;
      }
      page = fitted;
      state = next.state;
      returnedCount = fittedCount;
      if (!hasMore) break;
    }
  } finally {
    await input?.close();
  }

  if (state.byteOffset < endByte && returnedCount === 0)
    throw new Error(`The next source item cannot fit within budget_bytes=${budget}.`);
  if (state.byteOffset < endByte) page.continuationCursor = encodeReadPageCursor(state);
  else {
    delete page.continuationCursor;
    if (snapshot.pendingReceipt && !page.readReceipt) {
      page.readReceipt = snapshot.pendingReceipt;
      page = fitPackageBudget(page, budget, requestedBytes, requestedTokens);
    }
    if (snapshot.pendingReceipt && page.readReceipt === snapshot.pendingReceipt) {
      snapshot.issuedReceipt = snapshot.pendingReceipt;
      readReceipts.set(snapshot.pendingReceipt, snapshot.id);
    }
  }
  setReadPageTruncation(page, snapshot, state, state.byteOffset < endByte, endLine);
  const budgetInfo = asRecord(page.budget);
  if (budgetInfo) budgetInfo.truncated = state.byteOffset < endByte;
  updateReadRange(page);
  if (!compactForBatch) updateBudgetMetrics(page);
  touchReadSnapshot(snapshot);
  return page;
}

function setReadPageTruncation(
  page: Record<string, unknown>,
  snapshot: ReadSnapshot,
  state: ReadPageCursorState,
  hasMore: boolean,
  endLine = snapshot.totalLines,
): void {
  const truncation = asRecord(page.truncation);
  if (!truncation) return;
  if (snapshot.binary) {
    truncation.omittedBinaryChunks = Math.ceil(
      Math.max(0, snapshot.byteLength - state.byteOffset) / SOURCE_LINE_PART_BYTES,
    );
  } else if (hasMore && state.partIndex > 0) {
    truncation.omittedLines = Math.max(0, endLine - state.line);
    truncation.omittedLineParts = Math.max(0, state.linePartCount - state.partIndex);
  } else {
    truncation.omittedLines = hasMore ? Math.max(0, endLine - state.line + 1) : 0;
    truncation.omittedLineParts = 0;
  }
}

async function readNextTextPart(
  input: FileHandle,
  snapshot: ReadSnapshot,
  state: ReadPageCursorState,
  byteLength = snapshot.byteLength,
  countParts = true,
): Promise<{ value: Record<string, unknown>; state: ReadPageCursorState } | undefined> {
  if (state.byteOffset >= byteLength) return undefined;
  const lookahead = Buffer.alloc(SOURCE_LINE_PART_BYTES + 4);
  const { bytesRead } = await input.read(
    lookahead,
    0,
    Math.min(lookahead.byteLength, byteLength - state.byteOffset),
    state.byteOffset,
  );
  if (bytesRead === 0) return undefined;

  const newlineOffset = lookahead.indexOf(0x0a, 0);
  const availableLineBytes = newlineOffset >= 0 ? newlineOffset : bytesRead;
  let partBytes = Math.min(SOURCE_LINE_PART_BYTES, availableLineBytes);
  if (partBytes < availableLineBytes) {
    while (partBytes > 0 && isUtf8ContinuationByte(lookahead[partBytes])) partBytes -= 1;
  }
  const lineEndsHere = newlineOffset >= 0 && newlineOffset === partBytes;
  const endsAtEof = state.byteOffset + partBytes >= byteLength;
  const nextByteIsNewline = !lineEndsHere && partBytes < bytesRead && lookahead[partBytes] === 0x0a;
  const continues = !lineEndsHere && !nextByteIsNewline && !endsAtEof;
  const text = lookahead.subarray(0, partBytes).toString('utf8');
  const isPart = state.partIndex > 0 || continues;
  const value: Record<string, unknown> = {
    line: state.line,
    text,
    ...(isPart
      ? {
          part: {
            index: state.partIndex,
            byteOffset: state.partByteOffset,
            continues,
          },
        }
      : {}),
  };

  if (lineEndsHere || nextByteIsNewline) {
    return {
      value,
      state: {
        ...state,
        byteOffset: state.byteOffset + partBytes + 1,
        line: state.line + 1,
        partIndex: 0,
        partByteOffset: 0,
        linePartCount: 0,
      },
    };
  }
  if (continues) {
    const linePartCount =
      countParts && state.partIndex === 0
        ? await countLineParts(input, state.byteOffset, byteLength)
        : state.linePartCount;
    return {
      value,
      state: {
        ...state,
        byteOffset: state.byteOffset + partBytes,
        partIndex: state.partIndex + 1,
        partByteOffset: state.partByteOffset + partBytes,
        linePartCount,
      },
    };
  }
  return {
    value,
    state: {
      ...state,
      byteOffset: byteLength,
      line: state.line + 1,
      partIndex: 0,
      partByteOffset: 0,
      linePartCount: 0,
    },
  };
}

async function readNextBinaryChunk(
  input: FileHandle,
  snapshot: ReadSnapshot,
  state: ReadPageCursorState,
): Promise<{ value: Record<string, unknown>; state: ReadPageCursorState } | undefined> {
  if (state.byteOffset >= snapshot.byteLength) return undefined;
  const size = Math.min(SOURCE_LINE_PART_BYTES, snapshot.byteLength - state.byteOffset);
  const bytes = Buffer.alloc(size);
  const { bytesRead } = await input.read(bytes, 0, size, state.byteOffset);
  if (bytesRead === 0) return undefined;
  return {
    value: {
      index: Math.floor(state.byteOffset / SOURCE_LINE_PART_BYTES),
      byteOffset: state.byteOffset,
      base64: bytes.subarray(0, bytesRead).toString('base64'),
    },
    state: { ...state, byteOffset: state.byteOffset + bytesRead },
  };
}

async function countLineParts(
  input: FileHandle,
  startOffset: number,
  byteLength: number,
): Promise<number> {
  const buffer = Buffer.alloc(64 * 1024);
  let position = startOffset;
  let partBytes = 0;
  let parts = 0;
  let continuationBytes = 0;
  while (position < byteLength) {
    const { bytesRead } = await input.read(
      buffer,
      0,
      Math.min(buffer.byteLength, byteLength - position),
      position,
    );
    if (bytesRead === 0) break;
    for (let index = 0; index < bytesRead; index += 1) {
      const byte = buffer[index];
      if (byte === 0x0a) return parts + 1;
      if (continuationBytes > 0) {
        continuationBytes -= 1;
        continue;
      }
      const characterBytes = utf8CharacterWidth(byte);
      if (partBytes > 0 && partBytes + characterBytes > SOURCE_LINE_PART_BYTES) {
        parts += 1;
        partBytes = 0;
      }
      partBytes += characterBytes;
      continuationBytes = characterBytes - 1;
    }
    position += bytesRead;
  }
  return position > startOffset ? parts + 1 : 0;
}

interface SnapshotLineRange {
  start: number;
  contentEnd: number;
  nextOffset: number;
}

async function findSnapshotLineRange(
  input: FileHandle,
  snapshot: ReadSnapshot,
  firstLine: number,
  lastLine: number,
): Promise<{ startByte: number; endByte: number } | undefined> {
  const { byteLength } = snapshot;
  if (
    firstLine < 1 ||
    lastLine < firstLine ||
    lastLine > Number.MAX_SAFE_INTEGER ||
    byteLength === 0
  )
    return undefined;
  let low = 0;
  let high = snapshot.lineCheckpoints.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (snapshot.lineCheckpoints[mid].line <= firstLine) low = mid + 1;
    else high = mid;
  }
  const checkpoint = snapshot.lineCheckpoints[Math.max(0, low - 1)] ?? { line: 1, offset: 0 };
  let line = checkpoint.line;
  let startByte = firstLine === line ? checkpoint.offset : undefined;
  const buffer = Buffer.alloc(64 * 1024);
  let position = checkpoint.offset;
  while (position < byteLength) {
    const { bytesRead } = await input.read(
      buffer,
      0,
      Math.min(buffer.byteLength, byteLength - position),
      position,
    );
    if (bytesRead === 0) break;
    countContext('rangeBytes', bytesRead);
    for (let index = 0; index < bytesRead; index += 1) {
      if (buffer[index] !== 0x0a) continue;
      const afterNewline = position + index + 1;
      if (line === lastLine && startByte !== undefined) return { startByte, endByte: afterNewline };
      line += 1;
      if (line === firstLine) startByte = afterNewline;
    }
    position += bytesRead;
  }
  if (line === lastLine && startByte !== undefined) return { startByte, endByte: byteLength };
  return undefined;
}

async function readSnapshotLines(
  snapshot: ReadSnapshot,
  firstLine: number,
  lastLine: number,
  maxPartsPerLine: number,
): Promise<{ lines: Array<Record<string, unknown>>; truncated: boolean }> {
  if (lastLine < firstLine || firstLine < 1) return { lines: [], truncated: false };
  const input = await fs.open(snapshot.contentPath, 'r');
  try {
    const range = await findSnapshotLineRange(input, snapshot, firstLine, lastLine);
    if (!range) return { lines: [], truncated: false };
    let state: ReadPageCursorState = {
      snapshotId: snapshot.id,
      kind: 'text',
      byteOffset: range.startByte,
      line: firstLine,
      partIndex: 0,
      partByteOffset: 0,
      linePartCount: 0,
    };
    const lines: Array<Record<string, unknown>> = [];
    let truncated = false;
    let partsOnLine = 0;
    while (state.byteOffset < range.endByte) {
      const next = await readNextTextPart(input, snapshot, state, range.endByte, false);
      if (!next) break;
      const part = asRecord(next.value.part);
      const partIndex = typeof part?.index === 'number' ? part.index : 0;
      if (partIndex >= maxPartsPerLine) {
        truncated = true;
        const remainder = await readLineRange(input, next.state.byteOffset, range.endByte);
        state = {
          ...next.state,
          byteOffset: remainder?.nextOffset ?? range.endByte,
          line: next.state.line + 1,
          partIndex: 0,
          partByteOffset: 0,
          linePartCount: 0,
        };
        partsOnLine = 0;
        continue;
      }
      lines.push(next.value);
      if (next.state.line === state.line) partsOnLine += 1;
      else partsOnLine = 0;
      state = next.state;
      if (partsOnLine > maxPartsPerLine)
        throw new Error('Excerpt reader exceeded its per-line part limit.');
    }
    return { lines, truncated };
  } finally {
    await input.close();
  }
}

async function buildSnapshotDiffPage(
  repoPath: string,
  snapshotId: string,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
): Promise<Record<string, unknown>> {
  pruneSnapshots();
  const base = readSnapshots.get(snapshotId);
  if (!base)
    throw new Error('Read snapshot is unknown or expired; call gn_context(action: "read") again.');
  if (base.repoPath !== repoPath)
    throw new Error('Read snapshot belongs to a different repository.');
  base.activeReaders += 1;
  touchReadSnapshot(base);
  let current: ReadSnapshot | undefined;
  let deleteCurrent = false;
  try {
    let deleted = false;
    try {
      current = await createWorkspaceReadSnapshot(repoPath, base.filePath);
    } catch (error) {
      if (
        !/outside the repository or does not exist|not found|no such file/i.test(errorText(error))
      )
        throw error;
      deleted = true;
      current = await createEmptyWorkspaceReadSnapshot(repoPath, base.filePath);
    }
    current.activeReaders += 1;
    touchReadSnapshot(current);
    try {
      if (!deleted && current.sha256 === base.sha256) {
        deleteCurrent = true;
        return fitSnapshotDiffEnvelope(
          snapshotDiffEnvelope(base, current, deleted, false, [], {
            files: 0,
            changeLines: 0,
            removedLines: 0,
            addedLines: 0,
          }),
          budget,
          requestedBytes,
          requestedTokens,
        );
      }
      if (base.binary || current.binary) {
        deleteCurrent = true;
        const file: Record<string, unknown> = {
          path: base.filePath,
          status: deleted ? 'deleted' : 'modified',
          binary: true,
          previousSha256: base.sha256,
          ...(!deleted ? { currentSha256: current.sha256 } : {}),
        };
        return fitSnapshotDiffEnvelope(
          snapshotDiffEnvelope(base, current, deleted, true, [file], {
            files: 0,
            changeLines: 0,
            removedLines: 0,
            addedLines: 0,
          }),
          budget,
          requestedBytes,
          requestedTokens,
        );
      }

      const ranges = await locateTextDiff(base, current);
      const [totalRemovedParts, totalAddedParts] = await Promise.all([
        countRangeParts(base, ranges.beforeStartByte, ranges.beforeEndByte),
        countRangeParts(current, ranges.afterStartByte, ranges.afterEndByte),
      ]);
      if (totalRemovedParts === 0 && totalAddedParts === 0) {
        deleteCurrent = true;
        return fitSnapshotDiffEnvelope(
          snapshotDiffEnvelope(
            base,
            current,
            deleted,
            true,
            [
              {
                path: base.filePath,
                status: deleted ? 'deleted' : 'modified',
                beforeRange: ranges.beforeRange,
                afterRange: ranges.afterRange,
                removed: [],
                added: [],
              },
            ],
            { files: 0, changeLines: 0, removedLines: 0, addedLines: 0 },
          ),
          budget,
          requestedBytes,
          requestedTokens,
        );
      }
      const initialState = createInitialSnapshotDiffState(
        base,
        current,
        deleted,
        ranges,
        totalRemovedParts,
        totalAddedParts,
      );
      current.snapshotDiffPlan = snapshotDiffPlan(initialState);
      const result = await emitSnapshotDiffPage(
        base,
        current,
        initialState,
        budget,
        requestedBytes,
        requestedTokens,
      );
      // The MCP boundary may need to refit this page against its serialized envelope.
      // Retain the immutable snapshot until that decision or the normal idle expiry.
      deleteCurrent = false;
      return result;
    } catch (error) {
      deleteCurrent = true;
      throw error;
    } finally {
      current.activeReaders = Math.max(0, current.activeReaders - 1);
      touchReadSnapshot(current);
    }
  } finally {
    base.activeReaders = Math.max(0, base.activeReaders - 1);
    touchReadSnapshot(base);
    if (deleteCurrent && current) await removeReadSnapshot(current);
  }
}

async function continueSnapshotDiffPage(
  repoPath: string,
  cursor: string,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
): Promise<Record<string, unknown>> {
  const state = decodeSnapshotDiffCursor(cursor);
  const base = readSnapshots.get(state.baseSnapshotId);
  const current = readSnapshots.get(state.currentSnapshotId);
  if (!base || !current)
    throw new Error('Snapshot diff continuation is unknown or expired; rerun read before changes.');
  if (base.repoPath !== repoPath || current.repoPath !== repoPath)
    throw new Error('Snapshot diff continuation belongs to a different repository.');
  if (base.filePath !== current.filePath || current.source !== 'working-tree')
    throw new Error('Snapshot diff continuation does not match its source files.');
  validateSnapshotDiffState(state, base, current);

  base.activeReaders += 1;
  current.activeReaders += 1;
  touchReadSnapshot(base);
  touchReadSnapshot(current);
  let deleteCurrent = false;
  try {
    const result = await emitSnapshotDiffPage(
      base,
      current,
      state,
      budget,
      requestedBytes,
      requestedTokens,
    );
    deleteCurrent = false;
    return result;
  } finally {
    base.activeReaders = Math.max(0, base.activeReaders - 1);
    current.activeReaders = Math.max(0, current.activeReaders - 1);
    touchReadSnapshot(base);
    touchReadSnapshot(current);
    if (deleteCurrent) await removeReadSnapshot(current);
  }
}

async function createEmptyWorkspaceReadSnapshot(
  repoPath: string,
  filePath: string,
): Promise<ReadSnapshot> {
  async function* emptySource(): AsyncGenerator<Buffer> {}
  return createReadSnapshotFromStream(repoPath, filePath, emptySource(), 'working-tree', 0);
}

function snapshotDiffEnvelope(
  base: ReadSnapshot,
  current: ReadSnapshot,
  deleted: boolean,
  changed: boolean,
  files: Array<Record<string, unknown>>,
  truncation: Record<string, number>,
): Record<string, unknown> {
  return {
    version: 1,
    action: 'changes',
    source: 'read-snapshot',
    base: {
      snapshotId: base.id,
      path: base.filePath,
      source: base.source,
      sha256: base.sha256,
      ...(base.indexedCommit ? { indexedCommit: base.indexedCommit } : {}),
    },
    current: {
      path: base.filePath,
      status: deleted ? 'deleted' : 'present',
      source: 'working-tree',
      ...(!deleted ? { sha256: current.sha256 } : {}),
    },
    changed,
    files,
    warnings: [],
    truncation,
  };
}

function fitSnapshotDiffEnvelope(
  result: Record<string, unknown>,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
): Record<string, unknown> {
  const fitted = fitPackageBudget(result, budget, requestedBytes, requestedTokens);
  updateBudgetMetrics(fitted);
  return fitted;
}

interface TextDiffRanges {
  prefixLines: number;
  suffixLines: number;
  beforeStartByte: number;
  beforeEndByte: number;
  afterStartByte: number;
  afterEndByte: number;
  beforeRange: { startLine: number; endLine: number };
  afterRange: { startLine: number; endLine: number };
}

async function locateTextDiff(base: ReadSnapshot, current: ReadSnapshot): Promise<TextDiffRanges> {
  const before = await fs.open(base.contentPath, 'r');
  const after = await fs.open(current.contentPath, 'r');
  try {
    const beforeScanBuffer = Buffer.alloc(64 * 1024);
    const afterScanBuffer = Buffer.alloc(64 * 1024);
    const beforeCompareBuffer = Buffer.alloc(64 * 1024);
    const afterCompareBuffer = Buffer.alloc(64 * 1024);
    let beforeOffset = 0;
    let afterOffset = 0;
    let prefixLines = 0;
    const maximumPrefix = Math.min(base.totalLines, current.totalLines);
    while (prefixLines < maximumPrefix) {
      const beforeLine = await readLineRange(
        before,
        beforeOffset,
        base.byteLength,
        beforeScanBuffer,
      );
      const afterLine = await readLineRange(
        after,
        afterOffset,
        current.byteLength,
        afterScanBuffer,
      );
      if (
        !beforeLine ||
        !afterLine ||
        !(await lineRangesEqual(
          before,
          beforeLine,
          after,
          afterLine,
          beforeCompareBuffer,
          afterCompareBuffer,
        ))
      )
        break;
      prefixLines += 1;
      beforeOffset = beforeLine.nextOffset;
      afterOffset = afterLine.nextOffset;
    }

    let suffixLines = 0;
    let beforeSuffixStart = base.byteLength;
    let afterSuffixStart = current.byteLength;
    const beforeReverseBuffer = Buffer.alloc(64 * 1024);
    const afterReverseBuffer = Buffer.alloc(64 * 1024);
    const beforeFinalByte = Buffer.alloc(1);
    const afterFinalByte = Buffer.alloc(1);
    const maximumSuffix = Math.min(base.totalLines - prefixLines, current.totalLines - prefixLines);
    while (suffixLines < maximumSuffix) {
      const beforeLine = await readPreviousLineRange(
        before,
        beforeSuffixStart,
        beforeOffset,
        beforeReverseBuffer,
        beforeFinalByte,
      );
      const afterLine = await readPreviousLineRange(
        after,
        afterSuffixStart,
        afterOffset,
        afterReverseBuffer,
        afterFinalByte,
      );
      if (
        !beforeLine ||
        !afterLine ||
        !(await lineRangesEqual(
          before,
          beforeLine,
          after,
          afterLine,
          beforeCompareBuffer,
          afterCompareBuffer,
        ))
      )
        break;
      suffixLines += 1;
      beforeSuffixStart = beforeLine.start;
      afterSuffixStart = afterLine.start;
    }

    return {
      prefixLines,
      suffixLines,
      beforeStartByte: beforeOffset,
      beforeEndByte: beforeSuffixStart,
      afterStartByte: afterOffset,
      afterEndByte: afterSuffixStart,
      beforeRange: {
        startLine: prefixLines + 1,
        endLine: base.totalLines - suffixLines,
      },
      afterRange: {
        startLine: prefixLines + 1,
        endLine: current.totalLines - suffixLines,
      },
    };
  } finally {
    await Promise.all([before.close(), after.close()]);
  }
}

async function readLineRange(
  input: FileHandle,
  start: number,
  byteLength: number,
  buffer = Buffer.alloc(64 * 1024),
): Promise<SnapshotLineRange | undefined> {
  if (start >= byteLength) return undefined;
  let position = start;
  while (position < byteLength) {
    const { bytesRead } = await input.read(
      buffer,
      0,
      Math.min(buffer.byteLength, byteLength - position),
      position,
    );
    if (bytesRead === 0) break;
    const newline = buffer.indexOf(0x0a, 0);
    if (newline >= 0 && newline < bytesRead) {
      return {
        start,
        contentEnd: position + newline,
        nextOffset: position + newline + 1,
      };
    }
    position += bytesRead;
  }
  return { start, contentEnd: byteLength, nextOffset: byteLength };
}

async function readPreviousLineRange(
  input: FileHandle,
  end: number,
  lowerBound: number,
  buffer = Buffer.alloc(64 * 1024),
  finalByte = Buffer.alloc(1),
): Promise<SnapshotLineRange | undefined> {
  if (end <= lowerBound) return undefined;
  const originalEnd = end;
  let contentEnd = end;
  const finalRead = await input.read(finalByte, 0, 1, end - 1);
  if (finalRead.bytesRead === 1 && finalByte[0] === 0x0a) contentEnd -= 1;

  let position = contentEnd;
  let lineStart = lowerBound;
  while (position > lowerBound) {
    const chunkStart = Math.max(lowerBound, position - buffer.byteLength);
    const { bytesRead } = await input.read(buffer, 0, position - chunkStart, chunkStart);
    if (bytesRead === 0) break;
    for (let index = bytesRead - 1; index >= 0; index -= 1) {
      if (buffer[index] === 0x0a) {
        lineStart = chunkStart + index + 1;
        position = lowerBound;
        break;
      }
    }
    if (position === lowerBound) break;
    position = chunkStart;
  }
  return { start: lineStart, contentEnd, nextOffset: originalEnd };
}

async function lineRangesEqual(
  before: FileHandle,
  beforeRange: SnapshotLineRange,
  after: FileHandle,
  afterRange: SnapshotLineRange,
  beforeBuffer = Buffer.alloc(64 * 1024),
  afterBuffer = Buffer.alloc(64 * 1024),
): Promise<boolean> {
  const length = beforeRange.contentEnd - beforeRange.start;
  if (length !== afterRange.contentEnd - afterRange.start) return false;
  let compared = 0;
  while (compared < length) {
    const size = Math.min(beforeBuffer.byteLength, length - compared);
    const [beforeRead, afterRead] = await Promise.all([
      before.read(beforeBuffer, 0, size, beforeRange.start + compared),
      after.read(afterBuffer, 0, size, afterRange.start + compared),
    ]);
    if (beforeRead.bytesRead !== size || afterRead.bytesRead !== size) return false;
    if (!beforeBuffer.subarray(0, size).equals(afterBuffer.subarray(0, size))) return false;
    compared += size;
  }
  return true;
}

async function countRangeParts(
  snapshot: ReadSnapshot,
  start: number,
  end: number,
): Promise<number> {
  if (end <= start) return 0;
  const input = await fs.open(snapshot.contentPath, 'r');
  try {
    let position = start;
    let total = 0;
    let partBytes = 0;
    let partsInLine = 0;
    let lineHasBytes = false;
    let continuationBytes = 0;
    const buffer = Buffer.alloc(64 * 1024);
    while (position < end) {
      const { bytesRead } = await input.read(
        buffer,
        0,
        Math.min(buffer.byteLength, end - position),
        position,
      );
      if (bytesRead === 0) break;
      for (let index = 0; index < bytesRead; index += 1) {
        const byte = buffer[index];
        if (byte === 0x0a) {
          total += partsInLine + 1;
          partBytes = 0;
          partsInLine = 0;
          lineHasBytes = false;
          continuationBytes = 0;
          continue;
        }
        lineHasBytes = true;
        if (continuationBytes > 0) {
          continuationBytes -= 1;
          continue;
        }
        const characterBytes = utf8CharacterWidth(byte);
        if (partBytes > 0 && partBytes + characterBytes > SOURCE_LINE_PART_BYTES) {
          partsInLine += 1;
          partBytes = 0;
        }
        partBytes += characterBytes;
        continuationBytes = characterBytes - 1;
      }
      position += bytesRead;
    }
    if (lineHasBytes) total += partsInLine + 1;
    return total;
  } finally {
    await input.close();
  }
}

function createInitialSnapshotDiffState(
  base: ReadSnapshot,
  current: ReadSnapshot,
  deleted: boolean,
  ranges: TextDiffRanges,
  totalRemovedParts: number,
  totalAddedParts: number,
): SnapshotDiffCursorState {
  const phase = totalRemovedParts > 0 ? 'removed' : 'added';
  return {
    baseSnapshotId: base.id,
    currentSnapshotId: current.id,
    phase,
    deleted,
    prefixLines: ranges.prefixLines,
    suffixLines: ranges.suffixLines,
    beforeStartByte: ranges.beforeStartByte,
    beforeEndByte: ranges.beforeEndByte,
    afterStartByte: ranges.afterStartByte,
    afterEndByte: ranges.afterEndByte,
    totalRemovedParts,
    totalAddedParts,
    removedEmitted: 0,
    addedEmitted: 0,
    byteOffset: phase === 'removed' ? ranges.beforeStartByte : ranges.afterStartByte,
    line: ranges.prefixLines + 1,
    partIndex: 0,
    partByteOffset: 0,
    linePartCount: 0,
  };
}

function snapshotDiffPlan(state: SnapshotDiffCursorState): SnapshotDiffPlan {
  return {
    baseSnapshotId: state.baseSnapshotId,
    deleted: state.deleted,
    prefixLines: state.prefixLines,
    suffixLines: state.suffixLines,
    beforeStartByte: state.beforeStartByte,
    beforeEndByte: state.beforeEndByte,
    afterStartByte: state.afterStartByte,
    afterEndByte: state.afterEndByte,
    totalRemovedParts: state.totalRemovedParts,
    totalAddedParts: state.totalAddedParts,
  };
}

async function emitSnapshotDiffPage(
  base: ReadSnapshot,
  current: ReadSnapshot,
  initialState: SnapshotDiffCursorState,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
): Promise<Record<string, unknown>> {
  const file: Record<string, unknown> = {
    path: base.filePath,
    status: initialState.deleted ? 'deleted' : 'modified',
    beforeRange: {
      startLine: initialState.prefixLines + 1,
      endLine: base.totalLines - initialState.suffixLines,
    },
    afterRange: {
      startLine: initialState.prefixLines + 1,
      endLine: current.totalLines - initialState.suffixLines,
    },
    removed: [],
    added: [],
  };
  const result = snapshotDiffEnvelope(base, current, initialState.deleted, true, [file], {
    files: 0,
    changeLines: 0,
    removedLines: initialState.totalRemovedParts - initialState.removedEmitted,
    addedLines: initialState.totalAddedParts - initialState.addedEmitted,
  });
  let state: SnapshotDiffCursorState | undefined = hasMoreSnapshotDiff(initialState)
    ? initialState
    : undefined;
  if (state) result.continuationCursor = encodeSnapshotDiffCursor(state);
  let page = fitPackageBudget(structuredClone(result), budget, requestedBytes, requestedTokens);
  let returnedRemoved = 0;
  let returnedAdded = 0;
  let acceptedCount = 0;
  const before = await fs.open(base.contentPath, 'r');
  const after = await fs.open(current.contentPath, 'r');
  try {
    while (state) {
      const isRemoved = state.phase === 'removed';
      const source = isRemoved ? base : current;
      const input = isRemoved ? before : after;
      const endOffset = isRemoved ? state.beforeEndByte : state.afterEndByte;
      const readState: ReadPageCursorState = {
        snapshotId: source.id,
        kind: 'text',
        byteOffset: state.byteOffset,
        line: state.line,
        partIndex: state.partIndex,
        partByteOffset: state.partByteOffset,
        linePartCount: state.linePartCount,
      };
      const next = await readNextTextPart(input, source, readState, endOffset);
      if (!next)
        throw new Error(
          'Snapshot diff ended before its recorded line range; rerun read and changes.',
        );
      const nextState = advanceSnapshotDiffState(state, next.state);
      const candidate = structuredClone(page);
      const candidateFiles = candidate.files as Array<Record<string, unknown>>;
      const candidateFile = candidateFiles[0];
      const field = isRemoved ? 'removed' : 'added';
      const values = candidateFile[field] as unknown[];
      values.push(next.value.part ? next.value : next.value.text);
      if (nextState) candidate.continuationCursor = encodeSnapshotDiffCursor(nextState);
      else delete candidate.continuationCursor;
      setSnapshotDiffTruncation(candidate, nextState);
      const completeCandidate = structuredClone(candidate);
      const fitted = fitPackageBudget(candidate, budget, requestedBytes, requestedTokens);
      const fittedFile = asRecord(Array.isArray(fitted.files) ? fitted.files[0] : undefined);
      const fittedCount = Array.isArray(fittedFile?.[field]) ? fittedFile[field].length : 0;
      const priorCount = isRemoved ? returnedRemoved : returnedAdded;
      if (fittedCount !== priorCount + 1) {
        if (acceptedCount === 0) {
          const minimumBytes = measureBudgetedResponseBytes(
            completeCandidate,
            budget,
            requestedBytes,
            requestedTokens,
          );
          throw new Error(
            `The first changed line part cannot fit within effective budget_bytes=${budget}; its minimum response is ${minimumBytes} bytes. Increase budget_bytes and token_budget.`,
          );
        }
        break;
      }
      page = fitted;
      if (isRemoved) returnedRemoved = fittedCount;
      else returnedAdded = fittedCount;
      acceptedCount += 1;
      state = nextState;
    }
  } finally {
    await Promise.all([before.close(), after.close()]);
  }

  if (state) page.continuationCursor = encodeSnapshotDiffCursor(state);
  else delete page.continuationCursor;
  const budgetInfo = asRecord(page.budget);
  if (budgetInfo) budgetInfo.truncated = Boolean(state);
  updateBudgetMetrics(page);
  scheduleReadSnapshotExpiry(base);
  scheduleReadSnapshotExpiry(current);
  Object.assign(page, {
    [Symbol.for('ontoindex.context.pageRetry')]: {
      retry: (nextBudget: number) =>
        emitSnapshotDiffPage(
          base,
          current,
          initialState,
          nextBudget,
          requestedBytes,
          requestedTokens,
        ),
      release: !state ? () => removeReadSnapshot(current) : undefined,
    },
  });
  return page;
}

function setSnapshotDiffTruncation(
  result: Record<string, unknown>,
  state: SnapshotDiffCursorState | undefined,
): void {
  const removedRemaining = state ? Math.max(0, state.totalRemovedParts - state.removedEmitted) : 0;
  const addedRemaining = state ? Math.max(0, state.totalAddedParts - state.addedEmitted) : 0;
  result.truncation = {
    files: 0,
    changeLines: removedRemaining + addedRemaining,
    removedLines: removedRemaining,
    addedLines: addedRemaining,
  };
}

function advanceSnapshotDiffState(
  state: SnapshotDiffCursorState,
  next: ReadPageCursorState,
): SnapshotDiffCursorState | undefined {
  let advanced: SnapshotDiffCursorState = {
    ...state,
    byteOffset: next.byteOffset,
    line: next.line,
    partIndex: next.partIndex,
    partByteOffset: next.partByteOffset,
    linePartCount: next.linePartCount,
  };
  if (state.phase === 'removed') {
    advanced.removedEmitted += 1;
    if (advanced.byteOffset >= state.beforeEndByte) {
      if (advanced.addedEmitted >= advanced.totalAddedParts) return undefined;
      advanced = {
        ...advanced,
        phase: 'added',
        byteOffset: advanced.afterStartByte,
        line: advanced.prefixLines + 1,
        partIndex: 0,
        partByteOffset: 0,
        linePartCount: 0,
      };
    }
    return advanced;
  }
  advanced.addedEmitted += 1;
  return advanced.byteOffset >= state.afterEndByte ? undefined : advanced;
}

function hasMoreSnapshotDiff(state: SnapshotDiffCursorState): boolean {
  return state.phase === 'removed'
    ? state.byteOffset < state.beforeEndByte || state.totalAddedParts > state.addedEmitted
    : state.byteOffset < state.afterEndByte;
}

function validateSnapshotDiffState(
  state: SnapshotDiffCursorState,
  base: ReadSnapshot,
  current: ReadSnapshot,
): void {
  const numeric = [
    state.prefixLines,
    state.suffixLines,
    state.beforeStartByte,
    state.beforeEndByte,
    state.afterStartByte,
    state.afterEndByte,
    state.totalRemovedParts,
    state.totalAddedParts,
    state.removedEmitted,
    state.addedEmitted,
    state.byteOffset,
    state.line,
    state.partIndex,
    state.partByteOffset,
    state.linePartCount,
  ];
  if (
    numeric.some((value) => !Number.isSafeInteger(value) || value < 0) ||
    state.line < 1 ||
    state.beforeStartByte > state.beforeEndByte ||
    state.afterStartByte > state.afterEndByte ||
    state.beforeEndByte > base.byteLength ||
    state.afterEndByte > current.byteLength ||
    state.totalRemovedParts < state.removedEmitted ||
    state.totalAddedParts < state.addedEmitted ||
    (state.phase === 'removed'
      ? state.byteOffset < state.beforeStartByte || state.byteOffset > state.beforeEndByte
      : state.byteOffset < state.afterStartByte || state.byteOffset > state.afterEndByte)
  ) {
    throw new Error('Snapshot diff continuation is invalid.');
  }
}

async function removeReadSnapshot(snapshot: ReadSnapshot): Promise<void> {
  if (snapshot.activeReaders > 0 || readSnapshots.get(snapshot.id) !== snapshot) return;
  if (snapshot.issuedReceipt) readReceipts.delete(snapshot.issuedReceipt);
  readSnapshots.delete(snapshot.id);
  if (snapshot.expiryTimer) clearTimeout(snapshot.expiryTimer);
  await fs.rm(snapshot.directory, { recursive: true, force: true });
}

function utf8CharacterWidth(firstByte: number): number {
  if ((firstByte & 0x80) === 0) return 1;
  if ((firstByte & 0xe0) === 0xc0) return 2;
  if ((firstByte & 0xf0) === 0xe0) return 3;
  return 4;
}

function isUtf8ContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

async function buildRead(
  repo: ContextRepo,
  repoPath: string,
  params: ContextParams,
  runtime: ContextRuntime,
  capturedSnapshot?: ReadSnapshot,
): Promise<Record<string, unknown>> {
  const readMode = params.read_mode ?? 'workspace';
  let discard = false;
  const snapshot =
    capturedSnapshot ??
    (readMode === 'committed'
      ? await createCommittedReadSnapshot(repo, repoPath, params.path as string, runtime)
      : await createWorkspaceReadSnapshot(repoPath, params.path as string));
  snapshot.activeReaders += 1;
  touchReadSnapshot(snapshot);
  try {
    const format = params.format ?? 'outline';
    const common = readSnapshotEnvelope(snapshot, format, readMode);
    if (snapshot.binary) {
      return {
        ...common,
        status: 'binary',
        lines: [],
        symbols: [],
        warnings: [
          ...(common.warnings as string[]),
          'The source is binary; request format=full for base64 chunks.',
        ],
      };
    }

    let outline: Record<string, unknown> = {};
    const ranked: unknown[] = [];
    let localOutline = false;
    if (capturedSnapshot && probingContextSource()) {
      try {
        if (snapshot.byteLength <= 1024 * 1024) {
          const { workspaceDefinitions } = await import('./workspace-symbols.js');
          const definitions = await workspaceDefinitions(snapshot.filePath, snapshot.contentPath);
          if (
            definitions.size &&
            [...definitions.values()].every(
              (d) =>
                d &&
                d.startLine > 0 &&
                d.endLine >= d.startLine &&
                d.endLine <= snapshot.totalLines,
            )
          ) {
            for (const [name, definition] of definitions)
              ranked.push({
                name,
                type: definition!.kind,
                startLine: definition!.startLine,
                endLine: definition!.endLine,
              });
            localOutline = true;
          }
        }
      } catch {
        // Unsupported or malformed syntax must use the prepared graph.
      }
      if (!localOutline) {
        discard = true;
        throw new ContextGraphRequired();
      }
    }
    try {
      if (!localOutline) {
        const { withRepomapFocusCache } = await import('../local/backend-repomap.js');
        await withRepomapFocusCache(async () => {
          let offset = 0;
          for (;;) {
            outline =
              asRecord(
                await runtime.callTool('repomap', {
                  repo: repoPath,
                  focus: [snapshot.filePath],
                  format: 'outline',
                  focus_only: true,
                  focus_offset: offset,
                  token_budget: params.token_budget ?? DEFAULT_TOKEN_BUDGET,
                }),
              ) ?? {};
            if (outline.error) throw new Error(String(outline.error));
            if (Array.isArray(outline.symbols)) ranked.push(...outline.symbols);
            if (outline.next_focus_offset === undefined) break;
            const nextOffset = outline.next_focus_offset;
            if (!Number.isSafeInteger(nextOffset) || (nextOffset as number) <= offset) {
              throw new Error('Invalid focused outline continuation.');
            }
            offset = nextOffset as number;
          }
        });
      }
    } catch (error) {
      return {
        ...common,
        status: 'unavailable',
        symbols: [],
        warnings: [`Indexed outline unavailable: ${errorText(error)}.`],
      };
    }
    const symbols: Array<Record<string, unknown>> = [];
    let truncatedExcerptCount = 0;
    for (const item of ranked) {
      const indexed = asRecord(item);
      if (!indexed) continue;
      const startLine = localOutline
        ? (indexed.startLine as number)
        : graphSourceLine(indexed.startLine, snapshot.filePath, indexed.type ?? indexed.kind);
      const endLine = localOutline
        ? (indexed.endLine as number)
        : graphSourceLine(indexed.endLine, snapshot.filePath, indexed.type ?? indexed.kind);
      if (!startLine || !endLine) continue;
      const lastLine = Math.min(
        snapshot.totalLines,
        endLine,
        startLine + (format === 'signatures' ? 31 : 2),
      );
      const excerpt = await readSnapshotLines(snapshot, startLine, lastLine, 2);
      const header =
        format === 'signatures' ? declarationHeader(excerpt.lines, excerpt.truncated) : undefined;
      const symbol: Record<string, unknown> = {
        name: indexed.name,
        ...(typeof indexed.uid === 'string' ? { uid: indexed.uid } : {}),
        kind: indexed.type,
        path: snapshot.filePath,
        startLine,
        endLine,
        source: snapshot.source,
        ...(snapshot.indexedCommit ? { indexedCommit: snapshot.indexedCommit } : {}),
        lines: format === 'signatures' ? (header ?? []) : excerpt.lines,
        ...(format === 'signatures'
          ? { signatureStatus: header ? 'extracted' : 'unavailable' }
          : {}),
      };
      if (format === 'signatures' ? !header : endLine > lastLine || excerpt.truncated) {
        symbol.truncated = true;
        truncatedExcerptCount += 1;
      }
      symbols.push(symbol);
    }
    const warnings = [...(common.warnings as string[])];
    if (format === 'signatures' && truncatedExcerptCount > 0)
      warnings.push(
        'Some declarations could not be safely extracted; use symbol or full to read their source.',
      );
    if (outline.error) warnings.push(String(outline.error));
    if (symbols.length === 0)
      warnings.push('The index returned no symbol ranges; outline is unavailable.');
    if (truncatedExcerptCount > 0)
      warnings.push(
        `${truncatedExcerptCount} outline excerpts omit source lines or long-line parts; use format=symbol or format=full to continue reading.`,
      );
    return {
      ...common,
      status: symbols.length > 0 ? 'found' : 'unavailable',
      outlineSource: localOutline ? 'workspace-syntax' : `indexed-ranges-over-${readMode}-source`,
      symbols,
      warnings: uniqueStrings(warnings),
      truncation: {
        omittedSymbols: Math.max(0, ranked.length - symbols.length),
        truncatedExcerpts: truncatedExcerptCount,
      },
    };
  } finally {
    snapshot.activeReaders = Math.max(0, snapshot.activeReaders - 1);
    if (discard) await removeReadSnapshot(snapshot);
    else touchReadSnapshot(snapshot);
  }
}

function readSnapshotEnvelope(
  snapshot: ReadSnapshot,
  format: NonNullable<ContextParams['format']>,
  readMode: 'workspace' | 'committed',
): Record<string, unknown> {
  const common = {
    version: 1,
    action: 'read',
    format,
    path: snapshot.filePath,
    provenance: {
      source: snapshot.source,
      sha256: snapshot.sha256,
      readMode,
      ...(snapshot.indexedCommit ? { indexedCommit: snapshot.indexedCommit } : {}),
    },
    snapshotId: snapshot.id,
    snapshotVersion: 1,
    totalLines: snapshot.totalLines,
    byteLength: snapshot.byteLength,
    binary: snapshot.binary,
    warnings: [] as string[],
    truncation: { omittedLines: 0, omittedSymbols: 0, omittedBinaryChunks: 0 },
  };
  return common;
}

async function buildRelatedRead(
  repo: ContextRepo,
  repoPath: string,
  params: ContextParams,
  runtime: ContextRuntime,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
  automatic = false,
): Promise<Record<string, unknown>> {
  const file = normalizeSafePath(params.path as string);
  if (!file) throw new Error('Unsafe or unsupported repository path.');
  const targets: BatchTarget[] = [
    {
      path: file,
      ...(params.symbol_uid ? { symbol_uid: params.symbol_uid } : { symbol: params.symbol }),
    },
  ];
  const warnings: string[] = [];
  let seedDetail: Record<string, unknown> | undefined;
  try {
    const detail =
      asRecord(
        await runtime.callTool('context', {
          repo: repoPath,
          file_path: file,
          ...(params.symbol_uid ? { uid: params.symbol_uid } : { name: params.symbol }),
          include_content: false,
        }),
      ) ?? {};
    const symbol = asRecord(detail.symbol);
    if (
      detail.status !== 'found' ||
      normalizeSafePath(String(symbol?.filePath ?? '')) !== file ||
      (params.symbol_uid && symbol?.uid !== params.symbol_uid)
    ) {
      warnings.push(
        'Related symbols unavailable because the requested symbol did not resolve exactly in this file.',
      );
    } else {
      seedDetail = detail;
      const seen = new Set([String(symbol?.uid ?? '')]);
      let omitted = 0;
      for (const direction of ['incoming', 'outgoing'] as const) {
        if (automatic && direction !== 'outgoing') continue;
        const groups = asRecord(detail[direction]) ?? {};
        for (const [type, rows] of Object.entries(groups)) {
          if (automatic && type.toLowerCase() !== 'calls') continue;
          if (!Array.isArray(rows)) continue;
          for (const row of rows) {
            const item = asRecord(row);
            const uid = typeof item?.uid === 'string' ? item.uid : '';
            const relatedPath =
              typeof item?.filePath === 'string' ? normalizeSafePath(item.filePath) : undefined;
            if (!uid || !relatedPath) {
              omitted++;
              continue;
            }
            if (seen.has(uid)) continue;
            seen.add(uid);
            if (targets.length >= (automatic ? 4 : 20)) {
              omitted++;
              continue;
            }
            targets.push({ path: relatedPath, symbol_uid: uid, relation: { direction, type } });
          }
        }
      }
      if (omitted)
        warnings.push(
          `${omitted} related symbols were omitted because of missing identity, unsafe paths, or the ${automatic ? '4' : '20'}-symbol limit.`,
        );
      warnings.push('Relations reflect the indexed graph and may be incomplete.');
    }
  } catch (error) {
    warnings.push(`Related symbols unavailable: ${errorText(error)}.`);
  }
  return buildBatchRead(
    repo,
    repoPath,
    {
      repoPath,
      targets,
      index: 0,
      readMode: params.read_mode,
      format: 'related',
      warnings,
      memo: new Map(),
      cursors: new Map(),
      seedDetail,
    },
    runtime,
    budget,
    requestedBytes,
    requestedTokens,
  );
}

async function buildBatchRead(
  repo: ContextRepo,
  repoPath: string,
  state: BatchReadState,
  runtime: ContextRuntime,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {
    version: 1,
    action: 'read',
    format: state.format ?? 'symbol',
    results: [],
    warnings: state.warnings ?? [],
    ...(state.partial ? { partial: true } : {}),
    truncation: {},
  };
  const results = result.results as Array<Record<string, unknown>>;
  let index = state.index;
  let childCursor = state.childCursor;
  const definitions =
    state.localSymbols && probingContextSource() ? new Map<string, DefinitionIndex>() : undefined;
  const sources: WorkspaceSnapshotCache = new Map();
  // Only an initial probe loses its memo on graph fallback. Continuations
  // share theirs with earlier cursors and must retain those snapshots.
  const provisional = definitions && !state.cursors.size ? new Set<ReadSnapshot>() : undefined;
  batch: while (index < state.targets.length) {
    let remaining = budget - Buffer.byteLength(JSON.stringify(result), 'utf8') - 80;
    if (remaining < 700 && results.length) break;
    for (;;) {
      let page: Record<string, unknown>;
      try {
        if (childCursor)
          page = await continueFullReadPage(
            repoPath,
            childCursor,
            remaining,
            requestedBytes,
            requestedTokens,
            true,
          );
        else {
          let memo = state.memo.get(index);
          if (!memo) {
            const target = state.targets[index];
            memo = (async () => {
              // This page only prepares the immutable snapshot and is never delivered.
              const format =
                target.symbol || target.symbol_uid
                  ? 'symbol'
                  : target.start_line !== undefined
                    ? 'slice'
                    : 'full';
              const args: ContextParams = {
                action: 'read',
                format,
                ...target,
                read_mode: state.readMode,
              };
              const shared =
                state.readMode !== 'committed'
                  ? await createWorkspaceReadSnapshot(
                      repoPath,
                      target.path,
                      sources,
                      !state.forceRead,
                    )
                  : undefined;
              const first =
                format === 'symbol'
                  ? await buildSymbolRead(
                      repo,
                      repoPath,
                      args,
                      runtime,
                      4096,
                      requestedBytes,
                      requestedTokens,
                      definitions,
                      shared,
                      index === 0 ? state.seedDetail : undefined,
                    )
                  : format === 'slice'
                    ? await buildSliceRead(
                        repo,
                        repoPath,
                        args,
                        runtime,
                        4096,
                        requestedBytes,
                        requestedTokens,
                        shared,
                      )
                    : await buildFullRead(
                        repo,
                        repoPath,
                        args,
                        runtime,
                        4096,
                        requestedBytes,
                        requestedTokens,
                        shared,
                      );
              const snapshot =
                typeof first.snapshotId === 'string'
                  ? readSnapshots.get(first.snapshotId)
                  : undefined;
              if (snapshot) provisional?.add(snapshot);
              const plan = snapshot?.readPlan;
              const startCursor =
                snapshot && (plan || format === 'full')
                  ? encodeReadPageCursor({
                      snapshotId: snapshot.id,
                      kind: snapshot.binary ? 'binary' : 'text',
                      byteOffset: plan?.startByte ?? 0,
                      line: plan?.startLine ?? 1,
                      partIndex: 0,
                      partByteOffset: 0,
                      linePartCount: 0,
                    })
                  : undefined;
              return startCursor ? { startCursor } : { result: first };
            })();
            state.memo.set(index, memo);
            void memo.catch(() => {
              if (state.memo.get(index) === memo) state.memo.delete(index);
            });
            const prepared = await memo;
            page = prepared.startCursor
              ? await continueFullReadPage(
                  repoPath,
                  prepared.startCursor,
                  remaining,
                  requestedBytes,
                  requestedTokens,
                  true,
                )
              : structuredClone(prepared.result!);
          } else {
            const prepared = await memo;
            page = prepared.startCursor
              ? await continueFullReadPage(
                  repoPath,
                  prepared.startCursor,
                  remaining,
                  requestedBytes,
                  requestedTokens,
                  true,
                )
              : structuredClone(prepared.result!);
          }
        }
      } catch (error) {
        if (results.length && /budget_bytes|cannot fit/.test(errorText(error))) break batch;
        if ((error as NodeJS.ErrnoException)?.code !== 'CONTEXT_FILE_NOT_FOUND') {
          if (provisional) await Promise.all([...provisional].map(removeReadSnapshot));
          throw error;
        }
        page = {
          path: state.targets[index].path,
          error: { code: 'FILE_NOT_FOUND', field: 'path' },
        };
      }
      const next =
        typeof page.continuationCursor === 'string' ? page.continuationCursor : undefined;
      const entry: Record<string, unknown> = {
        ...page,
        targetIndex: index,
        ...(state.targets[index].relation ? { relation: state.targets[index].relation } : {}),
      };
      delete entry.continuationCursor;
      delete entry.budget;
      const candidate = structuredClone(result);
      (candidate.results as Array<Record<string, unknown>>).push(entry);
      if (entry.error) candidate.partial = true;
      if (next || index + 1 < state.targets.length)
        candidate.continuationCursor = 'ctx-batch-v1-00000000-0000-0000-0000-000000000000';
      try {
        // Check the complete outer envelope, including relation, warnings, metrics and cursor.
        fitPackageBudget(candidate, budget, requestedBytes, requestedTokens);
      } catch (error) {
        const message = errorText(error);
        if (!/budget_bytes is too small/.test(message)) throw error;
        const needed = Number(/needs at least (\d+) bytes/.exec(message)?.[1] ?? budget + 32);
        remaining -= Math.max(32, needed - budget + 16);
        if (remaining < 1) {
          if (results.length) break batch;
          throw error;
        }
        continue;
      }
      results.push(entry);
      if (entry.error) result.partial = true;
      if (next) {
        childCursor = next;
        break batch;
      }
      index++;
      childCursor = undefined;
      break;
    }
  }
  if (index < state.targets.length)
    result.continuationCursor = saveBatchRead({
      ...state,
      index,
      childCursor,
      partial: result.partial === true,
    });
  return fitPackageBudget(result, budget, requestedBytes, requestedTokens);
}

async function buildSliceRead(
  repo: ContextRepo,
  repoPath: string,
  params: ContextParams,
  runtime: ContextRuntime,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
  existingSnapshot?: ReadSnapshot,
): Promise<Record<string, unknown>> {
  const mode = params.read_mode ?? 'workspace';
  const snapshot =
    existingSnapshot ??
    (mode === 'committed'
      ? await createCommittedReadSnapshot(repo, repoPath, params.path as string, runtime)
      : await createWorkspaceReadSnapshot(repoPath, params.path as string));
  await prepareAnchors(snapshot, params);
  snapshot.activeReaders += 1;
  touchReadSnapshot(snapshot);
  try {
    const format = params.format === 'focus' ? 'focus' : 'slice';
    const common = readSnapshotEnvelope(snapshot, format, mode);
    if (snapshot.binary)
      return fitPackageBudget(
        {
          ...common,
          status: 'binary',
          lines: [],
          warnings: ['Line slices are unavailable for binary files.'],
        },
        budget,
        requestedBytes,
        requestedTokens,
      );
    let startLine = params.start_line as number;
    let requestedEnd = params.end_line ?? snapshot.totalLines;
    if (format === 'focus') {
      const input = await fs.open(snapshot.contentPath, 'r');
      let state: ReadPageCursorState = {
        snapshotId: snapshot.id,
        kind: 'text',
        byteOffset: 0,
        line: 1,
        partIndex: 0,
        partByteOffset: 0,
        linePartCount: 0,
      };
      let tail = '';
      let found: number | undefined;
      try {
        for (;;) {
          const next = await readNextTextPart(input, snapshot, state, snapshot.byteLength, false);
          if (!next) break;
          const candidate = tail + String(next.value.text);
          if (candidate.includes(params.literal as string)) {
            found = state.line;
            break;
          }
          const overlap = (params.literal as string).length - 1;
          tail = next.state.line === state.line && overlap > 0 ? candidate.slice(-overlap) : '';
          state = next.state;
        }
      } finally {
        await input.close();
      }
      if (found === undefined)
        return fitPackageBudget(
          {
            ...common,
            status: 'not_found',
            lines: [],
            warnings: ['No line contains the requested literal.'],
          },
          budget,
          requestedBytes,
          requestedTokens,
        );
      startLine = Math.max(1, found - (params.context_lines ?? 2));
      requestedEnd = found + (params.context_lines ?? 2);
    }
    const endLine = Math.min(requestedEnd, snapshot.totalLines);
    const input = await fs.open(snapshot.contentPath, 'r');
    let range: { startByte: number; endByte: number } | undefined;
    try {
      range = await findSnapshotLineRange(input, snapshot, startLine, endLine);
    } finally {
      await input.close();
    }
    if (!range)
      return fitPackageBudget(
        {
          ...common,
          status: 'unavailable',
          lines: [],
          warnings: ['The requested line range does not exist in this source snapshot.'],
        },
        budget,
        requestedBytes,
        requestedTokens,
      );
    snapshot.readPlan = {
      format,
      startLine,
      endLine,
      ...range,
      selector: `lines:${startLine}-${endLine}`,
      warnings:
        format === 'focus'
          ? ['Only the first match is returned.']
          : requestedEnd > snapshot.totalLines
            ? ['Requested end_line exceeds the source; the range ends at the last line.']
            : [],
    };
    return await buildFullReadPage(
      snapshot,
      {
        snapshotId: snapshot.id,
        kind: 'text',
        byteOffset: range.startByte,
        line: startLine,
        partIndex: 0,
        partByteOffset: 0,
        linePartCount: 0,
      },
      budget,
      requestedBytes,
      requestedTokens,
    );
  } finally {
    snapshot.activeReaders = Math.max(0, snapshot.activeReaders - 1);
    touchReadSnapshot(snapshot);
  }
}

async function buildSymbolRead(
  repo: ContextRepo,
  repoPath: string,
  params: ContextParams,
  runtime: ContextRuntime,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
  definitions?: Map<string, DefinitionIndex>,
  existingSnapshot?: ReadSnapshot,
  seedDetail?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const readMode = params.read_mode ?? 'workspace';
  const snapshot =
    existingSnapshot ??
    (readMode === 'committed'
      ? await createCommittedReadSnapshot(repo, repoPath, params.path as string, runtime)
      : await createWorkspaceReadSnapshot(repoPath, params.path as string));
  await prepareAnchors(snapshot, params);
  snapshot.activeReaders += 1;
  touchReadSnapshot(snapshot);
  let redundant = false;
  try {
    const common = readSnapshotEnvelope(snapshot, 'symbol', readMode);
    if (snapshot.binary) {
      const result = {
        ...common,
        status: 'binary',
        lines: [],
        warnings: ['The source is binary; request format=full for base64 chunks.'],
      };
      return fitPackageBudget(result, budget, requestedBytes, requestedTokens);
    }

    let local: LocalDefinition | null | undefined;
    if (definitions && readMode === 'workspace' && params.symbol && !params.symbol_uid) {
      const key = JSON.stringify([snapshot.filePath, snapshot.sha256]);
      let index = definitions.get(key);
      if (!index && snapshot.byteLength <= 1024 * 1024) {
        try {
          const { workspaceDefinitions } = await import('./workspace-symbols.js');
          index = await workspaceDefinitions(snapshot.filePath, snapshot.contentPath);
          definitions.set(key, index);
        } catch {
          // A missing parser or unsupported language takes the prepared graph path.
        }
      }
      local = index?.get(params.symbol);
      if (!local) {
        redundant = true;
        throw new ContextGraphRequired();
      }
    }
    let detail: Record<string, unknown>;
    try {
      detail = local
        ? {
            status: 'found',
            symbol: { name: params.symbol, kind: local.kind, filePath: snapshot.filePath },
          }
        : (seedDetail ??
          asRecord(
            await runtime.callTool('context', {
              repo: repoPath,
              ...(params.symbol_uid ? { uid: params.symbol_uid } : { name: params.symbol }),
              file_path: snapshot.filePath,
              include_content: false,
            }),
          ) ??
          {});
    } catch (error) {
      throw error;
    }
    if (detail.error === `Symbol '${params.symbol ?? params.symbol_uid}' not found`) {
      return fitPackageBudget(
        {
          ...common,
          status: 'not_found',
          lines: [],
          error: { code: 'SYMBOL_NOT_FOUND', field: params.symbol_uid ? 'symbol_uid' : 'symbol' },
        },
        budget,
        requestedBytes,
        requestedTokens,
      );
    }
    if (typeof detail.error === 'string') throw new Error(detail.error);
    const symbol = asRecord(detail.symbol);
    if (params.symbol_uid && detail.status === 'found' && symbol?.uid !== params.symbol_uid) {
      return fitPackageBudget(
        {
          ...common,
          status: 'unavailable',
          lines: [],
          warnings: ['The indexed symbol UID does not match the requested UID.'],
        },
        budget,
        requestedBytes,
        requestedTokens,
      );
    }
    const hasResolvedPath = typeof symbol?.filePath === 'string';
    const resolvedPath = hasResolvedPath ? normalizeSafePath(symbol.filePath as string) : undefined;
    if (
      (hasResolvedPath && resolvedPath !== snapshot.filePath) ||
      (params.symbol_uid && !resolvedPath)
    ) {
      return fitPackageBudget(
        {
          ...common,
          status: 'unavailable',
          lines: [],
          warnings: ['The indexed symbol path does not match the requested source file.'],
        },
        budget,
        requestedBytes,
        requestedTokens,
      );
    }
    const startLine =
      local?.startLine ??
      graphSourceLine(symbol?.startLine, snapshot.filePath, symbol?.type ?? symbol?.kind);
    const endLine =
      local?.endLine ??
      graphSourceLine(symbol?.endLine, snapshot.filePath, symbol?.type ?? symbol?.kind);
    if (!startLine || !endLine || detail.status !== 'found') {
      return fitPackageBudget(
        {
          ...common,
          status: detail.status ?? 'unavailable',
          symbol: detail.symbol,
          candidates: detail.candidates,
          lines: [],
          warnings: [
            typeof detail.message === 'string'
              ? detail.message
              : 'The indexed graph did not resolve one symbol in this file.',
          ],
        },
        budget,
        requestedBytes,
        requestedTokens,
      );
    }
    const lastLine = Math.min(snapshot.totalLines, endLine);
    const input = await fs.open(snapshot.contentPath, 'r');
    let lineRange: { startByte: number; endByte: number } | undefined;
    try {
      lineRange = await findSnapshotLineRange(input, snapshot, startLine, lastLine);
    } finally {
      await input.close();
    }
    if (!lineRange) {
      return fitPackageBudget(
        {
          ...common,
          status: 'unavailable',
          lines: [],
          warnings: ['The indexed symbol range does not exist in the selected source snapshot.'],
        },
        budget,
        requestedBytes,
        requestedTokens,
      );
    }
    snapshot.readPlan = {
      format: 'symbol',
      startLine,
      endLine: lastLine,
      startByte: lineRange.startByte,
      endByte: lineRange.endByte,
      symbol: {
        name: symbol?.name,
        kind: symbol?.kind,
        path: snapshot.filePath,
        ...(local ? { source: 'workspace-syntax' } : {}),
        ...(typeof symbol?.uid === 'string' ? { uid: symbol.uid } : {}),
      },
      selector: params.symbol_uid ? `uid:${params.symbol_uid}` : `name:${params.symbol}`,
      warnings: common.warnings as string[],
    };
    if (endLine > snapshot.totalLines)
      (common.warnings as string[]).push(
        `Indexed symbol line range extends beyond the ${readMode} source file.`,
      );
    const known =
      endLine <= snapshot.totalLines ? matchingReadReceipt(snapshot, params) : undefined;
    if (known) {
      redundant = true;
      return unchangedRead(known, params, budget, requestedBytes, requestedTokens);
    }
    prepareReadReceipt(snapshot, params);
    if (endLine > snapshot.totalLines) delete snapshot.pendingReceipt;
    return await buildFullReadPage(
      snapshot,
      {
        snapshotId: snapshot.id,
        kind: 'text',
        byteOffset: lineRange.startByte,
        line: startLine,
        partIndex: 0,
        partByteOffset: 0,
        linePartCount: 0,
      },
      budget,
      requestedBytes,
      requestedTokens,
    );
  } finally {
    snapshot.activeReaders = Math.max(0, snapshot.activeReaders - 1);
    if (redundant) await removeReadSnapshot(snapshot);
    else touchReadSnapshot(snapshot);
  }
}

async function buildChanges(
  _repo: ContextRepo,
  _repoPath: string,
  _params: ContextParams,
): Promise<Record<string, unknown>> {
  throw new Error('Git changes must use the disk-backed continuation path.');
}

async function buildGitChanges(
  repoPath: string,
  params: ContextParams,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
): Promise<Record<string, unknown>> {
  const baseRef = params.base_ref as string;
  if (baseRef.length > 256 || baseRef.startsWith('-') || /[\0\n\r]/.test(baseRef)) {
    throw new Error('base_ref must be a Git revision name or commit.');
  }
  const root = (await git(repoPath, ['rev-parse', '--show-toplevel'])).trim();
  if (path.resolve(root) !== path.resolve(repoPath))
    throw new Error('Git base reads require the exact repository worktree root.');
  const baseCommit = (
    await git(repoPath, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`])
  ).trim();
  const headCommit = (await git(repoPath, ['rev-parse', 'HEAD'])).trim();
  const requestedPaths = (params.paths ?? (params.path ? [params.path] : [])).map((value) => {
    const normalized = normalizeSafePath(value);
    if (!normalized) throw new Error(`Unsafe or unsupported repository path: ${value}`);
    return normalized;
  });
  let reservationBytes = await reserveTemporaryStorage([0, 0], 'Git changes spool');
  let directory: string | undefined;
  let manifestPath: string | undefined;
  let patchPath: string | undefined;
  let manifest: fs.FileHandle | undefined;
  let patches: fs.FileHandle | undefined;
  let manifestBytes = 0;
  let totalPatchBytes = 0;
  let totalPatchParts = 0;
  let fileCount = 0;
  let untrackedCount = 0;
  let unsafeCount = 0;
  let registeredSpoolId: string | undefined;
  const patchPartBytes = Math.max(64, Math.min(8 * 1024, Math.floor(budget / 16)));
  const startedAt = new Date().toISOString();
  try {
    directory = await fs.mkdtemp(
      path.join(os.tmpdir(), `${CHANGE_SPOOL_PREFIX}${process.pid}-${PROCESS_START_HASH}-`),
    );
    await fs.chmod(directory, 0o700);
    manifestPath = path.join(directory, 'files.ndjson');
    patchPath = path.join(directory, 'patches.bin');
    manifest = await fs.open(manifestPath, 'wx', 0o600);
    patches = await fs.open(patchPath, 'wx', 0o600);
    releaseTemporaryStorage(reservationBytes);
    reservationBytes = 0;
    const pathFilters = requestedPaths;
    for await (const entry of enumerateGitChangePaths(repoPath, baseCommit, pathFilters)) {
      const relativePath = normalizeSafePath(entry.path);
      if (!relativePath) {
        unsafeCount += 1;
        continue;
      }
      if (
        entry.untracked &&
        pathFilters.length > 0 &&
        !matchesAnyPathFilter(relativePath, pathFilters)
      )
        continue;

      const offset = totalPatchBytes;
      let patchBytes: number;
      if (entry.untracked) {
        const absoluteParent = await resolveContainedRepoPath(
          repoPath,
          path.posix.dirname(relativePath),
        );
        if (!absoluteParent) {
          unsafeCount += 1;
          continue;
        }
        const absolutePath = path.join(absoluteParent, path.posix.basename(relativePath));
        const stat = await fs.lstat(absolutePath);
        if (stat.isSymbolicLink() || stat.isFile()) {
          patchBytes = await appendGitPatch(
            repoPath,
            [
              'diff',
              '--binary',
              '--no-ext-diff',
              '--no-textconv',
              '--no-renames',
              '--unified=2',
              '--no-index',
              '--',
              '/dev/null',
              relativePath,
            ],
            patches,
            offset,
          );
        } else {
          unsafeCount += 1;
          continue;
        }
      } else {
        patchBytes = await appendGitPatch(
          repoPath,
          [
            '--literal-pathspecs',
            'diff',
            '--binary',
            '--no-ext-diff',
            '--no-textconv',
            '--no-renames',
            '--unified=2',
            baseCommit,
            '--',
            relativePath,
          ],
          patches,
          offset,
        );
      }
      const manifestEntry: GitChangeManifestEntry = {
        path: relativePath,
        status: entry.status,
        offset,
        length: patchBytes,
        untracked: entry.untracked,
      };
      const line = Buffer.from(`${JSON.stringify(manifestEntry)}\n`, 'utf8');
      await writeGitSpoolBufferAt(manifest, line, manifestBytes, 'Git changes manifest');
      manifestBytes += line.byteLength;
      totalPatchBytes += patchBytes;
      totalPatchParts += Math.max(1, Math.ceil(patchBytes / patchPartBytes));
      fileCount += 1;
      if (entry.untracked) untrackedCount += 1;
    }
    await manifest.sync();
    await patches.sync();
    await Promise.all([manifest.close(), patches.close()]);

    const createdAt = Date.now();
    const spool: GitChangeSpool = {
      id: randomUUID(),
      repoPath,
      directory,
      manifestPath,
      patchPath,
      baseRef,
      baseCommit,
      headCommit,
      pathFilters: requestedPaths,
      fileCount,
      untrackedCount,
      unsafeCount,
      totalPatchBytes,
      totalPatchParts,
      patchPartBytes,
      manifestBytes,
      createdAt,
      lastAccessAt: createdAt,
      activeReaders: 0,
    };
    changeSpools.set(spool.id, spool);
    registeredSpoolId = spool.id;
    scheduleGitChangeSpoolExpiry(spool);
    return await emitGitChangePage(
      spool,
      {
        spoolId: spool.id,
        manifestOffset: 0,
        patchOffset: 0,
        partIndex: 1,
        completedFiles: 0,
        returnedParts: 0,
      },
      budget,
      startedAt,
      requestedBytes,
      requestedTokens,
    );
  } catch (error) {
    if (registeredSpoolId) {
      const failedSpool = changeSpools.get(registeredSpoolId);
      if (failedSpool?.expiryTimer) clearTimeout(failedSpool.expiryTimer);
      changeSpools.delete(registeredSpoolId);
    }
    await Promise.allSettled([manifest?.close(), patches?.close()]);
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    throw storageWriteError(error, 'Git changes spool');
  } finally {
    releaseTemporaryStorage(reservationBytes);
  }
}

async function resolveCommittedIndexSource(
  repo: ContextRepo,
  repoPath: string,
  runtime: ContextRuntime,
): Promise<CommittedIndexSource> {
  if (!repo.storagePath) throw new Error('indexed storage path is unknown.');
  const selected = await readActiveGenerationMeta(repo.storagePath);
  const meta = selected.meta;
  const provenance = meta?.sourceProvenance;
  if (
    selected.authority === 'untrusted' ||
    !meta?.lastCommit ||
    provenance?.kind !== 'commit' ||
    provenance.head !== meta.lastCommit
  ) {
    throw new Error('index provenance does not verify the exact indexed Git commit.');
  }
  if (repo.lastCommit && repo.lastCommit !== meta.lastCommit)
    throw new Error('resolved repository commit does not match the active graph generation.');

  const generationId = selected.activeGeneration?.generationId ?? null;
  const pinnedGeneration = runtime.getPinnedCommittedGeneration?.(repo.id);
  const expectedGeneration = generationId ?? meta.lastCommit;
  if (!pinnedGeneration || pinnedGeneration !== expectedGeneration) {
    throw new Error('the pinned graph generation does not match the indexed source commit.');
  }
  const gitRoot = (await git(repoPath, ['rev-parse', '--show-toplevel'])).trim();
  if (path.resolve(gitRoot) !== path.resolve(repoPath))
    throw new Error('committed source reads require the exact repository worktree root.');
  const commit = (
    await git(repoPath, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${meta.lastCommit}^{commit}`,
    ])
  ).trim();
  return { commit, generationId };
}

function normalizeSafePath(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    value.includes('\\')
  )
    return null;
  if (path.isAbsolute(value) || path.posix.isAbsolute(value)) return null;
  const normalized = path.posix.normalize(value);
  const segments = normalized.split('/');
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null;
  const lowered = normalized.toLowerCase();
  if (
    segments.some((segment) =>
      ['.git', '.ontoindex', '.ssh', '.aws'].includes(segment.toLowerCase()),
    )
  )
    return null;
  if (
    /(^|\/)\.env(?:\.[^/]+)?$/i.test(normalized) &&
    !/^\.env\.(?:example|sample|template)$/i.test(path.posix.basename(normalized))
  )
    return null;
  if (/(^|\/)(?:secrets?)(\/|$)/i.test(normalized)) return null;
  if (/\.(?:pem|key|p12|pfx|jks|keystore|mobileprovision)$/i.test(lowered)) return null;
  if (
    /(^|\/)(?:id_rsa|id_ed25519|credentials\.json|service-account(?:-key)?\.json)$/i.test(
      normalized,
    )
  )
    return null;
  if (/(^|\/)(?:\.npmrc|\.pypirc|\.netrc|\.dockerconfigjson)$/i.test(normalized)) return null;
  return normalized;
}

type WorkspaceSnapshotCache = Map<string, { snapshot: ReadSnapshot; identity: string }>;
// Metadata only: weak references do not extend snapshot lifetime.
const recentWorkspaceSnapshots = new Map<
  string,
  { snapshot: WeakRef<ReadSnapshot>; identity: string }
>();
const MAX_RECENT_WORKSPACE_SNAPSHOTS = 128;

function workspaceIdentity(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function createWorkspaceReadSnapshot(
  repoPath: string,
  rawPath: string,
  cache?: WorkspaceSnapshotCache,
  reuseRecent = false,
): Promise<ReadSnapshot> {
  const relativePath = normalizeSafePath(rawPath);
  if (!relativePath) throw new Error(`Unsafe or sensitive repository path: ${rawPath}`);
  let absolutePath: string;
  try {
    absolutePath = await resolveContainedRealPath(repoPath, relativePath);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Path escapes repository:')) {
      throw Object.assign(
        new Error(`Path is outside the repository or does not exist: ${relativePath}`),
        { code: 'CONTEXT_ACCESS_DENIED' },
      );
    }
    throw error;
  }

  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let inputHandle: FileHandle;
  try {
    inputHandle = await fs.open(absolutePath, fsConstants.O_RDONLY | noFollow);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw Object.assign(error as Error, { code: 'CONTEXT_FILE_NOT_FOUND' });
    }
    throw error;
  }
  let inputStream: ReturnType<FileHandle['createReadStream']> | undefined;
  try {
    const before = await inputHandle.stat({ bigint: true });
    if (!before.isFile()) throw new Error(`Path is not a regular file: ${relativePath}`);
    if (before.size > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error(`Source size for ${relativePath} exceeds the safe integer range.`);
    const filePath = normalizeRepoRelativePath(repoPath, absolutePath);
    const identity = workspaceIdentity(before);
    // Stat cannot identify remote or FUSE mounts; this assumes a trusted local filesystem.
    // Coarse timestamps or absent file identifiers cannot safely identify a rewrite.
    const precise =
      before.dev !== 0n &&
      before.ino !== 0n &&
      before.mtimeNs % 1_000_000n !== 0n &&
      before.ctimeNs % 1_000_000n !== 0n;
    const recentKey = JSON.stringify([repoPath, filePath]);
    const recent = reuseRecent && precise ? recentWorkspaceSnapshots.get(recentKey) : undefined;
    const recentSnapshot = recent?.snapshot.deref();
    const cached =
      cache?.get(filePath) ??
      (recentSnapshot && recent
        ? { snapshot: recentSnapshot, identity: recent.identity }
        : undefined);
    if (
      cached?.identity === identity &&
      readSnapshots.get(cached.snapshot.id) === cached.snapshot &&
      cached.snapshot.lastAccessAt + SNAPSHOT_TTL_MS > Date.now()
    ) {
      let directory: string | undefined;
      try {
        directory = await fs.mkdtemp(
          path.join(os.tmpdir(), `${READ_SNAPSHOT_PREFIX}${process.pid}-${PROCESS_START_HASH}-`),
        );
        await fs.chmod(directory, 0o700);
        const contentPath = path.join(directory, 'source.bin');
        await fs.link(cached.snapshot.contentPath, contentPath);
        const after = await inputHandle.stat({ bigint: true });
        if (workspaceIdentity(after) !== identity)
          throw new Error(
            `Workspace source changed while taking a read snapshot: ${relativePath}; retry.`,
          );
        const snapshot: ReadSnapshot = {
          id: `ctx-read-v1-${randomUUID()}`,
          repoPath,
          filePath,
          directory,
          contentPath,
          binary: cached.snapshot.binary,
          byteLength: cached.snapshot.byteLength,
          totalLines: cached.snapshot.totalLines,
          lineCheckpoints: cached.snapshot.lineCheckpoints,
          sha256: cached.snapshot.sha256,
          source: 'working-tree',
          createdAt: Date.now(),
          lastAccessAt: Date.now(),
          activeReaders: 0,
        };
        readSnapshots.set(snapshot.id, snapshot);
        scheduleReadSnapshotExpiry(snapshot);
        cache?.set(filePath, { snapshot, identity });
        if (reuseRecent && precise) rememberRecentWorkspaceSnapshot(recentKey, snapshot, identity);
        countContext('snapshotReuses');
        return snapshot;
      } catch (error) {
        if (directory) await fs.rm(directory, { recursive: true, force: true });
        if (!(error as NodeJS.ErrnoException).code) throw error;
        // Linking can be unavailable or the cached snapshot can expire; copy normally.
      }
    }
    inputStream = inputHandle.createReadStream({ autoClose: false, highWaterMark: 64 * 1024 });
    const snapshot = await createReadSnapshotFromStream(
      repoPath,
      filePath,
      inputStream,
      'working-tree',
      Number(before.size),
      async () => {
        const after = await inputHandle.stat({ bigint: true });
        if (
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeNs !== after.mtimeNs ||
          before.ctimeNs !== after.ctimeNs
        ) {
          throw new Error(
            `Workspace source changed while taking a read snapshot: ${relativePath}; retry.`,
          );
        }
      },
    );
    cache?.set(filePath, { snapshot, identity });
    if (reuseRecent && precise) rememberRecentWorkspaceSnapshot(recentKey, snapshot, identity);
    return snapshot;
  } finally {
    inputStream?.destroy();
    await inputHandle.close();
  }
}

function rememberRecentWorkspaceSnapshot(
  key: string,
  snapshot: ReadSnapshot,
  identity: string,
): void {
  recentWorkspaceSnapshots.delete(key);
  recentWorkspaceSnapshots.set(key, { snapshot: new WeakRef(snapshot), identity });
  while (recentWorkspaceSnapshots.size > MAX_RECENT_WORKSPACE_SNAPSHOTS)
    recentWorkspaceSnapshots.delete(recentWorkspaceSnapshots.keys().next().value!);
}

async function createCommittedReadSnapshot(
  repo: ContextRepo,
  repoPath: string,
  rawPath: string,
  runtime: ContextRuntime,
  verifiedSource?: CommittedIndexSource,
): Promise<ReadSnapshot> {
  const relativePath = normalizeSafePath(rawPath);
  if (!relativePath) throw new Error(`Unsafe or sensitive repository path: ${rawPath}`);
  const source = verifiedSource ?? (await resolveCommittedIndexSource(repo, repoPath, runtime));
  const gitRoot = (await git(repoPath, ['rev-parse', '--show-toplevel'])).trim();
  if (path.resolve(gitRoot) !== path.resolve(repoPath))
    throw new Error('Committed source reads require the exact repository worktree root.');
  const treeEntry = await git(repoPath, [
    'ls-tree',
    '-z',
    source.commit,
    '--',
    `:(literal)${relativePath}`,
  ]);
  if (!treeEntry) {
    throw Object.assign(new Error(`File not found: ${relativePath}`), {
      code: 'CONTEXT_FILE_NOT_FOUND',
    });
  }
  const objectName = `${source.commit}:${relativePath}`;
  const sizeText = (await git(repoPath, ['cat-file', '-s', objectName])).trim();
  const size = Number(sizeText);
  if (!Number.isSafeInteger(size) || size < 0)
    throw new Error(`Committed source metadata is invalid for ${relativePath}.`);
  return createReadSnapshotFromStream(
    repoPath,
    relativePath,
    gitOutputChunks(repoPath, ['show', objectName]),
    'committed-index',
    size,
    undefined,
    source.commit,
  );
}

async function createReadSnapshotFromStream(
  repoPath: string,
  filePath: string,
  source: AsyncIterable<Uint8Array>,
  sourceKind: ReadSnapshot['source'],
  expectedByteLength: number,
  verifySource?: () => Promise<void>,
  indexedCommit?: string,
): Promise<ReadSnapshot> {
  const reservationBytes = await reserveReadSnapshotCapacity(expectedByteLength);
  let directory: string | undefined;
  let output: ReturnType<typeof createWriteStream> | undefined;
  let outputFinished: Promise<void> | undefined;
  let outputError: unknown;
  try {
    directory = await fs.mkdtemp(
      path.join(os.tmpdir(), `${READ_SNAPSHOT_PREFIX}${process.pid}-${PROCESS_START_HASH}-`),
    );
    await fs.chmod(directory, 0o700);
    const contentPath = path.join(directory, 'source.bin');
    output = createWriteStream(contentPath, {
      flags: 'wx',
      mode: 0o600,
      highWaterMark: 64 * 1024,
    });
    outputFinished = finished(output).catch((error: unknown) => {
      outputError = error;
    });
    const hash = createHash('sha256');
    let decoder: InstanceType<typeof TextDecoder> | undefined = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    });
    let binary = false;
    let byteLength = 0;
    let newlineCount = 0;
    let checkpointStride = 128;
    let lineCheckpoints = [{ line: 1, offset: 0 }];
    let lastByte = -1;
    for await (const chunk of source) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      countContext('readBytes', bytes.byteLength);
      const chunkStart = byteLength;
      byteLength += bytes.byteLength;
      if (byteLength > expectedByteLength)
        throw new Error('Source grew beyond its verified read snapshot size; retry the read.');
      hash.update(bytes);
      for (let offset = 0; (offset = bytes.indexOf(0x0a, offset)) >= 0; offset += 1) {
        newlineCount += 1;
        if (newlineCount % checkpointStride === 0) {
          lineCheckpoints.push({ line: newlineCount + 1, offset: chunkStart + offset + 1 });
          if (lineCheckpoints.length > 4096) {
            checkpointStride *= 2;
            lineCheckpoints = lineCheckpoints.filter(
              (checkpoint) => (checkpoint.line - 1) % checkpointStride === 0,
            );
          }
        }
      }
      if (bytes.byteLength > 0) lastByte = bytes[bytes.byteLength - 1];
      if (!binary) {
        if (bytes.includes(0)) {
          binary = true;
          decoder = undefined;
        } else {
          try {
            decoder?.decode(bytes, { stream: true });
          } catch {
            binary = true;
            decoder = undefined;
          }
        }
      }
      if (!output.write(bytes)) await once(output, 'drain');
    }
    output.end();
    await outputFinished;
    if (outputError) throw outputError;
    await verifySource?.();
    if (byteLength !== expectedByteLength)
      throw new Error(`Source changed while taking a read snapshot: ${filePath}; retry.`);
    if (!binary) {
      try {
        decoder?.decode();
      } catch {
        binary = true;
      }
    }
    const id = `ctx-read-v1-${randomUUID()}`;
    const snapshot: ReadSnapshot = {
      id,
      repoPath,
      filePath,
      directory,
      contentPath,
      binary,
      byteLength,
      totalLines: binary ? 0 : newlineCount + (byteLength > 0 && lastByte !== 0x0a ? 1 : 0),
      lineCheckpoints: binary ? [] : lineCheckpoints,
      sha256: hash.digest('hex'),
      source: sourceKind,
      ...(indexedCommit ? { indexedCommit } : {}),
      createdAt: Date.now(),
      lastAccessAt: Date.now(),
      activeReaders: 0,
    };
    readSnapshots.set(id, snapshot);
    countContext('snapshots');
    scheduleReadSnapshotExpiry(snapshot);
    return snapshot;
  } catch (error) {
    output?.destroy();
    await outputFinished;
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') {
      throw new Error(
        `Temporary storage ran out of space while creating the source snapshot for ${filePath}; the partial snapshot was removed. Free temporary storage and retry.`,
      );
    }
    throw error;
  } finally {
    releaseTemporaryStorage(reservationBytes);
  }
}

async function reserveReadSnapshotCapacity(byteLength: number): Promise<number> {
  if (!Number.isSafeInteger(byteLength) || byteLength < 0)
    throw new Error('Source snapshot size exceeds the safe integer range.');
  pruneSnapshots();
  return reserveTemporaryStorage([byteLength], 'source snapshot');
}

async function reserveTemporaryStorage(
  fileByteLengths: number[],
  purpose: string,
  directoryCount = 1,
): Promise<number> {
  if (
    !Number.isSafeInteger(directoryCount) ||
    directoryCount < 0 ||
    fileByteLengths.some((size) => !Number.isSafeInteger(size) || size < 0)
  )
    throw new Error(`Cannot safely estimate temporary storage for ${purpose}.`);
  let stat: Awaited<ReturnType<typeof fs.statfs>>;
  try {
    stat = await fs.statfs(os.tmpdir());
  } catch (error) {
    throw new Error(
      `Cannot verify temporary storage capacity for ${purpose}: ${errorText(error)}.`,
    );
  }
  const blockSize = Number(stat.bsize);
  const availableBlocks = Number(stat.bavail);
  if (
    !Number.isSafeInteger(blockSize) ||
    blockSize <= 0 ||
    !Number.isSafeInteger(availableBlocks) ||
    availableBlocks < 0
  )
    throw new Error(`Cannot safely calculate available temporary storage for ${purpose}.`);
  const availableBytes = availableBlocks * blockSize;
  const reservationBytes = temporaryStorageReservationBytes(
    fileByteLengths,
    blockSize,
    directoryCount,
  );
  if (!Number.isSafeInteger(availableBytes) || !Number.isSafeInteger(reservationBytes))
    throw new Error('Temporary storage capacity exceeds the safe integer range.');
  const usableBytes = Math.max(0, availableBytes - reservedTemporaryBytes);
  if (reservationBytes > usableBytes) {
    throw new Error(
      `Insufficient temporary storage for ${purpose}: need ${reservationBytes} bytes including filesystem allocation overhead; ${usableBytes} bytes are available after concurrent reservations. Existing snapshots and cursors were kept.`,
    );
  }
  reservedTemporaryBytes += reservationBytes;
  return reservationBytes;
}

function temporaryStorageReservationBytes(
  fileByteLengths: number[],
  blockSize: number,
  directoryCount: number,
): number {
  const fileBlocks = fileByteLengths.reduce(
    (total, byteLength) => total + Math.max(1, Math.ceil(byteLength / blockSize)),
    0,
  );
  return (fileBlocks + directoryCount) * blockSize;
}

function releaseTemporaryStorage(reservationBytes: number): void {
  reservedTemporaryBytes = Math.max(0, reservedTemporaryBytes - reservationBytes);
}

function storageWriteError(error: unknown, purpose: string): Error {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') {
    return new Error(
      `Temporary storage ran out of space while writing ${purpose}; the partial spool was removed. Free temporary storage and retry.`,
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

async function* gitOutputChunks(repoPath: string, args: string[]): AsyncGenerator<Buffer> {
  countContext('git');
  const child = spawn('git', args, { cwd: repoPath, stdio: ['ignore', 'pipe', 'pipe'] });
  if (!child.stdout || !child.stderr) throw new Error('git source streams were unavailable.');
  let stderr = '';
  let timedOut = false;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
  });
  const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 30_000);
  timer.unref();
  try {
    for await (const chunk of child.stdout)
      yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const result = await completion;
    if (timedOut)
      throw new Error(`git ${args.slice(0, 2).join(' ')} timed out reading committed source.`);
    if (result.code !== 0)
      throw new Error(
        `git ${args.slice(0, 2).join(' ')} failed (${result.code ?? result.signal}): ${stderr.trim().slice(0, 300)}`,
      );
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

function pruneSnapshots(): void {
  const expiresBefore = Date.now() - SNAPSHOT_TTL_MS;
  for (const [id, snapshot] of readSnapshots) {
    if (snapshot.lastAccessAt < expiresBefore && snapshot.activeReaders === 0) {
      if (snapshot.issuedReceipt) readReceipts.delete(snapshot.issuedReceipt);
      readSnapshots.delete(id);
      if (snapshot.expiryTimer) clearTimeout(snapshot.expiryTimer);
      void fs.rm(snapshot.directory, { recursive: true, force: true });
    }
  }
}

function touchReadSnapshot(snapshot: ReadSnapshot): void {
  if (readSnapshots.get(snapshot.id) !== snapshot) return;
  snapshot.lastAccessAt = Date.now();
  scheduleReadSnapshotExpiry(snapshot);
}

function scheduleReadSnapshotExpiry(
  snapshot: ReadSnapshot,
  delayMs = Math.max(0, snapshot.lastAccessAt + SNAPSHOT_TTL_MS - Date.now()),
): void {
  if (snapshot.expiryTimer) clearTimeout(snapshot.expiryTimer);
  snapshot.expiryTimer = setTimeout(async () => {
    if (readSnapshots.get(snapshot.id) !== snapshot) return;
    if (snapshot.activeReaders > 0) {
      scheduleReadSnapshotExpiry(snapshot, 1_000);
      return;
    }
    const remainingMs = snapshot.lastAccessAt + SNAPSHOT_TTL_MS - Date.now();
    if (remainingMs > 0) {
      scheduleReadSnapshotExpiry(snapshot, remainingMs);
      return;
    }
    if (snapshot.issuedReceipt) readReceipts.delete(snapshot.issuedReceipt);
    readSnapshots.delete(snapshot.id);
    await fs.rm(snapshot.directory, { recursive: true, force: true });
  }, delayMs);
  snapshot.expiryTimer.unref();
}

async function continuePackage(
  repoPath: string,
  params: ContextParams,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
): Promise<Record<string, unknown>> {
  const state = decodePackageCursor(params.cursor as string);
  const spool = packageSpools.get(state.spoolId);
  if (!spool)
    throw new Error(
      'Continuation cursor is unknown or expired; rerun the original gn_context request.',
    );
  if (spool.repoPath !== repoPath)
    throw new Error('Continuation cursor belongs to a different repository.');
  if (spool.action !== params.action)
    throw new Error(`Continuation cursor belongs to action=${spool.action}.`);

  const snapshotId =
    typeof spool.metadata.snapshotId === 'string' ? spool.metadata.snapshotId : undefined;
  const sourceSnapshot = snapshotId ? readSnapshots.get(snapshotId) : undefined;
  if (snapshotId && !sourceSnapshot)
    throw new Error('Read snapshot is unknown or expired; call gn_context(action: "read") again.');
  if (sourceSnapshot && sourceSnapshot.repoPath !== repoPath)
    throw new Error('Read continuation cursor belongs to a different repository.');

  spool.activeReaders += 1;
  spool.lastAccessAt = Date.now();
  if (sourceSnapshot) {
    sourceSnapshot.activeReaders += 1;
    touchReadSnapshot(sourceSnapshot);
  }
  try {
    const snapshotDiff = spool.action === 'changes' && spool.metadata.source === 'read-snapshot';
    const fields: PackageOffsetKey[] = [
      ...CONTINUATION_ARRAYS.filter((field) => !(snapshotDiff && field === 'files')),
      ...(snapshotDiff ? (['removedLines', 'addedLines'] as const) : []),
    ];
    const activeField = fields.find((field) => {
      const bytes = spool.arrayBytes[field];
      return bytes !== undefined && (state.offsets[field] ?? 0) < bytes;
    });
    if (!activeField) throw new Error('Continuation cursor has no remaining package data.');

    let page = structuredClone(spool.metadata);
    if (snapshotDiff) {
      const file = asRecord(Array.isArray(page.files) ? page.files[0] : undefined);
      if (file) file[activeField === 'removedLines' ? 'removed' : 'added'] = [];
    } else {
      page[activeField] = [];
    }
    let offset = state.offsets[activeField] ?? 0;
    let hasProgress = false;
    const arrayPath = spool.arrayPaths[activeField];
    if (!arrayPath) throw new Error('Continuation package data file is missing.');
    const input = await fs.open(arrayPath, 'r');
    try {
      while (offset < (spool.arrayBytes[activeField] ?? 0)) {
        const next = await readPackageArrayItem(input, offset);
        if (!next) throw new Error('Continuation package ended before its recorded byte length.');
        const candidate = structuredClone(page);
        if (snapshotDiff) {
          const file = asRecord(Array.isArray(candidate.files) ? candidate.files[0] : undefined);
          const key = activeField === 'removedLines' ? 'removed' : 'added';
          const values = Array.isArray(file?.[key]) ? (file[key] as unknown[]) : [];
          values.push(next.value);
          if (file) file[key] = values;
        } else {
          const values = Array.isArray(candidate[activeField])
            ? (candidate[activeField] as unknown[])
            : [];
          values.push(next.value);
          candidate[activeField] = values;
        }
        const nextOffsets = { ...state.offsets, [activeField]: next.endOffset };
        const cursor = packageHasMore(spool, nextOffsets)
          ? encodePackageCursor({ spoolId: spool.id, offsets: nextOffsets })
          : undefined;
        if (cursor) {
          candidate.continuationCursor = cursor;
          const budgetInfo = asRecord(candidate.budget);
          if (budgetInfo) budgetInfo.truncated = true;
        } else delete candidate.continuationCursor;
        const fitted = fitPackageBudget(candidate, budget, requestedBytes, requestedTokens);
        const accepted = snapshotDiff
          ? (snapshotChangeLines(fitted, activeField === 'removedLines' ? 'removed' : 'added')
              ?.length ?? 0) >
            (snapshotChangeLines(page, activeField === 'removedLines' ? 'removed' : 'added')
              ?.length ?? 0)
          : (Array.isArray(fitted[activeField]) ? fitted[activeField].length : 0) >
            (Array.isArray(page[activeField]) ? (page[activeField] as unknown[]).length : 0);
        if (!accepted) break;
        page = fitted;
        offset = next.endOffset;
        hasProgress = true;
      }
    } finally {
      await input.close();
    }
    if (!hasProgress)
      throw new Error(
        `The next gn_context item cannot fit within budget_bytes=${budget}; increase the byte or token budget.`,
      );

    const nextOffsets = { ...state.offsets, [activeField]: offset };
    const cursor = packageHasMore(spool, nextOffsets)
      ? encodePackageCursor({ spoolId: spool.id, offsets: nextOffsets })
      : undefined;
    if (cursor) page.continuationCursor = cursor;
    else delete page.continuationCursor;
    const budgetInfo = asRecord(page.budget);
    if (budgetInfo && cursor) budgetInfo.truncated = true;
    updateReadRange(page);
    updateBudgetMetrics(page);
    spool.lastAccessAt = Date.now();
    schedulePackageSpoolExpiry(spool);
    return page;
  } finally {
    spool.activeReaders = Math.max(0, spool.activeReaders - 1);
    if (sourceSnapshot) {
      sourceSnapshot.activeReaders = Math.max(0, sourceSnapshot.activeReaders - 1);
      touchReadSnapshot(sourceSnapshot);
    }
  }
}

async function addContinuationIfNeeded(
  repoPath: string,
  action: 'context' | 'read' | 'changes',
  complete: Record<string, unknown>,
  fitted: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const offsets: Partial<Record<PackageOffsetKey, number>> = {};
  const remainingFields: string[] = [];
  let hasProgress = false;
  for (const field of CONTINUATION_ARRAYS) {
    if (field === 'files' && complete.action === 'changes' && complete.source === 'read-snapshot')
      continue;
    const allValues = complete[field];
    if (!Array.isArray(allValues)) continue;
    const returnedCount = Array.isArray(fitted[field]) ? fitted[field].length : 0;
    offsets[field] = returnedCount;
    if (returnedCount > 0) hasProgress = true;
    if (returnedCount < allValues.length) remainingFields.push(field);
  }
  for (const field of ['removed', 'added'] as const) {
    const allValues = snapshotChangeLines(complete, field);
    if (!allValues) continue;
    const offsetKey = `${field}Lines` as 'removedLines' | 'addedLines';
    const returnedCount = snapshotChangeLines(fitted, field)?.length ?? 0;
    offsets[offsetKey] = returnedCount;
    if (returnedCount > 0) hasProgress = true;
    if (returnedCount < allValues.length) remainingFields.push(offsetKey);
  }
  if (remainingFields.length === 0) {
    delete fitted.continuationCursor;
    const budget = asRecord(fitted.budget);
    if (budget)
      budget.truncated = Object.values(asRecord(fitted.truncation) ?? {}).some(
        (value) => typeof value === 'number' && value > 0,
      );
    updateBudgetMetrics(fitted);
    return fitted;
  }
  if (!hasProgress) {
    throw new Error(
      `The first gn_context item cannot fit within budget_bytes; increase it up to ${MAX_BUDGET_BYTES} bytes or request a smaller source section. Minimum response is ${Buffer.byteLength(JSON.stringify(fitted), 'utf8')} bytes.`,
    );
  }
  fitted.continuationCursor = await saveContinuation(repoPath, action, complete, offsets);
  updateBudgetMetrics(fitted);
  return fitted;
}

async function saveContinuation(
  repoPath: string,
  action: 'context' | 'read' | 'changes',
  result: Record<string, unknown>,
  initialOffsets: Partial<Record<PackageOffsetKey, number>>,
): Promise<string> {
  const snapshotDiff = action === 'changes' && result.source === 'read-snapshot';
  const metadata = structuredClone(result);
  const values = new Map<PackageOffsetKey, unknown[]>();
  const initialByteOffsets: Partial<Record<PackageOffsetKey, number>> = {};
  const arrayPaths: PackageDiskSpool['arrayPaths'] = {};
  const arrayBytes: PackageDiskSpool['arrayBytes'] = {};
  let directory: string | undefined;
  let reservationBytes = 0;
  try {
    for (const field of CONTINUATION_ARRAYS) {
      if (snapshotDiff && field === 'files') continue;
      if (!Array.isArray(metadata[field])) continue;
      values.set(field, metadata[field] as unknown[]);
      metadata[field] = [];
    }
    if (snapshotDiff) {
      const file = asRecord(Array.isArray(metadata.files) ? metadata.files[0] : undefined);
      for (const field of ['removed', 'added'] as const) {
        const offsetKey = `${field}Lines` as const;
        const items = Array.isArray(file?.[field]) ? (file[field] as unknown[]) : [];
        values.set(offsetKey, items);
        if (file) file[field] = [];
      }
    }
    const arrays = [...values.entries()].filter(
      ([field, items]) => (initialOffsets[field] ?? 0) < items.length,
    );
    const arraySizes = arrays.map(([, items]) => packageArrayBytes(items));
    reservationBytes = await reserveTemporaryStorage(arraySizes, 'gn_context continuation package');
    const spoolDirectory = await fs.mkdtemp(
      path.join(os.tmpdir(), `${PACKAGE_SPOOL_PREFIX}${process.pid}-${PROCESS_START_HASH}-`),
    );
    directory = spoolDirectory;
    await fs.chmod(spoolDirectory, 0o700);
    for (const [arrayIndex, [field, items]] of arrays.entries()) {
      const filePath = path.join(spoolDirectory, `${field}.ndjson`);
      const written = await writePackageArray(filePath, items, initialOffsets[field] ?? 0);
      if (written.bytes !== arraySizes[arrayIndex])
        throw new Error('Continuation package size changed while writing its disk spool.');
      arrayPaths[field] = filePath;
      arrayBytes[field] = written.bytes;
      initialByteOffsets[field] = written.initialOffset;
    }
    const id = randomBytes(16).toString('base64url');
    const createdAt = Date.now();
    const spool: PackageDiskSpool = {
      id,
      repoPath,
      action,
      directory: spoolDirectory,
      metadata,
      arrayPaths,
      arrayBytes,
      createdAt,
      lastAccessAt: createdAt,
      activeReaders: 0,
    };
    packageSpools.set(id, spool);
    schedulePackageSpoolExpiry(spool);
    return encodePackageCursor({ spoolId: id, offsets: initialByteOffsets });
  } catch (error) {
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    throw storageWriteError(error, 'the gn_context continuation package');
  } finally {
    releaseTemporaryStorage(reservationBytes);
  }
}

function packageArrayBytes(items: unknown[]): number {
  let total = 0;
  for (const item of items) {
    const serialized = JSON.stringify(item);
    if (serialized === undefined)
      throw new Error('Continuation package contains a value that cannot be serialized.');
    total += Buffer.byteLength(serialized, 'utf8') + 1;
    if (!Number.isSafeInteger(total))
      throw new Error('Continuation package size exceeds the safe integer range.');
  }
  return total;
}

function snapshotChangeLines(
  result: Record<string, unknown>,
  field: 'removed' | 'added',
): unknown[] | undefined {
  if (result.action !== 'changes' || result.source !== 'read-snapshot') return undefined;
  const file = asRecord(Array.isArray(result.files) ? result.files[0] : undefined);
  return Array.isArray(file?.[field]) ? (file[field] as unknown[]) : undefined;
}

function packageHasMore(
  spool: PackageDiskSpool,
  offsets: Partial<Record<PackageOffsetKey, number>>,
): boolean {
  return Object.entries(spool.arrayBytes).some(([field, size]) => {
    const key = field as PackageOffsetKey;
    return size !== undefined && (offsets[key] ?? 0) < size;
  });
}

function encodePackageCursor(state: PackageCursorState): string {
  const keys: PackageOffsetKey[] = [...CONTINUATION_ARRAYS, 'removedLines', 'addedLines'];
  const compact = [
    state.spoolId,
    Object.entries(state.offsets)
      .filter(([, offset]) => typeof offset === 'number' && offset > 0)
      .map(([field, offset]) => [keys.indexOf(field as PackageOffsetKey), offset]),
  ];
  const payload = Buffer.from(JSON.stringify(compact), 'utf8').toString('base64url');
  const signature = createHmac('sha256', changeCursorSecret).update(payload).digest('base64url');
  return `ctx-page-v2-${payload}.${signature}`;
}

function decodePackageCursor(cursor: string): PackageCursorState {
  const prefix = 'ctx-page-v2-';
  if (!cursor.startsWith(prefix) || cursor.length > 2_048)
    throw new Error('Continuation cursor is invalid.');
  const [payload, signature, extra] = cursor.slice(prefix.length).split('.');
  if (!payload || !signature || extra !== undefined)
    throw new Error('Continuation cursor is invalid.');
  const expected = createHmac('sha256', changeCursorSecret).update(payload).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    throw new Error('Continuation cursor is invalid.');
  }
  if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected))
    throw new Error('Continuation cursor signature is invalid.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Continuation cursor is invalid.');
  }
  if (
    !Array.isArray(parsed) ||
    typeof parsed[0] !== 'string' ||
    !Array.isArray(parsed[1]) ||
    parsed[1].some(
      (entry) =>
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        !Number.isSafeInteger(entry[0]) ||
        (entry[0] as number) < 0 ||
        (entry[0] as number) >= CONTINUATION_ARRAYS.length + 2 ||
        !Number.isSafeInteger(entry[1]) ||
        (entry[1] as number) < 1,
    )
  )
    throw new Error('Continuation cursor is invalid.');
  const keys: PackageOffsetKey[] = [...CONTINUATION_ARRAYS, 'removedLines', 'addedLines'];
  const offsets: Partial<Record<PackageOffsetKey, number>> = {};
  for (const [index, offset] of parsed[1] as Array<[number, number]>) {
    offsets[keys[index]] = offset;
  }
  return { spoolId: parsed[0], offsets };
}

/** Check a saved discovery cursor without extending its lifetime. */
export function isContextPackageCursorAvailable(repoPath: string, cursor: string): boolean {
  try {
    const spool = packageSpools.get(decodePackageCursor(cursor).spoolId);
    return Boolean(
      spool &&
      spool.repoPath === repoPath &&
      spool.action === 'context' &&
      (spool.activeReaders > 0 || spool.lastAccessAt >= Date.now() - SNAPSHOT_TTL_MS),
    );
  } catch {
    return false;
  }
}

function encodeReadPageCursor(state: ReadPageCursorState): string {
  const match = /^ctx-read-v1-([0-9a-f-]{36})$/.exec(state.snapshotId);
  if (!match) throw new Error('Read snapshot identity is invalid.');
  const bytes = [
    ...Buffer.from(match[1].replaceAll('-', ''), 'hex'),
    state.kind === 'binary' ? 1 : 0,
  ];
  for (const value of [
    state.byteOffset,
    state.line,
    state.partIndex,
    state.partByteOffset,
    state.linePartCount,
  ]) {
    let remaining = value;
    while (remaining >= 0x80) {
      bytes.push((remaining % 0x80) | 0x80);
      remaining = Math.floor(remaining / 0x80);
    }
    bytes.push(remaining);
  }
  const payload = Buffer.from(bytes).toString('base64url');
  const signature = createHmac('sha256', readPageCursorSecret).update(payload).digest('base64url');
  return `ctx-read-page-v1-${payload}.${signature}`;
}

function decodeReadPageCursor(cursor: string): ReadPageCursorState {
  const prefix = 'ctx-read-page-v1-';
  if (!cursor.startsWith(prefix) || cursor.length > 2_048)
    throw new Error('Read continuation cursor is invalid.');
  const [payload, signature, extra] = cursor.slice(prefix.length).split('.');
  if (!payload || !signature || extra !== undefined)
    throw new Error('Read continuation cursor is invalid.');
  const expected = createHmac('sha256', readPageCursorSecret).update(payload).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    throw new Error('Read continuation cursor is invalid.');
  }
  if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected))
    throw new Error('Read continuation cursor signature is invalid.');
  let parsed: Buffer;
  try {
    parsed = Buffer.from(payload, 'base64url');
  } catch {
    throw new Error('Read continuation cursor is invalid.');
  }
  if (parsed.byteLength < 22 || (parsed[16] !== 0 && parsed[16] !== 1))
    throw new Error('Read continuation cursor is invalid.');
  const values: number[] = [];
  let offset = 17;
  for (let field = 0; field < 5; field += 1) {
    let value = 0;
    let factor = 1;
    let read = false;
    for (let index = 0; index < 8 && offset < parsed.byteLength; index += 1) {
      const byte = parsed[offset++];
      value += (byte & 0x7f) * factor;
      if (!Number.isSafeInteger(value)) throw new Error('Read continuation cursor is invalid.');
      read = true;
      if ((byte & 0x80) === 0) break;
      factor *= 0x80;
    }
    if (!read || (parsed[offset - 1] & 0x80) !== 0)
      throw new Error('Read continuation cursor is invalid.');
    values.push(value);
  }
  if (offset !== parsed.byteLength || values[1] < 1 || (values[2] > 0 && values[4] <= values[2]))
    throw new Error('Read continuation cursor is invalid.');
  const hex = parsed.subarray(0, 16).toString('hex');
  const snapshotId = `ctx-read-v1-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return {
    snapshotId,
    kind: parsed[16] === 1 ? 'binary' : 'text',
    byteOffset: values[0],
    line: values[1],
    partIndex: values[2],
    partByteOffset: values[3],
    linePartCount: values[4],
  };
}

function encodeSnapshotDiffCursor(state: SnapshotDiffCursorState): string {
  const currentId = /^ctx-read-v1-([0-9a-f-]{36})$/.exec(state.currentSnapshotId)?.[1];
  if (!currentId) throw new Error('Snapshot diff identity is invalid.');
  const bytes = [
    ...Buffer.from(currentId.replaceAll('-', ''), 'hex'),
    state.phase === 'added' ? 1 : 0,
  ];
  for (const value of [
    state.byteOffset,
    state.line,
    state.partIndex,
    state.partByteOffset,
    state.removedEmitted,
    state.addedEmitted,
  ]) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error('Snapshot diff cursor state is invalid.');
    let remaining = value;
    while (remaining >= 0x80) {
      bytes.push((remaining % 0x80) | 0x80);
      remaining = Math.floor(remaining / 0x80);
    }
    bytes.push(remaining);
  }
  const payload = Buffer.from(bytes).toString('base64url');
  const signature = createHmac('sha256', readPageCursorSecret).update(payload).digest('base64url');
  return `ctx-snapshot-diff-v1-${payload}.${signature}`;
}

function decodeSnapshotDiffCursor(cursor: string): SnapshotDiffCursorState {
  const prefix = 'ctx-snapshot-diff-v1-';
  if (!cursor.startsWith(prefix) || cursor.length > 2_048)
    throw new Error('Snapshot diff continuation is invalid.');
  const [payload, signature, extra] = cursor.slice(prefix.length).split('.');
  if (!payload || !signature || extra !== undefined)
    throw new Error('Snapshot diff continuation is invalid.');
  const expected = createHmac('sha256', readPageCursorSecret).update(payload).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    throw new Error('Snapshot diff continuation is invalid.');
  }
  if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected))
    throw new Error('Snapshot diff continuation signature is invalid.');
  let parsed: Buffer;
  try {
    parsed = Buffer.from(payload, 'base64url');
  } catch {
    throw new Error('Snapshot diff continuation is invalid.');
  }
  if (parsed.byteLength < 23 || (parsed[16] & 0xfe) !== 0)
    throw new Error('Snapshot diff continuation is invalid.');
  const values: number[] = [];
  let offset = 17;
  for (let field = 0; field < 6; field += 1) {
    let value = 0;
    let factor = 1;
    let read = false;
    for (let index = 0; index < 8 && offset < parsed.byteLength; index += 1) {
      const byte = parsed[offset++];
      value += (byte & 0x7f) * factor;
      if (!Number.isSafeInteger(value)) throw new Error('Snapshot diff continuation is invalid.');
      read = true;
      if ((byte & 0x80) === 0) break;
      factor *= 0x80;
    }
    if (!read || (parsed[offset - 1] & 0x80) !== 0)
      throw new Error('Snapshot diff continuation is invalid.');
    values.push(value);
  }
  if (offset !== parsed.byteLength) throw new Error('Snapshot diff continuation is invalid.');
  const currentHex = parsed.subarray(0, 16).toString('hex');
  const asUuid = (hex: string): string =>
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const currentSnapshotId = `ctx-read-v1-${asUuid(currentHex)}`;
  const plan = readSnapshots.get(currentSnapshotId)?.snapshotDiffPlan;
  if (!plan)
    throw new Error('Snapshot diff continuation is unknown or expired; rerun read before changes.');
  return {
    ...plan,
    currentSnapshotId,
    phase: parsed[16] === 1 ? 'added' : 'removed',
    removedEmitted: values[4],
    addedEmitted: values[5],
    byteOffset: values[0],
    line: values[1],
    partIndex: values[2],
    partByteOffset: values[3],
    linePartCount: 0,
  };
}

async function writePackageArray(
  filePath: string,
  values: unknown[],
  initialCount: number,
): Promise<{ bytes: number; initialOffset: number }> {
  const output = await fs.open(filePath, 'wx', 0o600);
  let totalBytes = 0;
  let initialOffset = initialCount === 0 ? 0 : -1;
  let batch: Buffer[] = [];
  let batchBytes = 0;
  try {
    for (let index = 0; index < values.length; index += 1) {
      const record = Buffer.from(`${JSON.stringify(values[index])}\n`, 'utf8');
      batch.push(record);
      batchBytes += record.byteLength;
      totalBytes += record.byteLength;
      if (index + 1 === initialCount) initialOffset = totalBytes;
      if (batchBytes >= 256 * 1024) {
        await writeBufferAt(output, Buffer.concat(batch, batchBytes), totalBytes - batchBytes);
        batch = [];
        batchBytes = 0;
      }
    }
    if (batchBytes > 0)
      await writeBufferAt(output, Buffer.concat(batch, batchBytes), totalBytes - batchBytes);
    await output.sync();
    if (initialOffset < 0) initialOffset = totalBytes;
    return { bytes: totalBytes, initialOffset };
  } finally {
    await output.close();
  }
}

async function readPackageArrayItem(
  input: fs.FileHandle,
  offset: number,
): Promise<{ value: unknown; endOffset: number } | null> {
  const chunks: Buffer[] = [];
  let position = offset;
  let total = 0;
  while (total <= 1024 * 1024) {
    const chunk = Buffer.alloc(4 * 1024);
    const { bytesRead } = await input.read(chunk, 0, chunk.byteLength, position);
    if (bytesRead === 0) return null;
    const bytes = chunk.subarray(0, bytesRead);
    const newline = bytes.indexOf(0x0a);
    if (newline >= 0) {
      chunks.push(bytes.subarray(0, newline));
      total += newline;
      return {
        value: JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown,
        endOffset: position + newline + 1,
      };
    }
    chunks.push(bytes);
    total += bytesRead;
    position += bytesRead;
  }
  throw new Error('A continuation item exceeds the 1 MiB item limit.');
}

function schedulePackageSpoolExpiry(
  spool: PackageDiskSpool,
  delayMs = Math.max(0, spool.lastAccessAt + SNAPSHOT_TTL_MS - Date.now()),
): void {
  if (spool.expiryTimer) clearTimeout(spool.expiryTimer);
  spool.expiryTimer = setTimeout(async () => expirePackageSpool(spool), delayMs);
  spool.expiryTimer.unref();
}

async function expirePackageSpool(spool: PackageDiskSpool): Promise<void> {
  if (packageSpools.get(spool.id) !== spool) return;
  const remainingMs = spool.lastAccessAt + SNAPSHOT_TTL_MS - Date.now();
  if (remainingMs > 0) {
    schedulePackageSpoolExpiry(spool, remainingMs);
    return;
  }
  if (spool.activeReaders > 0) {
    schedulePackageSpoolExpiry(spool, 1_000);
    return;
  }
  packageSpools.delete(spool.id);
  await fs.rm(spool.directory, { recursive: true, force: true });
}

function updateReadRange(result: Record<string, unknown>): void {
  if (result.action !== 'read') return;
  const range = asRecord(result.range);
  if (!range) return;
  if (Array.isArray(result.binaryChunks)) {
    const first = asRecord(result.binaryChunks[0]);
    const last = asRecord(result.binaryChunks[result.binaryChunks.length - 1]);
    if (Number.isSafeInteger(first?.byteOffset)) range.startByte = first.byteOffset;
    else delete range.startByte;
    if (Number.isSafeInteger(last?.byteOffset) && typeof last.base64 === 'string') {
      range.endByte = Number(last.byteOffset) + Buffer.byteLength(last.base64, 'base64');
    } else delete range.endByte;
    return;
  }
  if (!Array.isArray(result.lines)) return;
  const firstLine = asRecord(result.lines[0])?.line;
  const lastLine = asRecord(result.lines[result.lines.length - 1])?.line;
  if (Number.isSafeInteger(firstLine)) range.startLine = firstLine;
  if (Number.isSafeInteger(lastLine)) range.endLine = lastLine;
  else delete result.range;
}

function updateBudgetMetrics(result: Record<string, unknown>): void {
  const budget = asRecord(result.budget);
  if (!budget || !Number.isSafeInteger(budget.effectiveBytes)) return;
  const effectiveBytes = budget.effectiveBytes as number;
  budget.returnedBytes = 0;
  budget.estimatedTokens = 0;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    budget.returnedBytes = bytes;
    budget.estimatedTokens = Math.ceil(bytes / 4);
  }
  const actualBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  if (actualBytes > effectiveBytes)
    throw new Error(
      `The complete gn_context page needs ${actualBytes} bytes (reported ${String(budget.returnedBytes)}, cursor ${typeof result.continuationCursor === 'string' ? 'present' : 'absent'}); effective budget is ${effectiveBytes}.`,
    );
}

function measureBudgetedResponseBytes(
  result: Record<string, unknown>,
  effectiveBytes: number,
  requestedBytes: number,
  requestedTokens: number,
): number {
  const budget = {
    requestedBytes,
    requestedTokens,
    effectiveBytes,
    estimatedTokens: 0,
    returnedBytes: 0,
    truncated: typeof result.continuationCursor === 'string',
  };
  result.budget = budget;
  let bytes = 0;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    budget.returnedBytes = bytes;
    budget.estimatedTokens = Math.ceil(bytes / 4);
  }
  return Buffer.byteLength(JSON.stringify(result), 'utf8');
}

async function* enumerateGitChangePaths(
  repoPath: string,
  baseCommit: string,
  pathFilters: string[],
): AsyncGenerator<{ path: string; status: string; untracked: boolean }> {
  const pathArgs = pathFilters.length > 0 ? ['--', ...pathFilters] : [];
  for await (const record of gitNulRecords(
    repoPath,
    ['--literal-pathspecs', 'diff', '--name-status', '-z', '--no-renames', baseCommit, ...pathArgs],
    'status-path',
  )) {
    if (typeof record === 'string') continue;
    yield {
      path: record.path,
      status: record.status,
      untracked: false,
    };
  }
  for await (const record of gitNulRecords(
    repoPath,
    ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', ...pathArgs],
    'path',
  )) {
    if (typeof record === 'string') yield { path: record, status: 'added', untracked: true };
  }
}

async function* gitNulRecords(
  repoPath: string,
  args: string[],
  mode: 'path' | 'status-path',
): AsyncGenerator<string | { status: string; path: string }> {
  countContext('git');
  const child = spawn('git', args, { cwd: repoPath, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer | string) => {
    if (stderr.length < 4_096) stderr += chunk.toString().slice(0, 4_096 - stderr.length);
  });
  const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  let buffered = Buffer.alloc(0);
  let status: string | undefined;
  const stdout = child.stdout;
  if (!stdout) throw new Error('Git stdout stream was unavailable.');
  for await (const chunk of stdout) {
    buffered = Buffer.concat([buffered, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    let delimiter = buffered.indexOf(0);
    while (delimiter >= 0) {
      const field = buffered.subarray(0, delimiter).toString('utf8');
      buffered = buffered.subarray(delimiter + 1);
      if (mode === 'path') {
        yield field;
      } else if (status === undefined) {
        status = field;
      } else {
        yield { status, path: field };
        status = undefined;
      }
      delimiter = buffered.indexOf(0);
    }
  }
  const result = await completion;
  if (result.code !== 0) {
    throw new Error(
      `git ${args.slice(1, 3).join(' ')} failed (${result.code ?? result.signal}): ${stderr.trim().slice(0, 300)}`,
    );
  }
  if (buffered.length > 0 || status !== undefined)
    throw new Error('Git returned an incomplete NUL-delimited change list.');
}

async function appendGitPatch(
  repoPath: string,
  args: string[],
  output: fs.FileHandle,
  offset: number,
): Promise<number> {
  countContext('git');
  const child = spawn('git', args, { cwd: repoPath, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer | string) => {
    if (stderr.length < 4_096) stderr += chunk.toString().slice(0, 4_096 - stderr.length);
  });
  const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  let written = 0;
  const stdout = child.stdout;
  try {
    if (!stdout) throw new Error('Git diff stdout stream was unavailable.');
    for await (const chunk of stdout) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      await writeGitSpoolBufferAt(output, bytes, offset + written, 'Git change patch');
      written += bytes.byteLength;
    }
    const result = await completion;
    // git diff --no-index returns 1 when it reports the expected difference.
    if (result.code !== 0 && result.code !== 1) {
      throw new Error(
        `git diff failed (${result.code ?? result.signal}): ${stderr.trim().slice(0, 300)}`,
      );
    }
    return written;
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await completion.catch(() => {});
    throw storageWriteError(error, 'Git change patch');
  }
}

async function writeBufferAt(
  output: fs.FileHandle,
  value: Buffer,
  position: number,
): Promise<void> {
  let written = 0;
  while (written < value.byteLength) {
    const result = await output.write(
      value,
      written,
      value.byteLength - written,
      position + written,
    );
    if (result.bytesWritten <= 0)
      throw new Error('Could not write the disk-backed Git change spool.');
    written += result.bytesWritten;
  }
}

async function writeGitSpoolBufferAt(
  output: fs.FileHandle,
  value: Buffer,
  position: number,
  purpose: string,
): Promise<void> {
  const reservationBytes = await reserveTemporaryStorage([value.byteLength], purpose, 0);
  try {
    await writeBufferAt(output, value, position);
  } catch (error) {
    throw storageWriteError(error, purpose);
  } finally {
    releaseTemporaryStorage(reservationBytes);
  }
}

function matchesAnyPathFilter(filePath: string, filters: string[]): boolean {
  return filters.some((filter) => filePath === filter || filePath.startsWith(`${filter}/`));
}

async function emitGitChangePage(
  spool: GitChangeSpool,
  initialState: GitChangeCursorState,
  budget: number,
  startedAt?: string,
  requestedBytes = budget,
  requestedTokens = Math.ceil(budget / 4),
): Promise<Record<string, unknown>> {
  spool.activeReaders += 1;
  spool.lastAccessAt = Date.now();
  let manifest: fs.FileHandle | undefined;
  let patches: fs.FileHandle | undefined;
  try {
    manifest = await fs.open(spool.manifestPath, 'r');
    patches = await fs.open(spool.patchPath, 'r');
    let state = { ...initialState };
    const files: Array<Record<string, unknown>> = [];
    while (state.manifestOffset < spool.manifestBytes) {
      const { entry, endOffset } = await readManifestEntry(manifest, state.manifestOffset);
      const partCount = Math.max(1, Math.ceil(entry.length / spool.patchPartBytes));
      const patchOffset = state.patchOffset;
      const toRead = Math.min(spool.patchPartBytes, Math.max(0, entry.length - patchOffset));
      const rawPatch = Buffer.alloc(toRead);
      if (toRead > 0) {
        const { bytesRead } = await patches.read(rawPatch, 0, toRead, entry.offset + patchOffset);
        if (bytesRead !== toRead)
          throw new Error('Git change spool ended before the patch was complete.');
      }
      const combined = Buffer.concat([
        state.pendingUtf8Tail ? Buffer.from(state.pendingUtf8Tail, 'base64') : Buffer.alloc(0),
        rawPatch,
      ]);
      const nextPatchOffset = patchOffset + toRead;
      const fileComplete = nextPatchOffset >= entry.length;
      const safeLength = fileComplete ? combined.byteLength : utf8CompletePrefixLength(combined);
      const patchText = combined.subarray(0, safeLength).toString('utf8');
      const pendingTail = fileComplete ? Buffer.alloc(0) : combined.subarray(safeLength);
      const nextState: GitChangeCursorState = {
        ...state,
        manifestOffset: fileComplete ? endOffset : state.manifestOffset,
        patchOffset: fileComplete ? 0 : nextPatchOffset,
        partIndex: fileComplete ? 1 : state.partIndex + 1,
        completedFiles: state.completedFiles + (fileComplete ? 1 : 0),
        returnedParts: state.returnedParts + 1,
        ...(pendingTail.byteLength > 0
          ? { pendingUtf8Tail: pendingTail.toString('base64') }
          : { pendingUtf8Tail: undefined }),
      };
      const record = {
        path: entry.path,
        status: entry.status,
        patch: patchText,
        patchPart: { index: state.partIndex, total: partCount },
        ...(entry.untracked ? { untracked: true } : {}),
      };
      const candidateFiles = [...files, record];
      const candidate = gitChangePageResult(
        spool,
        candidateFiles,
        nextState,
        budget,
        startedAt,
        requestedBytes,
        requestedTokens,
      );
      const candidateBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
      if (candidateBytes > budget) break;
      files.push(record);
      state = nextState;
    }

    if (files.length === 0 && state.manifestOffset < spool.manifestBytes) {
      throw new Error(
        `The next Git change patch part cannot fit within budget_bytes=${budget}; increase the budget up to ${MAX_BUDGET_BYTES} bytes.`,
      );
    }
    spool.lastAccessAt = Date.now();
    changeSpools.set(spool.id, spool);
    scheduleGitChangeSpoolExpiry(spool);
    const result = gitChangePageResult(
      spool,
      files,
      state,
      budget,
      startedAt,
      requestedBytes,
      requestedTokens,
    );
    // Advice is derived only from complete changed lines in patch fragments on
    // this page. It is not evidence that a test exists or has run.
    const suggestedChecks: Array<Record<string, unknown>> = [];
    for (const file of process.env.ONTOINDEX_NAVIGATION_V2 === '1' ? files : []) {
      const patch = String(file.patch ?? '');
      let line = 0;
      let oldLine = 0;
      for (const text of patch.split('\n').slice(0, -1)) {
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
        if (hunk) {
          oldLine = Number(hunk[1]);
          line = Number(hunk[2]);
          continue;
        }
        if ((!line && !oldLine) || text.startsWith('+++') || text.startsWith('---')) continue;
        if (text.startsWith('+') || text.startsWith('-')) {
          const removed = text.startsWith('-');
          const code = text.slice(1).trim();
          const kind = /^(?:\/\/|\/\*|\*|#)/.test(code)
            ? undefined
            : /\b(?:catch|throw|raise|reject|panic)\b/.test(code)
              ? 'error'
              : /\b(?:if|else|case|switch|unless)\b|\?\?/.test(code)
                ? 'branch'
                : undefined;
          if (
            kind &&
            suggestedChecks.filter((check) => check.revision === (removed ? 'base' : 'current'))
              .length < 2
          ) {
            suggestedChecks.push({
              path: file.path,
              line: removed ? oldLine : line,
              revision: removed ? 'base' : 'current',
              kind,
              suggestion: removed
                ? 'Check whether removing this path changes the expected behavior.'
                : kind === 'error'
                  ? 'Check this changed error path and its outcome.'
                  : 'Check both outcomes of this changed branch.',
              verification: 'not confirmed',
            });
          }
          if (removed) oldLine += 1;
          else line += 1;
        } else if (text.startsWith(' ')) {
          line += 1;
          oldLine += 1;
        }
      }
    }
    if (suggestedChecks.length) {
      result.suggestedChecks = suggestedChecks;
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') + 24 > budget)
        delete result.suggestedChecks;
      else updateBudgetMetrics(result);
    }
    Object.assign(result, {
      [Symbol.for('ontoindex.context.pageRetry')]: {
        retry: (nextBudget: number) =>
          emitGitChangePage(
            spool,
            initialState,
            nextBudget,
            startedAt,
            requestedBytes,
            requestedTokens,
          ),
      },
    });
    return result;
  } finally {
    await Promise.allSettled([manifest?.close(), patches?.close()]);
    spool.activeReaders = Math.max(0, spool.activeReaders - 1);
  }
}

function gitChangePageResult(
  spool: GitChangeSpool,
  files: Array<Record<string, unknown>>,
  state: GitChangeCursorState,
  budget: number,
  startedAt?: string,
  requestedBytes = budget,
  requestedTokens = Math.ceil(budget / 4),
): Record<string, unknown> {
  const hasMore = state.manifestOffset < spool.manifestBytes;
  const cursor = hasMore ? encodeGitChangeCursor(state) : undefined;
  const representedCurrentFile = state.patchOffset > 0 ? 1 : 0;
  const result: Record<string, unknown> = {
    version: 1,
    action: 'changes',
    source: 'git-base',
    base: { ref: spool.baseRef, commit: spool.baseCommit },
    current: {
      headCommit: spool.headCommit,
      worktreeIncluded: true,
      untrackedPathFilterApplied: spool.pathFilters.length > 0,
      untrackedFilesIncluded: spool.untrackedCount > 0,
      untrackedFilesTotal: spool.untrackedCount,
    },
    changed: spool.fileCount > 0,
    changedCount: spool.fileCount,
    totalPatchBytes: spool.totalPatchBytes,
    files,
    warnings:
      spool.unsafeCount > 0
        ? [`Skipped ${spool.unsafeCount} unsafe or non-regular changed paths.`]
        : [],
    limits: {
      perFilePatchByteLimit: null,
      aggregatePatchByteLimit: null,
      storage: 'private temporary disk spool',
      continuationExpiresMinutes: Math.floor(SNAPSHOT_TTL_MS / 60_000),
    },
    truncation: {
      files: Math.max(0, spool.fileCount - state.completedFiles - representedCurrentFile),
      patchParts: Math.max(0, spool.totalPatchParts - state.returnedParts),
      patches: 0,
      unsafeFilesSkipped: spool.unsafeCount,
      truncated: hasMore,
    },
    budget: {
      requestedBytes,
      requestedTokens,
      effectiveBytes: budget,
      estimatedTokens: 0,
      returnedBytes: 0,
      truncated: hasMore,
    },
    ...(startedAt ? { startedAt } : {}),
    ...(cursor ? { continuationCursor: cursor } : {}),
  };
  const budgetInfo = asRecord(result.budget) as {
    requestedBytes: number;
    estimatedTokens: number;
    returnedBytes: number;
    truncated: boolean;
  };
  let bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    budgetInfo.returnedBytes = bytes;
    budgetInfo.estimatedTokens = Math.ceil(bytes / 4);
    const updatedBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (updatedBytes === bytes) break;
    bytes = updatedBytes;
  }
  return result;
}

async function continueGitChanges(
  repoPath: string,
  cursor: string,
  budget: number,
  requestedBytes: number,
  requestedTokens: number,
): Promise<Record<string, unknown>> {
  const state = decodeGitChangeCursor(cursor);
  const spool = changeSpools.get(state.spoolId);
  if (!spool)
    throw new Error('Git changes continuation is unknown or expired; rerun the original request.');
  if (spool.repoPath !== repoPath)
    throw new Error('Git changes continuation belongs to a different repository.');
  if (state.manifestOffset > spool.manifestBytes || state.returnedParts > spool.totalPatchParts)
    throw new Error('Git changes continuation is invalid.');
  return emitGitChangePage(spool, state, budget, undefined, requestedBytes, requestedTokens);
}

async function readManifestEntry(
  manifest: fs.FileHandle,
  offset: number,
): Promise<{ entry: GitChangeManifestEntry; endOffset: number }> {
  const chunks: Buffer[] = [];
  let position = offset;
  let total = 0;
  while (total <= 64 * 1024) {
    const chunk = Buffer.alloc(4 * 1024);
    const { bytesRead } = await manifest.read(chunk, 0, chunk.byteLength, position);
    if (bytesRead === 0) break;
    const bytes = chunk.subarray(0, bytesRead);
    const newline = bytes.indexOf(0x0a);
    if (newline >= 0) {
      chunks.push(bytes.subarray(0, newline));
      total += newline;
      const raw = Buffer.concat(chunks, total).toString('utf8');
      return {
        entry: JSON.parse(raw) as GitChangeManifestEntry,
        endOffset: position + newline + 1,
      };
    }
    chunks.push(bytes);
    total += bytesRead;
    position += bytesRead;
  }
  throw new Error('Git changes manifest entry is missing or exceeds 64 KiB.');
}

function encodeGitChangeCursor(state: GitChangeCursorState): string {
  const payload = Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
  const signature = createHmac('sha256', changeCursorSecret).update(payload).digest('base64url');
  return `ctx-change-v1-${payload}.${signature}`;
}

function decodeGitChangeCursor(cursor: string): GitChangeCursorState {
  const prefix = 'ctx-change-v1-';
  if (!cursor.startsWith(prefix) || cursor.length > 2_048)
    throw new Error('Git changes continuation is invalid.');
  const [payload, signature, extra] = cursor.slice(prefix.length).split('.');
  if (!payload || !signature || extra !== undefined)
    throw new Error('Git changes continuation is invalid.');
  const expected = createHmac('sha256', changeCursorSecret).update(payload).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    throw new Error('Git changes continuation is invalid.');
  }
  if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected))
    throw new Error('Git changes continuation signature is invalid.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Git changes continuation is invalid.');
  }
  const value = asRecord(parsed);
  if (
    !value ||
    typeof value.spoolId !== 'string' ||
    !Number.isSafeInteger(value.manifestOffset) ||
    !Number.isSafeInteger(value.patchOffset) ||
    !Number.isSafeInteger(value.partIndex) ||
    !Number.isSafeInteger(value.completedFiles) ||
    !Number.isSafeInteger(value.returnedParts) ||
    (value.pendingUtf8Tail !== undefined && typeof value.pendingUtf8Tail !== 'string')
  )
    throw new Error('Git changes continuation is invalid.');
  return value as unknown as GitChangeCursorState;
}

async function pruneGitChangeSpools(): Promise<void> {
  const expiresBefore = Date.now() - SNAPSHOT_TTL_MS;
  for (const [id, spool] of changeSpools) {
    if (spool.activeReaders > 0 || spool.lastAccessAt >= expiresBefore) continue;
    if (spool.expiryTimer) clearTimeout(spool.expiryTimer);
    changeSpools.delete(id);
    try {
      await fs.rm(spool.directory, { recursive: true, force: true });
    } catch {
      changeSpools.set(id, spool);
      scheduleGitChangeSpoolExpiry(spool, 60_000);
    }
  }
  for (const [id, spool] of packageSpools) {
    if (spool.activeReaders > 0 || spool.lastAccessAt >= expiresBefore) continue;
    if (spool.expiryTimer) clearTimeout(spool.expiryTimer);
    packageSpools.delete(id);
    try {
      await fs.rm(spool.directory, { recursive: true, force: true });
    } catch {
      packageSpools.set(id, spool);
      schedulePackageSpoolExpiry(spool, 60_000);
    }
  }
  for (const [id, snapshot] of readSnapshots) {
    if (snapshot.activeReaders > 0 || snapshot.lastAccessAt >= expiresBefore) continue;
    if (snapshot.expiryTimer) clearTimeout(snapshot.expiryTimer);
    readSnapshots.delete(id);
    try {
      await fs.rm(snapshot.directory, { recursive: true, force: true });
    } catch {
      readSnapshots.set(id, snapshot);
      scheduleReadSnapshotExpiry(snapshot, 60_000);
    }
  }

  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await fs.readdir(os.tmpdir(), { withFileTypes: true });
  } catch {
    return;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  for (const entry of entries) {
    // Older untagged spool directories have no verifiable owner and are left untouched.
    const match = [CHANGE_SPOOL_PREFIX, PACKAGE_SPOOL_PREFIX, READ_SNAPSHOT_PREFIX]
      .map((prefix) => new RegExp(`^${prefix}(\\d+)-([a-f0-9]{16}|unknown)-`).exec(entry.name))
      .find(Boolean);
    if (!match || !entry.isDirectory()) continue;
    const ownerPid = Number(match[1]);
    const ownerStartHash = match[2];
    if (!Number.isSafeInteger(ownerPid) || ownerPid < 1) continue;
    if (isProcessAlive(ownerPid)) {
      const currentStartHash = getProcessStartHash(ownerPid);
      if (!currentStartHash || ownerStartHash === 'unknown' || currentStartHash === ownerStartHash)
        continue;
    }
    const directory = path.join(os.tmpdir(), entry.name);
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(directory);
    } catch {
      continue;
    }
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (uid !== undefined && stat.uid !== uid) ||
      (stat.mode & 0o077) !== 0
    )
      continue;
    await fs.rm(directory, { recursive: true, force: true });
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return asRecord(error)?.code !== 'ESRCH';
  }
}

function getProcessStartHash(pid: number): string | undefined {
  try {
    let token: string;
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const commandEnd = stat.lastIndexOf(')');
      if (commandEnd < 0) return undefined;
      const fieldsAfterCommand = stat
        .slice(commandEnd + 1)
        .trim()
        .split(/\s+/);
      const startTime = fieldsAfterCommand[19];
      if (!startTime) return undefined;
      token = `linux:${startTime}`;
    } else {
      token = `ps:${execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 1_000,
      }).trim()}`;
      if (token === 'ps:') return undefined;
    }
    return createHash('sha256').update(token).digest('hex').slice(0, 16);
  } catch {
    return undefined;
  }
}

function scheduleGitChangeSpoolExpiry(
  spool: GitChangeSpool,
  delayMs = Math.max(0, spool.lastAccessAt + SNAPSHOT_TTL_MS - Date.now()),
): void {
  if (spool.expiryTimer) clearTimeout(spool.expiryTimer);
  spool.expiryTimer = setTimeout(async () => expireGitChangeSpool(spool), delayMs);
  spool.expiryTimer.unref();
}

async function expireGitChangeSpool(spool: GitChangeSpool): Promise<void> {
  if (changeSpools.get(spool.id) !== spool) return;
  const remainingMs = spool.lastAccessAt + SNAPSHOT_TTL_MS - Date.now();
  if (remainingMs > 0) {
    scheduleGitChangeSpoolExpiry(spool, remainingMs);
    return;
  }
  if (spool.activeReaders > 0) {
    scheduleGitChangeSpoolExpiry(spool, 1_000);
    return;
  }
  changeSpools.delete(spool.id);
  try {
    await fs.rm(spool.directory, { recursive: true, force: true });
  } catch {
    changeSpools.set(spool.id, spool);
    scheduleGitChangeSpoolExpiry(spool, 60_000);
  }
}

function utf8CompletePrefixLength(value: Buffer): number {
  if (value.byteLength === 0) return 0;
  let start = value.byteLength - 1;
  let continuationBytes = 0;
  while (start >= 0 && (value[start] & 0xc0) === 0x80 && continuationBytes < 3) {
    continuationBytes += 1;
    start -= 1;
  }
  if (start < 0) return 0;
  const lead = value[start];
  const expected =
    lead >= 0xf0 && lead <= 0xf4
      ? 3
      : lead >= 0xe0 && lead <= 0xef
        ? 2
        : lead >= 0xc2 && lead <= 0xdf
          ? 1
          : 0;
  if (expected > continuationBytes) return start;
  return value.byteLength;
}

async function git(repoPath: string, args: string[], maxBuffer = 2 * 1024 * 1024): Promise<string> {
  countContext('git');
  const result = await execFileAsync('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    maxBuffer,
    timeout: 10_000,
  });
  return result.stdout;
}

async function gitBuffer(repoPath: string, args: string[]): Promise<Buffer> {
  countContext('git');
  const child = spawn('git', args, { cwd: repoPath, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer | string) => {
    if (stderr.length < 4_096) stderr += chunk.toString().slice(0, 4_096 - stderr.length);
  });
  const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 30_000);
  timeout.unref();
  const chunks: Buffer[] = [];
  let byteLength = 0;
  try {
    if (!child.stdout) throw new Error('Git stdout stream was unavailable.');
    for await (const chunk of child.stdout) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(bytes);
      byteLength += bytes.byteLength;
    }
    const result = await completion;
    if (timedOut)
      throw new Error(
        `git ${args.slice(0, 2).join(' ')} timed out while reading committed source.`,
      );
    if (result.code !== 0)
      throw new Error(
        `git ${args.slice(0, 2).join(' ')} failed (${result.code ?? result.signal}): ${stderr.trim().slice(0, 300)}`,
      );
    return Buffer.concat(chunks, byteLength);
  } finally {
    clearTimeout(timeout);
  }
}

function sourceLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split('\n');
  if (content.endsWith('\n')) lines.pop();
  return lines;
}

function numberedLineObjects(
  lines: string[],
  first: number,
  last: number,
): Array<{
  line: number;
  text: string;
  part?: { index: number; byteOffset: number; continues: boolean };
}> {
  const result: Array<{
    line: number;
    text: string;
    part?: { index: number; byteOffset: number; continues: boolean };
  }> = [];
  for (const [index, text] of lines.slice(first - 1, last).entries()) {
    const line = first + index;
    const pieces: Array<{ text: string; byteOffset: number }> = [];
    let piece = '';
    let pieceBytes = 0;
    let byteOffset = 0;
    for (const character of text) {
      const characterBytes = Buffer.byteLength(character, 'utf8');
      if (pieceBytes > 0 && pieceBytes + characterBytes > SOURCE_LINE_PART_BYTES) {
        pieces.push({ text: piece, byteOffset });
        byteOffset += pieceBytes;
        piece = '';
        pieceBytes = 0;
      }
      piece += character;
      pieceBytes += characterBytes;
    }
    pieces.push({ text: piece, byteOffset });
    for (const [partIndex, part] of pieces.entries()) {
      result.push(
        pieces.length === 1
          ? { line, text: part.text }
          : {
              line,
              text: part.text,
              part: {
                index: partIndex,
                byteOffset: part.byteOffset,
                continues: partIndex < pieces.length - 1,
              },
            },
      );
    }
  }
  return result;
}

function binaryChunks(bytes: Buffer): Array<{ index: number; byteOffset: number; base64: string }> {
  const chunkBytes = SOURCE_LINE_PART_BYTES;
  const chunks: Array<{ index: number; byteOffset: number; base64: string }> = [];
  for (let byteOffset = 0; byteOffset < bytes.byteLength; byteOffset += chunkBytes) {
    chunks.push({
      index: chunks.length,
      byteOffset,
      base64: bytes.subarray(byteOffset, byteOffset + chunkBytes).toString('base64'),
    });
  }
  return chunks;
}

function decodeSourceBytes(bytes: Buffer): { content: string; binary: boolean } {
  if (bytes.includes(0)) return { content: '', binary: true };
  try {
    return {
      content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      binary: false,
    };
  } catch {
    return { content: '', binary: true };
  }
}

function fitPackageBudget(
  result: Record<string, unknown>,
  budget: number,
  requestedBytes = budget,
  requestedTokens = Math.ceil(budget / 4),
  preferredFiles = 1,
  alignContextFiles = false,
): Record<string, unknown> {
  const truncation = asRecord(result.truncation) ?? {};
  if (result.action === 'read') {
    if (result.binary === true) truncation.omittedBinaryChunks ??= 0;
    else truncation.omittedLineParts ??= 0;
  }
  if (result.action === 'changes' && result.source === 'read-snapshot') {
    truncation.removedLines ??= 0;
    truncation.addedLines ??= 0;
  }
  const budgetInfo = {
    requestedBytes,
    requestedTokens,
    effectiveBytes: budget,
    ...(requestedBytes > MAX_BUDGET_BYTES || requestedTokens > MAX_TOKEN_BUDGET
      ? {
          corrections: {
            ...(requestedBytes > MAX_BUDGET_BYTES
              ? { budget_bytes: { requested: requestedBytes, used: MAX_BUDGET_BYTES } }
              : {}),
            ...(requestedTokens > MAX_TOKEN_BUDGET
              ? { token_budget: { requested: requestedTokens, used: MAX_TOKEN_BUDGET } }
              : {}),
          },
        }
      : {}),
    estimatedTokens: 0,
    returnedBytes: 0,
    truncated: false,
  };
  result.truncation = truncation;
  result.budget = budgetInfo;
  const arrays = [
    'excerpts',
    'relationships',
    'tests',
    'symbols',
    'files',
    'lines',
    'binaryChunks',
    'topProcesses',
  ] as const;
  let serializedBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  const adaptiveSizes =
    result.action === 'context' && process.env.ONTOINDEX_ADAPTIVE_BUDGET === '1'
      ? new Map<unknown[], number>()
      : undefined;
  if (adaptiveSizes) {
    for (const key of arrays) {
      const value = result[key];
      if (Array.isArray(value))
        adaptiveSizes.set(value, Buffer.byteLength(JSON.stringify(value), 'utf8'));
    }
  }
  const pop = (value: unknown[]): Record<string, unknown> | undefined => {
    const item = value[value.length - 1];
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    value.pop();
    serializedBytes -= itemBytes + (value.length > 0 ? 1 : 0);
    const size = adaptiveSizes?.get(value);
    if (size !== undefined) adaptiveSizes!.set(value, size - itemBytes - (value.length ? 1 : 0));
    return asRecord(item);
  };
  // Keep the original leader beside a complementary implementation when
  // both fit. Sacrifice the extra window before any other category leader.
  const paired =
    result.action === 'context' &&
    Array.isArray(result.excerpts) &&
    (asRecord(result.excerpts[0])?.reason === WINDOW_REASON ||
      pairedReason(asRecord(result.excerpts[1])?.reason));
  const removeArrayItem = (preserveContextLeaders = false): boolean => {
    const files = Array.isArray(result.files) ? result.files : [];
    const source = Array.isArray(result.excerpts) ? result.excerpts : [];
    const paths =
      alignContextFiles && source.length
        ? [
            asRecord(source[0])?.path,
            ...(pairedReason(asRecord(source[1])?.reason) ? [asRecord(source[1])?.path] : []),
          ]
        : [];
    const requiredFiles = Math.max(
      preferredFiles,
      ...paths.map((path) => {
        const index = files.findIndex((file) => asRecord(file)?.path === path);
        return index < 0 ? 0 : index + 1;
      }),
    );
    if (preserveContextLeaders && result.action === 'context') {
      const key =
        process.env.ONTOINDEX_ADAPTIVE_BUDGET === '1'
          ? [
              { keys: ['excerpts'], weight: 0.45 },
              { keys: ['symbols', 'relationships'], weight: 0.2 },
              { keys: ['files'], weight: 0.15 },
              { keys: ['tests'], weight: 0.1 },
              { keys: ['topProcesses'], weight: 0.1 },
            ]
              .map((group) => {
                const candidates = group.keys.filter((name) => {
                  const rows = result[name];
                  const minimum =
                    name === 'files'
                      ? requiredFiles
                      : name === 'excerpts'
                        ? paired
                          ? 2
                          : 1
                        : name === 'topProcesses'
                          ? 0
                          : 1;
                  return Array.isArray(rows) && rows.length > minimum;
                });
                const size = (name: string) => adaptiveSizes?.get(result[name] as unknown[]) ?? 0;
                candidates.sort((a, b) => size(b) - size(a));
                return {
                  key: candidates[0],
                  ratio: group.keys.reduce((sum, name) => sum + size(name), 0) / group.weight,
                };
              })
              .filter((group) => group.key)
              .sort((a, b) => b.ratio - a.ratio)[0]?.key
          : contextTrimCategory(result, requiredFiles, paired ? 2 : 1);
      if (key) {
        pop(result[key] as unknown[]);
        truncation[key] =
          (typeof truncation[key] === 'number' ? (truncation[key] as number) : 0) + 1;
        return true;
      }
    }
    if (result.action === 'changes' && result.source === 'read-snapshot') {
      const file = asRecord(Array.isArray(result.files) ? result.files[0] : undefined);
      if (file) {
        for (const field of ['added', 'removed'] as const) {
          const value = file[field];
          if (!Array.isArray(value) || value.length === 0) continue;
          pop(value);
          truncation.changeLines =
            (typeof truncation.changeLines === 'number' ? truncation.changeLines : 0) + 1;
          const fieldTruncation = field === 'removed' ? 'removedLines' : 'addedLines';
          truncation[fieldTruncation] =
            (typeof truncation[fieldTruncation] === 'number' ? truncation[fieldTruncation] : 0) + 1;
          return true;
        }
      }
    }
    // On a very small discovery page, keep one source window and one file
    // until lower-priority leaders have been moved to the continuation.
    const trimOrder =
      result.action === 'context'
        ? (['topProcesses', 'relationships', 'tests', 'symbols', 'files', 'excerpts'] as const)
        : arrays;
    for (const key of trimOrder) {
      if (key === 'files' && result.action === 'changes' && result.source === 'read-snapshot')
        continue;
      const value = result[key];
      if (!Array.isArray(value) || value.length === 0) continue;
      if (alignContextFiles && key === 'files' && source.length && value.length <= requiredFiles)
        continue;
      if (
        !preserveContextLeaders &&
        result.action === 'context' &&
        key === 'files' &&
        value.length === 1 &&
        Array.isArray(result.excerpts) &&
        result.excerpts.length > 0
      )
        continue;
      if (
        preserveContextLeaders &&
        result.action === 'context' &&
        ['files', 'symbols', 'relationships', 'tests', 'excerpts'].includes(key) &&
        value.length <= (key === 'files' ? requiredFiles : 1)
      )
        continue;
      const popped = pop(value);
      const truncationKey =
        key === 'files' && result.action === 'changes' && popped?.patchPart
          ? 'patchParts'
          : key === 'lines'
            ? popped?.part
              ? 'omittedLineParts'
              : 'omittedLines'
            : key === 'binaryChunks'
              ? 'omittedBinaryChunks'
              : key === 'symbols' && result.action === 'read'
                ? 'omittedSymbols'
                : key;
      truncation[truncationKey] =
        (typeof truncation[truncationKey] === 'number'
          ? (truncation[truncationKey] as number)
          : 0) + 1;
      if (key === 'lines' && result.action === 'read') {
        const range = asRecord(result.range);
        const lastLine = asRecord(value[value.length - 1])?.line;
        if (range && Number.isSafeInteger(lastLine)) range.endLine = lastLine;
        else if (range) delete result.range;
      }
      return true;
    }
    return false;
  };
  const trimItem = (): boolean => removeArrayItem(true) || removeArrayItem();
  let truncated = false;
  while (serializedBytes > budget) {
    if (!trimItem()) {
      throw new Error(
        `budget_bytes is too small to preserve gn_context diagnostics; needs at least ${serializedBytes} bytes.`,
      );
    }
    truncated = true;
  }
  budgetInfo.truncated =
    typeof result.continuationCursor === 'string' ||
    truncated ||
    Object.values(truncation).some((value) => typeof value === 'number' && value > 0);
  let bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  // The byte/token counters add a few digits after fitting. Correct that small delta without
  // serializing the full response once per source line or long-line fragment.
  while (bytes > budget && trimItem()) {
    truncated = true;
    budgetInfo.truncated = true;
    budgetInfo.returnedBytes = 0;
    budgetInfo.estimatedTokens = 0;
    bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  }
  if (bytes > budget)
    throw new Error(
      `budget_bytes is too small to preserve gn_context diagnostics; needs at least ${bytes} bytes.`,
    );
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    budgetInfo.returnedBytes = bytes;
    budgetInfo.estimatedTokens = Math.ceil(bytes / 4);
    const updatedBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (updatedBytes === bytes && updatedBytes <= budget) break;
    if (updatedBytes > budget) {
      if (!trimItem())
        throw new Error(
          `budget_bytes is too small to preserve gn_context diagnostics; needs at least ${updatedBytes} bytes.`,
        );
      truncated = true;
      budgetInfo.truncated = true;
      budgetInfo.returnedBytes = 0;
      budgetInfo.estimatedTokens = 0;
      bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    } else {
      bytes = updatedBytes;
    }
  }
  return result;
}

function isConventionalTestPath(filePath: string): boolean {
  return /(^|\/)(?:test|tests|spec|specs)(\/|$)|\.(?:test|spec)\.[^/]+$/i.test(filePath);
}

function summarizeCallEvidence(
  detail: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const incoming = asRecord(detail?.incoming);
  const outgoing = asRecord(detail?.outgoing);
  const incomingCalls = countRelationItems(incoming, 'CALLS');
  const outgoingCalls = countRelationItems(outgoing, 'CALLS');
  const truncated = asRecord(detail?.contextCompleteness)?.truncated === true;
  const status = truncated
    ? 'truncated'
    : incomingCalls + outgoingCalls > 0
      ? 'found'
      : detail?.status === 'found' &&
          incoming &&
          outgoing &&
          asRecord(detail.contextCompleteness)?.truncated === false
        ? 'none_found'
        : 'unknown';
  return {
    status,
    incoming: incoming ? incomingCalls : null,
    outgoing: outgoing ? outgoingCalls : null,
    scope: 'direct CALLS edges in this symbol-context response; no transitive call graph claim',
  };
}

function countRelationItems(
  rows: Record<string, unknown> | undefined,
  relationType: string,
): number {
  if (!rows) return 0;
  const matches = Object.entries(rows).filter(([type]) => type.toUpperCase() === relationType);
  return matches.reduce((total, [, items]) => total + (Array.isArray(items) ? items.length : 0), 0);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function graphSourceLine(value: unknown, filePath: string, kind: unknown): number | undefined {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return undefined;
  const line = sourceLine(value as number, filePath, kind);
  return line > 0 ? line : undefined;
}

function dedupeRecords<T extends Record<string, unknown>>(
  rows: T[],
  keyOf: (row: T) => string,
): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = keyOf(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === 'string' && value.trim()))];
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 300);
}
