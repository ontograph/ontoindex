import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { totalmem, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { analysisTimeoutMs } from './analysis-timeout.js';
import { waitForAnalysisSlot } from './analysis-capacity.js';
import { analysisMemoryLimit, macProcessTreeFootprint } from './analysis-memory.js';
import { analysisServiceBudgets } from './analysis-services.js';
import { getGlobalDir } from '../../storage/repo-manager.js';

import {
  claimAnalysisJobRunner,
  completeAnalysisJob,
  resetManagedAnalyzerForRetry,
  recordManagedAnalyzerLaunch,
  type AnalysisJobRecord,
  type AnalysisJobRunnerOwner,
} from './analysis-coordinator.js';
import {
  assertValidManagedAnalysisContext,
  isValidSourceIdentity,
  MANAGED_ANALYSIS_ENV,
  type ManagedAnalysisContext,
} from './analysis-publication-receipt.js';

const MAX_LOG_BYTES = 1024 * 1024;
const JOB_TIMEOUT_MS = analysisTimeoutMs(process.env.ONTOINDEX_ANALYSIS_TIMEOUT_MS);
const KILL_GRACE_MS = 5_000;
const PROCESS_GROUP_EXIT_TIMEOUT_MS = KILL_GRACE_MS + 5_000;
const PROCESS_GROUP_POLL_INTERVAL_MS = 25;
let runnerClaim: AnalysisJobRecord | null = null;

async function main(): Promise<void> {
  const jobFile = process.argv[2];
  if (!jobFile) throw new Error('analysis job file is required');
  const job = await claimAnalysisJobRunner(jobFile);
  if (!job) return;
  runnerClaim = job;
  const expectedRunner = runnerOwner(job);

  // Assigned after cancellation handlers are defined so early signals remain safe.

  let child: ReturnType<typeof spawn> | undefined;
  let terminal = false;
  let cancelling = false;
  let killTimer: NodeJS.Timeout | undefined;
  let written = 0;
  let appendQueue = Promise.resolve();
  const append = async (chunk: Buffer): Promise<void> => {
    if (written >= MAX_LOG_BYTES) return;
    const bounded = chunk.subarray(0, MAX_LOG_BYTES - written);
    written += bounded.length;
    appendQueue = appendQueue.then(() => fs.appendFile(job.logPath, bounded, { mode: 0o600 }));
    await appendQueue;
  };

  const stopChild = (): void => {
    if (!child) return;
    killAnalyzer(child, 'SIGTERM');
    killTimer = setTimeout(() => child && killAnalyzer(child, 'SIGKILL'), KILL_GRACE_MS);
    killTimer.unref?.();
  };
  const cancel = (reason = 'Analysis cancelled'): void => {
    if (terminal || cancelling) return;
    cancelling = true;
    job.error = reason;
    stopChild();
  };
  process.once('SIGTERM', () => cancel());
  process.once('SIGINT', () => cancel());

  // Claim the runner first so polls, cancellation and per-repository deduplication
  // continue to work while the analyzer is waiting for memory.
  const slot = await waitForAnalysisSlot(getGlobalDir(), JOB_TIMEOUT_MS, () => cancelling);
  if (!slot || cancelling) {
    slot?.release();
    await completeAnalysisJob(
      jobFile,
      { status: 'cancelled', completedAt: new Date().toISOString(), error: job.error },
      expectedRunner,
    );
    process.exitCode = 143;
    return;
  }
  // Also released by the OS on abnormal exit. Keep the handle alive until
  // analyzer shutdown, including process-group cleanup after cancellation.
  process.once('exit', () => slot.release());
  if (
    process.platform === 'darwin' &&
    process.env.ONTOINDEX_MEMORY_SERVICE_REGISTRATION_FAILED === '1'
  ) {
    throw new Error('Cannot start analysis without shared memory service registration.');
  }
  const memoryLimit =
    process.platform === 'darwin'
      ? analysisMemoryLimit(process.env.ONTOINDEX_ANALYSIS_MEMORY_MB, totalmem())
      : undefined;
  const timeout = setTimeout(
    () => cancel(`Analysis timed out (${JOB_TIMEOUT_MS} ms limit)`),
    JOB_TIMEOUT_MS,
  );
  timeout.unref?.();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (cancelling) break;
      const env = managedAnalysisEnvironment(job);
      if (memoryLimit !== undefined && !(env.NODE_OPTIONS ?? '').includes('--max-old-space-size')) {
        const heapMb = Math.max(
          256,
          Math.min(1536, Math.floor((memoryLimit / (1024 * 1024)) * 0.4)),
        );
        env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --max-old-space-size=${heapMb}`.trim();
      }
      if (attempt > 0) {
        env.ONTOINDEX_EMBEDDING_DEVICE = 'cpu';
        env.ONTOINDEX_EMBED_SUB_BATCH = '1';
        env.ONTOINDEX_LBUG_BUFFER_MB = '512';
      }
      const needsBarrier = process.platform === 'darwin' && job.command === process.execPath;
      const barrierDirectory = needsBarrier
        ? await fs.mkdtemp(path.join(tmpdir(), 'ontoindex-launch-'))
        : undefined;
      const barrierToken = barrierDirectory ? randomUUID() : undefined;
      if (barrierDirectory && barrierToken) {
        env.ONTOINDEX_ANALYSIS_BARRIER_DIR = barrierDirectory;
        env.ONTOINDEX_ANALYSIS_BARRIER_TOKEN = barrierToken;
        env.ONTOINDEX_ANALYSIS_BARRIER_PARENT = String(process.pid);
      }
      const args = barrierDirectory
        ? [
            '--import',
            pathToFileURL(fileURLToPath(new URL('./analysis-launch-barrier.js', import.meta.url)))
              .href,
            ...job.args,
          ]
        : job.args;
      child = spawn(job.command, args, {
        cwd: job.repoPath,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      const activeChild = child;
      const outcomePromise = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        error?: string;
      }>((resolve) => {
        activeChild.once('error', (error) =>
          resolve({ code: null, signal: null, error: error.message }),
        );
        activeChild.once('exit', (code, signal) => resolve({ code, signal }));
      });
      child.stdout?.on('data', (chunk: Buffer) => void append(chunk));
      child.stderr?.on('data', (chunk: Buffer) => void append(chunk));
      let exceeded = false;
      let attemptDone = false;
      let monitorError: string | undefined;
      let sampling = false;
      const monitor =
        memoryLimit === undefined
          ? undefined
          : setInterval(() => {
              if (sampling || exceeded || cancelling) return;
              sampling = true;
              void analysisServiceBudgets()
                .then(async (services) => ({
                  bytes: await macProcessTreeFootprint([process.pid, ...services.pids]),
                  limit: Math.min(memoryLimit, services.budget),
                }))
                .then(({ bytes, limit }) => {
                  if (!attemptDone && bytes > limit && !exceeded && !cancelling) {
                    exceeded = true;
                    void append(
                      Buffer.from(`Analysis memory budget exceeded: ${bytes} > ${limit} bytes.\n`),
                    );
                    stopChild();
                  }
                })
                .catch((error: unknown) => {
                  if (attemptDone) return;
                  monitorError = error instanceof Error ? error.message : String(error);
                  cancel(`Cannot monitor analysis memory: ${monitorError}`);
                })
                .finally(() => {
                  sampling = false;
                });
            }, 500);
      monitor?.unref();
      if (barrierDirectory && barrierToken) {
        try {
          if (!activeChild.pid) throw new Error('Analysis child did not start');
          await recordManagedAnalyzerLaunch(jobFile, expectedRunner, activeChild.pid);
          await fs.writeFile(path.join(barrierDirectory, 'release'), barrierToken, {
            flag: 'wx',
            mode: 0o600,
          });
        } catch (error) {
          stopChild();
          await outcomePromise;
          await fs.rm(barrierDirectory, { recursive: true, force: true }).catch(() => {});
          if (!exceeded && !cancelling) throw error;
        }
      }
      if (cancelling) stopChild();
      const outcome = await outcomePromise;
      attemptDone = true;
      if (monitor) clearInterval(monitor);
      if (barrierDirectory)
        await fs.rm(barrierDirectory, { recursive: true, force: true }).catch(() => {});
      await appendQueue.catch(() => {});
      const interrupted =
        process.platform === 'darwin' && outcome.signal !== null && !cancelling && !exceeded;
      if (cancelling || exceeded || interrupted) {
        if (interrupted) stopChild();
        const stopped = await waitForAnalyzerGroupExit(activeChild.pid);
        if (killTimer) clearTimeout(killTimer);
        if ((exceeded || interrupted) && !cancelling && stopped && attempt === 0) {
          await resetManagedAnalyzerForRetry(jobFile, expectedRunner, activeChild.pid);
          await append(
            Buffer.from(
              'Retrying interrupted analysis from durable cache with reduced memory settings.\n',
            ),
          );
          continue;
        }
        terminal = true;
        const status = cancelling && stopped && !monitorError ? 'cancelled' : 'failed';
        await completeAnalysisJob(
          jobFile,
          {
            status,
            completedAt: new Date().toISOString(),
            exitCode: outcome.code,
            signal: outcome.signal,
            error: !stopped
              ? 'Analysis process group remained active after shutdown.'
              : exceeded
                ? 'Analysis exceeded its memory budget.'
                : interrupted
                  ? 'Analysis stopped unexpectedly after retry.'
                  : (job.error ?? 'Analysis cancelled'),
          },
          expectedRunner,
        );
        process.exitCode = status === 'cancelled' ? 143 : 1;
        return;
      }
      terminal = true;
      await completeAnalysisJob(
        jobFile,
        {
          status: outcome.code === 0 ? 'complete' : 'failed',
          completedAt: new Date().toISOString(),
          exitCode: outcome.code,
          signal: outcome.signal,
          ...(outcome.code === 0
            ? {}
            : { error: outcome.error ?? `analyze exited with code ${outcome.code ?? 'null'}` }),
        },
        expectedRunner,
      );
      return;
    }
    if (cancelling && !terminal) {
      terminal = true;
      await completeAnalysisJob(
        jobFile,
        {
          status: 'cancelled',
          completedAt: new Date().toISOString(),
          error: job.error ?? 'Analysis cancelled',
        },
        expectedRunner,
      );
      process.exitCode = 143;
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function waitForAnalyzerGroupExit(pid: number | undefined): Promise<boolean> {
  if (process.platform === 'win32' || !pid) return true;
  const deadline = Date.now() + PROCESS_GROUP_EXIT_TIMEOUT_MS;
  while (isProcessGroupAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, PROCESS_GROUP_POLL_INTERVAL_MS));
  }
  return !isProcessGroupAlive(pid);
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killAnalyzer(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // The process may have exited between the status check and the signal.
  }
}

async function readProcessStartIdentity(pid: number): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    return stat
      .slice(stat.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/)[19];
  } catch {
    return undefined;
  }
}

function runnerOwner(job: AnalysisJobRecord): AnalysisJobRunnerOwner {
  if (job.runnerPid === undefined) throw new Error('Managed analysis runner claim is incomplete.');
  return {
    pid: job.runnerPid,
    processStartIdentity: job.runnerProcessStartIdentity,
  };
}

function managedAnalysisEnvironment(job: AnalysisJobRecord): NodeJS.ProcessEnv {
  const context: ManagedAnalysisContext = {
    jobId: job.id,
    targetHead: job.targetHead,
    optionsDigest: job.optionsDigest,
    sourceIdentity: requireJobSourceIdentity(job),
    sourceManifestDigest: job.sourceManifestDigest,
    requestedCapabilities: job.requestedCapabilities,
  };
  assertValidManagedAnalysisContext(context);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [MANAGED_ANALYSIS_ENV.jobId]: context.jobId,
    [MANAGED_ANALYSIS_ENV.targetHead]: context.targetHead,
    [MANAGED_ANALYSIS_ENV.optionsDigest]: context.optionsDigest,
    [MANAGED_ANALYSIS_ENV.sourceIdentity]: context.sourceIdentity,
    [MANAGED_ANALYSIS_ENV.sourceManifestDigest]: context.sourceManifestDigest,
    [MANAGED_ANALYSIS_ENV.requestedCapabilities]: JSON.stringify(context.requestedCapabilities),
  };
  if ((job.recoveryCount ?? 0) > 0) {
    env.ONTOINDEX_EMBEDDING_DEVICE = 'cpu';
    env.ONTOINDEX_EMBED_SUB_BATCH = '1';
    env.ONTOINDEX_LBUG_BUFFER_MB = '512';
  }
  if (context.requestedCapabilities.embeddings) {
    env.ONTOINDEX_EMBEDDING_MODEL_HASH = context.requestedCapabilities.embeddingModelHash as string;
  } else {
    delete env.ONTOINDEX_EMBEDDING_MODEL_HASH;
  }
  return env;
}

function requireJobSourceIdentity(job: AnalysisJobRecord): string {
  if (!isValidSourceIdentity(job.sourceIdentity, job.targetHead, job.sourceManifestDigest)) {
    throw new Error('Managed analysis job does not contain a valid source identity.');
  }
  return job.sourceIdentity;
}

void main().catch(async (error: unknown) => {
  const jobFile = process.argv[2];
  if (jobFile && runnerClaim) {
    await completeAnalysisJob(
      jobFile,
      {
        status: 'failed',
        completedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      },
      runnerOwner(runnerClaim),
    ).catch(() => {});
  }
  process.exitCode = 1;
});
