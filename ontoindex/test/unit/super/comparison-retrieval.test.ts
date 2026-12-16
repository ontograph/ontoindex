import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preflight, retrieve } from '../../../scripts/comparison/retrieval.mjs';

describe('comparison retrieval', () => {
  it('checks the gate, cursor, resources, and Lean evidence', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'retrieval-test-'));
    try {
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString().trim();
      git('init');
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        'commit',
        '--allow-empty',
        '-m',
        'fixture',
      );
      await mkdir(path.join(repo, '.ontoindex'));
      await writeFile(
        path.join(repo, '.ontoindex', 'meta.json'),
        JSON.stringify({
          lastCommit: git('rev-parse', 'HEAD'),
          sourceManifest: { sourceDigest: 'digest' },
          stats: { embeddings: 3 },
          model_hash: 'model',
        }),
      );
      const fixture = fileURLToPath(
        new URL('../../../scripts/comparison/retrieval-fixture.mjs', import.meta.url),
      );
      const arm = { id: 'fixture', command: process.execPath, args: [fixture] };
      const policy = { model: 'model', digest: 'digest', timeoutMs: 10000, maxPages: 3 };
      const args = { repo, query: 'task', taskId: 'id', policy };
      expect((await preflight({ repo, arm, policy })).digest).toBe('digest');
      await expect(
        preflight({ repo, arm, policy: { ...policy, digest: 'wrong' } }),
      ).rejects.toThrow('digest');
      await expect(preflight({ repo, arm, policy: { ...policy, model: 'wrong' } })).rejects.toThrow(
        'model',
      );
      await writeFile(path.join(repo, 'multi.txt'), 'alpha\nbeta\ngamma\ndelta\n');
      const response = path.join(repo, 'response');
      const withLean = { ...arm, lean: { ...arm, env: { LEAN_RESPONSE: response } } };
      await writeFile(
        response,
        '--- Result 1 (score: 1) ---\nmulti.txt :: x [Function] (L1-4)\nbeta\ngamma\n',
      );
      let r = await retrieve({ ...args, arm: withLean });
      expect(r.pages).toHaveLength(2);
      expect(r.pages[1].body.page).toBe('original continuation');
      expect(r.repeat.body.page).toBe(2);
      for (const response of [r.pages[0], r.repeat]) {
        expect(response.body.request.budget_bytes).toBe(16000);
        expect(response.body.request.token_budget).toBe(2000);
      }
      expect(r.pages[1].body.request.budget_bytes).toBe(40000);
      expect(r.pages[1].body.request.token_budget).toBe(10000);
      const custom = await retrieve({
        ...args,
        arm,
        policy: {
          ...policy,
          initialBytes: 12345,
          initialTokens: 1234,
          pageBytes: 23456,
          pageTokens: 2345,
        },
      });
      for (const response of [custom.pages[0], custom.repeat]) {
        expect(response.body.request.budget_bytes).toBe(12345);
        expect(response.body.request.token_budget).toBe(1234);
      }
      expect(custom.pages[1].body.request.budget_bytes).toBe(23456);
      expect(custom.pages[1].body.request.token_budget).toBe(2345);
      expect(r.lean.body.excerpts).toEqual([
        { path: 'multi.txt', startLine: 2, endLine: 3, content: '2: beta\n3: gamma' },
      ]);
      expect(r.lean.body.rankingResults).toBe(1);
      expect(r.lean.body.rankingDeferred).toBe(false);
      expect(r.lean.body.partial).toBe(false);
      await writeFile(
        path.join(repo, 'exact.txt'),
        '  full match\n  another match\n  a longer value\n',
      );
      await writeFile(
        response,
        '## Exact matches: term\nexact.txt:1 full match ∈function@L1\nexact.txt:2 another match\nexact.txt:3 a longer... ∈function@L1\nexact.txt:2\n(stopped at max_results=3; counts are a floor)\n\n--- SOLUTION HINTS ---\n',
      );
      const exact = await retrieve({ ...args, arm: withLean });
      expect(exact.lean.body.rankingResults).toBe(0);
      expect(exact.lean.body.partial).toBe(true);
      expect(exact.lean.body.excerpts).toEqual([
        { path: 'exact.txt', startLine: 1, endLine: 1, content: '1:   full match' },
        { path: 'exact.txt', startLine: 2, endLine: 2, content: '2:   another match' },
      ]);
      await writeFile(
        response,
        '## Ranked files (local BM25)\n(local BM25 ranking deferred: source admission did not finish)\n',
      );
      const deferred = await retrieve({ ...args, arm: withLean });
      expect(deferred.lean.body.rankingDeferred).toBe(true);
      expect(deferred.lean.body.partial).toBe(true);
      await expect(
        retrieve({ ...args, arm: withLean, policy: { ...policy, requireLeanRanking: true } }),
      ).rejects.toThrow('Lean ranking deferred');
      expect(r.peakMiB).toBeGreaterThan(0);
      expect(r.cpuSeconds).toBeGreaterThanOrEqual(0);
      expect(r.modelLoaded).toBe(false);
      await expect(
        retrieve({ ...args, arm, policy: { ...policy, requireModelLoad: true } }),
      ).rejects.toThrow('model load was not observed');
      const loaded = await retrieve({
        ...args,
        arm: { ...arm, env: { FIXTURE_MODEL_LOAD: '1' } },
        policy: { ...policy, requireModelLoad: true },
      });
      expect(loaded.modelLoaded).toBe(true);
      const longLines = Array.from({ length: 240 }, (_, i) => `source line ${i + 1}`);
      await writeFile(path.join(repo, 'long.txt'), longLines.join('\n') + '\n');
      await writeFile(
        response,
        `--- Result 1 (score: 1) ---\nlong.txt :: x [Function] (L1-240)\n${longLines.slice(19, 220).join('\n')}\n`,
      );
      r = await retrieve({ ...args, arm: withLean });
      expect(r.lean.body.excerpts[0].startLine).toBe(20);
      expect(r.lean.body.excerpts[0].endLine).toBe(220);
      for (const fragment of ['alpha\nbeta\ngamma\ndelta', 'alpha\nbeta\ngamma\ndelta\n']) {
        await writeFile(response, `File: multi.txt (4 lines)\n\`\`\`\n${fragment}\n\`\`\`\n`);
        r = await retrieve({ ...args, arm: withLean });
        expect(r.lean.body.excerpts[0].endLine).toBe(4);
      }
      await writeFile(
        response,
        'repo [cross-agent cache · compose · produced by local-1 · tokens avoided]',
      );
      await expect(retrieve({ ...args, arm: withLean })).rejects.toThrow('cache placeholder');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 30000);
});
