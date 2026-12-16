import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openEmbeddingCache } from '../../src/core/embeddings/durable-cache.js';

describe('durable embedding cache', () => {
  it('shares exact inputs between linked worktrees and isolates models and repositories', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'embedding-cache-'));
    const repo = path.join(root, 'repo');
    const linked = path.join(root, 'linked');
    const other = path.join(root, 'other');
    try {
      await fs.mkdir(repo);
      await fs.mkdir(other);
      const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', args, { cwd, stdio: 'ignore' });
      git(repo, 'init');
      git(
        repo,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.test',
        'commit',
        '--allow-empty',
        '-m',
        'init',
      );
      git(repo, 'worktree', 'add', '--detach', linked);
      git(other, 'init');
      const revision = 'a'.repeat(40);
      const first = await openEmbeddingCache(repo, 'model', revision, 3);
      const second = await openEmbeddingCache(linked, 'model', revision, 3);
      expect(first).toBeDefined();
      await first!.writeBatch([
        { text: 'exact input', vector: new Float32Array([0.25, 0.5, 0.75]) },
      ]);
      expect(Array.from((await second!.read('exact input'))!)).toEqual([0.25, 0.5, 0.75]);
      expect(await second!.read('changed input')).toBeUndefined();
      const anotherModel = (await openEmbeddingCache(linked, 'model', 'b'.repeat(40), 3))!;
      const anotherRepo = (await openEmbeddingCache(other, 'model', revision, 3))!;
      expect(await anotherModel.read('exact input')).toBeUndefined();
      expect(await anotherRepo.read('exact input')).toBeUndefined();
      expect(await openEmbeddingCache(repo, 'model', 'main', 3)).toBeUndefined();
      first!.close();
      second!.close();
      anotherModel.close();
      anotherRepo.close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
