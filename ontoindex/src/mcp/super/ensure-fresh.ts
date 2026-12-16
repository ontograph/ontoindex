/**
 * gn_ensure_fresh — Index lifecycle helper super-function.
 *
 * Reports whether the OntoIndex index is stale (indexed commit ≠ current HEAD),
 * surfaces embeddings status, and optionally submits a durable `ontoindex analyze`
 * job when `autoAnalyze: true` is passed.
 *
 * This is a READ-ONLY super-function by default (autoAnalyze defaults to false).
 * It never modifies the index without explicit caller consent.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'fs';
import path, { join } from 'path';
import { execFileText } from '../../core/process/exec-file.js';
import { hasOnlyEmptyIndexScaffolding } from './empty-index-storage.js';
import {
  submitAnalysisJob,
  type AnalysisJobRecord,
} from '../../core/analysis/analysis-coordinator.js';
import {
  ANALYSIS_REQUESTED_CAPABILITIES_VERSION,
  commitSourceIdentity,
  worktreeSourceIdentity,
  type AnalysisRequestedCapabilities,
} from '../../core/analysis/analysis-publication-receipt.js';
import {
  computeSourceManifest,
  sourceManifestDigest,
} from '../../core/indexing/source-manifest.js';
import { summarizeGitPorcelainStatus } from '../../core/audit-lifecycle/freshness.js';
import {
  readRuntimeHealth,
  type RuntimeHealthSnapshot,
} from '../../core/runtime/runtime-health.js';
import { isAutomaticWorkspaceEnabled } from '../local/backend-overlay.js';
import {
  getGlobalRegistryPath,
  registerRepo,
  RegistryNameCollisionError,
  readActiveGenerationMeta,
  type RepoMeta,
} from '../../storage/repo-manager.js';
import type { GraphAuthorityCapability, ScopeConfidence } from '../shared/target-context.js';
import {
  resolveTargetContext,
  resolveRegistryEntry,
  registryRepoIds,
} from '../shared/target-context.js';
import { createEnvelopeFromLegacy } from '../shared/response-envelope.js';
import {
  getConfiguredEmbeddingModelId,
  getConfiguredEmbeddingRevision,
} from '../../core/embeddings/embedding-revision.js';

const GIT_PROBE_TIMEOUT_MS = 5_000;
const GIT_PROBE_MAX_BUFFER = 1024 * 1024;
const GIT_HEAD = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface EnsureFreshParams {
  /** Internal refresh scope, inherited from the active index. */
  scope?: { includePaths: string[]; pipelineProfile: 'full' | 'symbols' };
  repo?: string;
  withEmbeddings?: boolean; // omitted: preserve embeddings already present in the index
  requiredGraphCapabilities?: readonly GraphAuthorityCapability[]; // default: ['symbols']
  autoAnalyze?: boolean; // default: false (require explicit confirm)
  killMcpForLock?: boolean; // deprecated; advisory only for safety
  legacyResponse?: boolean; // default: true
}

export type EmbeddingDriftStatus = 'ok' | 'missing' | 'metadata-unavailable' | 'drifted';

export type AnalysisSubmission =
  | { status: 'not-requested' }
  | { status: 'not-needed' }
  | { status: 'blocked'; reasonCode: string; message: string; jobId?: string }
  | { status: 'queued'; jobId: string }
  | { status: 'reused'; jobId: string }
  | {
      status: 'failed';
      errorCode: 'ANALYZE_JOB_SUBMISSION_FAILED';
      causeCode?: string;
      message: string;
    };

export interface EnsureFreshReport {
  version: 1;
  preCheck: { indexedCommit: string; currentCommit: string; isStale: boolean };
  embeddingsStatus: {
    count: number;
    required: boolean;
    status: EmbeddingDriftStatus;
    /** Legacy metadata cannot prove that all expected chunks were published. */
    completeness?: 'verified' | 'legacy-unverified' | 'invalid' | 'unknown';
    reason?: string;
    repairCommand?: string;
    prerequisites?: {
      urlConfigured: boolean;
      modelConfigured: boolean;
      modelHashConfigured: boolean;
      note: string;
    };
    expectedModelHash?: string;
    actualModelHash?: string;
  };
  repoLabel?: string;
  repoPath?: string;
  indexedCommit?: string;
  headCommit?: string;
  isStale?: boolean;
  dirtyFileCount?: number | null;
  /**
   * Bounded split of `dirtyFileCount`. Tracked edits sit on top of an indexed
   * commit; untracked source files are absent from the graph entirely. Optional
   * and additive: consumers that only read `dirtyFileCount` are unaffected.
   */
  dirtyWorktreeBreakdown?: {
    trackedChangedCount: number | null;
    untrackedCount: number | null;
  };
  scopeConfidence?: ScopeConfidence;
  runtimeHealth?: RuntimeHealthSnapshot;
  actionsTaken: string[];
  analysisSubmission: AnalysisSubmission;
  analysisJob?: AnalysisJobRecord;
  postCheck?: { indexedCommit: string; currentCommit: string; isStale: boolean };
  warnings: string[];
  recommendations: string[];
}

const GRAPH_CAPABILITY_ORDER: readonly GraphAuthorityCapability[] = [
  'impact',
  'processes',
  'symbols',
];

function normalizeRequiredGraphCapabilities(
  capabilities: readonly GraphAuthorityCapability[] | undefined,
): GraphAuthorityCapability[] {
  const requested = capabilities ?? ['symbols'];
  const normalized = [...new Set(requested)].sort() as GraphAuthorityCapability[];
  if (
    normalized.length === 0 ||
    requested.some((capability) => !GRAPH_CAPABILITY_ORDER.includes(capability))
  ) {
    throw new Error(
      'requiredGraphCapabilities must be a non-empty array containing only symbols, impact, or processes.',
    );
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface RegistryEntry {
  name: string;
  path: string;
  lastCommit?: string;
  indexedAt?: string;
  stats?: {
    embeddings?: number;
  };
}

function parseRegistryJson(rawRegistry: string): RegistryEntry[] {
  const parsedRegistry: unknown = JSON.parse(rawRegistry);
  if (!Array.isArray(parsedRegistry)) return parsedRegistry as RegistryEntry[];
  return parsedRegistry.filter(
    (entry): entry is RegistryEntry =>
      !!entry && typeof entry.name === 'string' && typeof entry.path === 'string',
  );
}

/** Resolve the repo root via `git rev-parse --show-toplevel`, fallback to cwd. */
async function resolveCwdRepoRoot(): Promise<string> {
  try {
    return (
      await execFileText('git', ['rev-parse', '--show-toplevel'], {
        timeoutMs: GIT_PROBE_TIMEOUT_MS,
        maxBuffer: GIT_PROBE_MAX_BUFFER,
      })
    ).trim();
  } catch {
    return process.cwd();
  }
}

function normalizeRepoPath(repoPath: string | undefined): string | null {
  if (!repoPath?.trim()) return null;
  return path.resolve(repoPath);
}

function buildRegistryIds(registry: RegistryEntry[]): Map<RegistryEntry, string> {
  return registryRepoIds(registry) as Map<RegistryEntry, string>;
}

function findRegistryEntry(
  registry: RegistryEntry[],
  selector: string | undefined,
  cwdRepoRoot: string | undefined,
): RegistryEntry | undefined {
  const result = resolveRegistryEntry(registry, selector ?? cwdRepoRoot);
  return result.status === 'ok' ? result.entry : undefined;
}

function isMissingFileError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function sanitizeRegistryName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'repo';
}

async function ensureRepoRegistered(repoRoot: string): Promise<string> {
  let branch = '';
  try {
    branch = (
      await execFileText('git', ['branch', '--show-current'], {
        cwd: repoRoot,
        timeoutMs: GIT_PROBE_TIMEOUT_MS,
        maxBuffer: GIT_PROBE_MAX_BUFFER,
      })
    ).trim();
  } catch {
    // Detached worktrees use their parent directory as a readable fallback.
  }

  const repoName = path.basename(repoRoot);
  const worktreeName =
    branch.split('/').filter(Boolean).pop() || path.basename(path.dirname(repoRoot));
  const worktreeSlug = sanitizeRegistryName(worktreeName);
  const repoSlug = sanitizeRegistryName(repoName);
  const name = worktreeSlug.toLowerCase().startsWith(`${repoSlug.toLowerCase()}-`)
    ? worktreeSlug
    : `${repoSlug}-${worktreeSlug}`;
  const meta: RepoMeta = {
    repoPath: repoRoot,
    lastCommit: '',
    indexedAt: '',
    stats: {},
  };

  try {
    return await registerRepo(repoRoot, meta, { name: name.slice(0, 80), ifAbsent: true });
  } catch (error) {
    if (!(error instanceof RegistryNameCollisionError)) throw error;
    const pathHash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 8);
    return registerRepo(repoRoot, meta, {
      name: `${name.slice(0, 80)}-${pathHash}`,
      ifAbsent: true,
    });
  }
}

function registryEntryMatchesSelector(
  registry: RegistryEntry[],
  entry: RegistryEntry,
  selector: string,
): boolean {
  const registryIds = buildRegistryIds(registry);
  const selectorLower = selector.trim().toLowerCase();
  const selectorPath = normalizeRepoPath(selector);
  const entryName = entry.name?.toLowerCase();
  const entryPath = normalizeRepoPath(entry.path);

  return (
    (entryName !== undefined &&
      (entryName === selectorLower || registryIds.get(entry) === selectorLower)) ||
    (selectorPath !== null && entryPath === selectorPath)
  );
}

/** Build an empty report shell for early-return paths. */
function emptyReport(
  warnings: string[],
  recommendations: string[],
  extras: Partial<
    Pick<
      EnsureFreshReport,
      | 'repoLabel'
      | 'repoPath'
      | 'indexedCommit'
      | 'headCommit'
      | 'isStale'
      | 'dirtyFileCount'
      | 'scopeConfidence'
    >
  > = {},
  analysisSubmission: AnalysisSubmission = { status: 'not-requested' },
): EnsureFreshReport {
  return {
    version: 1,
    preCheck: { indexedCommit: '', currentCommit: '', isStale: false },
    embeddingsStatus: {
      count: 0,
      required: false,
      status: 'metadata-unavailable',
      completeness: 'unknown',
      reason: 'repo metadata is unavailable',
      repairCommand: 'ontoindex analyze',
    },
    ...extras,
    actionsTaken: [],
    analysisSubmission,
    warnings,
    recommendations,
  };
}

export function currentCliCommand(): {
  command: string;
  argsPrefix: string[];
  displayPrefix: string;
} {
  const cliEntry = process.env.ONTOINDEX_CLI_PATH || process.argv[1];
  if (cliEntry) {
    return {
      command: process.execPath,
      argsPrefix: [cliEntry],
      displayPrefix: `${process.execPath} ${cliEntry}`,
    };
  }
  return { command: 'ontoindex', argsPrefix: [], displayPrefix: 'ontoindex' };
}

/**
 * Bounded worktree breakdown. Tracked edits are already represented in the graph
 * at their indexed commit, while untracked source files are unknown to it, so
 * agents need the two counts separately to calibrate rather than blanket-
 * discount every `dirty` report.
 */
interface DirtyWorktreeSummary {
  dirtyFileCount: number | null;
  trackedChangedCount: number | null;
  untrackedCount: number | null;
  error?: string;
}

async function summarizeDirtyWorktree(repoRoot: string): Promise<DirtyWorktreeSummary> {
  try {
    const output = await execFileText(
      'git',
      ['status', '--porcelain=v1', '--untracked-files=all'],
      {
        cwd: repoRoot,
        timeoutMs: GIT_PROBE_TIMEOUT_MS,
        maxBuffer: GIT_PROBE_MAX_BUFFER,
      },
    );
    const summary = summarizeGitPorcelainStatus(output);
    if (!summary) {
      return { dirtyFileCount: null, trackedChangedCount: null, untrackedCount: null };
    }
    if (summary.dirtyFileCount === 0) {
      return { dirtyFileCount: 0, trackedChangedCount: 0, untrackedCount: 0 };
    }
    const untrackedCount = summary.dirtyFiles.filter(
      (file) => file.indexStatus === '?' && file.worktreeStatus === '?',
    ).length;
    return {
      dirtyFileCount: summary.dirtyFileCount,
      trackedChangedCount: summary.dirtyFileCount - untrackedCount,
      untrackedCount,
    };
  } catch (error) {
    return {
      dirtyFileCount: null,
      trackedChangedCount: null,
      untrackedCount: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function deriveScopeConfidence(input: {
  selectorProvided: boolean;
  cwdFallbackUsed: boolean;
  dirtyFileCount: number | null;
  isStale: boolean;
}): ScopeConfidence {
  if (!input.selectorProvided && input.cwdFallbackUsed) return 'medium';
  if (!input.selectorProvided) return 'unknown';
  if (input.dirtyFileCount === null) return input.isStale ? 'medium' : 'high';
  if (input.dirtyFileCount > 0 || input.isStale) return 'medium';
  return 'high';
}

function resolveEmbeddingsStatus(input: {
  repoMeta: RepoMeta | null;
  currentEmbeddingModelHash: string | undefined;
  isStale: boolean;
  withEmbeddings: boolean | undefined;
  explicitlyRequested: boolean;
}): EnsureFreshReport['embeddingsStatus'] {
  const rawCount = input.repoMeta?.stats?.embeddings;
  const countValid = Number.isSafeInteger(rawCount) && (rawCount as number) >= 0;
  const count = countValid ? (rawCount as number) : 0;
  const metadataHash =
    typeof input.repoMeta?.model_hash === 'string'
      ? input.repoMeta.model_hash.trim() || undefined
      : undefined;
  const currentHash = input.currentEmbeddingModelHash?.trim() || undefined;
  const requested = input.withEmbeddings === true;
  const requestedRepairCommand = `ontoindex analyze${input.isStale ? '' : ' --force'} --embeddings`;
  const version = input.repoMeta?.embeddingCompletenessVersion;
  const digest = input.repoMeta?.embeddingVectorIndexDigest;
  const completeness: NonNullable<EnsureFreshReport['embeddingsStatus']['completeness']> =
    !input.repoMeta
      ? 'unknown'
      : version === undefined
        ? 'legacy-unverified'
        : version === 1 &&
            countValid &&
            count > 0 &&
            metadataHash &&
            typeof digest === 'string' &&
            /^sha256:[a-f0-9]{64}$/.test(digest)
          ? 'verified'
          : 'invalid';

  if (!input.repoMeta) {
    return {
      count,
      completeness,
      required: requested,
      status: 'metadata-unavailable',
      reason: 'repo meta.json is unavailable',
      repairCommand: requested ? requestedRepairCommand : 'ontoindex analyze',
      ...(currentHash ? { expectedModelHash: currentHash } : {}),
    };
  }

  if (rawCount !== undefined && !countValid) {
    return {
      count,
      completeness: 'invalid',
      required: input.explicitlyRequested,
      status: 'metadata-unavailable',
      reason: 'embedding count in repo metadata is invalid',
      repairCommand: requestedRepairCommand,
    };
  }

  if (count === 0) {
    return {
      count,
      completeness,
      required: requested,
      status: 'missing',
      reason: 'embeddings are not populated in repo metadata',
      repairCommand: requestedRepairCommand,
      ...(currentHash ? { expectedModelHash: currentHash } : {}),
      ...(metadataHash ? { actualModelHash: metadataHash } : {}),
    };
  }

  if (completeness === 'invalid') {
    return {
      count,
      completeness,
      required: input.explicitlyRequested,
      status: 'metadata-unavailable',
      reason: 'embedding completeness metadata is invalid or incomplete',
      repairCommand: requestedRepairCommand,
      ...(currentHash ? { expectedModelHash: currentHash } : {}),
      ...(metadataHash ? { actualModelHash: metadataHash } : {}),
    };
  }

  if (!metadataHash || !currentHash) {
    if (metadataHash && !currentHash && !input.explicitlyRequested) {
      return {
        count,
        completeness,
        required: false,
        status: 'ok',
        reason: 'runtime embedding model hash is not set; drift check skipped',
        actualModelHash: metadataHash,
      };
    }
    return {
      count,
      completeness,
      required: requested,
      status: 'metadata-unavailable',
      reason: !metadataHash
        ? 'embedding fingerprint is missing from repo metadata'
        : 'ONTOINDEX_EMBEDDING_MODEL_HASH is not set',
      repairCommand: 'ontoindex analyze --force --embeddings',
      ...(currentHash ? { expectedModelHash: currentHash } : {}),
      ...(metadataHash ? { actualModelHash: metadataHash } : {}),
    };
  }

  if (metadataHash !== currentHash) {
    return {
      count,
      completeness,
      required: requested,
      status: 'drifted',
      reason: `embedding model hash mismatch: meta.json has "${metadataHash}" but the current environment has "${currentHash}"`,
      repairCommand: 'ontoindex analyze --force --embeddings',
      expectedModelHash: currentHash,
      actualModelHash: metadataHash,
    };
  }

  return {
    count,
    completeness,
    required: false,
    status: 'ok',
    expectedModelHash: currentHash,
    actualModelHash: metadataHash,
  };
}

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

/**
 * Short-lived cache for read-only freshness probes.
 *
 * Freshness is the single most-called OntoIndex surface, and repeated probes
 * within one agent turn re-derive an answer that cannot have changed. Only
 * read-only calls are cached: any `autoAnalyze` request submits work and must
 * always execute. The TTL is deliberately short to bound how long a verdict can
 * lag a concurrent edit; set ONTOINDEX_FRESHNESS_CACHE_MS=0 to disable.
 */
const DEFAULT_FRESHNESS_CACHE_MS = 3_000;

interface FreshnessCacheEntry {
  expiresAt: number;
  report: EnsureFreshReport;
}

const freshnessCache = new Map<string, FreshnessCacheEntry>();

function freshnessCacheTtlMs(): number {
  const raw = process.env.ONTOINDEX_FRESHNESS_CACHE_MS;
  if (raw == null || raw.trim() === '') return DEFAULT_FRESHNESS_CACHE_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_FRESHNESS_CACHE_MS;
  return Math.floor(value);
}

/** Test seam: drop every cached freshness verdict. */
export function resetFreshnessCache(): void {
  freshnessCache.clear();
}

function freshnessCacheKey(
  repoId: string,
  params: EnsureFreshParams,
  requiredGraphCapabilities: readonly GraphAuthorityCapability[],
): string {
  return JSON.stringify([
    repoId,
    params.repo ?? null,
    params.withEmbeddings ?? null,
    requiredGraphCapabilities,
  ]);
}

export function gnEnsureFresh(
  repoId: string,
  params: EnsureFreshParams & { legacyResponse: false },
): Promise<ReturnType<typeof createEnvelopeFromLegacy<EnsureFreshReport>>>;
export function gnEnsureFresh(
  repoId: string,
  params: EnsureFreshParams,
): Promise<EnsureFreshReport>;
export async function gnEnsureFresh(
  repoId: string,
  params: EnsureFreshParams,
): Promise<EnsureFreshReport | ReturnType<typeof createEnvelopeFromLegacy<EnsureFreshReport>>> {
  const requiredGraphCapabilities = normalizeRequiredGraphCapabilities(
    params.requiredGraphCapabilities,
  );
  const cacheable = params.autoAnalyze !== true;
  const ttlMs = freshnessCacheTtlMs();
  const cacheKey = freshnessCacheKey(repoId, params, requiredGraphCapabilities);
  let report: EnsureFreshReport | undefined;
  let preflightTargetContext: Awaited<ReturnType<typeof resolveTargetContext>> | undefined;

  if (params.autoAnalyze === true) {
    preflightTargetContext = await resolveTargetContext({
      repo: params.repo ?? repoId,
      verifyGraphAuthority: true,
      ignorePinnedGraphContext: true,
      requiredGraphCapabilities,
    });
  }

  if (cacheable && ttlMs > 0) {
    const cached = freshnessCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      report = structuredClone(cached.report);
    } else if (cached) {
      freshnessCache.delete(cacheKey);
    }
  }

  if (report === undefined) {
    report = await buildEnsureFreshReport(
      repoId,
      {
        ...params,
        requiredGraphCapabilities,
      },
      preflightTargetContext?.graphAuthority?.state === 'review' &&
        preflightTargetContext.graphAuthority.reason ===
          'current source manifest does not match indexed manifest',
      preflightTargetContext,
    );
    if (cacheable && ttlMs > 0) {
      freshnessCache.set(cacheKey, {
        expiresAt: Date.now() + ttlMs,
        report: structuredClone(report),
      });
    }
  }

  if (params.legacyResponse !== false) return report;
  const targetContext =
    preflightTargetContext?.status === 'ok'
      ? preflightTargetContext
      : await resolveTargetContext({
          repo: params.repo ?? repoId,
          verifyGraphAuthority: true,
          requiredGraphCapabilities,
        });
  return createEnvelopeFromLegacy({
    legacy: report,
    tool: 'gn_ensure_fresh',
    status:
      report.analysisSubmission.status === 'failed'
        ? 'error'
        : report.analysisSubmission.status === 'blocked' ||
            (report.embeddingsStatus.required && report.embeddingsStatus.status !== 'ok')
          ? 'degraded'
          : report.analysisJob
            ? report.analysisJob.status
            : 'success',
    targetContext,
    runtimeHealth: report.runtimeHealth,
    capabilitiesUsed: ['git', 'graph-metadata'],
    nextTools: report.analysisJob ? ['gn_analyze_job'] : [],
    omitResultKeys: [
      'runtimeHealth',
      'preCheck',
      'repoLabel',
      'repoPath',
      'indexedCommit',
      'headCommit',
      'isStale',
      'dirtyFileCount',
      'scopeConfidence',
      'postCheck',
    ],
  });
}

async function buildEnsureFreshReport(
  repoId: string,
  params: EnsureFreshParams,
  sourceManifestStale = false,
  preflightTargetContext?: Awaited<ReturnType<typeof resolveTargetContext>>,
): Promise<EnsureFreshReport> {
  const requiredGraphCapabilities = normalizeRequiredGraphCapabilities(
    params.requiredGraphCapabilities,
  );
  const warnings: string[] = [];
  const recommendations: string[] = [];
  const actionsTaken: string[] = [];
  let analysisSubmission: AnalysisSubmission =
    params.autoAnalyze === true ? { status: 'not-needed' } : { status: 'not-requested' };

  // ---- 1. Read registry ---------------------------------------------------
  const registryPath = getGlobalRegistryPath();
  let registry: RegistryEntry[] = [];
  try {
    registry = parseRegistryJson(readFileSync(registryPath, 'utf8'));
  } catch (err) {
    if (isMissingFileError(err)) {
      registry = [];
    } else {
      warnings.push('cannot read ~/.ontoindex/registry.json: ' + String(err));
      return emptyReport(
        warnings,
        recommendations,
        {},
        params.autoAnalyze === true
          ? {
              status: 'blocked',
              reasonCode: 'REGISTRY_UNAVAILABLE',
              message: 'Repository registry is unavailable; analysis cannot be submitted.',
            }
          : { status: 'not-requested' },
      );
    }
  }

  // ---- 2. Resolve the repo from the same registry semantics as MCP --------
  const selector = params.repo?.trim() || repoId.trim() || undefined;
  const cwdRepoRoot = selector ? undefined : await resolveCwdRepoRoot();
  const selection = resolveRegistryEntry(registry, selector ?? cwdRepoRoot);
  if (selection.status === 'ambiguous') warnings.push(selection.action);
  let entry = findRegistryEntry(registry, selector, cwdRepoRoot);
  if (!entry && params.autoAnalyze === true && selector && path.isAbsolute(selector)) {
    const requestedRoot = path.resolve(selector);
    let gitRoot: string;
    try {
      gitRoot = path.resolve(
        (
          await execFileText('git', ['rev-parse', '--show-toplevel'], {
            cwd: requestedRoot,
            timeoutMs: GIT_PROBE_TIMEOUT_MS,
            maxBuffer: GIT_PROBE_MAX_BUFFER,
          })
        ).trim(),
      );
    } catch {
      return emptyReport(
        [
          ...warnings,
          `Cannot register ${requestedRoot}: it is not an accessible Git worktree root.`,
        ],
        ['Pass the absolute path to the Git worktree root before requesting autoAnalyze.'],
        {
          repoLabel: requestedRoot,
          repoPath: requestedRoot,
          scopeConfidence: 'low',
        },
        {
          status: 'blocked',
          reasonCode: 'REPO_NOT_GIT_ROOT',
          message: 'An existing absolute Git worktree root is required for automatic registration.',
        },
      );
    }
    if (!samePath(gitRoot, requestedRoot)) {
      return emptyReport(
        [
          ...warnings,
          `Cannot register ${requestedRoot}: Git reports the worktree root as ${gitRoot}.`,
        ],
        ['Pass the exact absolute path returned by git rev-parse --show-toplevel.'],
        {
          repoLabel: requestedRoot,
          repoPath: requestedRoot,
          scopeConfidence: 'low',
        },
        {
          status: 'blocked',
          reasonCode: 'REPO_PATH_NOT_WORKTREE_ROOT',
          message: 'Only the exact Git worktree root can be registered automatically.',
        },
      );
    }

    try {
      const registeredName = await ensureRepoRegistered(gitRoot);
      registry = parseRegistryJson(readFileSync(registryPath, 'utf8'));
      entry = findRegistryEntry(registry, registeredName, undefined);
      if (!entry)
        throw new Error('registered repository was not present in the registry after write');
      actionsTaken.push(`Ensured registry entry "${registeredName}" exists.`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return emptyReport(
        [...warnings, `Cannot register ${requestedRoot}: ${message}`],
        ['Resolve the registry error before retrying autoAnalyze.'],
        {
          repoLabel: requestedRoot,
          repoPath: requestedRoot,
          scopeConfidence: 'low',
        },
        {
          status: 'blocked',
          reasonCode: 'REPO_REGISTRATION_FAILED',
          message: 'Repository registration failed; managed analysis was not submitted.',
        },
      );
    }
  }
  if (!entry) {
    return emptyReport(
      [...warnings, 'repo not in registry — run ontoindex analyze'],
      recommendations,
      {
        repoLabel: selector,
        repoPath: cwdRepoRoot ?? undefined,
        indexedCommit: '',
        headCommit: '',
        isStale: false,
        dirtyFileCount: null,
        scopeConfidence: selector ? 'low' : 'unknown',
      },
      params.autoAnalyze === true
        ? {
            status: 'blocked',
            reasonCode: 'REPO_NOT_REGISTERED',
            message: 'Repository is not registered; analysis cannot be submitted.',
          }
        : { status: 'not-requested' },
    );
  }

  const repoRoot = normalizeRepoPath(entry.path) ?? entry.path ?? process.cwd();
  const selectorResolved =
    selector !== undefined && registryEntryMatchesSelector(registry, entry, selector);
  const cwdFallbackUsed = selector !== undefined && !selectorResolved;
  if (cwdFallbackUsed) {
    warnings.push(
      `Repo selector "${selector}" did not match the registry entry that was used; falling back to the cwd-scoped repo ${repoRoot}.`,
    );
  }

  // ---- 3. Get current HEAD commit from the indexed repo path --------------
  const repoStoragePath = join(repoRoot, '.ontoindex');
  const generationMeta = await readActiveGenerationMeta(repoStoragePath);
  const repoMeta = generationMeta.meta;
  let currentCommit = '';
  try {
    currentCommit = (
      await execFileText('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        timeoutMs: GIT_PROBE_TIMEOUT_MS,
        maxBuffer: GIT_PROBE_MAX_BUFFER,
      })
    ).trim();
  } catch (err) {
    warnings.push('git rev-parse HEAD failed: ' + String(err));
  }

  const registryIndexedCommit: string = entry.lastCommit ?? '';
  const trustedMetadataIndexedCommit =
    generationMeta.authority !== 'untrusted' ? (repoMeta?.lastCommit ?? '') : '';
  const indexedCommit = trustedMetadataIndexedCommit || registryIndexedCommit;
  if (
    trustedMetadataIndexedCommit &&
    registryIndexedCommit &&
    trustedMetadataIndexedCommit !== registryIndexedCommit
  ) {
    warnings.push(
      `The registry indexed commit ${registryIndexedCommit} lags trusted index metadata ${trustedMetadataIndexedCommit}; using trusted metadata as local freshness authority.`,
    );
  }
  const currentHeadAvailable = GIT_HEAD.test(currentCommit);
  if (currentCommit && !currentHeadAvailable) {
    warnings.push('git rev-parse HEAD returned a malformed commit identity.');
  }
  const isStale = currentCommit !== '' && indexedCommit !== '' && currentCommit !== indexedCommit;
  const dirtyWorktree = await summarizeDirtyWorktree(repoRoot);
  if (dirtyWorktree.error) warnings.push(`git status probe failed: ${dirtyWorktree.error}`);
  const dirtyFileCount = dirtyWorktree.dirtyFileCount;
  const dirtyWorktreeBreakdown = {
    trackedChangedCount: dirtyWorktree.trackedChangedCount,
    untrackedCount: dirtyWorktree.untrackedCount,
  };
  const scopeConfidence = deriveScopeConfidence({
    selectorProvided: selectorResolved,
    cwdFallbackUsed: cwdFallbackUsed || selector === undefined,
    dirtyFileCount,
    isStale,
  });
  // ---- 4. Build preCheck --------------------------------------------------
  const preCheck = { indexedCommit, currentCommit, isStale };
  const runtimeFallbackMeta: RepoMeta | null =
    repoMeta ??
    (registryIndexedCommit
      ? {
          repoPath: repoRoot,
          lastCommit: registryIndexedCommit,
          indexedAt: entry.indexedAt ?? '',
        }
      : null);
  let runtimeHealth = await readRuntimeHealth(repoRoot, {
    repoLabel: entry.name ?? selector ?? repoRoot,
    meta: runtimeFallbackMeta,
  });
  const isFirstIndex =
    generationMeta.authority === 'untrusted' &&
    (generationMeta.reason === 'index-not-created' ||
      (generationMeta.reason === 'legacy-root-metadata-unavailable' &&
        (await hasOnlyEmptyIndexScaffolding(repoStoragePath)))) &&
    !generationMeta.activeGeneration &&
    !repoMeta &&
    !registryIndexedCommit &&
    currentHeadAvailable &&
    dirtyFileCount !== null &&
    runtimeHealth.dirtyWorktree === dirtyFileCount > 0 &&
    runtimeHealth.hasRuntimeArtifacts === false &&
    runtimeHealth.analyzeLock.state === 'absent' &&
    !runtimeHealth.analyzeLock.present &&
    runtimeHealth.analysisCheckpoint.state === 'absent' &&
    !runtimeHealth.analysisCheckpoint.present &&
    !runtimeHealth.embeddingCheckpoint.present &&
    runtimeHealth.freshnessState !== 'failed-after-partial-run';
  if (isFirstIndex) {
    warnings.push('No index has been created for this registered repository yet.');
    runtimeHealth = {
      ...runtimeHealth,
      freshnessState: 'degraded',
      degradedReason: 'No index has been created for this repository yet.',
      repairCommand: 'ontoindex analyze',
      repairAction: {
        tool: 'ontoindex',
        command: 'analyze',
        args: [],
        reason: 'create the first repository index',
      },
    };
  }
  if (generationMeta.authority === 'untrusted' && !isFirstIndex) {
    warnings.push(
      `Active generation metadata authority is untrusted (${generationMeta.reason ?? 'unknown reason'}); ${
        registryIndexedCommit
          ? `using registry commit ${registryIndexedCommit} as a conservative indexed-commit fallback`
          : 'no trusted indexed-commit fallback is available'
      }. Generation metadata is excluded from commit, embeddings, and runtime claims.`,
    );
  }
  if (runtimeHealth.workspaceReadiness?.state === 'not-checked' && isAutomaticWorkspaceEnabled()) {
    warnings.push(
      generationMeta.authority !== 'untrusted' && Boolean(generationMeta.meta?.lastCommit)
        ? 'Workspace readiness was not checked: this freshness report does not prove that workspace reads (the default read_mode) can be prepared. If a workspace read fails, inspect its diagnostics; read_mode="committed" queries the last index for supported operations.'
        : 'Workspace readiness was not checked: this freshness report does not prove that workspace reads (the default read_mode) can be prepared. If a workspace read fails, inspect its diagnostics; this index has no trusted commit, so read_mode="committed" is unavailable.',
    );
  }
  if (
    generationMeta.authority === 'untrusted' &&
    !isFirstIndex &&
    runtimeHealth.freshnessState !== 'failed-after-partial-run'
  ) {
    runtimeHealth = {
      ...runtimeHealth,
      indexedCommit: registryIndexedCommit || null,
      freshnessState: 'untrusted',
      degradedReason: 'active generation metadata authority is untrusted',
      repairCommand: 'ontoindex analyze --force',
      repairAction: {
        tool: 'ontoindex',
        command: 'analyze',
        args: ['--force'],
        reason: 'rebuild untrusted generation metadata through managed analysis',
      },
    };
  }

  // ---- 5. Embeddings status -----------------------------------------------
  const indexedEmbeddingCount = repoMeta?.stats?.embeddings ?? 0;
  const indexedEmbeddingCountKnown = typeof repoMeta?.stats?.embeddings === 'number';
  const hasEmbeddingIdentity = Boolean(
    (typeof repoMeta?.model_hash === 'string' && repoMeta.model_hash.trim()) ||
    repoMeta?.embedding_revision,
  );
  const indexedEmbeddingsKnown =
    indexedEmbeddingCount > 0 || (!indexedEmbeddingCountKnown && hasEmbeddingIdentity);
  const withManagedEmbeddings =
    params.withEmbeddings === true ||
    (params.withEmbeddings === undefined && indexedEmbeddingsKnown);
  const configuredEmbeddingHash = process.env.ONTOINDEX_EMBEDDING_MODEL_HASH?.trim() || undefined;
  const indexedEmbeddingHash =
    typeof repoMeta?.model_hash === 'string' ? repoMeta.model_hash.trim() || undefined : undefined;
  const configuredRevision = getConfiguredEmbeddingRevision();
  const pinnedModelHash = configuredRevision
    ? `${getConfiguredEmbeddingModelId()}@${configuredRevision}`
    : undefined;
  const runtimeModelHash = configuredEmbeddingHash ?? pinnedModelHash;
  const verifiedIndexedEmbeddingHash =
    configuredEmbeddingHash ??
    (pinnedModelHash && (isFirstIndex || indexedEmbeddingHash === pinnedModelHash)
      ? pinnedModelHash
      : undefined);
  const indexedSourceManifest = repoMeta?.sourceManifest;
  const analysisScope = params.scope ?? {
    includePaths: indexedSourceManifest?.includePaths ?? repoMeta?.includePaths ?? [],
    pipelineProfile:
      indexedSourceManifest?.pipelineProfile === 'symbols' ||
      indexedSourceManifest?.pipelineProfile === 'huge-repo-symbols' ||
      repoMeta?.pipelineProfile === 'symbols' ||
      repoMeta?.pipelineProfile === 'huge-repo-symbols' ||
      repoMeta?.indexMode === 'symbols-only'
        ? ('symbols' as const)
        : ('full' as const),
  };
  const indexedManifestMatchesRequestedScope = Boolean(
    indexedSourceManifest &&
    Array.isArray(indexedSourceManifest.includePaths) &&
    (indexedSourceManifest.pipelineProfile === analysisScope.pipelineProfile ||
      (analysisScope.pipelineProfile === 'symbols' &&
        indexedSourceManifest.pipelineProfile === 'huge-repo-symbols')) &&
    indexedSourceManifest.includePaths.length === analysisScope.includePaths.length &&
    indexedSourceManifest.includePaths.every(
      (includePath, index) => includePath === analysisScope.includePaths[index],
    ),
  );
  const preflightConfirmsIndexedManifest =
    params.autoAnalyze !== true ||
    Boolean(
      preflightTargetContext?.status === 'ok' &&
      preflightTargetContext.graphAuthority?.state === 'authoritative' &&
      preflightTargetContext.graphAuthority.coverage === 'complete' &&
      preflightTargetContext.graphAuthority.generationId === repoMeta?.generationId &&
      indexedSourceManifest &&
      preflightTargetContext.graphAuthority.manifestDigest?.toLowerCase() ===
        sourceManifestDigest(indexedSourceManifest).toLowerCase(),
    );
  const indexedSourceManifestMatchesCurrentWorktree = Boolean(
    !sourceManifestStale &&
    indexedSourceManifest?.coverage === 'complete' &&
    indexedManifestMatchesRequestedScope &&
    runtimeHealth.freshnessState === 'clean' &&
    preflightConfirmsIndexedManifest,
  );
  if (dirtyFileCount > 0) {
    if (indexedSourceManifestMatchesCurrentWorktree) {
      warnings.push(
        `${dirtyFileCount} uncommitted file change${dirtyFileCount === 1 ? '' : 's'} match the complete indexed source manifest; tracked changes and eligible untracked files are represented in the current graph.`,
      );
    } else {
      const trackedChangedCount = dirtyWorktree.trackedChangedCount;
      const untrackedCount = dirtyWorktree.untrackedCount;
      const trackedLabel =
        `${trackedChangedCount} tracked change` + (trackedChangedCount === 1 ? '' : 's');
      const untrackedLabel = `${untrackedCount} untracked file` + (untrackedCount === 1 ? '' : 's');
      warnings.push(
        `${trackedLabel} and ${untrackedLabel} are present; the indexed manifest does not confirm this worktree, so graph coverage is unconfirmed.`,
      );
    }
  }
  const embeddingsStatus = resolveEmbeddingsStatus({
    repoMeta,
    currentEmbeddingModelHash: runtimeModelHash,
    isStale,
    withEmbeddings: withManagedEmbeddings,
    explicitlyRequested: params.withEmbeddings === true,
  });
  const embeddingsRepairRequired = embeddingsStatus.required && embeddingsStatus.status !== 'ok';
  if (embeddingsRepairRequired) {
    const urlConfigured = Boolean(process.env.ONTOINDEX_EMBEDDING_URL?.trim());
    const modelConfigured = Boolean(process.env.ONTOINDEX_EMBEDDING_MODEL?.trim());
    const modelHashConfigured = Boolean(runtimeModelHash);
    const unset = [
      !urlConfigured && 'ONTOINDEX_EMBEDDING_URL',
      !modelConfigured && 'ONTOINDEX_EMBEDDING_MODEL',
      !modelHashConfigured && 'ONTOINDEX_EMBEDDING_MODEL_HASH',
    ].filter((name): name is string => Boolean(name));
    const note =
      urlConfigured && modelConfigured
        ? `configured; run ontoindex analyze --embeddings${modelHashConfigured ? '' : '; managed repair also requires ONTOINDEX_EMBEDDING_MODEL_HASH'}`
        : `Set ${unset.join(', ')} before running ontoindex analyze --embeddings.`;
    embeddingsStatus.prerequisites = {
      urlConfigured,
      modelConfigured,
      modelHashConfigured,
      note,
    };
  }
  const refreshWorkNeeded =
    isFirstIndex ||
    isStale ||
    // Uncommitted edits are absent from a commit-scoped graph, so a dirty tree
    // is refreshable work even when HEAD already matches the indexed commit.
    (dirtyFileCount !== null &&
      dirtyFileCount > 0 &&
      !indexedSourceManifestMatchesCurrentWorktree) ||
    (!currentHeadAvailable && indexedCommit !== '') ||
    embeddingsRepairRequired ||
    runtimeHealth.analyzeLock.state === 'stale' ||
    runtimeHealth.freshnessState === 'stale' ||
    sourceManifestStale ||
    runtimeHealth.freshnessState === 'failed-after-partial-run';

  // ---- 6. Recommendations (always populated) ------------------------------
  if (isStale) {
    recommendations.push(
      `Index is stale (indexed ${indexedCommit} vs current ${currentCommit}). Coordinator: use manage({ action: "ensure_fresh", repo: ${JSON.stringify(repoRoot)}, autoAnalyze: true }), wait for the managed analysis job to complete successfully, and recheck freshness before using graph evidence.`,
    );
    recommendations.push(
      'Workers: use source files and git until the index is fresh; do not use stale graph evidence.',
    );
  }
  if (
    embeddingsStatus.status !== 'ok' &&
    (embeddingsStatus.status !== 'missing' || embeddingsRepairRequired)
  ) {
    recommendations.push(
      embeddingsStatus.repairCommand ??
        'Embeddings not populated. Stop MCP processes first to release DB lock, then run: ontoindex analyze --embeddings',
    );
  }

  if (params.autoAnalyze === true && !currentHeadAvailable) {
    analysisSubmission = {
      status: 'blocked',
      reasonCode: 'HEAD_UNAVAILABLE',
      message: 'A valid 40- or 64-character git HEAD is unavailable; analysis cannot be submitted.',
    };
    recommendations.push('Restore a valid git HEAD before retrying autoAnalyze.');
  } else if (params.autoAnalyze === true && dirtyFileCount === null) {
    analysisSubmission = {
      status: 'blocked',
      reasonCode: 'WORKTREE_STATUS_UNAVAILABLE',
      message: 'Worktree status is unavailable; analysis cannot be submitted safely.',
    };
    recommendations.push('Restore the git worktree status probe before retrying autoAnalyze.');
  } else if (
    params.autoAnalyze === true &&
    refreshWorkNeeded &&
    withManagedEmbeddings &&
    indexedEmbeddingsKnown &&
    runtimeModelHash &&
    indexedEmbeddingHash &&
    runtimeModelHash !== indexedEmbeddingHash
  ) {
    analysisSubmission = {
      status: 'blocked',
      reasonCode: 'EMBEDDING_MODEL_IDENTITY_MISMATCH',
      message:
        `Indexed vectors use model identity "${indexedEmbeddingHash}" but this runtime uses "${runtimeModelHash}". ` +
        'Managed refresh cannot preserve vectors across model identities.',
    };
  } else if (
    params.autoAnalyze === true &&
    refreshWorkNeeded &&
    withManagedEmbeddings &&
    !verifiedIndexedEmbeddingHash
  ) {
    analysisSubmission = {
      status: 'blocked',
      reasonCode: 'EMBEDDING_MODEL_IDENTITY_UNAVAILABLE',
      message:
        'Set ONTOINDEX_EMBEDDING_MODEL_HASH or configure a pinned model revision matching the indexed model identity before requesting managed embedding analysis.',
    };
  } else if (
    params.autoAnalyze === true &&
    refreshWorkNeeded &&
    params.withEmbeddings === false &&
    indexedEmbeddingsKnown
  ) {
    analysisSubmission = {
      status: 'blocked',
      reasonCode: 'EMBEDDING_PRESERVATION_DISABLED',
      message:
        'This index already records embeddings; managed refresh with withEmbeddings=false would drop them. Preserve embeddings or intentionally clear/rebuild the index first.',
    };
  } else if (
    params.autoAnalyze === true &&
    runtimeHealth.freshnessState === 'untrusted' &&
    !isFirstIndex &&
    runtimeHealth.analyzeLock.state !== 'stale'
  ) {
    analysisSubmission = {
      status: 'blocked',
      reasonCode: runtimeHealth.freshnessState,
      message: `Index runtime health is ${runtimeHealth.freshnessState}; repair manually before autoAnalyze.`,
    };
    recommendations.push(
      `Index runtime health is ${runtimeHealth.freshnessState}; repair manually before autoAnalyze.`,
    );
    if (runtimeHealth.repairCommand) {
      recommendations.push(runtimeHealth.repairCommand);
    }

    return {
      version: 1,
      preCheck,
      embeddingsStatus,
      repoLabel: entry.name ?? selector ?? repoRoot,
      repoPath: repoRoot,
      indexedCommit,
      headCommit: currentCommit,
      isStale,
      dirtyFileCount,
      dirtyWorktreeBreakdown,
      scopeConfidence,
      runtimeHealth,
      actionsTaken,
      analysisSubmission,
      warnings,
      recommendations,
    };
  }

  // ---- 7. Auto-analyze (only when explicitly requested and work is needed) -
  let analysisJob: AnalysisJobRecord | undefined;

  if (
    params.autoAnalyze === true &&
    refreshWorkNeeded &&
    analysisSubmission.status === 'not-needed'
  ) {
    // Note: this CAN block on DuckDB write-lock if MCP processes are running.
    if (params.killMcpForLock === true) {
      warnings.push(
        'killMcpForLock is advisory only; OntoIndex will not terminate MCP processes automatically.',
      );
      recommendations.push(
        'Stop only the MCP process using this repo before autoAnalyze, or run a repo-scoped MCP server with `ontoindex mcp --repo <repo>`.',
      );
    }

    const cli = currentCliCommand();
    const args = [...cli.argsPrefix, 'analyze', '--skip-ai-context'];
    const forceRecovery =
      runtimeHealth.analyzeLock.state === 'stale' ||
      runtimeHealth.freshnessState === 'failed-after-partial-run';
    const forceEmbeddingsRepair = !isFirstIndex && !isStale && embeddingsRepairRequired;
    const forceAnalyze = forceRecovery || forceEmbeddingsRepair;
    if (forceAnalyze) args.push('--force');
    if (withManagedEmbeddings) args.push('--embeddings');
    for (const includePath of analysisScope.includePaths) {
      args.push('--include-path', includePath);
    }
    if (analysisScope.pipelineProfile === 'symbols') args.push('--symbols-only');

    try {
      const requestedCapabilities: AnalysisRequestedCapabilities = {
        version: ANALYSIS_REQUESTED_CAPABILITIES_VERSION,
        graph: true,
        graphCapabilities: requiredGraphCapabilities,
        embeddings: withManagedEmbeddings,
        embeddingModelHash: withManagedEmbeddings ? verifiedIndexedEmbeddingHash! : null,
      };
      const manifest = await computeSourceManifest(repoRoot, {
        includePaths: analysisScope.includePaths,
        pipelineProfile: analysisScope.pipelineProfile,
      });
      const manifestDigest = sourceManifestDigest(manifest);
      // A dirty tree is analyzed as-is, but it must not be published under a
      // commit identity whose content it does not match. Identify those runs by
      // the manifest digest that hashed the exact analyzed bytes.
      const analyzingDirtyWorktree = dirtyFileCount > 0;
      const sourceIdentity = analyzingDirtyWorktree
        ? worktreeSourceIdentity(manifestDigest)
        : commitSourceIdentity(currentCommit);
      if (analyzingDirtyWorktree) {
        warnings.push(
          `Analyzing ${dirtyFileCount} uncommitted change${dirtyFileCount === 1 ? '' : 's'}; results publish under working-tree identity "${sourceIdentity}" rather than commit ${currentCommit}.`,
        );
      }
      const submitted = await submitAnalysisJob({
        repoPath: repoRoot,
        targetHead: currentCommit,
        sourceIdentity,
        requestedCapabilities,
        sourceManifestDigest: manifestDigest,
        command: cli.command,
        args,
        options: {
          withEmbeddings: withManagedEmbeddings,
          scope: analysisScope,
        },
      });
      analysisJob = submitted.job;
      analysisSubmission = {
        status: submitted.reused ? 'reused' : 'queued',
        jobId: analysisJob.id,
      };
      actionsTaken.push(
        `${submitted.reused ? 'Reused' : 'Started'} analysis job ${analysisJob.id}: ${cli.displayPrefix} analyze${forceAnalyze ? ' --force' : ''}${withManagedEmbeddings ? ' --embeddings' : ''}`,
      );
      recommendations.push(
        `Poll the managed job with manage({ action: "analyze_job", repo: ${JSON.stringify(repoRoot)}, jobId: ${JSON.stringify(analysisJob.id)} }) until terminal status; verify success (exit code 0), generation ID, and log path.`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const causeCode =
        err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
          ? err.code
          : undefined;
      if (causeCode === 'LOCK_CONFLICT' || causeCode === 'ACTIVE_JOB_CONFLICT') {
        const activeJobId =
          causeCode === 'ACTIVE_JOB_CONFLICT' &&
          err &&
          typeof err === 'object' &&
          'activeJobId' in err &&
          typeof err.activeJobId === 'string'
            ? err.activeJobId
            : undefined;
        analysisSubmission = {
          status: 'blocked',
          reasonCode: causeCode,
          message,
          ...(activeJobId ? { jobId: activeJobId } : {}),
        };
        warnings.push('analyze job submission blocked: ' + message);
      } else {
        analysisSubmission = {
          status: 'failed',
          errorCode: 'ANALYZE_JOB_SUBMISSION_FAILED',
          ...(causeCode ? { causeCode } : {}),
          message,
        };
        warnings.push('analyze job submission failed: ' + message);
        recommendations.push(
          'Inspect any active analysis job under .ontoindex/analysis-jobs before retrying autoAnalyze.',
        );
      }
    }
  }

  // ---- 8. killMcpForLock without autoAnalyze note -------------------------
  if (params.killMcpForLock === true && params.autoAnalyze !== true) {
    recommendations.push(
      'killMcpForLock: true has no effect without autoAnalyze: true and is advisory only. Stop MCP manually before running analyze.',
    );
  }

  // ---- 9. Return report ---------------------------------------------------
  return {
    version: 1,
    preCheck,
    embeddingsStatus,
    repoLabel: entry.name ?? selector ?? repoRoot,
    repoPath: repoRoot,
    indexedCommit,
    headCommit: currentCommit,
    isStale,
    dirtyFileCount,
    dirtyWorktreeBreakdown,
    scopeConfidence,
    runtimeHealth,
    actionsTaken,
    analysisSubmission,
    ...(analysisJob !== undefined ? { analysisJob } : {}),
    warnings,
    recommendations,
  };
}
