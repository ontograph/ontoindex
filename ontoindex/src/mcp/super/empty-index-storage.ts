import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Recognize only the empty scaffolding left by the managed job coordinator. */
export async function hasOnlyEmptyIndexScaffolding(storagePath: string): Promise<boolean> {
  try {
    const root = await lstat(storagePath);
    if (!root.isDirectory() || root.isSymbolicLink()) return false;
    for (const entry of await readdir(storagePath)) {
      const location = join(storagePath, entry);
      const info = await lstat(location);
      if (info.isSymbolicLink()) return false;
      if (entry === 'analyze.lock.kernel' && info.isFile() && info.size === 0) continue;
      if ((entry === 'generations' || entry === 'analysis-jobs') && info.isDirectory()) {
        const children = await readdir(location);
        if (entry === 'generations' && children.length === 0) continue;
        if (entry === 'analysis-jobs' && children.length === 0) continue;
        if (
          entry === 'analysis-jobs' &&
          children.length === 1 &&
          children[0] === 'active.mutation.lock.kernel'
        ) {
          const lock = await lstat(join(location, children[0]));
          if (lock.isFile() && !lock.isSymbolicLink() && lock.size === 0) continue;
        }
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
