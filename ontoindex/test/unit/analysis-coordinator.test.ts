import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  cancelAnalysisJob,
  completeAnalysisJob,
  getAnalysisJob,
  recoverPendingAnalysis,
  resetManagedAnalyzerForRetry,
  submitAnalysisJob as submitAnalysisJobCore,
} from '../../src/core/analysis/analysis-coordinator.js';
import {
  hasPendingAnalysis,
  registerPendingAnalysis,
  removePendingAnalysis,
} from '../../src/core/analysis/analysis-pending.js';
import type {
  AnalysisJobLifecycleUpdate,
  AnalysisJobRecord,
  SubmitAnalysisJobInput,
} from '../../src/core/analysis/analysis-coordinator.js';
import type {
  AnalysisPublicationReceipt,
  AnalysisRequestedCapabilities,
} from '../../src/core/analysis/analysis-publication-receipt.js';
import { writeAnalysisPublicationReceipt } from '../../src/core/analysis/analysis-publication-receipt.js';
import {
  computeSourceManifest,
  sourceManifestDigest,
  SOURCE_MANIFEST_CONTRACT,
} from '../../src/core/indexing/source-manifest.js';

const TEST_HEAD = 'a'.repeat(40);
const TEST_HEAD_B = 'b'.repeat(40);
const SOURCE_IDENTITY = `commit:${TEST_HEAD}`;
const SOURCE_IDENTITY_B = `commit:${TEST_HEAD_B}`;
const SOURCE_MANIFEST_DIGEST = 'c'.repeat(64);
const EMBEDDING_MODEL_HASH = 'test-embedding-model';
const GRAPH_ONLY: AnalysisRequestedCapabilities = {
  version: 1,
  graph: true,
  graphCapabilities: ['symbols'],
  embeddings: false,
  embeddingModelHash: null,
};
const GRAPH_AND_EMBEDDINGS: AnalysisRequestedCapabilities = {
  version: 1,
  graph: true,
  graphCapabilities: ['symbols'],
  embeddings: true,
  embeddingModelHash: EMBEDDING_MODEL_HASH,
};

const tempDirs: string[] = [];

afterEach(async () => {
  await removePendingAnalysis('00000000-0000-4000-8000-000000000002');
  delete process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH;
  delete process.env.ONTOINDEX_TEST_INHERITED_ANALYSIS_ENV;
  delete process.env.ONTOINDEX_ANALYSIS_MEMORY_MB;
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })),
  );
});

describe('analysis coordinator', () => {
  it('does not recover a publication record whose stored identity differs', async () => {
    const repoPath = await makeRepo();
    const job = makeJob(repoPath, { publicationState: 'published' });
    await writeJobFixture(job);
    const poisoned = { ...job, id: '00000000-0000-4000-8000-000000000003' };
    await fs.writeFile(jobFile(job), JSON.stringify(poisoned));
    expect(await recoverPendingAnalysis(repoPath, job.id)).toBe('waiting');
    expect(JSON.parse(await fs.readFile(jobFile(job), 'utf8'))).toEqual(poisoned);
  });
  it.each(['current', 'changed', 'changed-direct', 'superseded', 'live', 'missing'] as const)(
    'recovers publication with %s evidence without disturbing another marker',
    async (scenario) => {
      const repoPath = await makeRepo();
      await runGit(repoPath, ['init', '-q']);
      await fs.writeFile(path.join(repoPath, 'sample.js'), 'export const x = 1;\n');
      await runGit(repoPath, ['add', 'sample.js']);
      await runGit(repoPath, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-qm',
        'fixture',
      ]);
      const head = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoPath,
        encoding: 'utf8',
      }).trim();
      const manifest = await computeSourceManifest(repoPath);
      const digest = sourceManifestDigest(manifest);
      const storage = path.join(repoPath, '.ontoindex');
      const oldDir = path.join(storage, 'generations', 'old');
      await fs.mkdir(oldDir, { recursive: true });
      const { loadOntoIndexNativeModule } = await import('../../src/native/module.js');
      const liveIdentity =
        process.platform === 'darwin'
          ? (await loadOntoIndexNativeModule()).processStartIdentity?.(process.pid)
          : process.platform === 'linux'
            ? (await fs.readFile(`/proc/${process.pid}/stat`, 'utf8'))
                .split(') ')[1]
                .split(/\s+/)[19]
            : undefined;
      const job = makeJob(repoPath, {
        id: '00000000-0000-4000-8000-000000000002',
        targetHead: head,
        sourceIdentity: `commit:${head}`,
        sourceManifestDigest: digest,
        generationId: 'old',
        publicationState: 'published',
        runnerPid: scenario === 'live' ? process.pid : 2147483647,
        runnerProcessStartIdentity: scenario === 'live' ? liveIdentity : 'old',
      });
      const receipt: AnalysisPublicationReceipt = {
        version: 1 as const,
        jobId: job.id,
        repoPath,
        targetHead: head,
        optionsDigest: job.optionsDigest,
        sourceIdentity: job.sourceIdentity,
        sourceManifestDigest: digest,
        generationId: 'old',
        requestedCapabilities: GRAPH_ONLY,
        analyzerContractVersion: SOURCE_MANIFEST_CONTRACT,
        publishedAt: '2026-01-01T00:00:00.000Z',
      };
      if (scenario !== 'missing') await writeAnalysisPublicationReceipt(oldDir, receipt);
      await writeJobFixture(job);
      let activeDir = oldDir;
      if (
        scenario === 'changed' ||
        scenario === 'changed-direct' ||
        scenario === 'missing' ||
        scenario === 'live'
      )
        await fs.writeFile(path.join(repoPath, 'sample.js'), 'export const x = 2;\n');
      if (scenario === 'changed-direct') {
        activeDir = path.join(storage, 'generations', 'direct');
        await fs.mkdir(activeDir, { recursive: true });
      }
      if (scenario === 'superseded') {
        activeDir = path.join(storage, 'generations', 'new');
        await fs.mkdir(activeDir, { recursive: true });
        const newer = makeJob(repoPath, {
          id: '00000000-0000-4000-8000-000000000003',
          targetHead: head,
          sourceIdentity: `commit:${head}`,
          sourceManifestDigest: digest,
          generationId: 'new',
          publicationState: 'published',
          status: 'complete',
          exitCode: 0,
        });
        await writeAnalysisPublicationReceipt(activeDir, {
          ...receipt,
          jobId: newer.id,
          generationId: 'new',
          publishedAt: '2026-01-02T00:00:00.000Z',
        });
        await fs.writeFile(
          path.join(activeDir, 'meta.json'),
          JSON.stringify({ generationId: 'new', lastCommit: head, sourceManifest: manifest }),
        );
        await fs.writeFile(jobFile(newer), JSON.stringify(newer));
        await fs.writeFile(path.join(storage, 'analysis-jobs', 'active'), newer.id);
      }
      await fs.symlink(activeDir, path.join(storage, 'current'));
      await registerPendingAnalysis(repoPath, job.id);
      const result = await recoverPendingAnalysis(repoPath, job.id);
      if (scenario === 'changed' || scenario === 'changed-direct' || scenario === 'superseded') {
        expect(result).toBe('finished');
        expect(JSON.parse(await fs.readFile(jobFile(job), 'utf8')).status).toBe('failed');
        expect(await hasPendingAnalysis(job.id, repoPath)).toBe(false);
        if (scenario === 'changed') {
          await fs.writeFile(path.join(repoPath, 'sample.js'), 'export const x = 1;\n');
          expect(await recoverPendingAnalysis(repoPath, job.id)).toBe('finished');
          expect(JSON.parse(await fs.readFile(jobFile(job), 'utf8')).status).toBe('failed');
        }
        if (scenario === 'superseded')
          expect(await fs.readFile(path.join(storage, 'analysis-jobs', 'active'), 'utf8')).toBe(
            '00000000-0000-4000-8000-000000000003',
          );
      } else {
        expect(result).toBe('waiting');
        const persisted = JSON.parse(await fs.readFile(jobFile(job), 'utf8'));
        expect(persisted.status).toBe('running');
        if (scenario === 'missing') {
          expect(persisted.publicationRecoveryAttempts).toBe(1);
          expect(await recoverPendingAnalysis(repoPath, job.id)).toBe('waiting');
          expect(
            JSON.parse(await fs.readFile(jobFile(job), 'utf8')).publicationRecoveryAttempts,
          ).toBe(1);
          for (const expected of [2, 3, 3]) {
            const retry = JSON.parse(await fs.readFile(jobFile(job), 'utf8'));
            retry.publicationRecoveryNextAt = new Date(0).toISOString();
            await fs.writeFile(jobFile(job), JSON.stringify(retry));
            expect(await recoverPendingAnalysis(repoPath, job.id)).toBe('waiting');
            const updated = JSON.parse(await fs.readFile(jobFile(job), 'utf8'));
            expect(updated.publicationRecoveryAttempts).toBe(expected);
            if (expected === 3)
              expect(Date.parse(updated.publicationRecoveryNextAt) - Date.now()).toBeGreaterThan(
                290_000,
              );
          }
        }
        await removePendingAnalysis(job.id);
      }
    },
  );
  it('does not restart an explicitly cancelled job after its owner exits', async () => {
    const repoPath = await makeRepo();
    const job = makeJob(repoPath, {
      runnerPid: 2147483647,
      runnerProcessStartIdentity: 'old',
      cancellationRequestedAt: new Date().toISOString(),
    });
    await writeJobFixture(job);
    await registerPendingAnalysis(repoPath, job.id);
    expect(await recoverPendingAnalysis(repoPath, job.id)).toBe('finished');
    expect(JSON.parse(await fs.readFile(jobFile(job), 'utf8')).status).toBe('cancelled');
  });

  it('does not replay a job when its source changed while stopped', async () => {
    const repoPath = await makeRepo();
    await runGit(repoPath, ['init', '-q']);
    await fs.writeFile(path.join(repoPath, 'sample.js'), 'export const x = 1;\n');
    await runGit(repoPath, ['add', 'sample.js']);
    await runGit(repoPath, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'fixture',
    ]);
    const job = makeJob(repoPath, { runnerPid: 2147483647, runnerProcessStartIdentity: 'old' });
    await writeJobFixture(job);
    await registerPendingAnalysis(repoPath, job.id);
    expect(await recoverPendingAnalysis(repoPath, job.id)).toBe('finished');
    expect(JSON.parse(await fs.readFile(jobFile(job), 'utf8')).error).toBe(
      'Source changed while analysis was interrupted.',
    );
  });

  it('does not replay an unconfirmed publication', async () => {
    const repoPath = await makeRepo();
    const job = makeJob(repoPath, {
      runnerPid: 2147483647,
      runnerProcessStartIdentity: 'old',
      publicationState: 'publishing',
    });
    await writeJobFixture(job);
    await registerPendingAnalysis(repoPath, job.id);
    expect(await recoverPendingAnalysis(repoPath, job.id)).toBe('waiting');
    expect(JSON.parse(await fs.readFile(jobFile(job), 'utf8')).publicationState).toBe('publishing');
    await removePendingAnalysis(job.id);
  });
  it('refuses retry after publication has started', async () => {
    const repoPath = await makeRepo();
    const job = makeJob(repoPath, {
      runnerPid: process.pid,
      analyzerPid: process.pid,
      publicationState: 'publishing',
    });
    await writeJobFixture(job);
    await expect(
      resetManagedAnalyzerForRetry(jobFile(job), { pid: process.pid }, process.pid),
    ).rejects.toThrow();
    expect(JSON.parse(await fs.readFile(jobFile(job), 'utf8')).publicationState).toBe('publishing');
  });
  it.each(['repository', 'id'])(
    'refuses cancellation when the persisted %s identity differs',
    async (field) => {
      const repoPath = await makeRepo();
      const otherRepo = await makeRepo();
      const job = makeJob(repoPath, { status: 'queued' });
      await writeJobFixture(job);
      const file = jobFile(job);
      const poisoned =
        field === 'repository' ? { ...job, repoPath: otherRepo } : { ...job, id: 'deadbeef' };
      const raw = JSON.stringify(poisoned);
      await fs.writeFile(file, raw);
      const kill = vi.spyOn(process, 'kill');
      try {
        expect(await cancelAnalysisJob(repoPath, job.id)).toMatchObject({
          cancelled: false,
          refusal: { reasonCode: 'JOB_NOT_FOUND' },
        });
        expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
        expect(await fs.readFile(file, 'utf8')).toBe(raw);
        expect(await fs.readdir(path.join(otherRepo, '.ontoindex'))).toEqual([]);
      } finally {
        kill.mockRestore();
      }
    },
  );

  it('refuses analysis metadata directory symlinks', async () => {
    const repoPath = await makeRepo();
    const outside = await makeRepo();
    await fs.rmdir(path.join(repoPath, '.ontoindex'));
    await fs.symlink(outside, path.join(repoPath, '.ontoindex'));
    await expect(cancelAnalysisJob(repoPath, 'deadbeef')).rejects.toThrow();
    expect(await fs.readdir(path.join(outside, '.ontoindex'))).toEqual([]);
  });

  it('accepts repository root aliases for an owned queued job', async () => {
    const repoPath = await makeRepo();
    const aliasParent = await makeRepo();
    const alias = path.join(aliasParent, 'repo');
    await fs.symlink(repoPath, alias);
    const job = makeJob(repoPath, { status: 'queued' });
    await writeJobFixture(job);
    expect(await cancelAnalysisJob(alias, job.id)).toMatchObject({ cancelled: true });
  });
  it('persists and reuses one active job for the same HEAD and options', async () => {
    const repoPath = await makeRepo();
    await runGit(repoPath, ['init']);
    const runnerPath = path.join(repoPath, 'runner.mjs');
    await fs.writeFile(
      runnerPath,
      `import fs from 'node:fs/promises';
const file = process.argv[2];
const job = JSON.parse(await fs.readFile(file, 'utf8'));
job.status = 'running'; job.runnerPid = process.pid; job.startedAt = new Date().toISOString();
await fs.writeFile(file, JSON.stringify(job));
setTimeout(() => {}, 30000);
`,
    );
    process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = runnerPath;

    const first = await submitAnalysisJob({
      repoPath,
      targetHead: TEST_HEAD,
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      options: { embeddings: false },
      requestedCapabilities: GRAPH_ONLY,
      sourceIdentity: SOURCE_IDENTITY,
    });
    const second = await submitAnalysisJob({
      repoPath,
      targetHead: TEST_HEAD,
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      options: { embeddings: false },
      requestedCapabilities: GRAPH_ONLY,
      sourceIdentity: SOURCE_IDENTITY,
    });

    expect(first.reused).toBe(false);
    expect(second).toMatchObject({ reused: true, job: { id: first.job.id } });
    await waitFor(async () => (await getAnalysisJob(repoPath, first.job.id))?.runnerPid);
    const running = await getAnalysisJob(repoPath, first.job.id);
    expect(running).toMatchObject({
      status: 'running',
      targetHead: TEST_HEAD,
      requestedCapabilities: GRAPH_ONLY,
      sourceIdentity: SOURCE_IDENTITY,
    });
    if (running?.runnerPid) await terminateProcess(running.runnerPid);
  });

  it('does not reuse an active job when source identity is unknown', async () => {
    const repoPath = await makeRepo();
    const activeJob = makeJob(repoPath, {
      status: 'running',
      runnerPid: process.pid,
      sourceIdentity: undefined as unknown as string,
      optionsDigest: requestDigest(process.execPath, [], {}, GRAPH_ONLY, undefined),
    });
    await writeJobFixture(activeJob);

    await expect(
      submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [],
        options: {},
        requestedCapabilities: GRAPH_ONLY,
        sourceIdentity: SOURCE_IDENTITY,
      }),
    ).rejects.toMatchObject({ code: 'ACTIVE_JOB_CONFLICT', activeJobId: activeJob.id });
  });

  it('treats a legacy active job without requested capabilities as incompatible', async () => {
    const repoPath = await makeRepo();
    const activeJob = makeJob(repoPath, {
      status: 'running',
      runnerPid: process.pid,
      requestedCapabilities: undefined as unknown as AnalysisJobRecord['requestedCapabilities'],
      optionsDigest: requestDigest(process.execPath, [], {}, GRAPH_ONLY, SOURCE_IDENTITY),
    });
    await writeJobFixture(activeJob);

    await expect(
      submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [],
        options: {},
        requestedCapabilities: GRAPH_ONLY,
        sourceIdentity: SOURCE_IDENTITY,
      }),
    ).rejects.toMatchObject({ code: 'ACTIVE_JOB_CONFLICT', activeJobId: activeJob.id });
  });

  it('refuses to reuse an active job for a different target snapshot', async () => {
    const repoPath = await makeRepo();
    const activeJob = makeJob(repoPath, {
      status: 'running',
      runnerPid: process.pid,
      optionsDigest: requestDigest(process.execPath, [], {}, GRAPH_ONLY, SOURCE_IDENTITY),
      sourceIdentity: SOURCE_IDENTITY,
    });
    await writeJobFixture(activeJob);

    await expect(
      submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD_B,
        command: process.execPath,
        args: [],
        options: {},
        sourceIdentity: SOURCE_IDENTITY_B,
      }),
    ).rejects.toMatchObject({ code: 'ACTIVE_JOB_CONFLICT', activeJobId: activeJob.id });
  });

  it('refuses to reuse an active job for a different command', async () => {
    const repoPath = await makeRepo();
    const activeJob = makeJob(repoPath, {
      status: 'running',
      runnerPid: process.pid,
      targetHead: TEST_HEAD,
      optionsDigest: requestDigest(process.execPath, ['first'], {}, GRAPH_ONLY, SOURCE_IDENTITY),
      sourceIdentity: SOURCE_IDENTITY,
    });
    await writeJobFixture(activeJob);

    await expect(
      submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: ['second'],
        options: {},
        sourceIdentity: SOURCE_IDENTITY,
      }),
    ).rejects.toMatchObject({ code: 'ACTIVE_JOB_CONFLICT', activeJobId: activeJob.id });
  });

  it('removes expired terminal job records and logs', async () => {
    const repoPath = await makeRepo();
    const job = makeJob(repoPath, {
      status: 'complete',
      completedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    });
    await writeJobFixture(job);
    await fs.writeFile(job.logPath, 'old log');

    await expect(getAnalysisJob(repoPath, job.id)).resolves.toBeNull();
    await expect(exists(job.logPath)).resolves.toBe(false);
  });

  it('marks an abandoned running job as failed', async () => {
    const repoPath = await makeRepo();
    const job = makeJob(repoPath, { runnerPid: 2_147_483_647 });
    await writeJobFixture(job);

    await expect(getAnalysisJob(repoPath, job.id)).resolves.toMatchObject({
      status: 'failed',
      error: 'Analysis runner is no longer active.',
    });
  });

  it.each(['alias', 'real'])(
    'observes abandoned alias-owned jobs through the %s root',
    async (root) => {
      const repoPath = await makeRepo();
      const aliasParent = await makeRepo();
      const alias = path.join(aliasParent, 'repo');
      await fs.symlink(repoPath, alias, 'junction');
      const job = makeJob(alias, { runnerPid: 2_147_483_647 });
      await writeJobFixture(job);
      await expect(
        getAnalysisJob(root === 'alias' ? alias : repoPath, job.id),
      ).resolves.toMatchObject({
        status: 'failed',
        repoPath: alias,
        error: 'Analysis runner is no longer active.',
      });
    },
  );

  it('submits without synchronously reading the source snapshot', async () => {
    const repoPath = await makeRepo();
    process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = await writeCompletingRunner(repoPath);

    await expect(
      submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [],
        options: {},
        sourceIdentity: SOURCE_IDENTITY,
      }),
    ).resolves.toMatchObject({
      reused: false,
      job: { targetHead: TEST_HEAD, sourceManifestDigest: SOURCE_MANIFEST_DIGEST },
    });
  });

  it('removes a newly written job record when active marker acquisition fails', async () => {
    const repoPath = await makeRepo();
    const dir = path.join(repoPath, '.ontoindex', 'analysis-jobs');
    await fs.mkdir(path.join(dir, 'active'), { recursive: true });

    await expect(
      submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [],
        options: {},
        sourceIdentity: SOURCE_IDENTITY,
      }),
    ).rejects.toThrow();

    const entries = await fs.readdir(dir);
    expect(entries.filter((entry) => entry.endsWith('.json'))).toEqual([]);
  });

  it('fails closed without replacing a malformed active mutation lock', async () => {
    const repoPath = await makeRepo();
    const dir = path.join(repoPath, '.ontoindex', 'analysis-jobs');
    const lockPath = path.join(dir, 'active.mutation.lock');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(lockPath, '{"version":1');

    await expect(
      submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [],
        options: {},
        sourceIdentity: SOURCE_IDENTITY,
      }),
    ).rejects.toThrow('malformed analysis active mutation lock');
    await expect(fs.readFile(lockPath, 'utf8')).resolves.toBe('{"version":1');
  });

  it('preserves the permanent kernel lock inode and cleans proven-dead legacy owners', async () => {
    const repoPath = await makeRepo();
    const dir = path.join(repoPath, '.ontoindex', 'analysis-jobs');
    const lockPath = path.join(dir, 'active.mutation.lock');
    const deadOwner = {
      version: 1,
      token: 'dead-owner',
      pid: 2_147_483_647,
      processStartIdentity: 'dead-process',
      acquiredAt: new Date().toISOString(),
      repoPath,
    };
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(lockPath, JSON.stringify(deadOwner));
    await fs.writeFile(
      `${lockPath}.recovery`,
      JSON.stringify({ ...deadOwner, token: 'dead-recovery' }),
    );
    const staleClaimPath = `${lockPath}.recovery.claim.${deadOwner.pid}.${Buffer.from(deadOwner.processStartIdentity).toString('hex')}.abandoned`;
    await fs.writeFile(staleClaimPath, JSON.stringify({ ...deadOwner, token: 'older-recovery' }));
    const orphan = `${lockPath}.2147483647.12345678-1234-4234-8234-123456789abc.tmp`;
    const partialOrphan = `${lockPath}.2147483647.12345678-1234-4234-9234-123456789abc.tmp`;
    const stagingDirectory = `${lockPath}.2147483647.12345678-1234-4234-a234-123456789abc.tmp`;
    const stagingSymlink = `${lockPath}.2147483647.12345678-1234-4234-b234-123456789abc.tmp`;
    const unrelated = `${lockPath}.2147483647.not-a-uuid.tmp`;
    await fs.writeFile(orphan, '');
    await fs.writeFile(partialOrphan, '{partial');
    await fs.mkdir(stagingDirectory);
    await fs.writeFile(unrelated, 'preserve');
    await fs.symlink(unrelated, stagingSymlink);
    process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = await writeCompletingRunner(repoPath);

    const kernelPath = `${lockPath}.kernel`;
    const first = await submitAnalysisJob({
      repoPath,
      targetHead: TEST_HEAD,
      command: process.execPath,
      args: [],
      options: {},
      sourceIdentity: SOURCE_IDENTITY,
    });
    expect(first.reused).toBe(false);
    await expect
      .poll(async () => (await getAnalysisJob(repoPath, first.job.id))?.status)
      .toBe('complete');
    const kernelInode = (await fs.stat(kernelPath)).ino;
    // The first job is terminal, so the second submission must start a new job
    // while acquiring the same permanent kernel lock.
    const second = await submitAnalysisJob({
      repoPath,
      targetHead: TEST_HEAD,
      command: process.execPath,
      args: [],
      options: {},
      sourceIdentity: SOURCE_IDENTITY,
    });
    expect(second.reused).toBe(false);
    expect(second.job.id).not.toBe(first.job.id);
    await expect
      .poll(async () => (await getAnalysisJob(repoPath, second.job.id))?.status)
      .toBe('complete');
    await expect(fs.stat(kernelPath)).resolves.toMatchObject({ ino: kernelInode });
    await expect(exists(`${lockPath}.recovery`)).resolves.toBe(false);
    await expect(exists(staleClaimPath)).resolves.toBe(false);
    await expect(exists(lockPath)).resolves.toBe(false);
    await expect(exists(orphan)).resolves.toBe(false);
    await expect(exists(partialOrphan)).resolves.toBe(false);
    expect((await fs.lstat(stagingDirectory)).isDirectory()).toBe(true);
    expect((await fs.lstat(stagingSymlink)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(unrelated, 'utf8')).toBe('preserve');
  });

  it('preserves dead recovery diagnostics when the main legacy record is malformed', async () => {
    const repoPath = await makeRepo();
    const dir = path.join(repoPath, '.ontoindex', 'analysis-jobs');
    const lockPath = path.join(dir, 'active.mutation.lock');
    const recoveryPath = `${lockPath}.recovery`;
    const recovery = JSON.stringify({
      version: 1,
      token: 'dead-recovery',
      pid: 2_147_483_647,
      processStartIdentity: 'dead-process',
      acquiredAt: new Date().toISOString(),
      repoPath,
    });
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(recoveryPath, recovery);
    await fs.writeFile(lockPath, '{malformed');
    const orphan = `${lockPath}.2147483647.12345678-1234-4234-8234-123456789abc.tmp`;
    await fs.writeFile(orphan, '');
    await expect(
      submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [],
        options: {},
        sourceIdentity: SOURCE_IDENTITY,
      }),
    ).rejects.toThrow('malformed analysis active mutation lock');
    expect(
      await Promise.all([recoveryPath, lockPath].map((file) => fs.readFile(file, 'utf8'))),
    ).toEqual([recovery, '{malformed']);
    expect(await fs.readFile(orphan, 'utf8')).toBe('');
  });

  it('preserves malformed legacy recovery sentinels while refusing mutation', async () => {
    const repoPath = await makeRepo();
    const dir = path.join(repoPath, '.ontoindex', 'analysis-jobs');
    const lockPath = path.join(dir, 'active.mutation.lock');
    const recoveryPath = `${lockPath}.recovery`;
    const malformed = '{"version":1';
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(recoveryPath, malformed);

    await expect(
      submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [],
        options: {},
        sourceIdentity: SOURCE_IDENTITY,
      }),
    ).rejects.toThrow('malformed analysis lock recovery owner');
    await expect(fs.readFile(recoveryPath, 'utf8')).resolves.toBe(malformed);
    await expect(exists(lockPath)).resolves.toBe(false);
  });

  it('does not copy current graph metadata into a completed job', async () => {
    const repoPath = await makeRepo();
    const job = makeJob(repoPath, { status: 'running' });
    await writeJobFixture(job);
    await fs.writeFile(
      path.join(repoPath, '.ontoindex', 'meta.json'),
      JSON.stringify({ generationId: 'unproven-current-generation' }),
    );

    const forgedUpdate: AnalysisJobLifecycleUpdate & {
      generationId: string;
      sourceManifestDigest: string;
    } = {
      status: 'complete',
      completedAt: new Date().toISOString(),
      exitCode: 0,
      generationId: 'forged-generation',
      sourceManifestDigest: 'f'.repeat(64),
    };
    const completed = await completeAnalysisJob(jobFile(job), forgedUpdate);

    expect(completed.generationId).toBeUndefined();
    expect(completed.sourceManifestDigest).toBe(SOURCE_MANIFEST_DIGEST);
    expect(completed.status).toBe('failed');
  });

  it('rejects a missing repository without creating it', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-analysis-job-missing-'));
    tempDirs.push(root);
    const repoPath = path.join(root, 'missing');

    await expect(
      submitAnalysisJob({
        repoPath,
        targetHead: 'head-a',
        command: process.execPath,
        args: [],
        options: {},
      } as Parameters<typeof submitAnalysisJob>[0]),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(repoPath)).rejects.toThrow();
  });

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'rejects a reused pid when the process start identity differs',
    async () => {
      const repoPath = await makeRepo();
      const job = makeJob(repoPath, {
        runnerPid: process.pid,
        runnerProcessStartIdentity: 'not-this-process',
      });
      await writeJobFixture(job);

      await expect(getAnalysisJob(repoPath, job.id)).resolves.toMatchObject({ status: 'failed' });
    },
  );

  it('refuses cancellation with structured evidence when process identity is unavailable', async () => {
    const repoPath = await makeRepo();
    const job = makeJob(repoPath, {
      runnerPid: process.pid,
      runnerProcessStartIdentity: undefined,
    });
    await writeJobFixture(job);
    const kill = vi.spyOn(process, 'kill').mockImplementation(((_pid, signal) => {
      if (signal === 0) return true;
      return true;
    }) as typeof process.kill);

    try {
      await expect(cancelAnalysisJob(repoPath, job.id)).resolves.toMatchObject({
        cancelled: false,
        refusal: {
          reasonCode: 'PROCESS_IDENTITY_UNAVAILABLE',
        },
      });
      expect(kill.mock.calls.some(([, signal]) => signal === 'SIGTERM')).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });

  it('submits after nested untracked content changes without a synchronous source scan', async () => {
    const repoPath = await makeRepo();
    await runGit(repoPath, ['init']);
    const runnerPath = path.join(repoPath, 'runner.mjs');
    await fs.writeFile(
      runnerPath,
      `import fs from 'node:fs/promises';
const file = process.argv[2];
const job = JSON.parse(await fs.readFile(file, 'utf8'));
job.status = 'complete'; job.completedAt = new Date().toISOString();
await fs.writeFile(file, JSON.stringify(job));
`,
    );
    process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = runnerPath;

    const first = await submitAnalysisJob({
      repoPath,
      targetHead: TEST_HEAD,
      command: process.execPath,
      args: [],
      options: {},
      sourceIdentity: SOURCE_IDENTITY,
    });
    await waitFor(async () => {
      const job = await getAnalysisJob(repoPath, first.job.id);
      return job?.status === 'complete' ? job : undefined;
    });

    const nested = path.join(repoPath, 'nested', 'source.ts');
    await fs.mkdir(path.dirname(nested), { recursive: true });
    await fs.writeFile(nested, 'export const value = 1;\n');
    const second = await submitAnalysisJob({
      repoPath,
      targetHead: TEST_HEAD,
      command: process.execPath,
      args: [],
      options: {},
      sourceIdentity: SOURCE_IDENTITY,
    });

    expect(first.job.sourceManifestDigest).toBe(SOURCE_MANIFEST_DIGEST);
    expect(second.job.sourceManifestDigest).toBe(SOURCE_MANIFEST_DIGEST);
  });

  it('submits when an untracked embedded repository is a dirty status entry', async () => {
    const repoPath = await makeRepo();
    await runGit(repoPath, ['init']);
    await fs.mkdir(path.join(repoPath, 'embedded'));
    await runGit(path.join(repoPath, 'embedded'), ['init']);
    process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = await writeCompletingRunner(repoPath);

    const result = await submitAnalysisJob({
      repoPath,
      targetHead: TEST_HEAD,
      command: process.execPath,
      args: [],
      options: {},
      sourceIdentity: SOURCE_IDENTITY,
    });

    expect(result.job.sourceManifestDigest).toBe(SOURCE_MANIFEST_DIGEST);
  });

  it.skipIf(process.platform === 'win32')(
    'submits without following an untracked symlink to a directory',
    async () => {
      const repoPath = await makeRepo();
      await runGit(repoPath, ['init']);
      await fs.mkdir(path.join(repoPath, 'target'));
      await fs.writeFile(path.join(repoPath, 'target', 'inner.ts'), 'export const value = 1;\n');
      await fs.symlink('target', path.join(repoPath, 'link'));
      process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = await writeCompletingRunner(repoPath);

      const result = await submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [],
        options: {},
        sourceIdentity: SOURCE_IDENTITY,
      });

      expect(result.job.sourceManifestDigest).toBe(SOURCE_MANIFEST_DIGEST);
    },
  );

  it('passes validated managed identity to the analyzer and preserves inherited env', async () => {
    const repoPath = await makeRepo();
    const receivedPath = path.join(repoPath, 'received-env.json');
    const analyzerPath = path.join(repoPath, 'capture-env.mjs');
    await fs.writeFile(
      analyzerPath,
      `import fs from 'node:fs/promises';
await fs.writeFile(process.argv[2], JSON.stringify({
  inherited: process.env.ONTOINDEX_TEST_INHERITED_ANALYSIS_ENV,
  jobId: process.env.ONTOINDEX_ANALYSIS_JOB_ID,
  targetHead: process.env.ONTOINDEX_ANALYSIS_TARGET_HEAD,
  optionsDigest: process.env.ONTOINDEX_ANALYSIS_OPTIONS_DIGEST,
  requestedCapabilities: process.env.ONTOINDEX_ANALYSIS_REQUESTED_CAPABILITIES,
  sourceIdentity: process.env.ONTOINDEX_ANALYSIS_SOURCE_IDENTITY,
  sourceManifestDigest: process.env.ONTOINDEX_ANALYSIS_SOURCE_MANIFEST_DIGEST,
  embeddingModelHash: process.env.ONTOINDEX_EMBEDDING_MODEL_HASH,
}));
`,
    );
    process.env.ONTOINDEX_TEST_INHERITED_ANALYSIS_ENV = 'preserved';
    process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = path.resolve(
      'dist/core/analysis/analysis-job-runner.js',
    );

    const submitted = await submitAnalysisJob({
      repoPath,
      targetHead: TEST_HEAD,
      command: process.execPath,
      args: [analyzerPath, receivedPath],
      options: { withEmbeddings: true },
      requestedCapabilities: GRAPH_AND_EMBEDDINGS,
      sourceIdentity: SOURCE_IDENTITY,
    });
    // The analyzer may still be writing; wait until the file parses completely.
    const received = (await waitFor(async () => {
      try {
        return JSON.parse(await fs.readFile(receivedPath, 'utf8')) as Record<string, string>;
      } catch {
        return undefined;
      }
    }, 500)) as Record<string, string>;

    expect(received).toEqual({
      inherited: 'preserved',
      jobId: submitted.job.id,
      targetHead: TEST_HEAD,
      optionsDigest: submitted.job.optionsDigest,
      requestedCapabilities: JSON.stringify(GRAPH_AND_EMBEDDINGS),
      sourceIdentity: SOURCE_IDENTITY,
      sourceManifestDigest: SOURCE_MANIFEST_DIGEST,
      embeddingModelHash: EMBEDDING_MODEL_HASH,
    });
  });

  it.skipIf(process.platform !== 'darwin')(
    'retries an over-budget process with reduced settings',
    async () => {
      const repoPath = await makeRepo();
      const analyzer = path.join(repoPath, 'memory-analyzer.mjs');
      const marker = path.join(repoPath, 'retry.json');
      await fs.writeFile(
        analyzer,
        `import fs from 'node:fs';
if (process.env.ONTOINDEX_EMBED_SUB_BATCH === '1') {
  fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ device: process.env.ONTOINDEX_EMBEDDING_DEVICE, buffer: process.env.ONTOINDEX_LBUG_BUFFER_MB }));
} else {
  const buffer = Buffer.alloc(560 * 1024 * 1024, 1);
  setInterval(() => { if (!buffer[0]) process.exit(1); }, 1000);
}`,
      );
      process.env.ONTOINDEX_ANALYSIS_MEMORY_MB = '512';
      process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = path.resolve(
        'dist/core/analysis/analysis-job-runner.js',
      );
      const submitted = await submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [analyzer],
        options: {},
        sourceIdentity: SOURCE_IDENTITY,
      });
      const result = await waitFor(
        async () => {
          try {
            return JSON.parse(await fs.readFile(marker, 'utf8'));
          } catch {
            return undefined;
          }
        },
        1000,
        20,
      );
      expect(result).toEqual({ device: 'cpu', buffer: '512' });
      await waitFor(
        async () => {
          const job = await getAnalysisJob(repoPath, submitted.job.id);
          return job?.status === 'failed' ? job : undefined;
        },
        1000,
        20,
      );
    },
    30_000,
  );

  it.skipIf(process.platform !== 'darwin')(
    'retries an unexpectedly terminated analyzer',
    async () => {
      const repoPath = await makeRepo();
      const analyzer = path.join(repoPath, 'interrupted.mjs');
      const marker = path.join(repoPath, 'retried');
      await fs.writeFile(
        analyzer,
        `import fs from 'node:fs';
if (process.env.ONTOINDEX_EMBED_SUB_BATCH === '1') fs.writeFileSync(${JSON.stringify(marker)}, 'retried');
else process.kill(process.pid, 'SIGKILL');`,
      );
      process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = path.resolve(
        'dist/core/analysis/analysis-job-runner.js',
      );
      const submitted = await submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [analyzer],
        options: {},
        sourceIdentity: SOURCE_IDENTITY,
      });
      await waitFor(async () => ((await exists(marker)) ? true : undefined), 1000, 20);
      expect(await fs.readFile(marker, 'utf8')).toBe('retried');
      await waitFor(
        async () => {
          const job = await getAnalysisJob(repoPath, submitted.job.id);
          return job?.status === 'failed' ? job : undefined;
        },
        1000,
        20,
      );
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'submits when a dirty status entry is a dangling symlink',
    async () => {
      const repoPath = await makeRepo();
      await runGit(repoPath, ['init']);
      await fs.symlink('missing-target', path.join(repoPath, 'dangling'));
      process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = await writeCompletingRunner(repoPath);

      const result = await submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [],
        options: {},
        sourceIdentity: SOURCE_IDENTITY,
      });

      expect(result.job.sourceManifestDigest).toBe(SOURCE_MANIFEST_DIGEST);
    },
  );

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'does not report cancellation until the analyzer process group exits',
    async () => {
      const repoPath = await makeRepo();
      await runGit(repoPath, ['init']);
      const childPidPath = path.join(repoPath, 'child.pid');
      const analyzerPath = path.join(repoPath, 'analyzer.mjs');
      await fs.writeFile(
        analyzerPath,
        `import { spawn } from 'node:child_process';
import fs from 'node:fs';
 const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)']);
fs.writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));
setInterval(() => {}, 1000);
`,
      );
      process.env.ONTOINDEX_ANALYSIS_JOB_RUNNER_PATH = path.resolve(
        'dist/core/analysis/analysis-job-runner.js',
      );

      const submitted = await submitAnalysisJob({
        repoPath,
        targetHead: TEST_HEAD,
        command: process.execPath,
        args: [analyzerPath],
        options: {},
        sourceIdentity: `commit:${TEST_HEAD}`,
      });
      const running = await waitFor(async () => {
        const job = await getAnalysisJob(repoPath, submitted.job.id);
        return job?.status === 'running' && (await exists(childPidPath)) ? job : undefined;
      }, 300);
      expect(running?.status).toBe('running');

      await cancelAnalysisJob(repoPath, submitted.job.id);
      const immediate = await getAnalysisJob(repoPath, submitted.job.id);
      expect(immediate?.status).toBe('running');

      const cancelled = await waitFor(
        async () => {
          const job = await getAnalysisJob(repoPath, submitted.job.id);
          return job?.status === 'cancelled' ? job : undefined;
        },
        600,
        20,
      );
      expect(cancelled?.status).toBe('cancelled');
      const childPid = Number(await fs.readFile(childPidPath, 'utf8'));
      expect(isAlive(childPid)).toBe(false);
    },
    30_000,
  );
});

async function makeRepo(): Promise<string> {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-analysis-job-'));
  tempDirs.push(repoPath);
  await fs.mkdir(path.join(repoPath, '.ontoindex'));
  return repoPath;
}

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  attempts = 50,
  delayMs = 20,
): Promise<T | undefined> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return undefined;
}

async function writeCompletingRunner(repoPath: string): Promise<string> {
  const runnerPath = path.join(repoPath, 'runner.mjs');
  await fs.writeFile(
    runnerPath,
    `import fs from 'node:fs/promises';
const file = process.argv[2];
const job = JSON.parse(await fs.readFile(file, 'utf8'));
job.status = 'complete'; job.completedAt = new Date().toISOString();
await fs.writeFile(file, JSON.stringify(job));
`,
  );
  return runnerPath;
}

async function exists(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then(
    () => true,
    () => false,
  );
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function terminateProcess(pid: number): Promise<void> {
  process.kill(pid, 'SIGTERM');
  if (await waitFor(async () => (isAlive(pid) ? undefined : true), 100, 50)) return;

  process.kill(pid, 'SIGKILL');
  if (!(await waitFor(async () => (isAlive(pid) ? undefined : true), 100, 50))) {
    throw new Error(`Process ${pid} did not exit during test cleanup`);
  }
}

function requestDigest(
  command: string,
  args: string[],
  options: Record<string, unknown>,
  requestedCapabilities: AnalysisJobRecord['requestedCapabilities'],
  sourceIdentity: string | undefined,
  sourceManifestDigest = SOURCE_MANIFEST_DIGEST,
): string {
  return createHash('sha256')
    .update(
      stableJson({
        args,
        command,
        options,
        requestedCapabilities,
        sourceIdentity: sourceIdentity ?? null,
        sourceManifestDigest,
      }),
    )
    .digest('hex');
}

function makeJob(repoPath: string, overrides: Partial<AnalysisJobRecord>): AnalysisJobRecord {
  const id = '00000000-0000-4000-8000-000000000001';
  return {
    version: 1,
    id,
    status: 'running',
    repoPath,
    targetHead: TEST_HEAD,
    requestedCapabilities: GRAPH_ONLY,
    sourceIdentity: SOURCE_IDENTITY,
    sourceManifestDigest: SOURCE_MANIFEST_DIGEST,
    optionsDigest: 'e'.repeat(64),
    command: process.execPath,
    args: [],
    logPath: path.join(repoPath, '.ontoindex', 'analysis-jobs', `${id}.log`),
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
    .join(',')}}`;
}

function submitAnalysisJob(
  input: Omit<SubmitAnalysisJobInput, 'requestedCapabilities' | 'sourceManifestDigest'> &
    Partial<Pick<SubmitAnalysisJobInput, 'requestedCapabilities' | 'sourceManifestDigest'>>,
) {
  return submitAnalysisJobCore({
    ...input,
    requestedCapabilities: input.requestedCapabilities ?? GRAPH_ONLY,
    sourceManifestDigest: input.sourceManifestDigest ?? SOURCE_MANIFEST_DIGEST,
  });
}

function jobFile(job: AnalysisJobRecord): string {
  return path.join(job.repoPath, '.ontoindex', 'analysis-jobs', `${job.id}.json`);
}

async function writeJobFixture(job: AnalysisJobRecord): Promise<void> {
  const dir = path.join(job.repoPath, '.ontoindex', 'analysis-jobs');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${job.id}.json`), JSON.stringify(job));
  await fs.writeFile(path.join(dir, 'active'), job.id);
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  const { execFile } = await import('node:child_process');
  await new Promise<void>((resolve, reject) => {
    execFile('git', args, { cwd }, (error) => (error ? reject(error) : resolve()));
  });
}
