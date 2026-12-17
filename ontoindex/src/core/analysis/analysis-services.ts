import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { totalmem } from 'node:os';
import { getGlobalDir } from '../../storage/repo-manager.js';
import { loadOntoIndexNativeModule } from '../../native/module.js';
import { analysisMemoryLimit } from './analysis-memory.js';

const directory = () => path.join(getGlobalDir(), 'analysis-services-v1');

export async function registerAnalysisService(): Promise<void> {
  if (process.platform !== 'darwin') return;
  const native = await loadOntoIndexNativeModule();
  if (!native.processStartIdentity) throw new Error('Native process identity is unavailable');
  const identity = native.processStartIdentity(process.pid);
  const budget = analysisMemoryLimit(process.env.ONTOINDEX_ANALYSIS_MEMORY_MB, totalmem());
  await fs.mkdir(directory(), { recursive: true, mode: 0o700 });
  const temporary = path.join(directory(), `.${process.pid}-${randomUUID()}.tmp`);
  await fs.writeFile(temporary, JSON.stringify({ pid: process.pid, identity, budget }), {
    flag: 'wx',
    mode: 0o600,
  });
  await fs.rename(temporary, path.join(directory(), `${process.pid}.json`));
}

export async function analysisServiceBudgets(): Promise<{ pids: number[]; budget: number }> {
  let entries: string[];
  try {
    entries = await fs.readdir(directory());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { pids: [], budget: Infinity };
    throw error;
  }
  const native = await loadOntoIndexNativeModule();
  if (!native.processStartIdentity) throw new Error('Native process identity is unavailable');
  const result: number[] = [];
  let budget = Infinity;
  for (const entry of entries) {
    if (!/^\d+\.json$/.test(entry)) continue;
    const file = path.join(directory(), entry);
    try {
      const value = JSON.parse(await fs.readFile(file, 'utf8')) as {
        pid?: number;
        identity?: string;
        budget?: number;
      };
      if (
        !Number.isSafeInteger(value.pid) ||
        `${value.pid}.json` !== entry ||
        typeof value.identity !== 'string'
      )
        continue;
      let actual: string;
      try {
        actual = native.processStartIdentity(value.pid!);
      } catch {
        try {
          process.kill(value.pid!, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
          throw error;
        }
        throw new Error(`Cannot verify analysis service ${value.pid}`);
      }
      if (actual === value.identity) {
        if (!Number.isSafeInteger(value.budget) || value.budget! < 512 * 1024 ** 2)
          throw new Error(`Invalid memory budget for service ${value.pid}`);
        result.push(value.pid!);
        budget = Math.min(budget, value.budget!);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return { pids: result, budget };
}
