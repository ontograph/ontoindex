import fs from 'node:fs/promises';
import path from 'node:path';
import { getGlobalDir } from '../../storage/repo-manager.js';

export interface PendingAnalysisReference {
  repoPath: string;
  id: string;
  createdAt: number;
}
const directory = () => path.join(getGlobalDir(), 'pending-analysis-v1');

function refPath(id: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Invalid pending analysis id');
  return path.join(directory(), `${id}.json`);
}

export async function registerPendingAnalysis(repoPath: string, id: string): Promise<void> {
  await fs.mkdir(directory(), { recursive: true, mode: 0o700 });
  const file = await fs.open(refPath(id), 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify({ repoPath, id, createdAt: Date.now() }));
    if (process.platform === 'darwin') await file.sync();
  } finally {
    await file.close();
  }
  if (process.platform === 'darwin') {
    const dir = await fs.open(directory(), 'r');
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
}

export async function removePendingAnalysis(id: string): Promise<void> {
  await fs.rm(refPath(id), { force: true });
}

export async function hasPendingAnalysis(id: string, repoPath: string): Promise<boolean> {
  try {
    const value = JSON.parse(await fs.readFile(refPath(id), 'utf8')) as PendingAnalysisReference;
    return value.id === id && value.repoPath === repoPath;
  } catch {
    return false;
  }
}

export async function listPendingAnalyses(): Promise<PendingAnalysisReference[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(directory());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const result: PendingAnalysisReference[] = [];
  for (const entry of entries) {
    if (!/^[0-9a-f-]{36}\.json$/i.test(entry)) continue;
    try {
      const value = JSON.parse(
        await fs.readFile(path.join(directory(), entry), 'utf8'),
      ) as PendingAnalysisReference;
      if (
        value.id === entry.slice(0, -5) &&
        path.isAbsolute(value.repoPath) &&
        Number.isFinite(value.createdAt)
      )
        result.push(value);
    } catch {
      /* Leave invalid entries for diagnosis. */
    }
  }
  return result;
}
