import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { findContext } from '../../../src/mcp/super/context-find.js';

const metrics = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../../../src/mcp/super/context-perf.js', async (original) => ({
  ...(await original<typeof import('../../../src/mcp/super/context-perf.js')>()),
  countContext: (name: string) => metrics.calls.push(name),
}));

describe('committed find batch', () => {
  it('searches many objects in bounded batches and skips unsupported files', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'onto-git-find-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
    try {
      git('init', '-q');
      for (let i = 0; i < 80; i++)
        await writeFile(
          path.join(root, `f${String(i).padStart(3, '0')}.txt`),
          `line\nneedle ${i}\n`,
        );
      await writeFile(path.join(root, 'prefix\tf000.txt'), 'needle tab\n');
      await writeFile(path.join(root, 'binary.txt'), Buffer.from([0, 1, 2]));
      await writeFile(path.join(root, 'large.txt'), Buffer.alloc(2_000_001, 65));
      git('add', '.');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'test');
      const commit = git('rev-parse', 'HEAD').toString().trim();
      await writeFile(path.join(root, 'f000.txt'), 'changed');
      metrics.calls = [];
      const result = await findContext(
        root,
        { action: 'find', pattern: 'needle', context_lines: 0 },
        { resolveRepo: async () => ({ id: 'test', repoPath: root }), callTool: async () => ({}) },
        100000,
        { commit, generationId: null },
      );
      const matches = result.matches as Array<{ path: string; line: number }>;
      expect(matches).toHaveLength(81);
      expect(matches.map((m) => m.path)).toEqual([
        ...Array.from({ length: 80 }, (_, i) => `f${String(i).padStart(3, '0')}.txt`),
        'prefix\tf000.txt',
      ]);
      expect(matches.slice(0, 80).every((m) => m.line === 2)).toBe(true);
      expect(matches[80].line).toBe(1);
      expect(result.skippedPaths).toEqual(['binary.txt', 'large.txt']);
      expect(metrics.calls.filter((name) => name === 'git')).toHaveLength(6);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
