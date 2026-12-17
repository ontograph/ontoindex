import fs from 'fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { RepoHandle } from 'ontoindex-shared';
import { resolveActiveIndexGeneration } from '../../storage/repo-manager.js';
import { readActiveGenerationMeta } from '../../storage/repo-manager.js';
import { computeSourceManifest, sourceInputsMatch } from '../../core/indexing/source-manifest.js';
import {
  isAutomaticWorkspaceEnabled,
  evictOverlayState,
  getOverlaySnapshot,
  isResolverConfigPath,
  selectWorkspaceCapability,
  type OverlaySnapshot,
} from './backend-overlay.js';
import { WorkspaceBuildError } from './workspace-build-supervisor.js';
import { analysisMemoryLimit } from '../../core/analysis/analysis-memory.js';
import {
  workspaceConfigurationIdentity,
  WorkspaceInputCaptureError,
} from '../../core/analyze-delta.js';

export type WorkspacePreparationPhase =
  | 'planning'
  | 'lock'
  | 'recheck'
  | 'build'
  | 'release'
  | 'verification';
export type WorkspacePreparationReason =
  | 'planning_failed'
  | 'lock_failed'
  | 'snapshot_failed'
  | 'inputs_changed'
  | 'build_failed'
  | 'timeout'
  | 'cancelled'
  | 'unstoppable'
  | 'release_failed'
  | 'capability_missing'
  | 'generation_unreadable'
  | 'input_refused'
  | 'coverage_degraded';
export type WorkspaceSystemCode =
  | 'EACCES'
  | 'EPERM'
  | 'ENOSPC'
  | 'ENOENT'
  | 'EMFILE'
  | 'ENFILE'
  | 'EIO'
  | 'EROFS';
export interface WorkspaceFailureDiagnostics {
  phase: WorkspacePreparationPhase;
  reason: WorkspacePreparationReason;
  systemCode?: WorkspaceSystemCode;
  path?: string;
  refusalKind?: 'symlink' | 'non-regular';
}
export interface WorkspaceTimeoutDiagnostics {
  phase: 'planning' | 'build' | 'wait';
  elapsedMs: number;
  budgetMs: number;
  build: 'running' | 'none';
}

const SYSTEM_CODES = new Set<WorkspaceSystemCode>([
  'EACCES',
  'EPERM',
  'ENOSPC',
  'ENOENT',
  'EMFILE',
  'ENFILE',
  'EIO',
  'EROFS',
]);
export function safeRefusalPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.startsWith('/') &&
    !/[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) &&
    !/^[A-Za-z]:/.test(value) &&
    value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}
function failureDiagnostics(
  phase: WorkspacePreparationPhase,
  reason: WorkspacePreparationReason,
  cause?: unknown,
): WorkspaceFailureDiagnostics {
  const refusal =
    cause instanceof WorkspaceInputCaptureError || cause instanceof WorkspaceBuildError
      ? cause.refusal
      : undefined;
  let code =
    cause !== null && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  if (
    !(typeof code === 'string' && SYSTEM_CODES.has(code as WorkspaceSystemCode)) &&
    cause instanceof WorkspaceBuildError
  ) {
    const nativeCause = cause.cause;
    code =
      nativeCause !== null && typeof nativeCause === 'object'
        ? (nativeCause as { code?: unknown }).code
        : undefined;
  }
  return {
    phase,
    reason,
    ...(typeof code === 'string' && SYSTEM_CODES.has(code as WorkspaceSystemCode)
      ? { systemCode: code as WorkspaceSystemCode }
      : {}),
    ...(reason === 'input_refused' &&
    refusal &&
    safeRefusalPath(refusal.path) &&
    (refusal.kind === 'symlink' || refusal.kind === 'non-regular')
      ? { path: refusal.path, refusalKind: refusal.kind }
      : {}),
  };
}

export interface WorkspaceReadRepo {
  id: string;
  repoPath: string;
  storagePath: string;
}

export interface WorkspacePreparationDependencies {
  getSnapshot(repo: WorkspaceReadRepo): Promise<OverlaySnapshot>;
  verifyBaseMatchesWorkingTree(
    repo: WorkspaceReadRepo,
    expectedGeneration?: string | null,
  ): Promise<boolean>;
  acquireLock(repoPath: string): Promise<{ release(): Promise<void> }>;
  buildWorkspaceGraph(
    repo: WorkspaceReadRepo,
    signal?: AbortSignal,
    build?: {
      workspaceGraph: boolean;
      includePaths: string[];
    },
  ): Promise<void>;
  evictSnapshot(repoId: string): void;
  /** @deprecated File-count admission checks have been removed. */
  baseFileCount(repo: WorkspaceReadRepo): Promise<number | undefined>;
  getInputIdentity: typeof workspaceConfigurationIdentity;
  now(): number;
}

export class WorkspacePreparationError extends Error {
  constructor(
    public readonly code:
      | 'workspace_busy'
      | 'workspace_build_failed'
      | 'workspace_too_large'
      | 'workspace_coverage_incomplete'
      | 'workspace_timeout'
      | 'workspace_cancelled',
    message: string = code,
    options?: ErrorOptions,
    public readonly diagnostics?: {
      observedIndexedFiles?: number;
      maxIndexedFiles?: number;
      requiredCapability?: 'workspace-graph';
      reason?: string;
    },
    public readonly failure?: WorkspaceFailureDiagnostics,
    public readonly timeout?: WorkspaceTimeoutDiagnostics,
  ) {
    super(message, options);
    this.name = 'WorkspacePreparationError';
  }
}

const WORKSPACE_BUILD_TIMEOUT_MS = 120_000;
const WORKSPACE_PREPARATION_MARGIN_MS = 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
// Half the 131072-byte Linux MAX_ARG_STRLEN (including its NUL), leaving room
// for the environment within ARG_MAX.
export const MAX_SYMBOL_PATHS_ARGUMENT_BYTES = 64 * 1024;
/** Each caller gets the configured build window plus capture, verification, and release time. */
export function workspacePreparationDeadlineMs(env = process.env): number {
  return Math.min(MAX_TIMEOUT_MS, workspaceBuildTimeoutMs(env) + WORKSPACE_PREPARATION_MARGIN_MS);
}

export const WORKSPACE_PREPARATION_DEADLINE_MS = workspacePreparationDeadlineMs();
// Retain the kernel lock until the process group is confirmed gone.
const fencedAnalysisSlots = new Set<{ release(): void }>();
function fenceAnalysisSlot(slot: { release(): void }, pid?: number): void {
  fencedAnalysisSlots.add(slot);
  if (!pid) return;
  const timer = setInterval(() => {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return;
      clearInterval(timer);
      fencedAnalysisSlots.delete(slot);
      slot.release();
    }
  }, 1000);
  timer.unref();
}

function workspaceBuildTimeoutMs(env = process.env): number {
  const configured = Number(env.ONTOINDEX_WORKSPACE_BUILD_TIMEOUT_MS);
  return Number.isSafeInteger(configured) && configured > 0 && configured <= MAX_TIMEOUT_MS
    ? configured
    : WORKSPACE_BUILD_TIMEOUT_MS;
}

export function workspaceBuildChildEnv(
  logicalCpuCount = os.availableParallelism?.() ?? os.cpus().length,
  env = process.env,
): NodeJS.ProcessEnv | undefined {
  const configuredWorkers = Number(env.ONTOINDEX_MAX_WORKERS);
  if (Number.isInteger(configuredWorkers) && configuredWorkers > 0) return undefined;
  // On a 10.3k-file clone, 4 workers cut build 77 s -> 60 s (parse 42.6 s -> 28.4 s),
  // at 4.8 GB RSS; without this setting large repos are forced to a single parse worker.
  return {
    ONTOINDEX_MAX_WORKERS: String(Math.min(4, Math.max(1, Math.floor(logicalCpuCount / 2)))),
  };
}

export function workspaceBuildNodeOptions(
  nodeOptions = process.env.NODE_OPTIONS ?? '',
  platform = process.platform,
): string {
  if (/(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s)/.test(nodeOptions)) return nodeOptions;
  if (platform !== 'darwin')
    return `${nodeOptions.trimEnd()} --max-old-space-size=8192`.trimStart();
  const budget = analysisMemoryLimit(process.env.ONTOINDEX_ANALYSIS_MEMORY_MB, os.totalmem());
  const heap = Math.max(256, Math.min(1536, Math.floor((budget / 1024 / 1024) * 0.4)));
  return `${nodeOptions.trimEnd()} --max-old-space-size=${heap}`.trimStart();
}

export async function buildWorkspaceGraph(
  repo: WorkspaceReadRepo,
  signal?: AbortSignal,
  build?: { workspaceGraph: boolean; includePaths: string[] },
  requireSupervised = false,
): Promise<void> {
  // The build runs in its own process group so a deadline can kill it and return its memory.
  const child = fileURLToPath(new URL('../../core/workspace-build-child.js', import.meta.url));
  if (syncFs.existsSync(child)) {
    const { superviseWorkspaceBuild } = await import('./workspace-build-supervisor.js');
    const symbolsJson =
      build?.workspaceGraph === false ? JSON.stringify([...build.includePaths].sort()) : undefined;
    const options = {
      command: process.execPath,
      args: [
        child,
        repo.repoPath,
        ...(symbolsJson !== undefined &&
        Buffer.byteLength(symbolsJson, 'utf8') <= MAX_SYMBOL_PATHS_ARGUMENT_BYTES
          ? ['--symbols', symbolsJson]
          : []),
      ],
      cwd: repo.repoPath,
      env: { ...(workspaceBuildChildEnv() ?? {}), NODE_OPTIONS: workspaceBuildNodeOptions() },
      storagePath: repo.storagePath,
      signal,
      retryNativeCrash: true,
      timeoutMs: workspaceBuildTimeoutMs(),
    };
    if (process.platform !== 'darwin') {
      await superviseWorkspaceBuild(options);
      return;
    }
    // The direct CLI parent already owns and monitors the slot for this process tree.
    if (Number(process.env.ONTOINDEX_DIRECT_ANALYSIS_PARENT) === process.ppid) {
      await superviseWorkspaceBuild(options);
      return;
    }
    const { tryAnalysisSlot } = await import('../../core/analysis/analysis-capacity.js');
    const { monitorAnalysisMemory } =
      await import('../../core/analysis/analysis-resource-monitor.js');
    const { getGlobalDir } = await import('../../storage/repo-manager.js');
    if (signal?.aborted)
      throw new WorkspaceBuildError('cancelled', 'Workspace graph build was cancelled.');
    const folder = path.join(getGlobalDir(), 'analysis-slots');
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const slot = await tryAnalysisSlot(folder, 1);
    if (!slot) throw new Error('Analysis capacity is busy; retry workspace graph preparation.');
    let safeToRelease = true;
    let childPid: number | undefined;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        childPid = undefined;
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        let exceeded = false;
        let monitorError: unknown;
        let stopMonitor: (() => void) | undefined;
        try {
          stopMonitor = monitorAnalysisMemory(
            process.pid,
            () => {
              exceeded = true;
              controller.abort();
            },
            (error) => {
              monitorError = error;
              controller.abort();
            },
          );
          await superviseWorkspaceBuild({
            ...options,
            onSpawn: (pid) => {
              childPid = pid;
            },
            signal: controller.signal,
            env: {
              ...options.env,
              ...(attempt
                ? {
                    ONTOINDEX_MAX_WORKERS: '1',
                    ONTOINDEX_LBUG_BUFFER_MB: '512',
                    ONTOINDEX_EMBEDDING_DEVICE: 'cpu',
                    ONTOINDEX_EMBED_SUB_BATCH: '1',
                  }
                : {}),
            },
          });
          if (monitorError) throw monitorError;
          if (exceeded)
            throw new Error('Workspace graph build exceeded the analysis memory budget.');
          return;
        } catch (error) {
          if (error instanceof Error && 'kind' in error && error.kind === 'unstoppable')
            safeToRelease = false;
          if (!safeToRelease || signal?.aborted) throw error;
          if (monitorError) throw monitorError;
          if (exceeded && attempt === 0) continue;
          if (exceeded)
            throw new Error('Workspace graph build exceeded the analysis memory budget.', {
              cause: error,
            });
          throw error;
        } finally {
          stopMonitor?.();
          signal?.removeEventListener('abort', abort);
        }
      }
    } finally {
      if (safeToRelease) slot.release();
      else fenceAnalysisSlot(slot, childPid);
    }
    return;
  }
  if (requireSupervised) {
    throw new Error(
      'Workspace preparation requires the compiled workspace-build-child.js; build or reinstall OntoIndex first.',
    );
  }
  // Running from TypeScript sources (tests, tsx): no compiled child entry, so build in-process.
  const { runFullAnalysis } = await import('../../core/run-analyze.js');
  await runFullAnalysis(
    repo.repoPath,
    {
      ...(build?.workspaceGraph === false
        ? { dirtyOverlay: true, overlayPaths: build.includePaths }
        : { workspaceGraph: true }),
      skipNativeClose: true,
    },
    { onProgress() {} },
  );
}

export async function verifyWorkspaceBaseManifest(
  repo: WorkspaceReadRepo,
  expectedGeneration?: string | null,
): Promise<boolean> {
  const { meta, authority, activeGeneration } = await readActiveGenerationMeta(repo.storagePath);
  const generation = activeGeneration?.generationId ?? null;
  if (expectedGeneration !== undefined && generation !== expectedGeneration) return false;
  if (authority === 'untrusted' || meta?.sourceManifest?.coverage !== 'complete') return false;
  if ((meta.includePaths ?? meta.sourceManifest.includePaths).length > 0) return false;
  const current = await computeSourceManifest(repo.repoPath, {
    includePaths: meta.includePaths ?? meta.sourceManifest.includePaths,
    pipelineProfile: meta.sourceManifest.pipelineProfile,
  });
  const after = await readActiveGenerationMeta(repo.storagePath);
  return (
    after.authority === authority &&
    (after.activeGeneration?.generationId ?? null) === generation &&
    sourceInputsMatch(meta.sourceManifest, after.meta?.sourceManifest) &&
    current.coverage === 'complete' &&
    sourceInputsMatch(meta.sourceManifest, current)
  );
}

const workspaceDependencies: WorkspacePreparationDependencies = {
  getSnapshot: getOverlaySnapshot,
  verifyBaseMatchesWorkingTree: verifyWorkspaceBaseManifest,
  acquireLock: async (repoPath) =>
    (await import('../../cli/analyze.js')).acquireAnalyzeLock(repoPath),
  buildWorkspaceGraph,
  evictSnapshot: evictOverlayState,
  baseFileCount: async (repo) =>
    (await readActiveGenerationMeta(repo.storagePath)).meta?.stats?.files,
  getInputIdentity: workspaceConfigurationIdentity,
  now: () => Date.now(),
};

const FAILED_BUILD_COOLDOWN_MS = 30_000;
// A held analyze lock usually means the user is running `ontoindex analyze`; recheck soon, not per request.
const BUSY_LOCK_COOLDOWN_MS = 5_000;
const failedBuilds = new Map<
  string,
  { identity: string; until: number; message: string; failure: WorkspaceFailureDiagnostics }
>();
const busyLocks = new Map<
  string,
  { until: number; message: string; failure: WorkspaceFailureDiagnostics }
>();
/** Workspace-input identity already given its one automatic repair of an unreadable generation. */
const unreadableRepairs = new Map<string, string>();

/** True while a working-tree build for this repo is running or queued. */
export function hasWorkspaceBuild(repoId: string): boolean {
  return workspaceBuilds.has(repoId);
}

/** Drop cooldown memory for a repo; an in-flight build is left alone. */
export function forgetWorkspaceRuntime(repoId: string): void {
  failedBuilds.delete(repoId);
  busyLocks.delete(repoId);
  unreadableRepairs.delete(repoId);
}

export function resetWorkspaceBuildFailures(): void {
  failedBuilds.clear();
  busyLocks.clear();
  unreadableRepairs.clear();
}

/**
 * Tools that read the committed graph directly (super-tools, facade audit aliases) do not use the
 * workspace generation. Say so, instead of letting them look consistent with context/impact.
 */
export async function committedGraphNotice(
  repo: WorkspaceReadRepo,
  getSnapshot: WorkspacePreparationDependencies['getSnapshot'] = getOverlaySnapshot,
): Promise<string | undefined> {
  if (!isAutomaticWorkspaceEnabled()) return undefined;
  try {
    const snapshot = await getSnapshot(repo);
    if (snapshot.dirtyPaths.size === 0) return undefined;
    return `This tool reads the committed index and does not include ${snapshot.dirtyPaths.size} uncommitted file change(s); use context, impact or query for the working tree.`;
  } catch {
    return undefined;
  }
}

interface WorkspaceBuild {
  controller: AbortController;
  stopping: boolean;
  identity: string;
  promise: Promise<OverlaySnapshot>;
  pending?: {
    identity: string;
    run: (signal: AbortSignal) => Promise<OverlaySnapshot>;
    promise: Promise<OverlaySnapshot>;
    resolve: (value: OverlaySnapshot) => void;
    reject: (error: unknown) => void;
  };
}
const workspaceBuilds = new Map<string, WorkspaceBuild>();

interface WorkspaceWatch {
  references: number;
  aliases: Map<string, WorkspaceReadRepo>;
  ready: Promise<{ stop(): Promise<void>; owned: boolean }>;
  stopping?: Promise<void>;
}
const workspaceWatches = new Map<string, WorkspaceWatch>();

/** One process-wide watcher per canonical repository, retained by long-lived backends. */
export async function acquireWorkspaceWatch(
  repo: WorkspaceReadRepo,
): Promise<{ release(): Promise<void> }> {
  const canonicalPath = await fs.realpath(repo.repoPath);
  let state = workspaceWatches.get(canonicalPath);
  if (state?.stopping) {
    await state.stopping;
    return acquireWorkspaceWatch(repo);
  }
  if (!state) {
    state = {
      references: 0,
      aliases: new Map(),
      ready: Promise.resolve().then(async () => {
        const { createWatchCommand } = await import('../../cli/watch.js');
        return createWatchCommand(canonicalPath, {
          requireWatchIgnoreSupport: true,
          refreshCallback: async () => {
            evictOverlayState(repo.id);
            await prepareWorkspaceRead({
              repo,
              needsRelationships: true,
              wantsWorkspaceGraph: true,
            });
          },
          onSignal() {},
          offSignal() {},
          log: (message) => console.error(message),
          error: (message) => console.error(message),
        });
      }),
    };
    workspaceWatches.set(canonicalPath, state);
  }
  state.aliases.set(repo.id, repo);
  state.references++;
  const entry = state;
  try {
    await entry.ready;
  } catch (error) {
    if (--entry.references === 0 && workspaceWatches.get(canonicalPath) === entry) {
      workspaceWatches.delete(canonicalPath);
    }
    throw error;
  }
  let released = false;
  return {
    async release() {
      if (released) return entry.stopping;
      released = true;
      if (--entry.references > 0) return;
      entry.stopping = (async () => {
        const watcher = await entry.ready;
        const errors: unknown[] = [];
        for (const alias of entry.aliases.values()) {
          try {
            await stopWorkspaceBuild(alias);
          } catch (error) {
            errors.push(error);
          }
        }
        try {
          await watcher.stop();
        } catch (error) {
          errors.push(error);
        }
        if (errors.length) throw new AggregateError(errors, 'Workspace watcher cleanup failed');
      })();
      try {
        await entry.stopping;
        if (workspaceWatches.get(canonicalPath) === entry) workspaceWatches.delete(canonicalPath);
      } catch (error) {
        // Keep the rejected stop as an admission fence when ownership could not be drained.
        throw error;
      }
    },
  };
}

function workspaceBuild(
  repoId: string,
  identity: string,
  run: (signal: AbortSignal) => Promise<OverlaySnapshot>,
): Promise<OverlaySnapshot> {
  const current = workspaceBuilds.get(repoId);
  if (current) {
    if (current.stopping)
      return Promise.reject(new WorkspacePreparationError('workspace_cancelled'));
    if (current.identity === identity && !current.pending) return current.promise;
    if (!current.pending) {
      let resolve!: (value: OverlaySnapshot) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<OverlaySnapshot>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      void promise.catch(() => {});
      current.pending = { identity, run, promise, resolve, reject };
    } else {
      current.pending.run = run;
      current.pending.identity = identity;
    }
    // A superseding request may replace the queued closure; callers validate their own
    // required capability after the queue resolves.
    return current.pending.promise;
  }
  const controller = new AbortController();
  const state: WorkspaceBuild = {
    identity,
    controller,
    stopping: false,
    promise: Promise.resolve().then(() => run(controller.signal)),
  };
  workspaceBuilds.set(repoId, state);
  const settle = () => {
    workspaceBuilds.delete(repoId);
    if (state.pending && !state.stopping) {
      const pending = state.pending;
      workspaceBuild(repoId, pending.identity, pending.run).then(pending.resolve, pending.reject);
    }
  };
  state.promise = state.promise.then(
    (value) => {
      settle();
      return value;
    },
    (error) => {
      settle();
      throw error;
    },
  );
  void state.promise.catch(() => {});
  return state.promise;
}

/** Stop the repository-owned build and drain it before releasing lifecycle resources. */
export async function stopWorkspaceBuild(repo: WorkspaceReadRepo): Promise<void> {
  const state = workspaceBuilds.get(repo.id);
  if (!state) return;
  state.stopping = true;
  state.pending?.reject(new WorkspacePreparationError('workspace_cancelled'));
  state.pending = undefined;
  state.controller.abort();
  // Build failures are delivered to their waiters; unresolved ownership must still fail shutdown.
  await state.promise.catch(() => {});
  const { assertWorkspaceBuildAdmission } = await import('./workspace-build-supervisor.js');
  await assertWorkspaceBuildAdmission(repo.storagePath);
}

/**
 * Dirty inputs to capture. A symbols overlay leaves out paths the planner already reports as
 * uncovered (over the scan size cap); the full graph keeps them so its capture can refuse them.
 */
function symbolInputPaths(
  snapshot: Pick<OverlaySnapshot, 'dirtyPaths' | 'tombstones' | 'uncoveredPaths'>,
  workspaceGraph: boolean,
): string[] {
  return [...snapshot.dirtyPaths].filter(
    (item) =>
      !snapshot.tombstones.has(item) && (workspaceGraph || !snapshot.uncoveredPaths.has(item)),
  );
}

export async function prepareWorkspaceRead(options: {
  repo: WorkspaceReadRepo;
  needsRelationships: boolean;
  /** Require the working-tree graph even when no relationships are needed. */
  wantsWorkspaceGraph?: boolean;
  requireVerifiedBase?: boolean;
  signal?: AbortSignal;
  deadline?: number;
  /** Shared watcher startup is awaited inside the caller's preparation budget. */
  beforeSnapshot?: () => Promise<void>;
  dependencies?: Partial<WorkspacePreparationDependencies>;
}): Promise<OverlaySnapshot> {
  const dependencies = { ...workspaceDependencies, ...options.dependencies };
  if (!isAutomaticWorkspaceEnabled()) return dependencies.getSnapshot(options.repo);
  const startedAt = performance.now();
  const deadline = Math.min(
    options.deadline ?? Infinity,
    startedAt + workspacePreparationDeadlineMs(),
  );
  let phase: WorkspaceTimeoutDiagnostics['phase'] = 'planning';
  const timeoutError = (cause?: unknown) =>
    new WorkspacePreparationError(
      'workspace_timeout',
      undefined,
      cause === undefined ? undefined : { cause },
      undefined,
      undefined,
      {
        phase,
        elapsedMs: Math.max(0, Math.ceil(performance.now() - startedAt)),
        budgetMs: Number.isFinite(deadline) ? Math.max(0, Math.ceil(deadline - startedAt)) : 0,
        build: hasWorkspaceBuild(options.repo.id) ? 'running' : 'none',
      },
    );
  const assertCallerActive = () => {
    if (options.signal?.aborted) throw new WorkspacePreparationError('workspace_cancelled');
    if (!(deadline > performance.now())) throw timeoutError();
  };
  assertCallerActive();
  // Bound the entire preparation, including the initial snapshot probe, per caller.
  const work = async () => {
    let snapshot: OverlaySnapshot;
    try {
      await options.beforeSnapshot?.();
      assertCallerActive();
      snapshot = await dependencies.getSnapshot(options.repo);
    } catch (cause) {
      if (cause instanceof WorkspacePreparationError) throw cause;
      throw new WorkspacePreparationError(
        'workspace_build_failed',
        undefined,
        { cause },
        undefined,
        failureDiagnostics('planning', 'planning_failed', cause),
      );
    }
    assertCallerActive();
    if (snapshot.reason?.startsWith('dirty planning failed:')) {
      const planningRefusal =
        snapshot.failureCause instanceof WorkspaceInputCaptureError &&
        (snapshot.failureCause.code === 'unsupported' || snapshot.failureCause.code === 'limit');
      throw new WorkspacePreparationError(
        'workspace_build_failed',
        undefined,
        undefined,
        undefined,
        planningRefusal
          ? failureDiagnostics('planning', 'input_refused', snapshot.failureCause)
          : failureDiagnostics('planning', 'planning_failed'),
      );
    }
    const configPaths = snapshot.configPaths ?? new Set<string>();
    // Replace any earlier overlay identity when the published base itself
    // represents this workspace, including after reverting a dirty publication.
    const verifiedBase = (): OverlaySnapshot => ({
      baseMatches: snapshot.baseMatches,
      baseGenerationId: snapshot.baseGenerationId,
      baseCommit: snapshot.baseCommit,
      baseProvenance: snapshot.baseProvenance,
      currentHead: snapshot.currentHead,
      headChanged: snapshot.headChanged,
      usable: false,
      reason: null,
      baseVerified: true,
      baseVerifiedDirty: true,
      dirtyPaths: new Set<string>(),
      configPaths: new Set<string>(),
      overlayPaths: new Set<string>(),
      uncoveredPaths: new Set<string>(),
      tombstones: new Set<string>(),
      parseErrorPaths: new Set<string>(),
    });
    if (
      options.requireVerifiedBase &&
      snapshot.baseMatches &&
      !snapshot.headChanged &&
      (snapshot.dirtyPaths.size > 0 || configPaths.size > 0)
    ) {
      // Do not cache this check: contents can change without HEAD or Git paths changing.
      let verified = false;
      try {
        verified = await dependencies.verifyBaseMatchesWorkingTree(
          options.repo,
          snapshot.baseGenerationId ?? null,
        );
      } catch {
        // A failed probe falls back to the usual workspace build.
      }
      assertCallerActive();
      if (verified) return verifiedBase();
    }
    let decision = selectWorkspaceCapability({
      eligibleChangeCount: snapshot.dirtyPaths.size,
      configChanged: configPaths.size > 0 || [...snapshot.dirtyPaths].some(isResolverConfigPath),
      needsRelationships: options.needsRelationships || options.wantsWorkspaceGraph === true,
      haveUsableSymbolsOverlay: snapshot.usable && snapshot.capability !== 'workspace-graph',
      haveUsableWorkspaceGraph:
        snapshot.usable &&
        snapshot.capability === 'workspace-graph' &&
        snapshot.coverage !== 'degraded',
      baseMatches: snapshot.baseMatches ?? true,
      headChanged: snapshot.headChanged ?? false,
    });
    if (
      options.requireVerifiedBase &&
      decision.action === 'reuse-base' &&
      snapshot.baseProvenance !== 'commit'
    ) {
      let verified: boolean;
      try {
        verified = await dependencies.verifyBaseMatchesWorkingTree(
          options.repo,
          snapshot.baseGenerationId ?? null,
        );
      } catch (cause) {
        throw new WorkspacePreparationError(
          'workspace_coverage_incomplete',
          undefined,
          { cause },
          { reason: 'committed index verification failed' },
        );
      }
      assertCallerActive();
      if (verified) return verifiedBase();
      if (
        snapshot.usable &&
        snapshot.capability === 'workspace-graph' &&
        snapshot.coverage !== 'degraded' &&
        snapshot.uncoveredPaths.size === 0
      )
        return snapshot;
      decision = {
        action: 'build-workspace-graph',
        reason: 'base manifest differs from workspace',
      };
    }
    if (decision.action !== 'build-workspace-graph' && decision.action !== 'build-symbols-overlay')
      return snapshot;
    const workspaceGraph = decision.action === 'build-workspace-graph';
    const satisfies = (value: OverlaySnapshot) =>
      value.usable &&
      (workspaceGraph
        ? value.capability === 'workspace-graph' && value.coverage !== 'degraded'
        : value.capability !== 'workspace-graph' || value.coverage !== 'degraded');
    let inputDigest: string | undefined;
    try {
      const inputPaths = symbolInputPaths(snapshot, workspaceGraph);
      const inputs = await dependencies.getInputIdentity(options.repo.repoPath, {
        inputPaths,
        ...(workspaceGraph ? {} : { includePaths: inputPaths }),
        signal: options.signal,
        deadline,
      });
      inputDigest = inputs.inputDigest;
      if (!inputDigest) throw new Error('Workspace input identity is unavailable');
    } catch (cause) {
      assertCallerActive();
      const reason =
        cause instanceof WorkspaceInputCaptureError
          ? cause.code === 'cancelled'
            ? 'cancelled'
            : cause.code === 'timeout'
              ? 'timeout'
              : 'input_refused'
          : 'planning_failed';
      if (reason === 'timeout') throw timeoutError(cause);
      throw new WorkspacePreparationError(
        reason === 'cancelled' ? 'workspace_cancelled' : 'workspace_build_failed',
        undefined,
        { cause },
        undefined,
        failureDiagnostics('planning', reason, cause),
      );
    }
    assertCallerActive();
    const identity = JSON.stringify([
      workspaceGraph,
      snapshot.currentHead,
      snapshot.baseGenerationId,
      snapshot.baseCommit,
      snapshot.baseProvenance,
      snapshot.generation,
      snapshot.reason,
      [...snapshot.dirtyPaths].sort(),
      [...snapshot.tombstones].sort(),
      [...configPaths].sort(),
      snapshot.repairInputDigest,
      inputDigest,
    ]);
    // Failed output generations and diagnostics must not bypass unchanged-input cooldowns.
    const failureIdentity = JSON.stringify([
      workspaceGraph,
      snapshot.currentHead,
      snapshot.baseGenerationId,
      snapshot.baseCommit,
      snapshot.baseProvenance,
      [...snapshot.dirtyPaths].sort(),
      [...snapshot.tombstones].sort(),
      [...configPaths].sort(),
      snapshot.repairInputDigest,
      inputDigest,
    ]);
    const failed = failedBuilds.get(options.repo.id);
    if (failed && failed.identity === failureIdentity && failed.until > dependencies.now()) {
      throw new WorkspacePreparationError(
        'workspace_build_failed',
        failed.message,
        undefined,
        undefined,
        failed.failure,
      );
    }
    const busy = busyLocks.get(options.repo.id);
    if (busy && busy.until > dependencies.now()) {
      throw new WorkspacePreparationError(
        'workspace_busy',
        busy.message,
        undefined,
        undefined,
        busy.failure,
      );
    }
    assertCallerActive();
    phase = hasWorkspaceBuild(options.repo.id) ? 'wait' : 'build';
    const built = workspaceBuild(options.repo.id, identity, async (signal) => {
      const failed = failedBuilds.get(options.repo.id);
      if (failed && failed.identity === failureIdentity && failed.until > dependencies.now()) {
        throw new WorkspacePreparationError(
          'workspace_build_failed',
          failed.message,
          undefined,
          undefined,
          failed.failure,
        );
      }
      let lock: Awaited<ReturnType<WorkspacePreparationDependencies['acquireLock']>>;
      try {
        lock = await dependencies.acquireLock(options.repo.repoPath);
      } catch (cause) {
        const rawMessage = cause instanceof Error ? cause.message : String(cause);
        const isBusy = /already running|Cannot safely recover|recovering the analyze lock/i.test(
          rawMessage,
        );
        // A lock held by this very process is the working-tree build of an earlier request.
        const message =
          isBusy && rawMessage.includes(`PID ${process.pid} `)
            ? 'A working-tree graph build started by this server is still running; retry shortly.'
            : isBusy
              ? 'An analyze lock is held; retry shortly.'
              : 'Working-tree graph lock acquisition failed.';
        const failure = failureDiagnostics('lock', 'lock_failed', cause);
        if (isBusy) {
          busyLocks.set(options.repo.id, {
            until: dependencies.now() + BUSY_LOCK_COOLDOWN_MS,
            message,
            failure,
          });
        }
        throw new WorkspacePreparationError(
          isBusy ? 'workspace_busy' : 'workspace_build_failed',
          message,
          { cause },
          undefined,
          failure,
        );
      }
      try {
        // Another server may have finished the same build between the snapshot above and this lock.
        // Re-reading under the lock keeps one writer per dirty tree across processes.
        let adopted: OverlaySnapshot | undefined;
        try {
          if (signal.aborted) throw new WorkspacePreparationError('workspace_cancelled');
          dependencies.evictSnapshot(options.repo.id);
          let recheck: OverlaySnapshot;
          try {
            recheck = await dependencies.getSnapshot(options.repo);
          } catch (cause) {
            throw new WorkspacePreparationError(
              'workspace_build_failed',
              undefined,
              { cause },
              undefined,
              failureDiagnostics('recheck', 'snapshot_failed', cause),
            );
          }
          if (satisfies(recheck)) {
            adopted = recheck;
          } else {
            if (signal.aborted) throw new WorkspacePreparationError('workspace_cancelled');
            if (
              !workspaceGraph &&
              (recheck.baseMatches === false ||
                recheck.headChanged === true ||
                (recheck.configPaths?.size ?? 0) > 0)
            ) {
              throw new WorkspacePreparationError(
                'workspace_build_failed',
                'Workspace inputs changed before bounded symbols analysis; retry required.',
                undefined,
                undefined,
                failureDiagnostics('recheck', 'inputs_changed'),
              );
            }
            if (recheck.reason?.startsWith('overlay generation unreadable')) {
              // Generation and diagnostic text change with every rebuild, so they stay out of the key:
              // one automatic repair per unchanged workspace input, consumed only when a build starts.
              const repairKey = JSON.stringify([
                workspaceGraph,
                recheck.currentHead,
                recheck.baseGenerationId,
                recheck.baseCommit,
                [...recheck.dirtyPaths].sort(),
                [...(recheck.configPaths ?? [])].sort(),
                recheck.repairInputDigest,
              ]);
              if (unreadableRepairs.get(options.repo.id) === repairKey) {
                throw new WorkspacePreparationError(
                  'workspace_build_failed',
                  'Working-tree graph is unreadable after one automatic repair.',
                  undefined,
                  undefined,
                  failureDiagnostics('planning', 'generation_unreadable'),
                );
              }
              unreadableRepairs.set(options.repo.id, repairKey);
            }
            await dependencies.buildWorkspaceGraph(options.repo, signal, {
              workspaceGraph,
              includePaths: symbolInputPaths(recheck, workspaceGraph),
            });
          }
        } finally {
          try {
            await lock.release();
          } catch (cause) {
            throw new WorkspacePreparationError(
              'workspace_build_failed',
              'Working-tree graph lock release failed.',
              { cause },
              undefined,
              failureDiagnostics('release', 'release_failed', cause),
            );
          }
        }
        if (adopted) return adopted;
        dependencies.evictSnapshot(options.repo.id);
        let updated: OverlaySnapshot;
        try {
          updated = await dependencies.getSnapshot(options.repo);
        } catch (cause) {
          throw new WorkspacePreparationError(
            'workspace_build_failed',
            undefined,
            { cause },
            undefined,
            failureDiagnostics('verification', 'snapshot_failed', cause),
          );
        }
        if (!satisfies(updated))
          throw new WorkspacePreparationError(
            'workspace_build_failed',
            'Working-tree graph lacks the requested capability.',
            undefined,
            undefined,
            failureDiagnostics(
              'verification',
              updated.capability === 'workspace-graph' && updated.coverage === 'degraded'
                ? 'coverage_degraded'
                : 'capability_missing',
            ),
          );
        return updated;
      } catch (cause) {
        if (
          signal.aborted &&
          !(cause instanceof WorkspacePreparationError && cause.failure?.phase === 'release')
        )
          throw new WorkspacePreparationError(
            'workspace_cancelled',
            undefined,
            { cause },
            undefined,
            failureDiagnostics('build', 'cancelled'),
          );
        if (
          cause instanceof WorkspacePreparationError &&
          cause.failure?.reason === 'generation_unreadable'
        )
          throw cause;
        const failure =
          cause instanceof WorkspacePreparationError && cause.failure
            ? cause.failure
            : cause instanceof WorkspaceBuildError
              ? failureDiagnostics(
                  'build',
                  cause.kind === 'timeout'
                    ? 'timeout'
                    : cause.kind === 'cancelled'
                      ? 'cancelled'
                      : cause.kind === 'unstoppable'
                        ? 'unstoppable'
                        : cause.kind === 'input_refused'
                          ? 'input_refused'
                          : 'build_failed',
                  cause,
                )
              : failureDiagnostics('build', 'build_failed', cause);
        const message = 'Working-tree graph build failed.';
        failedBuilds.set(options.repo.id, {
          identity: failureIdentity,
          until: dependencies.now() + FAILED_BUILD_COOLDOWN_MS,
          message,
          failure,
        });
        throw new WorkspacePreparationError(
          'workspace_build_failed',
          message,
          { cause },
          undefined,
          failure,
        );
      }
    });
    const result = await built;
    if (!satisfies(result))
      throw new WorkspacePreparationError(
        'workspace_build_failed',
        undefined,
        undefined,
        undefined,
        failureDiagnostics(
          'verification',
          result.capability === 'workspace-graph' && result.coverage === 'degraded'
            ? 'coverage_degraded'
            : 'capability_missing',
        ),
      );
    return result;
  };
  return new Promise<OverlaySnapshot>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown, value?: OverlaySnapshot) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value!);
    };
    const abort = () => finish(new WorkspacePreparationError('workspace_cancelled'));
    const timer = setTimeout(
      () => finish(timeoutError()),
      Math.max(0, deadline - performance.now()),
    );
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    void work().then(
      (value) => {
        if (!(deadline > performance.now())) {
          finish(timeoutError());
        } else {
          finish(undefined, value);
        }
      },
      (error) => finish(error),
    );
  });
}

interface EnsureRepoInitializedOptions {
  repoId: string;
  handle: RepoHandle;
  initializedRepos: Set<string>;
  reinitPromises: Map<string, Promise<void>>;
  lastStalenessCheck: Map<string, number>;
  isLbugReady: (repoId: string) => boolean;
  isLbugDbPathReady?: (dbPath: string) => boolean;
  initLbug: (repoId: string, lbugPath: string) => Promise<void>;
  closeLbug: (repoId: string) => Promise<void>;
  resolveActiveLbugPath?: (storagePath: string) => Promise<string | null>;
  now?: () => number;
  signal?: AbortSignal;
  deadline?: number;
}

async function readAnalyzeLock(storagePath: string): Promise<string | null> {
  const lockPath = path.join(storagePath, 'analyze.lock');
  try {
    const raw = await fs.readFile(lockPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) return null;
    const pid = typeof parsed.pid === 'number' ? ` PID ${parsed.pid}` : '';
    const startedAt = typeof parsed.startedAt === 'string' ? ` since ${parsed.startedAt}` : '';
    return `${lockPath}${pid}${startedAt}`;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function hasRecoverySidecar(storagePath: string): Promise<string | null> {
  for (const suffix of ['wal', 'shadow']) {
    const sidecarPath = path.join(storagePath, `lbug.${suffix}`);
    try {
      const stat = await fs.stat(sidecarPath);
      if (stat.size > 0) return sidecarPath;
    } catch {
      // absent sidecars are fine
    }
  }
  return null;
}

async function assertIndexCanOpenReadOnly(
  handle: RepoHandle,
  isLbugDbPathReady?: (dbPath: string) => boolean,
): Promise<void> {
  // Analysis stages a new generation and publishes it atomically, so a published
  // generation stays readable during a rebuild. Only the legacy in-place database
  // is unsafe to open while analyze runs.
  const legacyLayout = path.resolve(handle.lbugPath) === path.resolve(handle.storagePath, 'lbug');
  const lock = legacyLayout ? await readAnalyzeLock(handle.storagePath) : null;
  if (lock) {
    throw new Error(
      `OntoIndex index for "${handle.name}" is currently being rebuilt (${lock}). ` +
        'Wait for analyze to finish before using MCP tools.',
    );
  }

  const sidecar = isLbugDbPathReady?.(handle.lbugPath)
    ? null
    : await hasRecoverySidecar(handle.storagePath);
  if (sidecar) {
    throw new Error(
      `OntoIndex index for "${handle.name}" needs LadybugDB recovery before MCP can open it read-only (${sidecar}). ` +
        'Run one coordinated `ontoindex analyze` after stopping other MCP users.',
    );
  }
}

async function decorateInitError(
  handle: RepoHandle,
  err: unknown,
  isLbugDbPathReady?: (dbPath: string) => boolean,
): Promise<Error> {
  try {
    await assertIndexCanOpenReadOnly(handle, isLbugDbPathReady);
  } catch (preflightErr) {
    return preflightErr instanceof Error ? preflightErr : new Error(String(preflightErr));
  }

  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('Could not set lock') || message.toLowerCase().includes('lock')) {
    return new Error(
      `LadybugDB unavailable for repo "${handle.name}". Another OntoIndex process may be analyzing ` +
        `or holding the index lock at ${handle.lbugPath}. Original error: ${message}`,
    );
  }
  return err instanceof Error ? err : new Error(message);
}

export type RepoResolution =
  | { kind: 'resolved'; repo: RepoHandle }
  | { kind: 'not-found' }
  | { kind: 'ambiguous'; candidates: RepoHandle[] };

function resolved(repo: RepoHandle): RepoResolution {
  return { kind: 'resolved', repo };
}

function canonicalRepoPath(repoPath: string): string {
  const resolvedPath = path.resolve(repoPath);
  try {
    return syncFs.realpathSync.native(resolvedPath);
  } catch {
    return resolvedPath;
  }
}

function choosePreferredRepo(candidates: RepoHandle[], preferredRepoPath?: string): RepoResolution {
  if (candidates.length === 1) return resolved(candidates[0]);
  if (!preferredRepoPath) return { kind: 'ambiguous', candidates };

  const preferred = canonicalRepoPath(preferredRepoPath);
  const containing = candidates
    .filter((handle) => {
      const repoPath = canonicalRepoPath(handle.repoPath);
      return preferred === repoPath || preferred.startsWith(`${repoPath}${path.sep}`);
    })
    .sort((a, b) => canonicalRepoPath(b.repoPath).length - canonicalRepoPath(a.repoPath).length);

  if (containing.length === 0) return { kind: 'ambiguous', candidates };
  const longestLength = canonicalRepoPath(containing[0].repoPath).length;
  const longest = containing.filter(
    (handle) => canonicalRepoPath(handle.repoPath).length === longestLength,
  );
  return longest.length === 1 ? resolved(longest[0]) : { kind: 'ambiguous', candidates };
}

function resolveRepoByParam(
  handles: Iterable<RepoHandle>,
  repoParam: string,
  preferredRepoPath?: string,
): RepoResolution {
  const allHandles = Array.from(handles);
  const paramLower = repoParam.toLowerCase();

  const resolvedPath = canonicalRepoPath(repoParam);
  const pathMatches = allHandles.filter(
    (handle) => canonicalRepoPath(handle.repoPath) === resolvedPath,
  );
  if (pathMatches.length > 0) return choosePreferredRepo(pathMatches, preferredRepoPath);

  const nameMatches = allHandles.filter((handle) => handle.name.toLowerCase() === paramLower);
  if (nameMatches.length > 0) return choosePreferredRepo(nameMatches, preferredRepoPath);

  const idMatches = allHandles.filter((handle) => handle.id === paramLower);
  if (idMatches.length > 0) return choosePreferredRepo(idMatches, preferredRepoPath);

  const partialMatches = allHandles.filter((handle) =>
    handle.name.toLowerCase().includes(paramLower),
  );
  if (partialMatches.length > 0) return choosePreferredRepo(partialMatches, preferredRepoPath);

  return { kind: 'not-found' };
}

export function resolveRepoFromHandles(
  repos: ReadonlyMap<string, RepoHandle>,
  repoParam?: string,
  preferredRepoPath?: string,
): RepoResolution {
  if (repos.size === 0) return { kind: 'not-found' };
  if (repoParam) return resolveRepoByParam(repos.values(), repoParam, preferredRepoPath);
  if (preferredRepoPath) {
    const preferred = choosePreferredRepo([...repos.values()], preferredRepoPath);
    if (preferred.kind === 'resolved') return preferred;
  }
  if (repos.size === 1) {
    const repo = repos.values().next().value;
    return repo ? resolved(repo) : { kind: 'not-found' };
  }
  return { kind: 'ambiguous', candidates: [...repos.values()] };
}

export function buildAvailableRepoLabels(repos: ReadonlyMap<string, RepoHandle>): string[] {
  const nameCounts = new Map<string, number>();
  for (const handle of repos.values()) {
    const key = handle.name.toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  return [...repos.values()].map((handle) =>
    (nameCounts.get(handle.name.toLowerCase()) ?? 0) > 1
      ? `${handle.name} (${handle.repoPath})`
      : handle.name,
  );
}

interface PublishedIndexIdentity {
  indexedAt: string;
  lastCommit?: string;
}

async function readPublishedIndexIdentity(
  storagePath: string,
): Promise<PublishedIndexIdentity | null> {
  try {
    const metaPath = path.join(storagePath, 'meta.json');
    const metaRaw = await fs.readFile(metaPath, 'utf-8');
    const meta = JSON.parse(metaRaw);
    if (typeof meta.indexedAt !== 'string' || meta.indexedAt.length === 0) return null;
    return {
      indexedAt: meta.indexedAt,
      ...(typeof meta.lastCommit === 'string' && meta.lastCommit.length > 0
        ? { lastCommit: meta.lastCommit }
        : {}),
    };
  } catch {
    return null;
  }
}

interface RepoPreparationWait {
  promise: Promise<void>;
  waiters: number;
}

export class RepoPreparationWaitError extends Error {
  constructor(public readonly code: 'cancelled' | 'timeout') {
    super(`Repository preparation wait ${code}`);
    this.name = 'RepoPreparationWaitError';
  }
}

interface RepoPreparation extends RepoPreparationWait {
  snapshot: string;
  pending?: RepoPreparationWait & {
    options: EnsureRepoInitializedOptions;
    resolve: () => void;
    reject: (error: unknown) => void;
  };
}

const preparations = new WeakMap<Map<string, Promise<void>>, Map<string, RepoPreparation>>();

export function ensureRepoInitialized(options: EnsureRepoInitializedOptions): Promise<void> {
  const now = performance.now();
  const deadline = Number.isFinite(options.deadline) ? options.deadline! : now + 60_000;
  if (options.signal?.aborted) return Promise.reject(new RepoPreparationWaitError('cancelled'));
  if (!(deadline > now)) return Promise.reject(new RepoPreparationWaitError('timeout'));
  const state = getRepoPreparation(options);
  state.waiters++;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown, failed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      state.waiters--;
      if (failed) reject(error);
      else resolve();
    };
    const abort = () => finish(new RepoPreparationWaitError('cancelled'), true);
    const timer = setTimeout(
      () => finish(new RepoPreparationWaitError('timeout'), true),
      Math.max(0, deadline - performance.now()),
    );
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    state.promise.then(
      () => finish(),
      (error) => finish(error, true),
    );
  });
}

function getRepoPreparation(options: EnsureRepoInitializedOptions): RepoPreparationWait {
  let repos = preparations.get(options.reinitPromises);
  if (!repos) {
    repos = new Map();
    preparations.set(options.reinitPromises, repos);
  }
  const snapshot = JSON.stringify([
    options.handle.lbugPath,
    options.handle.indexedAt,
    options.handle.lastCommit,
  ]);
  const current = repos.get(options.repoId);
  if (current) {
    if (snapshot === current.snapshot && !current.pending) return current;
    if (!current.pending) {
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      void promise.catch(() => {});
      current.pending = { options, promise, resolve, reject, waiters: 0 };
    } else {
      current.pending.options = options;
    }
    return current.pending;
  }
  const state: RepoPreparation = { snapshot, promise: Promise.resolve(), waiters: 0 };
  // Register before asynchronous preparation starts, including the initial open.
  const promise = Promise.resolve().then(() => initializeRepo(options));
  state.promise = promise.then(
    () => settle(),
    (error) => {
      settle();
      throw error;
    },
  );
  void state.promise.catch(() => {});
  repos.set(options.repoId, state);
  function settle(): void {
    repos!.delete(options.repoId);
    if (state.pending) {
      const pending = state.pending;
      getRepoPreparation(pending.options).promise.then(pending.resolve, pending.reject);
    }
  }
  return state;
}

async function initializeRepo(options: EnsureRepoInitializedOptions): Promise<void> {
  const {
    repoId,
    handle,
    initializedRepos,
    reinitPromises,
    lastStalenessCheck,
    isLbugReady,
    isLbugDbPathReady,
    initLbug,
    closeLbug,
    resolveActiveLbugPath = async (storagePath) =>
      (await resolveActiveIndexGeneration(storagePath))?.lbugPath ?? null,
    now = Date.now,
  } = options;

  const pending = reinitPromises.get(repoId);
  if (pending) return pending;

  if (initializedRepos.has(repoId) && isLbugReady(repoId)) {
    const nowMs = now();
    const lastCheck = lastStalenessCheck.get(repoId) ?? 0;
    if (nowMs - lastCheck < 5000) return;

    lastStalenessCheck.set(repoId, nowMs);
    const [published, activeLbugPath] = await Promise.all([
      readPublishedIndexIdentity(handle.storagePath),
      resolveActiveLbugPath(handle.storagePath),
    ]);
    const lbugPath = activeLbugPath ?? handle.lbugPath;
    if ((!published || published.indexedAt === handle.indexedAt) && lbugPath === handle.lbugPath)
      return;

    const reinit = (async () => {
      try {
        await assertIndexCanOpenReadOnly({ ...handle, lbugPath }, isLbugDbPathReady);
        await closeLbug(repoId);
        initializedRepos.delete(repoId);
        await initLbug(repoId, lbugPath);
        handle.lbugPath = lbugPath;
        if (published) {
          handle.indexedAt = published.indexedAt;
          if (published.lastCommit) handle.lastCommit = published.lastCommit;
        }
        initializedRepos.add(repoId);
      } catch (err) {
        lastStalenessCheck.delete(repoId);
        throw err;
      } finally {
        reinitPromises.delete(repoId);
      }
    })();
    reinitPromises.set(repoId, reinit);
    return reinit;
  }

  try {
    const [published, activeLbugPath] = await Promise.all([
      readPublishedIndexIdentity(handle.storagePath),
      resolveActiveLbugPath(handle.storagePath),
    ]);
    const lbugPath = activeLbugPath ?? handle.lbugPath;
    await assertIndexCanOpenReadOnly({ ...handle, lbugPath }, isLbugDbPathReady);
    await initLbug(repoId, lbugPath);
    handle.lbugPath = lbugPath;
    if (published) {
      handle.indexedAt = published.indexedAt;
      if (published.lastCommit) handle.lastCommit = published.lastCommit;
    }
    initializedRepos.add(repoId);
  } catch (err: unknown) {
    initializedRepos.delete(repoId);
    throw await decorateInitError(handle, err, isLbugDbPathReady);
  }
}
