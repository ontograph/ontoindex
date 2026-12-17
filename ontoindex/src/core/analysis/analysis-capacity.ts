import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquireNativeFileLock } from '../../native/file-lock.js';
import type { NativeFileLock } from '../../native/module.js';

const MAX_JOBS = 8;
const MIB = 1024 * 1024;

// This is an admission estimate, not an RSS guarantee. Keep one slot for progress.
// process.availableMemory() accounts for process/container constraints on supported Node versions.
export function analysisCapacity(
  availableBytes = process.availableMemory(),
  configured = process.env.ONTOINDEX_MAX_ACTIVE_ANALYZE_JOBS,
): number {
  const requested = Number(configured);
  const ceiling =
    Number.isInteger(requested) && requested >= 1 && requested <= MAX_JOBS ? requested : 2;
  const memoryLimit = Math.floor((availableBytes / MIB - 512) / 2048);
  return Number.isFinite(memoryLimit) ? Math.min(ceiling, Math.max(1, memoryLimit)) : 1;
}

// Each detached runner owns one kernel lock for its lifetime. Count ALL occupied
// slots, including high slots granted before a reduction in available memory.
// Holding the free slots until the decision also prevents concurrent overbooking.
export async function tryAnalysisSlot(
  folder: string,
  capacity: number,
  acquire = acquireNativeFileLock,
): Promise<NativeFileLock | undefined> {
  const free: NativeFileLock[] = [];
  let occupied = 0;
  try {
    for (let i = 0; i < MAX_JOBS; ++i) {
      try {
        free.push(await acquire(path.join(folder, 'slot-' + i)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'LOCK_CONFLICT') throw error;
        if (++occupied >= capacity) return;
      }
    }
    return free.shift();
  } finally {
    for (const slot of free) slot.release();
  }
}

export async function waitForAnalysisSlot(
  home: string,
  timeoutMs: number,
  cancelled: () => boolean,
): Promise<NativeFileLock | undefined> {
  const folder = path.join(home, 'analysis-slots');
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  while (!cancelled()) {
    // macOS jobs share one physical-memory budget, so only one managed job
    // may allocate against it at a time across processes using this home.
    const slot = await tryAnalysisSlot(
      folder,
      process.platform === 'darwin' ? 1 : analysisCapacity(),
    );
    if (slot) return slot;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Timed out waiting for analysis capacity');
    await sleep(Math.min(remaining, 400 + Math.random() * 200));
  }
}
