import { totalmem } from 'node:os';
import { analysisMemoryLimit, macProcessTreeFootprint } from './analysis-memory.js';
import { analysisServiceBudgets } from './analysis-services.js';

export async function waitForAnalysisGroupExit(pid: number | undefined): Promise<boolean> {
  if (!pid || process.platform === 'win32') return true;
  const alive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  const deadline = Date.now() + 10_000;
  while (alive() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  return !alive();
}

/** Monitor the complete registered service and analysis process trees. */
export function monitorAnalysisMemory(
  rootPid: number,
  onExceeded: (used: number, limit: number) => void,
  onError: (error: unknown) => void,
): () => void {
  const configured = analysisMemoryLimit(process.env.ONTOINDEX_ANALYSIS_MEMORY_MB, totalmem());
  let running = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    void analysisServiceBudgets()
      .then(async ({ pids, budget }) => ({
        used: await macProcessTreeFootprint([rootPid, ...pids]),
        limit: Math.min(configured, budget),
      }))
      .then(({ used, limit }) => {
        if (!stopped && used > limit) onExceeded(used, limit);
      })
      .catch((error: unknown) => {
        if (!stopped) onError(error);
      })
      .finally(() => {
        running = false;
      });
  }, 500);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
