import { listPendingAnalyses } from './analysis-pending.js';
import { recoverPendingAnalysis } from './analysis-coordinator.js';
import { registerAnalysisService } from './analysis-services.js';

/** Multiple servers may scan the same queue; repository mutation locks serialize claims. */
export async function startAnalysisRecovery(): Promise<() => void> {
  try {
    await registerAnalysisService();
    delete process.env.ONTOINDEX_MEMORY_SERVICE_REGISTRATION_FAILED;
  } catch (error) {
    process.env.ONTOINDEX_MEMORY_SERVICE_REGISTRATION_FAILED = '1';
    console.error('[ontoindex] Cannot register service for shared memory monitoring:', error);
  }
  let running = false;
  const scan = async () => {
    if (running) return;
    running = true;
    try {
      for (const ref of await listPendingAnalyses()) {
        if (Date.now() - ref.createdAt < 2000) continue;
        try {
          await recoverPendingAnalysis(ref.repoPath, ref.id);
        } catch (error) {
          console.error(`[ontoindex] Cannot recover analysis ${ref.id}:`, error);
        }
      }
    } catch (error) {
      console.error('[ontoindex] Cannot scan pending analyses:', error);
    } finally {
      running = false;
    }
  };
  void scan();
  const timer = setInterval(() => void scan(), 5000);
  timer.unref();
  return () => clearInterval(timer);
}
