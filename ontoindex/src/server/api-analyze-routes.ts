import express from 'express';
import path from 'path';
import { fork } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { createRequire } from 'node:module';
import { JobManager, AnalyzeCapacityError } from './analyze-job.js';
import { getGlobalDir, getStoragePath } from '../storage/repo-manager.js';
import { waitForAnalysisSlot } from '../core/analysis/analysis-capacity.js';
import { analysisTimeoutMs } from '../core/analysis/analysis-timeout.js';
import { analysisMemoryLimit } from '../core/analysis/analysis-memory.js';
import { registerAnalysisService } from '../core/analysis/analysis-services.js';
import {
  monitorAnalysisMemory,
  waitForAnalysisGroupExit,
} from '../core/analysis/analysis-resource-monitor.js';
import { totalmem } from 'node:os';
import type { NativeFileLock } from '../native/module.js';
import {
  extractRepoName,
  getCloneDir,
  cloneOrPull,
  redactGitUrl,
  sweepStaleCloneStaging,
  MAX_GIT_URL_LENGTH,
} from './git-clone.js';

let cloneStagingSweepStarted = false;

const _require = createRequire(import.meta.url);
const BACKEND_RELOAD_TIMEOUT_MS = 30_000;

interface RepoWriteLock {
  repoPath: string;
  token: symbol;
}

interface WorkerProgressMessage {
  type: 'progress';
  phase: string;
  percent: number;
  message: string;
}

interface WorkerCompleteMessage {
  type: 'complete';
  result: {
    repoName: string;
  };
}

interface WorkerErrorMessage {
  type: 'error';
  message: string;
}

type AnalyzeWorkerMessage = WorkerProgressMessage | WorkerCompleteMessage | WorkerErrorMessage;

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isAnalyzeWorkerMessage(msg: unknown): msg is AnalyzeWorkerMessage {
  if (!isUnknownRecord(msg)) return false;
  switch (msg.type) {
    case 'progress':
      return (
        typeof msg.phase === 'string' &&
        typeof msg.percent === 'number' &&
        typeof msg.message === 'string'
      );
    case 'complete':
      return isUnknownRecord(msg.result) && typeof msg.result.repoName === 'string';
    case 'error':
      return typeof msg.message === 'string';
    default:
      return false;
  }
}

function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`${label} timed out after ${ms}ms`));
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([run(controller.signal), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

type ReloadableBackend = {
  init(options?: { signal?: AbortSignal }): Promise<boolean>;
};

function reloadBackendWithTimeout(backend: ReloadableBackend): Promise<boolean> {
  return withTimeout(
    (signal) => backend.init({ signal }),
    BACKEND_RELOAD_TIMEOUT_MS,
    'backend.init',
  );
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.includes('backend.init timed out'))
  );
}

function reloadErrorMessage(err: unknown): string {
  if (isAbortError(err)) {
    return 'Server reload timed out after analysis. Try again.';
  }
  return 'Server failed to reload after analysis. Try again.';
}

function thrownMessage(err: unknown): string | undefined {
  if (err instanceof Error) return err.message;
  if (typeof err !== 'object' || err === null || !('message' in err)) return undefined;
  const { message } = err as { message?: unknown };
  return message ? String(message) : undefined;
}

function thrownMessageOrFallback(err: unknown, fallback: string): string {
  return thrownMessage(err) || fallback;
}

export function mountAnalyzeRoutes(
  app: express.Application,
  jobManager: JobManager,
  backend: ReloadableBackend,
  acquireRepoLock: (repoPath: string) => RepoWriteLock | string,
  releaseRepoLock: (lock: RepoWriteLock) => void,
  registerShutdownCleanup?: (cleanup: () => void) => () => void,
): void {
  // POST /api/analyze — start a new analysis job
  app.post('/api/analyze', async (req, res) => {
    try {
      if (jobManager.shuttingDown) {
        res.status(503).json({ error: 'Server is shutting down' });
        return;
      }
      const { url: repoUrl, path: repoLocalPath, force, embeddings } = req.body;

      // Input type validation
      if (repoUrl !== undefined && typeof repoUrl !== 'string') {
        res.status(400).json({ error: '"url" must be a string' });
        return;
      }
      if (repoUrl !== undefined && repoUrl.length > MAX_GIT_URL_LENGTH) {
        res.status(400).json({ error: '"url" is too long' });
        return;
      }
      if (repoLocalPath !== undefined && typeof repoLocalPath !== 'string') {
        res.status(400).json({ error: '"path" must be a string' });
        return;
      }

      if (!repoUrl && !repoLocalPath) {
        res.status(400).json({ error: 'Provide "url" (git URL) or "path" (local path)' });
        return;
      }

      // Path validation: require absolute path, reject traversal (e.g. /tmp/../etc/passwd)
      if (repoLocalPath) {
        if (!path.isAbsolute(repoLocalPath)) {
          res.status(400).json({ error: '"path" must be an absolute path' });
          return;
        }
        if (path.normalize(repoLocalPath) !== path.resolve(repoLocalPath)) {
          res.status(400).json({ error: '"path" must not contain traversal sequences' });
          return;
        }
      }

      const job = jobManager.createJob({ repoUrl, repoPath: repoLocalPath });

      // If job was already running (dedup), just return its id
      if (job.status !== 'queued') {
        res.status(202).json({ jobId: job.id, status: job.status });
        return;
      }

      // Mark as active synchronously to prevent race with concurrent requests
      jobManager.updateJob(job.id, { status: 'cloning' });

      // Start async work — don't await
      const work = (async () => {
        let targetPath = repoLocalPath;
        let analyzeLock: RepoWriteLock | null = null;
        let unregisterCancelHandler: (() => void) | null = null;
        let resourceSlot: NativeFileLock | undefined;
        let retryTimer: ReturnType<typeof setTimeout> | null = null;
        const clearRetryTimer = () => {
          if (!retryTimer) return;
          clearTimeout(retryTimer);
          retryTimer = null;
        };
        try {
          if (jobManager.shuttingDown) throw new Error('Server is shutting down');
          // Clone if URL provided
          if (repoUrl && !repoLocalPath) {
            if (!cloneStagingSweepStarted) {
              cloneStagingSweepStarted = true;
              void sweepStaleCloneStaging(path.dirname(getCloneDir('x'))).catch((error) => {
                process.stderr.write(
                  `Clone staging cleanup failed: ${redactGitUrl(String(error))}\n`,
                );
              });
            }
            const repoName = extractRepoName(repoUrl);
            targetPath = getCloneDir(repoName, repoUrl);
            const cloneAbort = new AbortController();
            unregisterCancelHandler = jobManager.registerCancelHandler(job.id, () => {
              cloneAbort.abort(new Error('Cancelled by user'));
            });

            jobManager.updateJob(job.id, {
              status: 'cloning',
              repoName,
              progress: {
                phase: 'cloning',
                percent: 0,
                message: `Cloning ${redactGitUrl(repoUrl)}...`,
              },
            });

            try {
              await cloneOrPull(
                repoUrl,
                targetPath,
                (progress) => {
                  jobManager.updateJob(job.id, {
                    progress: { phase: progress.phase, percent: 5, message: progress.message },
                  });
                },
                { signal: cloneAbort.signal },
              );
            } finally {
              unregisterCancelHandler?.();
              unregisterCancelHandler = null;
            }
          }

          if (!targetPath) {
            throw new Error('No target path resolved');
          }

          if (jobManager.shuttingDown) throw new Error('Server is shutting down');

          // Acquire shared repo lock (keyed on storagePath to match embed handler)
          const analyzeLockKey = getStoragePath(targetPath);
          const lock = acquireRepoLock(analyzeLockKey);
          if (typeof lock === 'string') {
            jobManager.updateJob(job.id, { status: 'failed', error: lock });
            return;
          }
          analyzeLock = lock;

          if (process.platform === 'darwin') {
            await registerAnalysisService();
            delete process.env.ONTOINDEX_MEMORY_SERVICE_REGISTRATION_FAILED;
            resourceSlot = await waitForAnalysisSlot(
              getGlobalDir(),
              analysisTimeoutMs(process.env.ONTOINDEX_ANALYSIS_TIMEOUT_MS),
              () => {
                const current = jobManager.getJob(job.id);
                return (
                  jobManager.shuttingDown ||
                  !current ||
                  current.status === 'failed' ||
                  current.progress.phase === 'cancelling'
                );
              },
            );
            if (!resourceSlot) {
              releaseRepoLock(analyzeLock);
              analyzeLock = null;
              return;
            }
          }

          jobManager.updateJob(job.id, { repoPath: targetPath, status: 'analyzing' });

          // ── Worker fork with auto-retry ──────────────────────────────
          //
          // Forks a child process with 8GB heap. If the worker crashes
          // (OOM, native addon segfault, etc.), it retries up to
          // MAX_WORKER_RETRIES times with exponential backoff before
          // marking the job as permanently failed.
          //
          // In dev mode (tsx), registers the tsx ESM hook via a file://
          // URL so the child can compile TypeScript on-the-fly.

          const MAX_WORKER_RETRIES = 2;
          const callerPath = fileURLToPath(import.meta.url);
          const isDev = callerPath.endsWith('.ts');
          const workerFile = isDev ? 'analyze-worker.ts' : 'analyze-worker.js';
          const workerPath = path.join(path.dirname(callerPath), workerFile);
          const tsxHookArgs: string[] = isDev
            ? ['--import', pathToFileURL(_require.resolve('tsx/esm')).href]
            : [];

          let workerCompleted = false;
          let lockReleased = false;
          const releaseAnalyzeLock = () => {
            if (lockReleased) return;
            lockReleased = true;
            clearRetryTimer();
            unregisterCancelHandler?.();
            unregisterCancelHandler = null;
            if (analyzeLock) {
              releaseRepoLock(analyzeLock);
              analyzeLock = null;
            }
          };
          let workerProcessActive = false;
          const releaseResourceSlot = () => {
            resourceSlot?.release();
            resourceSlot = undefined;
          };
          unregisterCancelHandler = jobManager.registerCancelHandler(job.id, () => {
            clearRetryTimer();
            if (!workerProcessActive) {
              releaseAnalyzeLock();
              releaseResourceSlot();
            }
          });

          const forkWorker = () => {
            retryTimer = null;
            const currentJob = jobManager.getJob(job.id);
            if (
              jobManager.shuttingDown ||
              !currentJob ||
              currentJob.status === 'complete' ||
              currentJob.status === 'failed' ||
              currentJob.progress.phase === 'cancelling'
            ) {
              releaseAnalyzeLock();
              releaseResourceSlot();
              return;
            }

            const memoryMb =
              process.platform === 'darwin'
                ? Math.max(
                    256,
                    Math.min(
                      1536,
                      Math.floor(
                        (analysisMemoryLimit(process.env.ONTOINDEX_ANALYSIS_MEMORY_MB, totalmem()) /
                          1024 /
                          1024) *
                          0.4,
                      ),
                    ),
                  )
                : 8192;
            const workerEnv: NodeJS.ProcessEnv = { ...process.env };
            if (process.platform === 'darwin')
              workerEnv.ONTOINDEX_HTTP_ANALYSIS_PARENT = String(process.pid);
            if (currentJob.retryCount > 0) {
              workerEnv.ONTOINDEX_EMBEDDING_DEVICE = 'cpu';
              workerEnv.ONTOINDEX_EMBED_SUB_BATCH = '1';
              workerEnv.ONTOINDEX_LBUG_BUFFER_MB = '512';
            }
            const child = fork(workerPath, [], {
              detached: process.platform !== 'win32',
              execArgv: [...tsxHookArgs, `--max-old-space-size=${memoryMb}`],
              env: workerEnv,
              stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            });
            workerProcessActive = true;
            let memoryExceeded = false;
            let monitorFailure: unknown;
            let killTimer: NodeJS.Timeout | undefined;
            const stopForMemory = () => {
              if (!child.pid || killTimer) return;
              try {
                process.kill(-child.pid, 'SIGTERM');
              } catch {}
              const pid = child.pid;
              killTimer = setTimeout(() => {
                try {
                  process.kill(-pid, 'SIGKILL');
                } catch {}
              }, 5000);
              killTimer.unref();
            };
            const stopMonitor =
              process.platform === 'darwin'
                ? monitorAnalysisMemory(
                    process.pid,
                    (used, limit) => {
                      if (memoryExceeded) return;
                      memoryExceeded = true;
                      console.error(`Analysis memory budget exceeded: ${used} > ${limit} bytes.`);
                      stopForMemory();
                    },
                    (error) => {
                      monitorFailure = error;
                      stopForMemory();
                    },
                  )
                : () => {};

            // Capture stderr for crash diagnostics
            let stderrChunks = '';
            child.stderr?.on('data', (chunk: Buffer) => {
              stderrChunks += chunk.toString();
              if (stderrChunks.length > 4096) stderrChunks = stderrChunks.slice(-4096);
            });

            child.on('message', (msg: unknown) => {
              if (!isAnalyzeWorkerMessage(msg)) return;

              if (msg.type === 'progress') {
                if (jobManager.shuttingDown) return;
                jobManager.updateJob(job.id, {
                  status: 'analyzing',
                  progress: { phase: msg.phase, percent: msg.percent, message: msg.message },
                });
              } else if (msg.type === 'complete') {
                workerCompleted = true;
                releaseAnalyzeLock();
                if (jobManager.shuttingDown) return;
                // Reinitialize backend BEFORE marking complete — ensures the new
                // repo is queryable when the client receives the SSE complete event.
                const reloadWork = reloadBackendWithTimeout(backend)
                  .then(() => {
                    const currentJob = jobManager.getJob(job.id);
                    if (
                      jobManager.shuttingDown ||
                      !currentJob ||
                      currentJob.status === 'failed' ||
                      currentJob.progress.phase === 'cancelling'
                    )
                      return;
                    jobManager.updateJob(job.id, {
                      status: 'complete',
                      repoName: msg.result.repoName,
                    });
                  })
                  .catch((err) => {
                    console.error('backend.init() failed after analyze:', err);
                    if (jobManager.shuttingDown) return;
                    jobManager.updateJob(job.id, {
                      status: 'failed',
                      error: reloadErrorMessage(err),
                    });
                  });
                jobManager.trackWork(reloadWork);
              } else if (msg.type === 'error') {
                if (memoryExceeded || monitorFailure) return;
                if (jobManager.shuttingDown) return;
                if (!workerProcessActive) {
                  releaseAnalyzeLock();
                }
                jobManager.updateJob(job.id, {
                  status: 'failed',
                  error: msg.message,
                });
              }
            });

            child.on('error', (err) => {
              if (process.platform === 'darwin' && child.pid) {
                stopForMemory();
                jobManager.updateJob(job.id, {
                  status: 'failed',
                  error: `Worker process error: ${err.message}`,
                });
                return;
              }
              stopMonitor();
              if (killTimer) clearTimeout(killTimer);
              releaseResourceSlot();
              releaseAnalyzeLock();
              jobManager.updateJob(job.id, {
                status: 'failed',
                error: `Worker process error: ${err.message}`,
              });
            });

            child.on('exit', async (code) => {
              stopMonitor();
              if (
                process.platform === 'darwin' &&
                child.pid &&
                !(await waitForAnalysisGroupExit(child.pid))
              ) {
                if (killTimer) clearTimeout(killTimer);
                workerProcessActive = false;
                releaseAnalyzeLock();
                releaseResourceSlot();
                jobManager.updateJob(job.id, {
                  status: 'failed',
                  error: 'Analysis process group remained active after shutdown.',
                });
                return;
              }
              if (killTimer) clearTimeout(killTimer);
              workerProcessActive = false;
              const j = jobManager.getJob(job.id);
              if (workerCompleted) {
                releaseResourceSlot();
                return;
              }
              if (!j || j.status === 'complete' || j.status === 'failed') {
                releaseAnalyzeLock();
                releaseResourceSlot();
                return;
              }
              if (monitorFailure) {
                releaseAnalyzeLock();
                releaseResourceSlot();
                jobManager.updateJob(job.id, {
                  status: 'failed',
                  error: `Cannot monitor analysis memory: ${String(monitorFailure)}`,
                });
                return;
              }
              if (jobManager.shuttingDown || j.progress.phase === 'cancelling') {
                releaseAnalyzeLock();
                releaseResourceSlot();
                return;
              }

              // Worker crashed — attempt retry if under the limit
              if (j.retryCount < MAX_WORKER_RETRIES) {
                j.retryCount++;
                const delay = 1000 * Math.pow(2, j.retryCount - 1); // 1s, 2s
                const lastErr = stderrChunks.trim().split('\n').pop() || '';
                console.warn(
                  `Analyze worker crashed (code ${code}), retry ${j.retryCount}/${MAX_WORKER_RETRIES} in ${delay}ms` +
                    (lastErr ? `: ${lastErr}` : ''),
                );
                jobManager.updateJob(job.id, {
                  status: 'analyzing',
                  progress: {
                    phase: 'retrying',
                    percent: j.progress.percent,
                    message: `Worker crashed, retrying (${j.retryCount}/${MAX_WORKER_RETRIES})...`,
                  },
                });
                stderrChunks = '';
                clearRetryTimer();
                retryTimer = setTimeout(forkWorker, delay);
                retryTimer.unref?.();
              } else {
                // Exhausted retries — permanent failure
                releaseAnalyzeLock();
                releaseResourceSlot();
                jobManager.updateJob(job.id, {
                  status: 'failed',
                  error: memoryExceeded
                    ? 'Analysis exceeded the shared memory budget after retries.'
                    : `Worker crashed ${MAX_WORKER_RETRIES + 1} times (code ${code})${stderrChunks ? ': ' + stderrChunks.trim().split('\n').pop() : ''}`,
                });
              }
            });

            // Register child for cancellation + timeout tracking
            jobManager.registerChild(job.id, child, {
              onTerminalExit: releaseAnalyzeLock,
              processGroup: process.platform !== 'win32',
            });

            // Send start command to child
            child.send({
              type: 'start',
              repoPath: targetPath,
              options: { force: !!force, embeddings: !!embeddings },
            });
          };

          forkWorker();
        } catch (err: unknown) {
          resourceSlot?.release();
          clearRetryTimer();
          unregisterCancelHandler?.();
          if (analyzeLock) releaseRepoLock(analyzeLock);
          jobManager.updateJob(job.id, {
            status: 'failed',
            error: thrownMessageOrFallback(err, 'Analysis failed'),
          });
        }
      })();
      jobManager.trackWork(work);

      res.status(202).json({ jobId: job.id, status: job.status });
    } catch (err: unknown) {
      const message = thrownMessage(err);
      if (err instanceof AnalyzeCapacityError) {
        res.setHeader('Retry-After', '30');
        res.status(429).json({ error: message });
      } else if (message?.includes('already in progress')) {
        res.status(409).json({ error: message });
      } else {
        res.status(500).json({ error: message || 'Failed to start analysis' });
      }
    }
  });

  // GET /api/analyze/:jobId — poll job status
  app.get('/api/analyze/:jobId', (req, res) => {
    const job = jobManager.getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    res.json({
      id: job.id,
      status: job.status,
      repoUrl: job.repoUrl,
      repoPath: job.repoPath,
      repoName: job.repoName,
      progress: job.progress,
      error: job.error,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
    });
  });

  // GET /api/analyze/:jobId/progress — SSE stream (shared helper)
  app.get('/api/analyze/:jobId/progress', (req, res) => {
    const job = jobManager.getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    let eventId = 0;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // Send current state immediately
    eventId++;
    res.write(`id: ${eventId}\ndata: ${JSON.stringify(job.progress)}\n\n`);

    // If already terminal, send event and close
    if (job.status === 'complete' || job.status === 'failed') {
      eventId++;
      res.write(
        `id: ${eventId}\nevent: ${job.status}\ndata: ${JSON.stringify({
          repoName: job.repoName,
          error: job.error,
        })}\n\n`,
      );
      res.end();
      return;
    }

    // Heartbeat to detect zombie connections
    const heartbeat = setInterval(() => {
      try {
        res.write(':heartbeat\n\n');
      } catch {
        cleanup();
      }
    }, 30_000);

    // Subscribe to progress updates
    let unsubscribe = () => {};
    let unregisterShutdownCleanup = () => {};
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearInterval(heartbeat);
      unsubscribe();
      unregisterShutdownCleanup();
      if (!res.writableEnded) res.end();
    };
    unsubscribe = jobManager.onProgress(job.id, (progress) => {
      try {
        eventId++;
        if (progress.phase === 'complete' || progress.phase === 'failed') {
          const eventJob = jobManager.getJob(req.params.jobId);
          res.write(
            `id: ${eventId}\nevent: ${progress.phase}\ndata: ${JSON.stringify({
              repoName: eventJob?.repoName,
              error: eventJob?.error,
            })}\n\n`,
          );
          cleanup();
        } else {
          res.write(`id: ${eventId}\ndata: ${JSON.stringify(progress)}\n\n`);
        }
      } catch {
        cleanup();
      }
    });

    unregisterShutdownCleanup = registerShutdownCleanup?.(cleanup) ?? (() => {});
    res.on('close', cleanup);
  });

  // DELETE /api/analyze/:jobId — cancel a running analysis job
  app.delete('/api/analyze/:jobId', (req, res) => {
    const job = jobManager.getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    if (job.status === 'complete' || job.status === 'failed') {
      res.status(400).json({ error: `Job already ${job.status}` });
      return;
    }
    jobManager.cancelJob(req.params.jobId, 'Cancelled by user');
    res.json({ id: job.id, status: job.status, error: 'Cancelled by user' });
  });
}
