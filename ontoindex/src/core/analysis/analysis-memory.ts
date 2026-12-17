import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadOntoIndexNativeModule } from '../../native/module.js';

const run = promisify(execFile);
const MIB = 1024 * 1024;

export function analysisMemoryLimit(raw: string | undefined, total: number): number {
  if (raw !== undefined) {
    const mb = Number(raw);
    if (!Number.isSafeInteger(mb) || mb < 512 || mb > 65536) {
      throw new Error('ONTOINDEX_ANALYSIS_MEMORY_MB must be an integer between 512 and 65536');
    }
    return mb * MIB;
  }
  return Math.max(1024 * MIB, Math.min(4096 * MIB, Math.floor(total / 4)));
}

export function descendantPids(table: string, root: number | readonly number[]): number[] {
  const children = new Map<number, number[]>();
  for (const line of table.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parent = Number(match[2]);
    const existing = children.get(parent) ?? [];
    existing.push(pid);
    children.set(parent, existing);
  }
  const roots = typeof root === 'number' ? [root] : root;
  const seen = new Set(roots);
  const queue = [...seen];
  for (let i = 0; i < queue.length; i++) {
    for (const pid of children.get(queue[i]) ?? []) {
      if (!seen.has(pid)) {
        seen.add(pid);
        queue.push(pid);
      }
    }
  }
  return queue;
}

export async function macProcessTreeFootprint(root: number | readonly number[]): Promise<number> {
  const native = await loadOntoIndexNativeModule();
  if (!native.processPhysicalFootprint) throw new Error('Native process footprint is unavailable');
  const { stdout } = await run('/bin/ps', ['-axo', 'pid=,ppid='], {
    timeout: 5000,
    maxBuffer: MIB,
  });
  let total = 0;
  for (const pid of descendantPids(stdout, root)) {
    try {
      total += native.processPhysicalFootprint(pid);
    } catch (error) {
      try {
        process.kill(pid, 0);
      } catch (probeError) {
        if ((probeError as NodeJS.ErrnoException).code === 'ESRCH') continue;
        throw probeError;
      }
      throw error;
    }
  }
  return total;
}
