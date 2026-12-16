import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runComparisonTask } from '../../../scripts/comparison/agent-runner.mjs';

it('combines a clean snapshot, feedback, hidden checks and all attempt costs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'runner-test-'));
  const source = path.join(dir, 'source');
  const destination = path.join(dir, 'snapshot');
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  try {
    git('init', '-q', source);
    git('-C', source, 'config', 'user.name', 'Test');
    git('-C', source, 'config', 'user.email', 'test@invalid');
    writeFileSync(path.join(source, 'source'), 'base');
    git('-C', source, 'add', '.');
    git('-C', source, 'commit', '-qm', 'base');
    const revision = git('-C', source, 'rev-parse', 'HEAD');
    const order: string[] = [];
    const result = await runComparisonTask({
      source,
      revision,
      destination,
      arm: 'agent',
      cohort: 'holdout',
      run: async ({ phase, repo }: any) => {
        expect(repo).toBe(destination);
        order.push(phase);
        return { patch: phase, tokens: 100, cost: 1, calls: 10, errors: 1, partial: false };
      },
      publicQA: async ({ attempt }: any) => ({ passed: attempt === 2, feedback: 'failure' }),
      hiddenQA: async ({ attempt, result }: any) => {
        order.push('hidden' + attempt);
        expect(result.patch).toBe(attempt === 1 ? 'initial' : 'feedback');
        return { passed: attempt === 2 };
      },
    });
    expect(order).toEqual(['initial', 'feedback', 'hidden1', 'hidden2']);
    expect(result.first.accepted).toBe(false);
    expect(result.final.accepted).toBe(true);
    expect(result.totals).toMatchObject({
      tokens: 200,
      tokensPerAcceptedDecision: 200,
      errorsPer100Calls: 10,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
