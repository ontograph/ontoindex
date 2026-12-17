import { spawn, type ChildProcess } from 'node:child_process';
import { totalmem } from 'node:os';
import { getGlobalDir } from '../../storage/repo-manager.js';
import { waitForAnalysisSlot } from './analysis-capacity.js';
import { analysisMemoryLimit } from './analysis-memory.js';
import { monitorAnalysisMemory, waitForAnalysisGroupExit } from './analysis-resource-monitor.js';
import { analysisTimeoutMs } from './analysis-timeout.js';

/** Run direct CLI analysis behind the same admission and memory guard as MCP. */
export async function superviseDirectAnalysis(): Promise<number> {
  let cancelled = false;
  let cancellationCode = 143;
  let child: ChildProcess | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const signalChild = (signal: NodeJS.Signals) => {
    if (!child?.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      /* Already exited. */
    }
    if (!killTimer) {
      const pid = child.pid;
      killTimer = setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {}
      }, 5000);
      killTimer.unref();
    }
  };
  const stop = (signal: NodeJS.Signals) => {
    cancelled = true;
    cancellationCode = signal === 'SIGINT' ? 130 : 143;
    signalChild(signal);
  };
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  let slot: Awaited<ReturnType<typeof waitForAnalysisSlot>>;
  try {
    slot = await waitForAnalysisSlot(
      getGlobalDir(),
      analysisTimeoutMs(process.env.ONTOINDEX_ANALYSIS_TIMEOUT_MS),
      () => cancelled,
    );
    if (!slot) return cancellationCode;
    for (let attempt = 0; attempt < 2 && !cancelled; attempt++) {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ONTOINDEX_DIRECT_ANALYSIS_PARENT: String(process.pid),
      };
      const heapMb = Math.max(
        256,
        Math.min(
          1536,
          Math.floor(
            (analysisMemoryLimit(env.ONTOINDEX_ANALYSIS_MEMORY_MB, totalmem()) / 1024 / 1024) * 0.4,
          ),
        ),
      );
      if (!(env.NODE_OPTIONS ?? '').includes('--max-old-space-size'))
        env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --max-old-space-size=${heapMb}`.trim();
      if (attempt) {
        env.ONTOINDEX_EMBEDDING_DEVICE = 'cpu';
        env.ONTOINDEX_EMBED_SUB_BATCH = '1';
        env.ONTOINDEX_LBUG_BUFFER_MB = '512';
      }
      child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
        cwd: process.cwd(),
        env,
        stdio: 'inherit',
        detached: true,
      });
      let exceeded = false;
      let failure: unknown;
      const stopMonitor = monitorAnalysisMemory(
        process.pid,
        (used, limit) => {
          if (exceeded) return;
          exceeded = true;
          console.error(`Analysis memory budget exceeded: ${used} > ${limit} bytes.`);
          signalChild('SIGTERM');
        },
        (error) => {
          failure = error;
          signalChild('SIGTERM');
        },
      );
      const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          child!.once('error', reject);
          child!.once('exit', (code, signal) => resolve({ code, signal }));
        },
      ).finally(stopMonitor);
      if (exceeded || cancelled || outcome.signal) signalChild('SIGTERM');
      const groupStopped = await waitForAnalysisGroupExit(child.pid);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (!groupStopped) throw new Error('Analysis process group remained active after shutdown.');
      if (failure) throw failure;
      if (cancelled) return cancellationCode;
      if (exceeded && attempt === 0) {
        console.error('Retrying analysis from cache with reduced memory settings.');
        continue;
      }
      return exceeded ? 1 : (outcome.code ?? 1);
    }
    return 143;
  } finally {
    slot?.release();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
