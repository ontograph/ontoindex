import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getStoragePaths,
  loadMeta,
  registerRepo,
  resolveActiveIndexGeneration,
} from '../../storage/repo-manager.js';
import { resolveContainedMetadataPath } from '../../mcp/local/path-util.js';
import { readAnalyzeLock } from '../runtime/runtime-health.js';
import { acquireNativeFileLock } from '../../native/file-lock.js';
import { loadOntoIndexNativeModule } from '../../native/module.js';
import {
  hasPendingAnalysis,
  registerPendingAnalysis,
  removePendingAnalysis,
} from './analysis-pending.js';
import { computeSourceManifest, sourceManifestDigest } from '../indexing/source-manifest.js';
import {
  ANALYSIS_REQUESTED_CAPABILITIES_VERSION,
  analysisPublicationReceiptPath,
  assertValidManagedAnalysisContext,
  isValidSourceIdentity,
  readAnalysisPublicationReceipt,
  type AnalysisRequestedCapabilities,
  type ManagedAnalysisContext,
} from './analysis-publication-receipt.js';

export type AnalysisJobStatus = 'queued' | 'running' | 'complete' | 'failed' | 'cancelled';
export type AnalysisJobPublicationState = 'publishing' | 'published';
const JOB_TTL_MS = 60 * 60 * 1000;
const RUNNER_LAUNCH_TIMEOUT_MS = 30_000;
const ACTIVE_MUTATION_LOCK_MAX_ATTEMPTS = 500;
const ACTIVE_MUTATION_LOCK_RETRY_DELAY_MS = 10;

export interface AnalysisJobRecord {
  version: 1;
  id: string;
  status: AnalysisJobStatus;
  repoPath: string;
  targetHead: string;
  requestedCapabilities: AnalysisRequestedCapabilities;
  sourceIdentity: string;
  sourceManifestDigest: string;
  optionsDigest: string;
  command: string;
  args: string[];
  logPath: string;
  createdAt: string;
  launchDeadlineAt?: string;
  startedAt?: string;
  completedAt?: string;
  runnerPid?: number;
  runnerProcessStartIdentity?: string;
  analyzerPid?: number;
  analyzerProcessStartIdentity?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  generationId?: string;
  publicationState?: AnalysisJobPublicationState;
  error?: string;
  cancellationRequestedAt?: string;
  recoveryCount?: number;
  publicationRecoveryAttempts?: number;
  publicationRecoveryNextAt?: string;
}

export interface SubmitAnalysisJobInput {
  repoPath: string;
  targetHead: string;
  command: string;
  args: string[];
  options: Record<string, unknown>;
  requestedCapabilities?: AnalysisRequestedCapabilities;
  sourceIdentity: string;
  sourceManifestDigest: string;
}

export class AnalysisJobLockConflictError extends Error {
  readonly code = 'LOCK_CONFLICT';
  readonly lockState: 'active' | 'unknown';
  readonly lockReason?: string;

  constructor(lockState: 'active' | 'unknown', lockReason?: string) {
    super(lockReason ?? 'Analysis lock ownership could not be safely reconciled.');
    this.name = 'AnalysisJobLockConflictError';
    this.lockState = lockState;
    this.lockReason = lockReason;
  }
}

export class AnalysisJobActiveConflictError extends Error {
  readonly code = 'ACTIVE_JOB_CONFLICT';
  readonly activeJobId: string;

  constructor(activeJobId: string) {
    super(`Analysis job ${activeJobId} is already active for a different analysis request.`);
    this.name = 'AnalysisJobActiveConflictError';
    this.activeJobId = activeJobId;
  }
}

export type AnalysisJobCancellationRefusalReason =
  | 'JOB_NOT_FOUND'
  | 'JOB_NOT_CANCELLABLE'
  | 'PROCESS_IDENTITY_UNAVAILABLE'
  | 'PROCESS_IDENTITY_MISMATCH'
  | 'SIGNAL_FAILED';

export interface AnalysisJobCancellationResult {
  job: AnalysisJobRecord | null;
  cancelled: boolean;
  refusal?: {
    reasonCode: AnalysisJobCancellationRefusalReason;
    message: string;
  };
}

export interface AnalysisJobRunnerOwner {
  pid: number;
  processStartIdentity?: string;
}

export class ManagedAnalysisFencedAttemptError extends Error {
  readonly code = 'MANAGED_ANALYSIS_FENCED_ATTEMPT';

  constructor(message = 'Managed analysis attempt was fenced by the canonical job owner.') {
    super(message);
    this.name = 'ManagedAnalysisFencedAttemptError';
  }
}

interface ActiveMutationLockRecord {
  version: 1;
  token: string;
  pid: number;
  processStartIdentity: string;
  acquiredAt: string;
  repoPath: string;
}

interface ActiveJobSnapshot {
  markerId: string;
  job: AnalysisJobRecord | null;
}

export type AnalysisJobLifecycleUpdate = Partial<
  Pick<
    AnalysisJobRecord,
    | 'status'
    | 'startedAt'
    | 'completedAt'
    | 'runnerPid'
    | 'runnerProcessStartIdentity'
    | 'exitCode'
    | 'signal'
    | 'error'
  >
>;

const ANALYSIS_JOB_LIFECYCLE_FIELDS = [
  'status',
  'startedAt',
  'completedAt',
  'runnerPid',
  'runnerProcessStartIdentity',
  'exitCode',
  'signal',
  'error',
] as const satisfies readonly (keyof AnalysisJobLifecycleUpdate)[];

export async function submitAnalysisJob(
  input: SubmitAnalysisJobInput,
): Promise<{ job: AnalysisJobRecord; reused: boolean }> {
  const repoPath = path.resolve(input.repoPath);
  const repoStat = await fs.stat(repoPath);
  if (!repoStat.isDirectory())
    throw new Error(`Analysis repository is not a directory: ${repoPath}`);
  const dir = jobsDir(repoPath);
  await resolveContainedMetadataPath(repoPath, dir);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await cleanupExpiredJobs(dir);

  const requestedCapabilities = input.requestedCapabilities ?? {
    version: ANALYSIS_REQUESTED_CAPABILITIES_VERSION,
    graph: true,
    graphCapabilities: ['symbols'],
    embeddings: false,
    embeddingModelHash: null,
  };
  validateRequestedCapabilities(requestedCapabilities);
  validateTargetHead(input.targetHead);
  validateSha256(input.sourceManifestDigest, 'Analysis source manifest digest');
  validateSourceIdentity(input.sourceIdentity, input.targetHead, input.sourceManifestDigest);

  const optionsDigest = digest(
    stableJson({
      command: input.command,
      args: input.args,
      options: input.options,
      requestedCapabilities,
      sourceIdentity: input.sourceIdentity,
      sourceManifestDigest: input.sourceManifestDigest,
    }),
  );

  const submission = await withActiveMutationLock(repoPath, async () => {
    let active = await readActiveSnapshotLocked(repoPath);
    if (active?.job) {
      const expired = await expireQueuedLaunchLocked(repoPath, active.job);
      if (expired) active = null;
    }
    const activeIsLive = active?.job ? await isActive(active.job) : false;
    if (active?.job && activeIsLive) {
      if (
        isCompatibleActiveRequest(
          active.job,
          input.targetHead,
          optionsDigest,
          requestedCapabilities,
          input.sourceIdentity,
          input.sourceManifestDigest,
        )
      ) {
        return { job: active.job, reused: true };
      }
      throw new AnalysisJobActiveConflictError(active.job.id);
    }
    if (active) await clearActiveLocked(repoPath, active.markerId);
    const analyzeLock = await readAnalyzeLock(getStoragePaths(repoPath).storagePath, []);
    if (analyzeLock.state === 'active' || analyzeLock.state === 'unknown') {
      throw new AnalysisJobLockConflictError(analyzeLock.state, analyzeLock.reason);
    }

    const id = randomUUID();
    const job: AnalysisJobRecord = {
      version: 1,
      id,
      status: 'queued',
      repoPath,
      targetHead: input.targetHead,
      requestedCapabilities,
      sourceIdentity: input.sourceIdentity,
      sourceManifestDigest: input.sourceManifestDigest,
      optionsDigest,
      command: input.command,
      args: input.args,
      logPath: path.join(dir, `${id}.log`),
      createdAt: new Date().toISOString(),
      launchDeadlineAt: new Date(Date.now() + RUNNER_LAUNCH_TIMEOUT_MS).toISOString(),
    };
    await registerPendingAnalysis(repoPath, id);
    try {
      await writeJob(job);
      await fs.writeFile(activePath(repoPath), id, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error: unknown) {
      await fs.rm(jobPath(repoPath, id), { force: true }).catch(() => {});
      await removePendingAnalysis(id).catch(() => {});
      throw error;
    }
    return { job, reused: false };
  });

  if (submission.reused) return submission;

  const runnerPath =
    process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH ??
    fileURLToPath(new URL('./analysis-job-runner.js', import.meta.url));
  try {
    const child = spawn(process.execPath, [runnerPath, jobPath(repoPath, submission.job.id)], {
      cwd: repoPath,
      detached: true,
      stdio: 'ignore',
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await failAnalysisJobLaunch(repoPath, submission.job.id, message);
    throw error;
  }
  return submission;
}

/** Recover a durable managed job only after its old owners and inputs are verified. */
export async function recoverPendingAnalysis(
  repoPath: string,
  id: string,
): Promise<'started' | 'waiting' | 'finished'> {
  const resolvedRepo = path.resolve(repoPath);
  let snapshot: AnalysisJobRecord | null;
  try {
    snapshot = await readJobFile(jobPath(resolvedRepo, id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'waiting';
    snapshot = null;
  }
  if (snapshot && (snapshot.id !== id || snapshot.repoPath !== resolvedRepo)) return 'waiting';
  if (
    snapshot?.publicationState &&
    isTerminal(snapshot.status) &&
    !(snapshot.status === 'failed' && snapshot.error === 'Analysis runner is no longer active.')
  ) {
    await removePendingAnalysis(id).catch(() => {});
    return 'finished';
  }
  let safelyReplayPublishing = false;
  if (snapshot?.publicationState && snapshot.status !== 'cancelled') {
    if (
      snapshot.publicationRecoveryNextAt &&
      Date.parse(snapshot.publicationRecoveryNextAt) > Date.now()
    )
      return 'waiting';
    if (
      snapshot.runnerPid &&
      (await processOwnerState(snapshot.runnerPid, snapshot.runnerProcessStartIdentity)) !== 'stale'
    )
      return 'waiting';
    if (
      snapshot.analyzerPid &&
      (await processOwnerState(snapshot.analyzerPid, snapshot.analyzerProcessStartIdentity)) !==
        'stale'
    ) {
      const target = await verifiedCancellationTarget(
        snapshot.analyzerPid,
        snapshot.analyzerProcessStartIdentity,
      );
      if (target.verified) {
        try {
          process.kill(
            process.platform === 'win32' ? snapshot.analyzerPid : -snapshot.analyzerPid,
            'SIGTERM',
          );
        } catch {
          /* Recheck later. */
        }
      }
      return 'waiting';
    }
    try {
      const { verifyPublishedJob } = await import('../../mcp/super/analyze-job.js');
      let verified = await verifyPublishedJob(snapshot, resolvedRepo);
      if (
        verified.reasonCode === 'POSTCHECK_TARGET_MISMATCH' &&
        verified.receipt &&
        verified.postCheck?.warnings?.some((warning: string) =>
          warning.includes('repo not in registry'),
        )
      ) {
        const storage = getStoragePaths(resolvedRepo).storagePath;
        const meta = await loadMeta(storage);
        const { stdout } = await promisify(execFile)(
          'git',
          ['-C', resolvedRepo, 'rev-parse', 'HEAD'],
          { timeout: 10000 },
        );
        const manifest = sourceManifestDigest(await computeSourceManifest(resolvedRepo));
        if (
          meta &&
          meta.lastCommit === snapshot.targetHead &&
          meta.generationId === verified.receipt.generationId &&
          stdout.trim() === snapshot.targetHead &&
          manifest === snapshot.sourceManifestDigest &&
          (!snapshot.requestedCapabilities.embeddings ||
            (meta.model_hash === snapshot.requestedCapabilities.embeddingModelHash &&
              (meta.stats?.embeddings ?? 0) > 0))
        ) {
          await registerRepo(resolvedRepo, meta, { ifAbsent: true });
          verified = await verifyPublishedJob(snapshot, resolvedRepo);
        }
      }
      if (verified.disposition !== 'REFRESHED' || !verified.receipt) {
        if (await finishObsoletePublication(resolvedRepo, snapshot)) {
          await removePendingAnalysis(id).catch(() => {});
          return 'finished';
        }
        if (snapshot.publicationState !== 'publishing')
          return deferPublicationRecovery(resolvedRepo, snapshot);
        const storage = getStoragePaths(resolvedRepo).storagePath;
        const generation = await resolveActiveIndexGeneration(storage);
        if (generation) {
          const generations = await fs.realpath(path.join(storage, 'generations'));
          if (path.dirname(generation.generationPath) !== generations)
            return deferPublicationRecovery(resolvedRepo, snapshot);
        }
        const candidate = generation
          ? analysisPublicationReceiptPath(generation.generationPath, id)
          : path.join(storage, 'current');
        try {
          await fs.lstat(candidate);
          return deferPublicationRecovery(resolvedRepo, snapshot);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            return deferPublicationRecovery(resolvedRepo, snapshot);
          safelyReplayPublishing = true;
        }
      } else {
        const completed = await withActiveMutationLock(resolvedRepo, async () => {
          const current = await readJobFile(jobPath(resolvedRepo, id));
          const active = await readActiveSnapshotLocked(resolvedRepo);
          if (
            current.id !== snapshot.id ||
            current.generationId !== snapshot.generationId ||
            current.optionsDigest !== snapshot.optionsDigest ||
            current.status === 'cancelled' ||
            current.publicationState !== snapshot.publicationState ||
            current.runnerPid !== snapshot.runnerPid ||
            current.runnerProcessStartIdentity !== snapshot.runnerProcessStartIdentity ||
            current.analyzerPid !== snapshot.analyzerPid ||
            current.analyzerProcessStartIdentity !== snapshot.analyzerProcessStartIdentity ||
            (active && active.markerId !== id)
          )
            return false;
          const next = {
            ...current,
            status: 'complete' as const,
            publicationState: 'published' as const,
            generationId: verified.receipt!.generationId,
            exitCode: 0,
            signal: null,
            completedAt: new Date().toISOString(),
          };
          delete next.error;
          await writeJob(next);
          if (active) await clearActiveLocked(resolvedRepo, id);
          return true;
        });
        if (completed) {
          await removePendingAnalysis(id).catch(() => {});
          return 'finished';
        }
      }
    } catch {
      /* Publication remains unconfirmed and must not be replayed blindly. */
    }
    if (!safelyReplayPublishing) return deferPublicationRecovery(resolvedRepo, snapshot);
  }
  const outcome = await withActiveMutationLock(resolvedRepo, async () => {
    const file = jobPath(resolvedRepo, id);
    const job = await readJobFile(file).catch(() => null);
    if (!job || job.repoPath !== resolvedRepo || job.id !== id) return 'finished' as const;
    if (
      job.status === 'complete' ||
      job.status === 'cancelled' ||
      (job.status === 'failed' && job.error !== 'Analysis runner is no longer active.')
    )
      return 'finished' as const;
    if (job.publicationState && !(safelyReplayPublishing && job.publicationState === 'publishing'))
      return 'waiting' as const;
    const active = await readActiveSnapshotLocked(resolvedRepo);
    if (active && active.markerId !== id) return 'waiting' as const;
    if (job.status === 'queued' && !launchDeadlineExpired(job)) return 'waiting' as const;
    if (
      job.runnerPid &&
      (await processOwnerState(job.runnerPid, job.runnerProcessStartIdentity)) !== 'stale'
    )
      return 'waiting' as const;
    if (job.analyzerPid) {
      const state = await processOwnerState(job.analyzerPid, job.analyzerProcessStartIdentity);
      if (state !== 'stale') {
        const target = await verifiedCancellationTarget(
          job.analyzerPid,
          job.analyzerProcessStartIdentity,
        );
        if (target.verified) {
          try {
            process.kill(
              process.platform === 'win32' ? job.analyzerPid : -job.analyzerPid,
              'SIGTERM',
            );
          } catch {
            /* Recheck later. */
          }
        }
        return 'waiting' as const;
      }
    }
    const analyzeLock = await readAnalyzeLock(getStoragePaths(resolvedRepo).storagePath, []);
    if (analyzeLock.state === 'active' || analyzeLock.state === 'unknown')
      return 'waiting' as const;
    if (job.cancellationRequestedAt) {
      await writeJob({
        ...job,
        status: 'cancelled',
        completedAt: new Date().toISOString(),
        error: 'Analysis cancelled',
      });
      if (active) await clearActiveLocked(resolvedRepo, id);
      return 'finished' as const;
    }
    if ((job.recoveryCount ?? 0) >= 3) {
      await writeJob({
        ...job,
        status: 'failed',
        completedAt: new Date().toISOString(),
        error: 'Analysis recovery retry limit reached.',
      });
      if (active) await clearActiveLocked(resolvedRepo, id);
      return 'finished' as const;
    }
    let unchanged = false;
    try {
      const { stdout } = await promisify(execFile)(
        'git',
        ['-C', resolvedRepo, 'rev-parse', 'HEAD'],
        { timeout: 10000 },
      );
      const manifest = sourceManifestDigest(await computeSourceManifest(resolvedRepo));
      unchanged = stdout.trim() === job.targetHead && manifest === job.sourceManifestDigest;
    } catch {
      return 'waiting' as const;
    }
    if (!unchanged) {
      await writeJob({
        ...job,
        status: 'failed',
        completedAt: new Date().toISOString(),
        error: 'Source changed while analysis was interrupted.',
      });
      if (active) await clearActiveLocked(resolvedRepo, id);
      return 'finished' as const;
    }
    if (!active) await fs.writeFile(activePath(resolvedRepo), id, { flag: 'wx', mode: 0o600 });
    const next = {
      ...job,
      status: 'queued' as const,
      recoveryCount: (job.recoveryCount ?? 0) + 1,
      launchDeadlineAt: new Date(Date.now() + RUNNER_LAUNCH_TIMEOUT_MS).toISOString(),
    };
    delete next.runnerPid;
    delete next.runnerProcessStartIdentity;
    delete next.analyzerPid;
    delete next.analyzerProcessStartIdentity;
    delete next.startedAt;
    delete next.completedAt;
    delete next.exitCode;
    delete next.signal;
    delete next.error;
    if (safelyReplayPublishing) delete next.publicationState;
    await writeJob(next);
    return 'launch' as const;
  });
  if (outcome === 'finished') {
    await removePendingAnalysis(id).catch(() => {});
    return 'finished';
  }
  if (outcome !== 'launch') return 'waiting';
  const runnerPath =
    process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH ??
    fileURLToPath(new URL('./analysis-job-runner.js', import.meta.url));
  try {
    const child = spawn(process.execPath, [runnerPath, jobPath(resolvedRepo, id)], {
      cwd: resolvedRepo,
      detached: true,
      stdio: 'ignore',
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    return 'started';
  } catch (error) {
    await failAnalysisJobLaunch(
      resolvedRepo,
      id,
      error instanceof Error ? error.message : String(error),
    );
    return 'finished';
  }
}

/** Limit expensive uncertain checks across service restarts without claiming success or failure. */
async function deferPublicationRecovery(
  repoPath: string,
  snapshot: AnalysisJobRecord,
): Promise<'waiting'> {
  await withActiveMutationLock(repoPath, async () => {
    const current = await readJobFile(jobPath(repoPath, snapshot.id));
    if (stableJson(current) !== stableJson(snapshot)) return;
    const attempts = Math.min((current.publicationRecoveryAttempts ?? 0) + 1, 3);
    const delay = [5_000, 30_000, 300_000][attempts - 1];
    await writeJob({
      ...current,
      publicationRecoveryAttempts: attempts,
      publicationRecoveryNextAt: new Date(Date.now() + delay).toISOString(),
    });
  });
  return 'waiting';
}

/** Fail an obsolete result only when its receipt and current inputs prove it is no longer current. */
async function finishObsoletePublication(
  repoPath: string,
  snapshot: AnalysisJobRecord,
): Promise<boolean> {
  const current = snapshot;
  if (
    current.repoPath !== repoPath ||
    (isTerminal(current.status) &&
      !(current.status === 'failed' && current.error === 'Analysis runner is no longer active.'))
  )
    return false;
  const storage = getStoragePaths(repoPath).storagePath;
  const lock = await readAnalyzeLock(storage, []);
  if (lock.state === 'active' || lock.state === 'unknown') return false;
  const active = await resolveActiveIndexGeneration(storage);
  if (!active) return false;
  const generationId = current.generationId ?? active.generationId;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(generationId)) return false;
  const generationsPath = await fs.realpath(path.join(storage, 'generations'));
  const generationPath = await fs.realpath(path.join(generationsPath, generationId));
  if (path.dirname(generationPath) !== generationsPath) return false;
  const receipt = await readAnalysisPublicationReceipt(generationPath, current.id);
  if (
    !receipt ||
    receipt.repoPath !== repoPath ||
    receipt.generationId !== generationId ||
    receipt.targetHead !== current.targetHead ||
    receipt.optionsDigest !== current.optionsDigest ||
    receipt.sourceIdentity !== current.sourceIdentity ||
    receipt.sourceManifestDigest !== current.sourceManifestDigest ||
    !sameRequestedCapabilities(receipt.requestedCapabilities, current.requestedCapabilities)
  )
    return false;
  const { stdout } = await promisify(execFile)('git', ['-C', repoPath, 'rev-parse', 'HEAD'], {
    timeout: 10000,
  });
  const digest = sourceManifestDigest(await computeSourceManifest(repoPath));
  const changed = stdout.trim() !== current.targetHead || digest !== current.sourceManifestDigest;
  let superseded = false;
  if (!changed && active.generationId !== generationId) {
    const meta = await loadMeta(storage);
    if (
      meta?.generationId === active.generationId &&
      meta.lastCommit === stdout.trim() &&
      meta.sourceManifest &&
      sourceManifestDigest(meta.sourceManifest) === digest
    ) {
      const entries = await fs.readdir(path.join(active.generationPath, 'analysis-receipts'));
      for (const entry of entries) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/.test(entry)) continue;
        const other = await readAnalysisPublicationReceipt(
          active.generationPath,
          entry.slice(0, -5),
        );
        if (
          !other ||
          other.repoPath !== repoPath ||
          other.generationId !== active.generationId ||
          other.targetHead !== meta.lastCommit ||
          other.sourceManifestDigest !== digest ||
          Date.parse(other.publishedAt) <= Date.parse(receipt.publishedAt)
        )
          continue;
        const job = await readJobFile(jobPath(repoPath, other.jobId)).catch(() => null);
        if (
          job?.status === 'complete' &&
          job.exitCode === 0 &&
          job.publicationState === 'published' &&
          job.repoPath === repoPath &&
          job.generationId === other.generationId &&
          job.targetHead === other.targetHead &&
          job.sourceIdentity === other.sourceIdentity &&
          job.sourceManifestDigest === other.sourceManifestDigest &&
          job.optionsDigest === other.optionsDigest &&
          sameRequestedCapabilities(job.requestedCapabilities, other.requestedCapabilities)
        ) {
          superseded = true;
          break;
        }
      }
    }
  }
  if (!changed && !superseded) return false;
  return withActiveMutationLock(repoPath, async () => {
    const latest = await readJobFile(jobPath(repoPath, current.id));
    if (stableJson(latest) !== stableJson(current)) return false;
    if (
      latest.runnerPid &&
      (await processOwnerState(latest.runnerPid, latest.runnerProcessStartIdentity)) !== 'stale'
    )
      return false;
    if (
      latest.analyzerPid &&
      (await processOwnerState(latest.analyzerPid, latest.analyzerProcessStartIdentity)) !== 'stale'
    )
      return false;
    const latestLock = await readAnalyzeLock(storage, []);
    if (latestLock.state === 'active' || latestLock.state === 'unknown') return false;
    const finalActive = await resolveActiveIndexGeneration(storage);
    if (finalActive?.generationId !== active.generationId) return false;
    const marker = await readActiveSnapshotLocked(repoPath);
    await writeJob({
      ...latest,
      status: 'failed',
      completedAt: new Date().toISOString(),
      error: superseded
        ? 'Analysis publication was superseded.'
        : 'Source changed after analysis publication.',
    });
    if (marker?.markerId === latest.id) await clearActiveLocked(repoPath, latest.id);
    return true;
  });
}

export async function failAnalysisJobLaunch(
  repoPath: string,
  id: string,
  error: string,
): Promise<AnalysisJobRecord | null> {
  const resolvedRepoPath = path.resolve(repoPath);
  return withActiveMutationLock(resolvedRepoPath, async () => {
    const active = await readActiveSnapshotLocked(resolvedRepoPath);
    const job =
      active?.markerId === id
        ? active.job
        : await readJobFile(jobPath(resolvedRepoPath, id)).catch(() => null);
    if (!job || job.status !== 'queued' || hasRecordedOwner(job)) return job;
    const failed: AnalysisJobRecord = {
      ...job,
      status: 'failed',
      completedAt: new Date().toISOString(),
      error: `Analysis runner launch failed: ${error}`,
    };
    await writeJob(failed);
    await clearActiveLocked(resolvedRepoPath, id);
    await removePendingAnalysis(id).catch(() => {});
    return failed;
  });
}

export async function getAnalysisJob(
  repoPath: string,
  id: string,
): Promise<AnalysisJobRecord | null> {
  try {
    await resolveContainedMetadataPath(repoPath, jobsDir(repoPath));
    await readJobFile(jobPath(repoPath, id));
    await cleanupExpiredJobs(jobsDir(repoPath));
    const job = await readJobFile(jobPath(repoPath, id));
    if (!isTerminal(job.status) && !(await isActive(job))) {
      if (await hasPendingAnalysis(job.id, job.repoPath)) {
        await recoverPendingAnalysis(job.repoPath, job.id);
        return await readJobFile(jobPath(job.repoPath, job.id));
      }
      return completeAnalysisJob(jobPath(job.repoPath, job.id), {
        status: 'failed',
        completedAt: new Date().toISOString(),
        error: 'Analysis runner is no longer active.',
      });
    }
    return job;
  } catch {
    return null;
  }
}

export async function claimAnalysisJobRunner(jobFile: string): Promise<AnalysisJobRecord | null> {
  const supplied = await readJobFile(jobFile).catch(() => null);
  if (!supplied) return null;
  const repoPath = path.resolve(supplied.repoPath);
  if (path.resolve(jobFile) !== jobPath(repoPath, supplied.id)) return null;

  return withActiveMutationLock(repoPath, async () => {
    const active = await readActiveSnapshotLocked(repoPath);
    if (
      active?.markerId !== supplied.id ||
      !active.job ||
      active.job.id !== supplied.id ||
      active.job.repoPath !== repoPath ||
      active.job.status !== 'queued' ||
      hasRecordedOwner(active.job) ||
      active.job.startedAt !== undefined ||
      active.job.completedAt !== undefined ||
      active.job.exitCode !== undefined ||
      active.job.signal !== undefined
    ) {
      return null;
    }

    const processStartIdentity = await readProcessStartIdentity(process.pid);
    const claimed: AnalysisJobRecord = {
      ...active.job,
      status: 'running',
      runnerPid: process.pid,
      ...(processStartIdentity ? { runnerProcessStartIdentity: processStartIdentity } : {}),
      startedAt: new Date().toISOString(),
    };
    await writeJob(claimed);
    return claimed;
  });
}

export async function claimManagedAnalysisAnalyzer(
  repoPath: string,
  context: ManagedAnalysisContext,
): Promise<AnalysisJobRecord> {
  assertValidManagedAnalysisContext(context);
  const resolvedRepoPath = path.resolve(repoPath);
  return withActiveMutationLock(resolvedRepoPath, async () => {
    const job = await requireManagedAnalysisJobLocked(resolvedRepoPath, context);
    if (!job.runnerPid || !(await isVerifiedRunnerOwner(job))) {
      throw fencedAttempt('Managed analysis runner ownership is no longer compatible.');
    }

    const processStartIdentity = await readProcessStartIdentity(process.pid);
    if (job.analyzerPid !== undefined || job.analyzerProcessStartIdentity !== undefined) {
      if (
        job.analyzerPid !== process.pid ||
        job.analyzerProcessStartIdentity !== (processStartIdentity ?? undefined)
      ) {
        throw fencedAttempt('Managed analysis analyzer ownership is already claimed.');
      }
      return job;
    }

    const claimed: AnalysisJobRecord = {
      ...job,
      analyzerPid: process.pid,
      ...(processStartIdentity ? { analyzerProcessStartIdentity: processStartIdentity } : {}),
    };
    await writeJob(claimed);
    return claimed;
  });
}

/** Record the child before releasing its startup barrier. */
export async function recordManagedAnalyzerLaunch(
  jobFile: string,
  owner: AnalysisJobRunnerOwner,
  pid: number,
): Promise<void> {
  const supplied = await readJobFile(jobFile);
  const repoPath = path.resolve(supplied.repoPath);
  if (path.resolve(jobFile) !== jobPath(repoPath, supplied.id))
    throw fencedAttempt('Invalid job file.');
  const identity = await readProcessStartIdentity(pid);
  if (!identity) throw fencedAttempt('Cannot verify new analyzer identity.');
  await withActiveMutationLock(repoPath, async () => {
    const active = await readActiveSnapshotLocked(repoPath);
    const current = active?.job;
    if (
      !current ||
      active.markerId !== supplied.id ||
      current.status !== 'running' ||
      current.runnerPid !== owner.pid ||
      current.runnerProcessStartIdentity !== owner.processStartIdentity ||
      current.publicationState ||
      current.cancellationRequestedAt
    )
      throw fencedAttempt('Analyzer launch ownership is no longer valid.');
    if (
      current.analyzerPid !== undefined &&
      (current.analyzerPid !== pid || current.analyzerProcessStartIdentity !== identity)
    )
      throw fencedAttempt('Another analyzer is already claimed.');
    await writeJob({ ...current, analyzerPid: pid, analyzerProcessStartIdentity: identity });
  });
}

/** Release only the exited analyzer claim while retaining the same live runner. */
export async function resetManagedAnalyzerForRetry(
  jobFile: string,
  expectedRunner: AnalysisJobRunnerOwner,
  exitedAnalyzerPid: number | undefined,
): Promise<void> {
  const supplied = await readJobFile(jobFile);
  const repoPath = path.resolve(supplied.repoPath);
  if (path.resolve(jobFile) !== jobPath(repoPath, supplied.id))
    throw fencedAttempt('Invalid job file.');
  await withActiveMutationLock(repoPath, async () => {
    const active = await readActiveSnapshotLocked(repoPath);
    const current = active?.job;
    if (
      !current ||
      active.markerId !== supplied.id ||
      current.status !== 'running' ||
      current.runnerPid !== expectedRunner.pid ||
      current.runnerProcessStartIdentity !== expectedRunner.processStartIdentity ||
      current.publicationState ||
      (current.analyzerPid !== undefined && current.analyzerPid !== exitedAnalyzerPid)
    ) {
      throw fencedAttempt('Analysis retry ownership is no longer valid.');
    }
    if (exitedAnalyzerPid) {
      try {
        process.kill(exitedAnalyzerPid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          const next = { ...current };
          delete next.analyzerPid;
          delete next.analyzerProcessStartIdentity;
          await writeJob(next);
          return;
        }
        throw error;
      }
      throw fencedAttempt('Previous analysis process is still alive.');
    }
    throw fencedAttempt('Analysis retry requires a recorded exited process.');
  });
}

export async function beginManagedAnalysisPublication(
  repoPath: string,
  context: ManagedAnalysisContext,
): Promise<AnalysisJobRecord> {
  assertValidManagedAnalysisContext(context);
  const resolvedRepoPath = path.resolve(repoPath);
  return withActiveMutationLock(resolvedRepoPath, async () => {
    const job = await requireManagedAnalysisJobLocked(resolvedRepoPath, context);
    await requireCurrentAnalyzerOwner(job);
    if (job.publicationState === 'published') return job;
    const publishing: AnalysisJobRecord = { ...job, publicationState: 'publishing' };
    await writeJob(publishing);
    return publishing;
  });
}

export async function commitManagedAnalysisPublication(
  repoPath: string,
  context: ManagedAnalysisContext,
  generationId: string,
  sourceManifestDigest: string,
): Promise<AnalysisJobRecord> {
  assertValidManagedAnalysisContext(context);
  validateSafeIdentifier(generationId, 'Analysis generation id');
  validateSha256(sourceManifestDigest, 'Analysis publication source manifest digest');
  if (sourceManifestDigest.toLowerCase() !== context.sourceManifestDigest.toLowerCase()) {
    throw fencedAttempt(
      'Managed analysis publication source manifest does not match the submitted manifest.',
    );
  }
  const resolvedRepoPath = path.resolve(repoPath);
  return withActiveMutationLock(resolvedRepoPath, async () => {
    const job = await requireManagedAnalysisJobLocked(resolvedRepoPath, context);
    await requireCurrentAnalyzerOwner(job);
    if (job.publicationState !== 'publishing') {
      throw fencedAttempt('Managed analysis publication was not begun by the canonical analyzer.');
    }
    const published: AnalysisJobRecord = {
      ...job,
      publicationState: 'published',
      generationId,
      sourceManifestDigest,
    };
    await writeJob(published);
    return published;
  });
}

export async function cancelAnalysisJob(
  repoPath: string,
  id: string,
): Promise<AnalysisJobCancellationResult> {
  const resolvedRepoPath = path.resolve(repoPath);
  return withActiveMutationLock(resolvedRepoPath, async () => {
    const job = await readJobFile(jobPath(resolvedRepoPath, id)).catch(() => null);
    if (!job) {
      return cancellationRefusal(
        null,
        'JOB_NOT_FOUND',
        'The analysis job does not exist or is no longer available.',
      );
    }
    if (isTerminal(job.status) || job.publicationState) {
      return cancellationRefusal(
        job,
        'JOB_NOT_CANCELLABLE',
        job.publicationState
          ? 'The analysis job has begun generation publication and can no longer be cancelled.'
          : 'The analysis job is already terminal.',
      );
    }
    if (!job.runnerPid && !job.analyzerPid) {
      const cancelled: AnalysisJobRecord = {
        ...job,
        status: 'cancelled',
        completedAt: new Date().toISOString(),
        error: 'Analysis cancelled before the runner claimed the job.',
      };
      await writeJob(cancelled);
      await clearActiveLocked(resolvedRepoPath, id);
      await removePendingAnalysis(id).catch(() => {});
      return { job: cancelled, cancelled: true };
    }

    const runnerTarget = await verifiedCancellationTarget(
      job.runnerPid,
      job.runnerProcessStartIdentity,
    );
    if (runnerTarget.verified && job.runnerPid) {
      const requested = { ...job, cancellationRequestedAt: new Date().toISOString() };
      await writeJob(requested);
      const result = await signalCancellationTarget(requested, job.runnerPid, false, 'runner');
      if (!result.cancelled) await writeJob(job);
      return result;
    }
    const analyzerTarget = await verifiedCancellationTarget(
      job.analyzerPid,
      job.analyzerProcessStartIdentity,
    );
    if (analyzerTarget.verified && job.analyzerPid) {
      const requested = { ...job, cancellationRequestedAt: new Date().toISOString() };
      await writeJob(requested);
      const result = await signalCancellationTarget(requested, job.analyzerPid, true, 'analyzer');
      if (!result.cancelled) await writeJob(job);
      return result;
    }
    const refusal = runnerTarget.reason ?? analyzerTarget.reason ?? 'PROCESS_IDENTITY_UNAVAILABLE';
    return cancellationRefusal(
      job,
      refusal,
      refusal === 'PROCESS_IDENTITY_MISMATCH'
        ? 'Cancellation was refused because an owned PID now belongs to a different process.'
        : 'Cancellation was refused because no active process start identity can be verified on this host.',
    );
  });
}

export async function completeAnalysisJob(
  jobFile: string,
  update: AnalysisJobLifecycleUpdate,
  expectedRunner?: AnalysisJobRunnerOwner,
): Promise<AnalysisJobRecord> {
  const supplied = await readJobFile(jobFile);
  const repoPath = path.resolve(supplied.repoPath);
  if (path.resolve(jobFile) !== jobPath(repoPath, supplied.id)) {
    throw fencedAttempt('Analysis completion did not target the canonical job file.');
  }

  return withActiveMutationLock(repoPath, async () => {
    const current = await readJobFile(jobFile);
    if (isTerminal(current.status)) return current;
    if (expectedRunner) {
      const active = await readActiveSnapshotLocked(repoPath);
      if (
        active?.markerId !== current.id ||
        current.runnerPid !== expectedRunner.pid ||
        current.runnerProcessStartIdentity !== expectedRunner.processStartIdentity
      ) {
        return current;
      }
    }

    const lifecycleUpdate = Object.fromEntries(
      ANALYSIS_JOB_LIFECYCLE_FIELDS.filter((field) => Object.hasOwn(update, field)).map((field) => [
        field,
        update[field],
      ]),
    ) as AnalysisJobLifecycleUpdate;
    if (lifecycleUpdate.status === 'complete' && current.publicationState !== 'published') {
      lifecycleUpdate.status = 'failed';
      lifecycleUpdate.error =
        lifecycleUpdate.error ??
        'Analysis exited successfully without committing generation publication.';
    }
    if (lifecycleUpdate.status === 'cancelled' && current.publicationState) {
      lifecycleUpdate.status = 'failed';
      lifecycleUpdate.error =
        lifecycleUpdate.error ??
        'Analysis termination occurred after generation publication began.';
    }
    const next = { ...current, ...lifecycleUpdate };
    await writeJob(next);
    if (isTerminal(next.status) || !(await isActive(next))) {
      await clearActiveLocked(repoPath, next.id);
      if (isTerminal(next.status) && next.error !== 'Analysis runner is no longer active.')
        await removePendingAnalysis(next.id).catch(() => {});
    }
    return next;
  });
}

async function isActive(job: AnalysisJobRecord): Promise<boolean> {
  if (job.status !== 'queued' && job.status !== 'running') return false;
  if (job.status === 'queued') return !launchDeadlineExpired(job);
  const owners = [
    ownerTuple(job.runnerPid, job.runnerProcessStartIdentity),
    ownerTuple(job.analyzerPid, job.analyzerProcessStartIdentity),
  ].filter((owner): owner is AnalysisJobRunnerOwner => owner !== null);
  if (owners.length === 0) return true;
  const states = await Promise.all(
    owners.map((owner) => processOwnerState(owner.pid, owner.processStartIdentity)),
  );
  return states.some((state) => state !== 'stale');
}

async function expireQueuedLaunchLocked(
  repoPath: string,
  job: AnalysisJobRecord,
): Promise<AnalysisJobRecord | null> {
  if (job.status !== 'queued' || hasRecordedOwner(job) || !launchDeadlineExpired(job)) return null;
  const failed: AnalysisJobRecord = {
    ...job,
    status: 'failed',
    completedAt: new Date().toISOString(),
    error: 'Analysis runner did not claim the job before the launch deadline.',
  };
  await writeJob(failed);
  await clearActiveLocked(repoPath, job.id);
  return failed;
}

function launchDeadlineExpired(job: AnalysisJobRecord): boolean {
  if (!job.launchDeadlineAt) return true;
  const deadline = Date.parse(job.launchDeadlineAt);
  return !Number.isFinite(deadline) || Date.now() >= deadline;
}

async function requireManagedAnalysisJobLocked(
  repoPath: string,
  context: ManagedAnalysisContext,
): Promise<AnalysisJobRecord> {
  const active = await readActiveSnapshotLocked(repoPath);
  const job = active?.job;
  if (
    active?.markerId !== context.jobId ||
    !job ||
    job.id !== context.jobId ||
    job.repoPath !== repoPath ||
    job.status !== 'running' ||
    job.targetHead !== context.targetHead ||
    job.optionsDigest !== context.optionsDigest ||
    job.sourceIdentity !== context.sourceIdentity ||
    job.sourceManifestDigest !== context.sourceManifestDigest ||
    !sameRequestedCapabilities(job.requestedCapabilities, context.requestedCapabilities)
  ) {
    throw fencedAttempt('Managed analysis context no longer matches the active running job.');
  }
  return job;
}

function sameRequestedCapabilities(
  left: AnalysisRequestedCapabilities | undefined,
  right: AnalysisRequestedCapabilities,
): boolean {
  return stableJson(left) === stableJson(right);
}

async function isVerifiedRunnerOwner(job: AnalysisJobRecord): Promise<boolean> {
  if (!job.runnerPid) return false;
  const state = await processOwnerState(job.runnerPid, job.runnerProcessStartIdentity);
  if (state === 'live') return true;
  return state === 'unknown' && job.runnerPid === process.ppid && isPidReachable(job.runnerPid);
}

async function requireCurrentAnalyzerOwner(job: AnalysisJobRecord): Promise<void> {
  if (!job.analyzerPid || job.analyzerPid !== process.pid) {
    throw fencedAttempt(
      'Managed analysis publication is not owned by the current analyzer process.',
    );
  }
  if (!job.analyzerProcessStartIdentity) return;
  const currentIdentity = await readProcessStartIdentity(process.pid);
  if (!currentIdentity || currentIdentity !== job.analyzerProcessStartIdentity) {
    throw fencedAttempt('Managed analysis analyzer process identity can no longer be verified.');
  }
}

function isPidReachable(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function hasRecordedOwner(job: AnalysisJobRecord): boolean {
  return (
    job.runnerPid !== undefined ||
    job.runnerProcessStartIdentity !== undefined ||
    job.analyzerPid !== undefined ||
    job.analyzerProcessStartIdentity !== undefined
  );
}

function ownerTuple(
  pid: number | undefined,
  processStartIdentity: string | undefined,
): AnalysisJobRunnerOwner | null {
  return pid === undefined ? null : { pid, processStartIdentity };
}

async function processOwnerState(
  pid: number,
  expectedIdentity: string | undefined,
): Promise<'live' | 'stale' | 'unknown'> {
  try {
    process.kill(pid, 0);
  } catch (error: unknown) {
    if (isNodeError(error) && error.code === 'EPERM') return 'unknown';
    return 'stale';
  }
  if (!expectedIdentity) return 'unknown';
  const currentIdentity = await readProcessStartIdentity(pid);
  if (!currentIdentity) return 'unknown';
  return currentIdentity === expectedIdentity ? 'live' : 'stale';
}

async function verifiedCancellationTarget(
  pid: number | undefined,
  expectedIdentity: string | undefined,
): Promise<{
  verified: boolean;
  reason?: Extract<
    AnalysisJobCancellationRefusalReason,
    'PROCESS_IDENTITY_UNAVAILABLE' | 'PROCESS_IDENTITY_MISMATCH'
  >;
}> {
  if (pid === undefined) return { verified: false };
  if (!expectedIdentity) {
    return { verified: false, reason: 'PROCESS_IDENTITY_UNAVAILABLE' };
  }
  try {
    process.kill(pid, 0);
  } catch {
    return { verified: false, reason: 'PROCESS_IDENTITY_UNAVAILABLE' };
  }
  const currentIdentity = await readProcessStartIdentity(pid);
  if (!currentIdentity) {
    return { verified: false, reason: 'PROCESS_IDENTITY_UNAVAILABLE' };
  }
  if (currentIdentity !== expectedIdentity) {
    return { verified: false, reason: 'PROCESS_IDENTITY_MISMATCH' };
  }
  return { verified: true };
}

async function signalCancellationTarget(
  job: AnalysisJobRecord,
  pid: number,
  signalProcessGroup: boolean,
  ownerLabel: 'runner' | 'analyzer',
): Promise<AnalysisJobCancellationResult> {
  try {
    process.kill(signalProcessGroup && process.platform !== 'win32' ? -pid : pid, 'SIGTERM');
    return { job, cancelled: true };
  } catch {
    return cancellationRefusal(
      job,
      'SIGNAL_FAILED',
      `The ${ownerLabel} identity was verified, but the cancellation signal could not be delivered.`,
    );
  }
}

function fencedAttempt(message: string): ManagedAnalysisFencedAttemptError {
  return new ManagedAnalysisFencedAttemptError(message);
}

async function readJobFile(file: string): Promise<AnalysisJobRecord> {
  const expectedRepo = path.resolve(file, '../../..');
  const safeFile = await resolveContainedMetadataPath(expectedRepo, file);
  const job = JSON.parse(await fs.readFile(safeFile, 'utf8')) as AnalysisJobRecord;
  if (
    typeof job?.id !== 'string' ||
    typeof job.repoPath !== 'string' ||
    path.basename(safeFile) !== `${job.id}.json` ||
    (await fs.realpath(job.repoPath)) !== (await fs.realpath(expectedRepo))
  ) {
    throw new Error('Analysis job identity does not match its repository and file.');
  }
  return job;
}

async function readActiveSnapshotLocked(repoPath: string): Promise<ActiveJobSnapshot | null> {
  const rawMarker = await fs.readFile(activePath(repoPath), 'utf8').catch((error: unknown) => {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  });
  if (rawMarker === null) return null;
  const markerId = rawMarker.trim();
  if (!/^[0-9a-f-]+$/i.test(markerId)) return { markerId, job: null };
  const job = await readJobFile(jobPath(repoPath, markerId)).catch(() => null);
  return { markerId, job };
}

async function clearActiveLocked(repoPath: string, expectedId: string): Promise<void> {
  const current = await fs.readFile(activePath(repoPath), 'utf8').catch((error: unknown) => {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  });
  if (current === null || current.trim() !== expectedId) return;
  await fs.rm(activePath(repoPath), { force: true });
}

async function withActiveMutationLock<T>(repoPath: string, callback: () => Promise<T>): Promise<T> {
  await resolveContainedMetadataPath(repoPath, jobsDir(repoPath));
  await resolveContainedMetadataPath(repoPath, activePath(repoPath));
  const lockPath = activeMutationLockPath(repoPath);
  await resolveContainedMetadataPath(repoPath, lockPath);
  await resolveContainedMetadataPath(repoPath, `${lockPath}.kernel`);
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const kernelLock = await acquireNativeFileLock(`${lockPath}.kernel`, {
    attempts: ACTIVE_MUTATION_LOCK_MAX_ATTEMPTS,
    retryDelayMs: ACTIVE_MUTATION_LOCK_RETRY_DELAY_MS,
  });
  try {
    const token = randomUUID();
    const processStartIdentity = await readProcessStartIdentity(process.pid);
    await reconcileLegacyActiveMutationLock(lockPath);
    await createActiveMutationLock(lockPath, repoPath, token, processStartIdentity);
    try {
      return await callback();
    } finally {
      await releaseActiveMutationLock(lockPath, token, processStartIdentity);
    }
  } finally {
    kernelLock.release();
  }
}

async function reconcileLegacyActiveMutationLock(lockPath: string): Promise<void> {
  const recoveryPath = `${lockPath}.recovery`;
  const stalePaths: string[] = [];
  const entries = await fs.readdir(path.dirname(lockPath));
  for (const entry of entries) {
    if (!entry.startsWith(`${path.basename(recoveryPath)}.claim.`)) continue;
    const claimPath = path.join(path.dirname(lockPath), entry);
    const claim = await readActiveMutationLock(claimPath);
    const owner = parseRecoveryClaimOwner(entry, `${path.basename(recoveryPath)}.claim.`);
    if (!claim || !owner)
      throw new Error(`Cannot safely validate analysis lock recovery claim: ${claimPath}`);
    const active = await isActiveMutationLockOwnerActive(owner);
    if (active === null)
      throw new Error(`Cannot safely validate analysis lock recovery claim: ${claimPath}`);
    if (active)
      throw new Error(`Analysis lock recovery claim is owned by a live process: ${claimPath}`);
    stalePaths.push(claimPath);
  }
  if (await pathExists(recoveryPath)) {
    const recovery = await readActiveMutationLock(recoveryPath);
    if (!recovery)
      throw new Error(
        `Cannot safely recover malformed analysis lock recovery owner: ${recoveryPath}`,
      );
    const active = await isActiveMutationLockOwnerActive(recovery);
    if (active === null)
      throw new Error(`Cannot safely validate analysis lock recovery owner: ${recoveryPath}`);
    if (active)
      throw new Error(`Analysis lock recovery owner is owned by a live process: ${recoveryPath}`);
    stalePaths.push(recoveryPath);
  }
  if (await pathExists(lockPath)) {
    const legacy = await readActiveMutationLock(lockPath);
    if (!legacy)
      throw new Error(`Cannot safely recover malformed analysis active mutation lock: ${lockPath}`);
    const active = await isActiveMutationLockOwnerActive(legacy);
    if (active === null)
      throw new Error(`Cannot safely validate analysis active mutation lock: ${lockPath}`);
    if (active)
      throw new Error(`Analysis active mutation lock is owned by a live process: ${lockPath}`);
    stalePaths.push(lockPath);
  }
  // The lifetime kernel lock excludes every compliant publisher of this namespace.
  for (const entry of entries) {
    if (
      !/^active\.mutation\.lock\.[1-9][0-9]*\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/i.test(
        entry,
      )
    )
      continue;
    const stagingPath = path.join(path.dirname(lockPath), entry);
    try {
      if ((await fs.lstat(stagingPath)).isFile()) await fs.unlink(stagingPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  for (const stalePath of stalePaths) await fs.rm(stalePath);
}

async function createActiveMutationLock(
  lockPath: string,
  repoPath: string,
  token: string,
  processStartIdentity: string | null,
): Promise<void> {
  const record: ActiveMutationLockRecord = {
    version: 1,
    token,
    pid: process.pid,
    processStartIdentity: processStartIdentity ?? '',
    acquiredAt: new Date().toISOString(),
    repoPath,
  };
  const tempPath = `${lockPath}.${process.pid}.${token}.tmp`;
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(tempPath, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.link(tempPath, lockPath);
  } finally {
    await handle?.close().catch(() => {});
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

async function releaseActiveMutationLock(
  lockPath: string,
  token: string,
  processStartIdentity: string | null,
): Promise<void> {
  const current = await readActiveMutationLock(lockPath);
  if (
    !current ||
    current.token !== token ||
    current.pid !== process.pid ||
    current.processStartIdentity !== (processStartIdentity ?? '')
  ) {
    return;
  }
  await removeActiveMutationLockIfOwner(lockPath, current);
}

async function removeActiveMutationLockIfOwner(
  lockPath: string,
  expected: ActiveMutationLockRecord,
): Promise<boolean> {
  const current = await readActiveMutationLock(lockPath);
  if (
    !current ||
    current.token !== expected.token ||
    current.pid !== expected.pid ||
    current.processStartIdentity !== expected.processStartIdentity
  ) {
    return false;
  }
  await fs.rm(lockPath, { force: true });
  return true;
}

function parseRecoveryClaimOwner(entry: string, prefix: string): ActiveMutationLockRecord | null {
  const [pidRaw, identityRaw, token] = entry.slice(prefix.length).split('.', 3);
  const pid = Number(pidRaw);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !identityRaw || !token) return null;
  let processStartIdentity = '';
  if (identityRaw !== 'unavailable') {
    if (!/^(?:[0-9a-f]{2})+$/i.test(identityRaw)) return null;
    processStartIdentity = Buffer.from(identityRaw, 'hex').toString('utf8');
    if (!processStartIdentity) return null;
  }
  return {
    version: 1,
    token,
    pid,
    processStartIdentity,
    acquiredAt: '',
    repoPath: '',
  };
}

async function readActiveMutationLock(lockPath: string): Promise<ActiveMutationLockRecord | null> {
  await resolveContainedMetadataPath(path.resolve(lockPath, '../../..'), lockPath);
  const raw = await fs.readFile(lockPath, 'utf8').catch((error: unknown) => {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  });
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<ActiveMutationLockRecord>;
    if (
      value.version !== 1 ||
      typeof value.token !== 'string' ||
      typeof value.pid !== 'number' ||
      !Number.isSafeInteger(value.pid) ||
      value.pid <= 0 ||
      typeof value.processStartIdentity !== 'string' ||
      typeof value.acquiredAt !== 'string' ||
      typeof value.repoPath !== 'string'
    ) {
      return null;
    }
    return value as ActiveMutationLockRecord;
  } catch {
    return null;
  }
}

async function isActiveMutationLockOwnerActive(
  record: ActiveMutationLockRecord,
): Promise<boolean | null> {
  try {
    process.kill(record.pid, 0);
  } catch (error: unknown) {
    if (isNodeError(error) && error.code === 'EPERM') return null;
    if (isNodeError(error) && error.code === 'ESRCH') return false;
    return null;
  }
  if (!record.processStartIdentity) return true;
  const currentIdentity = await readProcessStartIdentity(record.pid);
  if (!currentIdentity) return null;
  return currentIdentity === record.processStartIdentity;
}

async function readProcessStartIdentity(pid: number): Promise<string | null> {
  if (process.platform === 'darwin') {
    try {
      const native = await loadOntoIndexNativeModule();
      return native.processStartIdentity?.(pid) ?? null;
    } catch {
      return null;
    }
  }
  if (process.platform !== 'linux') return null;
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    return (
      stat
        .slice(stat.lastIndexOf(')') + 2)
        .trim()
        .split(/\s+/)[19] ?? null
    );
  } catch {
    return null;
  }
}

function isTerminal(status: AnalysisJobStatus): boolean {
  return status === 'complete' || status === 'failed' || status === 'cancelled';
}

function jobsDir(repoPath: string): string {
  return path.join(path.resolve(repoPath), '.ontoindex', 'analysis-jobs');
}

function jobPath(repoPath: string, id: string): string {
  if (!/^[0-9a-f-]+$/i.test(id)) throw new Error('Invalid analysis job id.');
  return path.join(jobsDir(repoPath), `${id}.json`);
}

function activePath(repoPath: string): string {
  return path.join(jobsDir(repoPath), 'active');
}

function activeMutationLockPath(repoPath: string): string {
  return path.join(jobsDir(repoPath), 'active.mutation.lock');
}

async function writeJob(job: AnalysisJobRecord): Promise<void> {
  const file = await resolveContainedMetadataPath(job.repoPath, jobPath(job.repoPath, job.id));
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await resolveContainedMetadataPath(job.repoPath, temp);
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(job, null, 2), 'utf8');
    if (process.platform === 'darwin') await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temp, file);
    if (process.platform === 'darwin') {
      const directory = await fs.open(path.dirname(file), 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function cleanupExpiredJobs(dir: string): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const now = Date.now();
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map(async (entry) => {
        const file = path.join(dir, entry.name);
        const job = await readJobFile(file).catch(() => null);
        if (!job || !isTerminal(job.status) || !job.completedAt) return;
        if (await hasPendingAnalysis(job.id, job.repoPath)) return;
        if (now - Date.parse(job.completedAt) <= JOB_TTL_MS) return;
        const log = path.join(dir, `${path.basename(entry.name, '.json')}.log`);
        await resolveContainedMetadataPath(job.repoPath, log);
        await Promise.all([fs.rm(file, { force: true }), fs.rm(log, { force: true })]);
      }),
  );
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

function validateRequestedCapabilities(requestedCapabilities: AnalysisRequestedCapabilities): void {
  const graphCapabilities = requestedCapabilities.graphCapabilities;
  if (
    requestedCapabilities.version !== ANALYSIS_REQUESTED_CAPABILITIES_VERSION ||
    requestedCapabilities.graph !== true ||
    !Array.isArray(graphCapabilities) ||
    graphCapabilities.length === 0 ||
    graphCapabilities.some(
      (capability) =>
        capability !== 'symbols' && capability !== 'impact' && capability !== 'processes',
    ) ||
    graphCapabilities.some((capability, index) =>
      index > 0 ? graphCapabilities[index - 1].localeCompare(capability) >= 0 : false,
    ) ||
    typeof requestedCapabilities.embeddings !== 'boolean' ||
    (requestedCapabilities.embeddings
      ? typeof requestedCapabilities.embeddingModelHash !== 'string' ||
        requestedCapabilities.embeddingModelHash.trim().length === 0
      : requestedCapabilities.embeddingModelHash !== null)
  ) {
    throw new Error('Invalid requested analysis capabilities.');
  }
}

function validateSha256(value: unknown, fieldName: string): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${fieldName} must be a SHA-256 digest.`);
  }
}

function validateSafeIdentifier(value: unknown, fieldName: string): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new Error(`${fieldName} is malformed.`);
  }
}

function validateTargetHead(targetHead: unknown): asserts targetHead is string {
  if (typeof targetHead !== 'string' || !/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(targetHead)) {
    throw new Error('Analysis target HEAD must be a 40- or 64-character git object identity.');
  }
}

function validateSourceIdentity(
  sourceIdentity: unknown,
  targetHead: string,
  sourceManifestDigest: string,
): asserts sourceIdentity is string {
  if (!isValidSourceIdentity(sourceIdentity, targetHead, sourceManifestDigest)) {
    throw new Error(
      'Analysis source identity must match the requested target HEAD or the analyzed source manifest.',
    );
  }
}

function isCompatibleActiveRequest(
  active: AnalysisJobRecord,
  targetHead: string,
  optionsDigest: string,
  requestedCapabilities: AnalysisRequestedCapabilities,
  sourceIdentity: string,
  sourceManifestDigest: string,
): boolean {
  return (
    active.sourceIdentity === sourceIdentity &&
    active.sourceManifestDigest === sourceManifestDigest &&
    active.targetHead === targetHead &&
    active.optionsDigest === optionsDigest &&
    sameRequestedCapabilities(active.requestedCapabilities, requestedCapabilities)
  );
}

function cancellationRefusal(
  job: AnalysisJobRecord | null,
  reasonCode: AnalysisJobCancellationRefusalReason,
  message: string,
): AnalysisJobCancellationResult {
  return { job, cancelled: false, refusal: { reasonCode, message } };
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

async function pathExists(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then(
    () => true,
    () => false,
  );
}
