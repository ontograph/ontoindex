import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execute, grade, costPerSuccess } from '../../../scripts/comparison/run.mjs';
import { validate, schedule } from '../../../scripts/comparison/plan.mjs';

const fixture = fileURLToPath(
  new URL('../../../scripts/comparison/retrieval-fixture.mjs', import.meta.url),
);
function plan(repo = '.') {
  return {
    version: 1,
    stage: 'search',
    baseline: 'reference',
    seed: 'paired',
    trials: 1,
    policy: { model: 'model' },
    arms: ['reference', 'test'].map((id) => ({
      id,
      command: process.execPath,
      args: [fixture],
      buildRoot: fixture,
    })),
    tasks: ['one', 'two'].map((id) => ({
      id,
      repo,
      query: 'Inspect the code',
      digest: 'digest',
      expected: [{ path: 'demo.ts', startLine: 1, endLine: 1 }],
    })),
  };
}
it('pins tasks and configurations and rotates order reproducibly', () => {
  const p = validate(plan());
  expect(schedule(p)).toEqual(schedule(p));
  expect(schedule(p)).toHaveLength(4);
  expect(schedule(p)[0].arm).not.toEqual(schedule(p)[2].arm);
  expect(() => validate({ ...p, tasks: [p.tasks[0], p.tasks[0]] })).toThrow();
  expect(() => validate({ ...p, arms: [p.arms[0]] })).toThrow();
  expect(() => validate({ ...p, policy: {} })).toThrow();
  expect(() =>
    validate({
      ...p,
      stage: 'solve',
      policy: { model: 'model', opencode: { model: 'provider/model', provider: 'provider' } },
    }),
  ).toThrow(/isolated/);
  p.tasks[0].expected[0].path = '../other.ts';
  expect(() => validate(p)).toThrow();
});
it('accepts a native OpenCode model without endpoint or credentials and rejects partial overrides', () => {
  const agent = (opencode: Record<string, unknown>, stage = 'navigation') =>
    validate({ ...plan(), stage, policy: { model: 'embedding', opencode } });
  const model = 'catalog/group/model';
  expect(agent({ model }).policy.opencode).toEqual({ model });
  expect(agent({ model, provider: 'catalog' }).stage).toBe('navigation');
  expect(() => agent({ model, committedSnapshot: true }, 'solve')).toThrow(/navigation/);
  for (const bad of [
    'bare',
    '/model',
    'catalog/',
    'catalog//model',
    'catalog/model ',
    'catalog/first second',
  ]) {
    expect(() => agent({ model: bad })).toThrow(/provider\/model/);
  }
  for (const opts of [
    { provider: 'other' },
    { envFile: 'key' },
    { keyEnv: 'KEY' },
    { authFile: 'auth.json' },
    { baseURL: 'https://example.invalid' },
  ]) {
    expect(() => agent({ model, ...opts })).toThrow();
  }
});
it('keeps verdicts independent of exit status and includes rejected answers in costs', () => {
  const rows = [0, 1, 2].map((n) => ({
    ticket: 'ticket' + n,
    stage: 'solve',
    ok: true,
    inputTokens: 100,
    qaExit: n === 2 ? 1 : 0,
  }));
  expect(costPerSuccess(grade(rows, {})).costs.inputTokens).toBeNull();
  const reviewed = grade(rows, { ticket0: true, ticket1: false, ticket2: true });
  expect(reviewed.map((r) => r.passed)).toEqual([true, false, false]);
  expect(costPerSuccess(reviewed).costs.inputTokens).toBe(300);
  expect(costPerSuccess(reviewed).costs.cachedTokens).toBeNull();
  expect(() => grade(rows, { unknown: true })).toThrow();
});
it('resumes recorded pairs, detects changed plans and preserves failures', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'compare-ci-')));
  try {
    const repo = path.join(root, 'repo'),
      out = path.join(root, 'results'),
      file = path.join(root, 'manifest.json');
    await mkdir(repo);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    await writeFile(path.join(repo, '.gitignore'), '.ontoindex/\n');
    await writeFile(path.join(repo, 'demo.ts'), 'let a = 0;\n');
    git('add', '-f', 'demo.ts', '.gitignore');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'Initial',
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
    const p = plan(repo);
    p.tasks[1].digest = 'wrong';
    await writeFile(file, JSON.stringify(p));
    const first = await execute(file, out, { only: 'one' });
    expect(first.rows.filter((r) => r.ok)).toHaveLength(2);
    expect(first.rows.filter((r) => r.ok === null)).toHaveLength(2);
    const full = await execute(file, out);
    expect(full.rows.filter((r) => r.task === 'one')).toEqual(
      first.rows.filter((r) => r.task === 'one'),
    );
    expect(full.rows.filter((r) => r.ok === false)).toHaveLength(2);
    const reread = await execute(file, out, { report: true });
    expect(reread.rows).toEqual(full.rows);
    await writeFile(file, JSON.stringify({ ...p, trials: 2 }));
    await expect(execute(file, out)).rejects.toThrow(/changed/);
    await writeFile(
      file,
      JSON.stringify({
        ...p,
        stage: 'navigation',
        policy: { model: 'model', opencode: { model: 'p/m', provider: 'p' } },
      }),
    );
    await expect(execute(file, out)).rejects.toThrow(/allow-agents/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
