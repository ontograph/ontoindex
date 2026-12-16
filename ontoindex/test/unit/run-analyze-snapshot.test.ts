import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import type { PipelineOptions } from '../../src/core/ingestion/pipeline.js';
import { readParserDiagnosticsPage } from '../../src/core/ingestion/parser-diagnostics.js';
import {
  ScopeRetentionStage,
  type ScopeRetentionRequest,
} from '../../src/core/ingestion/pipeline-phases/scope-retention-stage.js';

const { embeddingPipelineMocks } = vi.hoisted(() => ({
  embeddingPipelineMocks: {
    runEmbeddingPipeline: vi.fn().mockResolvedValue({ vectorIndexReady: true }),
    batchInsertEmbeddings: vi.fn().mockResolvedValue(undefined),
    verifyPersistedEmbeddingRows: vi.fn().mockResolvedValue(undefined),
    createVectorIndex: vi.fn().mockResolvedValue(true),
    EMBEDDING_TEXT_VERSION: 'v2',
  },
}));

const { execFileTextMock } = vi.hoisted(() => ({
  execFileTextMock: vi.fn().mockResolvedValue(''),
}));

const { workingTreeMatchesHeadMock } = vi.hoisted(() => ({
  workingTreeMatchesHeadMock: vi.fn(),
}));

const { repoManagerGenerationMockState } = vi.hoisted(() => ({
  repoManagerGenerationMockState: {
    canonicalGenerationId: null as string | null,
  },
}));

const { managedAnalysisCoordinatorMocks } = vi.hoisted(() => ({
  managedAnalysisCoordinatorMocks: {
    claimManagedAnalysisAnalyzer: vi.fn().mockResolvedValue({}),
    beginManagedAnalysisPublication: vi.fn().mockResolvedValue({}),
    commitManagedAnalysisPublication: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock('../../src/core/ingestion/pipeline.js', () => ({
  runPipelineFromRepo: vi.fn(),
}));

vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
  initLbug: vi.fn().mockResolvedValue(undefined),
  loadGraphToLbug: vi.fn().mockResolvedValue(undefined),
  getLbugStats: vi.fn().mockResolvedValue({ nodes: 3, edges: 2 }),
  executeQuery: vi.fn().mockResolvedValue([]),
  executeWithReusedStatement: vi.fn(),
  countCachedEmbeddings: vi.fn().mockResolvedValue(0),
  streamCachedEmbeddings: vi.fn().mockResolvedValue(0),
  createFTSIndex: vi.fn().mockResolvedValue(undefined),
  closeLbug: vi.fn().mockResolvedValue(undefined),
  fetchExistingEmbeddingHashes: vi
    .fn()
    .mockResolvedValue(new Map<string, { contentHash: string }>()),
  loadCachedEmbeddings: vi.fn().mockResolvedValue({
    embeddingNodeIds: new Set(),
    embeddings: [],
  }),
}));

vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as any),
    createIndexGeneration: vi.fn(async (...args: unknown[]) => {
      const stagedGeneration = await (actual as any).createIndexGeneration(...args);
      return repoManagerGenerationMockState.canonicalGenerationId
        ? {
            ...stagedGeneration,
            generationId: repoManagerGenerationMockState.canonicalGenerationId,
          }
        : stagedGeneration;
    }),
    loadMeta: vi.fn().mockResolvedValue(null),
    saveMeta: vi.fn().mockResolvedValue(undefined),
    registerRepo: vi.fn().mockResolvedValue('snapshot-test'),
    addToGitignore: vi.fn().mockResolvedValue(undefined),
    cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  };
});

vi.mock('../../src/storage/git.js', () => ({
  getCurrentCommit: vi.fn().mockReturnValue('abc123'),
  hasGitDir: vi.fn().mockReturnValue(true),
  getInferredRepoName: vi.fn().mockReturnValue('snapshot-test'),
}));

vi.mock('../../src/cli/ai-context.js', () => ({
  generateAIContextFiles: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/core/search/bm25-index.js', () => ({
  FTS_INDEXES: [
    { table: 'File', indexName: 'file_fts', properties: ['name', 'content'] },
    { table: 'Function', indexName: 'function_fts', properties: ['name', 'content'] },
  ],
}));

vi.mock('../../src/core/embeddings/embedding-pipeline.js', () => embeddingPipelineMocks);

vi.mock('../../src/core/process/exec-file.js', () => ({
  execFileText: execFileTextMock,
}));

vi.mock('../../src/core/analyze-delta.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/analyze-delta.js')>()),
  workingTreeMatchesHead: workingTreeMatchesHeadMock,
}));

vi.mock('../../src/core/analysis/analysis-coordinator.js', () => managedAnalysisCoordinatorMocks);

import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import {
  createFTSIndex,
  executeQuery,
  executeWithReusedStatement,
  countCachedEmbeddings,
  streamCachedEmbeddings,
  getLbugStats,
  initLbug,
  loadGraphToLbug,
  loadCachedEmbeddings,
} from '../../src/core/lbug/lbug-adapter.js';
import { fetchExistingEmbeddingHashes } from '../../src/core/lbug/lbug-adapter.js';
import {
  loadSidecarStoreState,
  MARKDOWN_DOCUMENT_ANALYZER_ID,
} from '../../src/core/ingestion/enrichment/index.js';
import {
  activateIndexGeneration,
  addToGitignore,
  createIndexGeneration,
  loadMeta,
  registerRepo,
  saveMeta,
} from '../../src/storage/repo-manager.js';
import { getCurrentCommit } from '../../src/storage/git.js';
import {
  readAnalysisPublicationReceipt,
  type ManagedAnalysisContext,
} from '../../src/core/analysis/analysis-publication-receipt.js';
import { generateAIContextFiles } from '../../src/cli/ai-context.js';
import {
  computeSourceManifest,
  sourceManifestDigest,
} from '../../src/core/indexing/source-manifest.js';
import {
  beginManagedAnalysisPublication,
  claimManagedAnalysisAnalyzer,
  commitManagedAnalysisPublication,
} from '../../src/core/analysis/analysis-coordinator.js';

const runPipelineMock = runPipelineFromRepo as unknown as ReturnType<typeof vi.fn>;
const createFTSIndexMock = createFTSIndex as unknown as ReturnType<typeof vi.fn>;
const executeQueryMock = executeQuery as unknown as ReturnType<typeof vi.fn>;
const executeWithReusedStatementMock = executeWithReusedStatement as unknown as ReturnType<
  typeof vi.fn
>;
const countCachedEmbeddingsMock = countCachedEmbeddings as unknown as ReturnType<typeof vi.fn>;
const streamCachedEmbeddingsMock = streamCachedEmbeddings as unknown as ReturnType<typeof vi.fn>;
const getLbugStatsMock = getLbugStats as unknown as ReturnType<typeof vi.fn>;
const loadGraphToLbugMock = loadGraphToLbug as unknown as ReturnType<typeof vi.fn>;
const fetchExistingEmbeddingHashesMock = fetchExistingEmbeddingHashes as unknown as ReturnType<
  typeof vi.fn
>;
const loadCachedEmbeddingsMock = loadCachedEmbeddings as unknown as ReturnType<typeof vi.fn>;
const loadMetaMock = loadMeta as unknown as ReturnType<typeof vi.fn>;
const saveMetaMock = saveMeta as unknown as ReturnType<typeof vi.fn>;
const getCurrentCommitMock = getCurrentCommit as unknown as ReturnType<typeof vi.fn>;
const addToGitignoreMock = addToGitignore as unknown as ReturnType<typeof vi.fn>;
const claimManagedAnalysisAnalyzerMock = claimManagedAnalysisAnalyzer as unknown as ReturnType<
  typeof vi.fn
>;
const beginManagedAnalysisPublicationMock =
  beginManagedAnalysisPublication as unknown as ReturnType<typeof vi.fn>;
const commitManagedAnalysisPublicationMock =
  commitManagedAnalysisPublication as unknown as ReturnType<typeof vi.fn>;
const generateAIContextFilesMock = vi.mocked(generateAIContextFiles);

const MANAGED_TARGET_HEAD = 'a'.repeat(40);
const MANAGED_OPTIONS_DIGEST = 'b'.repeat(64);
const MANAGED_SOURCE_IDENTITY = `commit:${MANAGED_TARGET_HEAD}`;
const managedStatusMock = vi.fn().mockResolvedValue('');

function isManagedStatusCall(
  command: string,
  args: string[],
  options: { timeoutMs?: number; maxBuffer?: number | null },
): boolean {
  return (
    command === 'git' &&
    args.length === 3 &&
    args[0] === 'status' &&
    args[1] === '--porcelain=v1' &&
    args[2] === '--untracked-files=all' &&
    options.timeoutMs === 5_000 &&
    options.maxBuffer === null
  );
}

function managedStatusCalls() {
  return execFileTextMock.mock.calls.filter(([command, args, options]) =>
    isManagedStatusCall(command, args, options),
  );
}

async function managedAnalysisContext(
  repoDir: string,
  jobId: string,
  embeddings = false,
): Promise<ManagedAnalysisContext> {
  const manifest = await computeSourceManifest(repoDir, {
    includePaths: [],
    pipelineProfile: 'full',
  });
  return {
    jobId,
    targetHead: MANAGED_TARGET_HEAD,
    optionsDigest: MANAGED_OPTIONS_DIGEST,
    sourceIdentity: MANAGED_SOURCE_IDENTITY,
    sourceManifestDigest: sourceManifestDigest(manifest),
    requestedCapabilities: {
      version: 1,
      graph: true,
      graphCapabilities: ['symbols'],
      embeddings,
      embeddingModelHash: embeddings ? 'managed-test-model' : null,
    },
  };
}

async function prepareActiveVectorGeneration(repoDir: string) {
  const storagePath = path.join(repoDir, '.ontoindex');
  const previous = await createIndexGeneration(storagePath, 'existing-vector-generation');
  await fs.writeFile(previous.lbugPath, 'existing vector database');
  const previousMeta = {
    generationId: previous.generationId,
    lastCommit: 'previous-commit',
    model_hash: 'managed-test-model',
    pipelineProfile: 'full',
    includePaths: [],
    stats: { embeddings: 1 },
  };
  await fs.writeFile(previous.metaPath, JSON.stringify(previousMeta));
  await fs.writeFile(previous.snapshotPath, '{}');
  await activateIndexGeneration(storagePath, previous);
  loadMetaMock.mockResolvedValue(previousMeta as any);
  vi.mocked(createIndexGeneration).mockClear();
  return {
    storagePath,
    previous,
    currentPath: path.join(storagePath, 'current'),
    previousTarget: await fs.readlink(path.join(storagePath, 'current')),
  };
}

function useMatchingEmbeddingIdentity(identity: string): () => void {
  const keys = [
    'ONTOINDEX_EMBEDDING_MODEL_HASH',
    'ONTOINDEX_EMBEDDING_REVISION',
    'ONTOINDEX_EMBEDDING_URL',
    'ONTOINDEX_EMBEDDING_MODEL',
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.ONTOINDEX_EMBEDDING_MODEL_HASH = identity;
  delete process.env.ONTOINDEX_EMBEDDING_REVISION;
  delete process.env.ONTOINDEX_EMBEDDING_URL;
  delete process.env.ONTOINDEX_EMBEDDING_MODEL;
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

describe('runFullAnalysis snapshot persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repoManagerGenerationMockState.canonicalGenerationId = null;
    vi.mocked(initLbug).mockReset().mockResolvedValue(undefined);
    countCachedEmbeddingsMock.mockReset().mockResolvedValue(0);
    streamCachedEmbeddingsMock.mockReset().mockResolvedValue(0);
    createFTSIndexMock.mockReset().mockResolvedValue(undefined);
    embeddingPipelineMocks.runEmbeddingPipeline.mockResolvedValue({ vectorIndexReady: true });
    embeddingPipelineMocks.batchInsertEmbeddings.mockResolvedValue(undefined);
    embeddingPipelineMocks.createVectorIndex.mockReset().mockResolvedValue(true);
    loadCachedEmbeddingsMock.mockReset().mockResolvedValue({
      embeddingNodeIds: new Set(),
      embeddings: [],
    });
    loadMetaMock.mockResolvedValue(null);
    getLbugStatsMock.mockResolvedValue({ nodes: 3, edges: 2 });
    getCurrentCommitMock.mockReturnValue('abc123');
    workingTreeMatchesHeadMock.mockReset().mockResolvedValue({
      clean: true,
      changedPathCount: 0,
      changedPaths: [],
    });
    managedStatusMock.mockReset().mockResolvedValue('');
    execFileTextMock
      .mockReset()
      .mockImplementation((command, args, options) =>
        isManagedStatusCall(command, args, options) ? managedStatusMock() : Promise.resolve(''),
      );
    claimManagedAnalysisAnalyzerMock.mockResolvedValue({});
    beginManagedAnalysisPublicationMock.mockResolvedValue({});
    commitManagedAnalysisPublicationMock.mockResolvedValue({});
  });

  it('requires force=true for managed analysis', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);

      await expect(
        runFullAnalysis(
          repoDir,
          {
            managedAnalysis: await managedAnalysisContext(repoDir, 'managed-job-force'),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow('Managed analysis requires force=true.');
      expect(runPipelineMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('refuses managed publication when the current HEAD differs from the target', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      getCurrentCommitMock.mockReturnValue('c'.repeat(40));

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            managedAnalysis: await managedAnalysisContext(repoDir, 'managed-job-head'),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow(
        'Managed analysis target HEAD does not match the current repository HEAD before analysis.',
      );
      expect(runPipelineMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('refuses a dirty managed worktree before analysis starts', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      managedStatusMock.mockResolvedValueOnce(' M source.ts\n');

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            managedAnalysis: await managedAnalysisContext(repoDir, 'managed-job-dirty-input'),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow('Managed analysis requires a clean Git worktree before analysis.');
      expect(runPipelineMock).not.toHaveBeenCalled();
      expect(addToGitignoreMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('refuses managed publication when the worktree becomes dirty during analysis', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      managedStatusMock.mockResolvedValueOnce('').mockResolvedValueOnce('?? generated-source.ts\n');
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            managedAnalysis: await managedAnalysisContext(repoDir, 'managed-job-dirty-publication'),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow('Managed analysis requires a clean Git worktree before publication.');
      expect(runPipelineMock).toHaveBeenCalledTimes(1);
      expect(managedStatusCalls()).toHaveLength(2);
      await expect(
        readAnalysisPublicationReceipt(
          path.join(repoDir, '.ontoindex', 'current'),
          'managed-job-dirty-publication',
        ),
      ).resolves.toBeNull();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('refuses managed publication when HEAD changes during analysis', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      getCurrentCommitMock
        .mockReturnValueOnce(MANAGED_TARGET_HEAD)
        .mockReturnValueOnce(MANAGED_TARGET_HEAD)
        .mockReturnValueOnce(MANAGED_TARGET_HEAD)
        .mockReturnValueOnce('c'.repeat(40));
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            managedAnalysis: await managedAnalysisContext(repoDir, 'managed-job-head-publication'),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow(
        'Managed analysis target HEAD does not match the current repository HEAD before publication.',
      );
      expect(runPipelineMock).toHaveBeenCalledTimes(1);
      expect(managedStatusCalls()).toHaveLength(1);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('requires an enabled embedding path when managed analysis requests embeddings', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            managedAnalysis: await managedAnalysisContext(
              repoDir,
              'managed-job-embeddings-disabled',
              true,
            ),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow(
        'Managed analysis requested embeddings, but no embedding analysis option was enabled.',
      );
      expect(runPipelineMock).not.toHaveBeenCalled();
      expect(execFileTextMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('refuses managed publication when required embeddings are absent', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            embeddings: true,
            managedAnalysis: await managedAnalysisContext(
              repoDir,
              'managed-job-embeddings-absent',
              true,
            ),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow(
        'Managed analysis requested embeddings, but no embeddings were successfully published.',
      );
      expect(embeddingPipelineMocks.runEmbeddingPipeline).toHaveBeenCalledTimes(1);
      expect(managedStatusCalls()).toHaveLength(1);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('fails closed on cached-vector read errors before changing the active generation', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-cache-read-'));
    const restoreEnv = useMatchingEmbeddingIdentity('managed-test-model');
    const createdSpools: string[] = [];
    const realMkdtemp = fs.mkdtemp.bind(fs) as (...args: any[]) => Promise<string>;
    const mkdtempSpy = vi.spyOn(fs, 'mkdtemp').mockImplementation((async (
      prefix: any,
      options?: any,
    ) => {
      const directory = await realMkdtemp(prefix, options);
      if (String(prefix).includes('ontoindex-embedding-cache-')) createdSpools.push(directory);
      return directory;
    }) as typeof fs.mkdtemp);
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      const active = await prepareActiveVectorGeneration(repoDir);
      countCachedEmbeddingsMock.mockResolvedValueOnce(1);
      streamCachedEmbeddingsMock.mockRejectedValueOnce(new Error('cache stream failed'));

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            embeddings: true,
            managedAnalysis: await managedAnalysisContext(repoDir, 'managed-cache-read', true),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow('cache stream failed');

      expect(runPipelineMock).not.toHaveBeenCalled();
      expect(await fs.readlink(active.currentPath)).toBe(active.previousTarget);
      expect(await fs.readdir(path.join(active.storagePath, 'generations'))).toEqual([
        active.previous.generationId,
      ]);
      expect(createdSpools).toHaveLength(1);
      await expect(fs.stat(createdSpools[0])).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      mkdtempSpy.mockRestore();
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('fails closed on cached-vector insert errors and discards the staged generation', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-cache-insert-'));
    const restoreEnv = useMatchingEmbeddingIdentity('managed-test-model');
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      const active = await prepareActiveVectorGeneration(repoDir);
      const { EMBEDDING_DIMS } = await import('../../src/core/lbug/schema.js');
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'Function:cached',
        label: 'Function',
        properties: { name: 'cached', filePath: 'fixture.ts', content: 'return 1;' } as any,
      });
      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        usedWorkerPool: false,
      });
      countCachedEmbeddingsMock.mockResolvedValueOnce(1);
      streamCachedEmbeddingsMock.mockImplementationOnce(
        async (visit: (row: unknown) => unknown) => {
          await visit({
            nodeId: 'Function:cached',
            chunkIndex: 0,
            startLine: 1,
            endLine: 1,
            embedding: Array(EMBEDDING_DIMS).fill(0.25),
            contentHash: 'same-content',
          });
          return 1;
        },
      );
      embeddingPipelineMocks.batchInsertEmbeddings.mockRejectedValueOnce(
        new Error('cached embedding insert failed'),
      );

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            embeddings: true,
            managedAnalysis: await managedAnalysisContext(repoDir, 'managed-cache-insert', true),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow('cached embedding insert failed');

      expect(createIndexGeneration).toHaveBeenCalledTimes(1);
      const staged = await vi.mocked(createIndexGeneration).mock.results[0].value;
      await expect(fs.stat(staged.generationPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readlink(active.currentPath)).toBe(active.previousTarget);
      expect(await fs.readdir(path.join(active.storagePath, 'generations'))).toEqual([
        active.previous.generationId,
      ]);
      expect(saveMetaMock).not.toHaveBeenCalled();
      expect(registerRepo).not.toHaveBeenCalled();
    } finally {
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('fails closed when vector-index creation fails and keeps the active generation', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-vector-index-'));
    const restoreEnv = useMatchingEmbeddingIdentity('managed-test-model');
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      const active = await prepareActiveVectorGeneration(repoDir);
      const { EMBEDDING_DIMS } = await import('../../src/core/lbug/schema.js');
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'Function:cached',
        label: 'Function',
        properties: { name: 'cached', filePath: 'fixture.ts', content: 'return 1;' } as any,
      });
      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        usedWorkerPool: false,
      });
      countCachedEmbeddingsMock.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
      streamCachedEmbeddingsMock.mockImplementationOnce(
        async (visit: (row: unknown) => unknown) => {
          await visit({
            nodeId: 'Function:cached',
            chunkIndex: 0,
            startLine: 1,
            endLine: 1,
            embedding: Array(EMBEDDING_DIMS).fill(0.25),
            contentHash: 'same-content',
          });
          return 1;
        },
      );
      executeQueryMock.mockImplementation(async (cypher: string) =>
        cypher.includes('RETURN count(n) AS cnt') ? [{ cnt: 50_001 }] : [],
      );
      embeddingPipelineMocks.createVectorIndex.mockResolvedValueOnce(false);

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            embeddings: true,
            managedAnalysis: await managedAnalysisContext(repoDir, 'managed-vector-index', true),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow('Could not create vector index for restored embeddings');

      expect(embeddingPipelineMocks.createVectorIndex).toHaveBeenCalledTimes(1);
      expect(await fs.readlink(active.currentPath)).toBe(active.previousTarget);
      expect(await fs.readdir(path.join(active.storagePath, 'generations'))).toEqual([
        active.previous.generationId,
      ]);
      expect(saveMetaMock).not.toHaveBeenCalled();
      expect(registerRepo).not.toHaveBeenCalled();
    } finally {
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('publishes a managed receipt through the active generation', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);
      repoManagerGenerationMockState.canonicalGenerationId = 'canonical-staged-generation';

      await runFullAnalysis(
        repoDir,
        {
          force: true,
          managedAnalysis: await managedAnalysisContext(repoDir, 'managed-job-published'),
        },
        { onProgress: vi.fn() },
      );

      const receipt = await readAnalysisPublicationReceipt(
        path.join(repoDir, '.ontoindex', 'current'),
        'managed-job-published',
      );
      expect(receipt).toMatchObject({
        version: 1,
        jobId: 'managed-job-published',
        repoPath: repoDir,
        targetHead: MANAGED_TARGET_HEAD,
        optionsDigest: MANAGED_OPTIONS_DIGEST,
        sourceIdentity: MANAGED_SOURCE_IDENTITY,
        requestedCapabilities: {
          version: 1,
          graph: true,
          graphCapabilities: ['symbols'],
          embeddings: false,
          embeddingModelHash: null,
        },
        analyzerContractVersion: 'ontoindex-source-manifest-v1',
      });
      expect(receipt?.generationId).toBe('canonical-staged-generation');
      await expect(fs.readlink(path.join(repoDir, '.ontoindex', 'current'))).resolves.toBe(
        path.join('generations', 'canonical-staged-generation'),
      );
      expect(receipt?.sourceManifestDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(Number.isFinite(Date.parse(receipt?.publishedAt ?? ''))).toBe(true);
      expect(claimManagedAnalysisAnalyzerMock).toHaveBeenCalledWith(
        repoDir,
        expect.objectContaining({ jobId: 'managed-job-published' }),
      );
      expect(beginManagedAnalysisPublicationMock).toHaveBeenCalledWith(
        repoDir,
        expect.objectContaining({ jobId: 'managed-job-published' }),
      );
      expect(commitManagedAnalysisPublicationMock).toHaveBeenCalledWith(
        repoDir,
        expect.objectContaining({ jobId: 'managed-job-published' }),
        'canonical-staged-generation',
        expect.stringMatching(/^[0-9a-f]{64}$/),
      );
      expect(managedStatusCalls()).toEqual([
        [
          'git',
          ['status', '--porcelain=v1', '--untracked-files=all'],
          { cwd: repoDir, timeoutMs: 5_000, maxBuffer: null },
        ],
        [
          'git',
          ['status', '--porcelain=v1', '--untracked-files=all'],
          { cwd: repoDir, timeoutMs: 5_000, maxBuffer: null },
        ],
      ]);
      expect(addToGitignoreMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('publishes a dirty worktree bound to its submission-time manifest', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      execFileTextMock.mockResolvedValue(' M fixture.ts\n');
      const managedAnalysis = await managedAnalysisContext(repoDir, 'managed-job-worktree');
      managedAnalysis.sourceIdentity = `worktree:${managedAnalysis.sourceManifestDigest}`;
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, { force: true, managedAnalysis }, { onProgress: vi.fn() });

      const receipt = await readAnalysisPublicationReceipt(
        path.join(repoDir, '.ontoindex', 'current'),
        'managed-job-worktree',
      );
      expect(receipt).toMatchObject({
        sourceIdentity: managedAnalysis.sourceIdentity,
        sourceManifestDigest: managedAnalysis.sourceManifestDigest,
      });
      expect(commitManagedAnalysisPublicationMock).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('rejects a source mutation during publication ownership acquisition before activation', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      const sourcePath = path.join(repoDir, 'fixture.ts');
      await fs.writeFile(sourcePath, 'export const value = 1;\n');
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      execFileTextMock.mockResolvedValue(' M fixture.ts\n');
      const managedAnalysis = await managedAnalysisContext(repoDir, 'managed-job-late-mutation');
      managedAnalysis.sourceIdentity = `worktree:${managedAnalysis.sourceManifestDigest}`;
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);
      beginManagedAnalysisPublicationMock.mockImplementationOnce(async () => {
        await fs.writeFile(sourcePath, 'export const value = 2;\n');
        return {};
      });

      await expect(
        runFullAnalysis(repoDir, { force: true, managedAnalysis }, { onProgress: vi.fn() }),
      ).rejects.toThrow(/manifest/i);

      expect(beginManagedAnalysisPublicationMock).toHaveBeenCalledTimes(1);
      expect(commitManagedAnalysisPublicationMock).not.toHaveBeenCalled();
      await expect(
        readAnalysisPublicationReceipt(
          path.join(repoDir, '.ontoindex', 'current'),
          'managed-job-late-mutation',
        ),
      ).resolves.toBeNull();
      await expect(fs.lstat(path.join(repoDir, '.ontoindex', 'current'))).rejects.toThrow();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('does not publish or activate when managed publication ownership is fenced', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);
      beginManagedAnalysisPublicationMock.mockRejectedValueOnce(
        new Error('Managed analysis attempt was fenced.'),
      );

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            managedAnalysis: await managedAnalysisContext(repoDir, 'managed-job-fenced'),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow('Managed analysis attempt was fenced.');
      expect(commitManagedAnalysisPublicationMock).not.toHaveBeenCalled();

      await expect(
        readAnalysisPublicationReceipt(
          path.join(repoDir, '.ontoindex', 'current'),
          'managed-job-fenced',
        ),
      ).resolves.toBeNull();
      await expect(fs.lstat(path.join(repoDir, '.ontoindex', 'current'))).rejects.toThrow();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('rolls back activation when managed publication commit is fenced', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-managed-'));
    try {
      getCurrentCommitMock.mockReturnValue(MANAGED_TARGET_HEAD);
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);
      repoManagerGenerationMockState.canonicalGenerationId = 'failed-publication-generation';
      commitManagedAnalysisPublicationMock.mockRejectedValueOnce(
        new Error('Managed analysis publication commit was fenced.'),
      );

      await expect(
        runFullAnalysis(
          repoDir,
          {
            force: true,
            managedAnalysis: await managedAnalysisContext(repoDir, 'managed-job-commit-fenced'),
          },
          { onProgress: vi.fn() },
        ),
      ).rejects.toThrow('Managed analysis publication commit was fenced.');

      await expect(fs.lstat(path.join(repoDir, '.ontoindex', 'current'))).rejects.toThrow();
      await expect(fs.lstat(path.join(repoDir, '.ontoindex', 'lbug'))).rejects.toThrow();
      await expect(
        fs.lstat(path.join(repoDir, '.ontoindex', 'generations', 'failed-publication-generation')),
      ).resolves.toBeDefined();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('writes snapshot.json for graph_diff after a successful analyze', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'func:login',
        label: 'Function',
        properties: { name: 'login', filePath: 'src/auth.ts' } as any,
      });
      graph.addNode({
        id: 'func:validate',
        label: 'Function',
        properties: { name: 'validate', filePath: 'src/auth.ts' } as any,
      });
      graph.addNode({
        id: 'file:auth',
        label: 'File',
        properties: { name: 'auth.ts', filePath: 'src/auth.ts' } as any,
      });
      graph.addRelationship({
        id: 'rel:login-validate',
        sourceId: 'func:login',
        targetId: 'func:validate',
        type: 'CALLS',
        confidence: 1,
        reason: 'direct',
      });
      graph.addRelationship({
        id: 'rel:file-login',
        sourceId: 'file:auth',
        targetId: 'func:login',
        type: 'CONTAINS',
        confidence: 1,
        reason: 'contains',
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockImplementation(async (query: string) => {
        if (query.includes(`MATCH (a)-[r:CodeRelation]->(b)`)) {
          return [
            {
              sourceId: 'func:login',
              targetId: 'func:validate',
            },
          ];
        }
        if (query.includes(`MATCH (n)`)) {
          return [
            { id: 'file:auth', filePath: 'src/auth.ts' },
            { id: 'func:login', filePath: 'src/auth.ts' },
            { id: 'func:validate', filePath: 'src/auth.ts' },
          ];
        }
        if (query.includes(`MATCH (e:${'Embeddings'})`)) {
          return [];
        }
        return [];
      });

      const result = await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() });
      expect(result.repoPath).toBe(repoDir);

      const snapshotRaw = await fs.readFile(
        path.join(repoDir, '.ontoindex', 'snapshot.json'),
        'utf8',
      );
      const snapshot = JSON.parse(snapshotRaw);
      expect(snapshot.lastCommit).toBe('abc123');
      expect(typeof snapshot.savedAt).toBe('string');
      expect(snapshot.calleesMap).toEqual({
        'func:login': ['func:validate'],
      });
      expect(snapshot.fileToSymbols['src/auth.ts']).toEqual([
        'file:auth',
        'func:login',
        'func:validate',
      ]);
      expect(createFTSIndexMock).toHaveBeenCalledTimes(2);
      expect(createFTSIndexMock).toHaveBeenNthCalledWith(1, 'File', 'file_fts', [
        'name',
        'content',
      ]);
      expect(createFTSIndexMock).toHaveBeenNthCalledWith(2, 'Function', 'function_fts', [
        'name',
        'content',
      ]);
      await expect(
        fs.stat(path.join(repoDir, '.ontoindex', 'analysis-checkpoint.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  describe('when the FTS extension is unavailable', () => {
    async function analyzeWithFtsError(error: Error, logs: string[]) {
      const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-fts-'));
      try {
        const graph = createKnowledgeGraph();
        graph.addNode({
          id: 'file:auth',
          label: 'File',
          properties: { name: 'auth.ts', filePath: 'src/auth.ts' } as any,
        });
        graph.addNode({
          id: 'func:login',
          label: 'Function',
          properties: { name: 'login', filePath: 'src/auth.ts' } as any,
        });
        runPipelineMock.mockResolvedValue({
          graph,
          repoPath: repoDir,
          totalFileCount: 1,
          communityResult: undefined,
          processResult: undefined,
          usedWorkerPool: false,
        });
        executeQueryMock.mockResolvedValue([]);
        createFTSIndexMock.mockReset().mockRejectedValue(error);
        return await runFullAnalysis(
          repoDir,
          {},
          { onProgress: vi.fn(), onLog: (message: string) => logs.push(message) },
        );
      } finally {
        await fs.rm(repoDir, { recursive: true, force: true });
      }
    }

    it('FTS-A publishes without full-text indexes, logs how to enable them, and stops trying', async () => {
      const logs: string[] = [];
      const result = await analyzeWithFtsError(
        new Error('FTS extension unavailable; cannot create full-text index File:file_fts.'),
        logs,
      );
      expect(result.repoPath).toBeTruthy();
      expect(createFTSIndexMock).toHaveBeenCalledTimes(1);
      expect(logs.some((line) => line.includes('ONTOINDEX_ALLOW_EXTENSION_INSTALL=1'))).toBe(true);
    });

    it('FTS-B still fails analysis on any other full-text index error', async () => {
      await expect(analyzeWithFtsError(new Error('disk full'), [])).rejects.toThrow('disk full');
    });
  });

  it('passes the symbols profile through and records symbols-only metadata', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'func:lookup',
        label: 'Function',
        properties: { name: 'lookup', filePath: 'src/lookup.ts' } as any,
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, { profile: 'symbols' }, { onProgress: vi.fn() });

      expect(runPipelineMock).toHaveBeenCalledWith(
        repoDir,
        expect.any(Function),
        expect.objectContaining({
          profile: 'symbols',
          onTelemetry: expect.any(Function),
        }),
      );
      expect(saveMetaMock).toHaveBeenCalledWith(
        expect.stringContaining(path.join(repoDir, '.ontoindex', 'generations', '.staging-')),
        expect.objectContaining({
          indexMode: 'symbols-only',
          pipelineProfile: 'symbols',
          skippedPhases: expect.arrayContaining(['cross-file', 'communities', 'processes']),
          capabilities: {
            symbols: true,
            impact: 'degraded',
            processes: false,
          },
        }),
      );
      await expect(
        fs.stat(path.join(repoDir, '.ontoindex', 'analysis-checkpoint.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('collects internal degradation telemetry without writing a normal-run checkpoint', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() });

      expect(runPipelineMock).toHaveBeenCalledWith(
        repoDir,
        expect.any(Function),
        expect.objectContaining({ onTelemetry: expect.any(Function) }),
      );
      await expect(
        fs.stat(path.join(repoDir, '.ontoindex', 'analysis-checkpoint.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('passes embedding checkpoint options and incremental hash source to pipeline', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    const restoreEnv = useMatchingEmbeddingIdentity('managed-test-model');
    try {
      await prepareActiveVectorGeneration(repoDir);
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockImplementation(async () => []);
      const { EMBEDDING_DIMS } = await import('../../src/core/lbug/schema.js');
      countCachedEmbeddingsMock.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      streamCachedEmbeddingsMock.mockImplementationOnce(
        async (visit: (row: unknown) => unknown) => {
          await visit({
            nodeId: 'Function:cached',
            chunkIndex: 0,
            startLine: 1,
            endLine: 1,
            embedding: Array(EMBEDDING_DIMS).fill(0.25),
            contentHash: 'same-content',
          });
          return 1;
        },
      );

      await runFullAnalysis(
        repoDir,
        {
          embeddings: true,
        },
        { onProgress: vi.fn() },
      );

      expect(fetchExistingEmbeddingHashesMock).toHaveBeenCalledTimes(1);
      expect(embeddingPipelineMocks.runEmbeddingPipeline).toHaveBeenCalledTimes(1);

      const embeddingCall = embeddingPipelineMocks.runEmbeddingPipeline.mock.calls.at(-1);
      expect(embeddingCall?.[6]).toBeInstanceOf(Map);
      expect(embeddingCall?.[9]).toMatchObject({
        path: expect.stringContaining(path.join(repoDir, '.ontoindex', 'generations', '.staging-')),
        embeddingTextVersion: 'v2',
        modelHash: 'managed-test-model',
        headCommit: 'abc123',
        repoPath: repoDir,
        verifyCompleteness: true,
      });
    } finally {
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('refuses to reuse cached embeddings from a different pinned revision', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-revision-mismatch-'));
    const previousRevision = process.env.ONTOINDEX_EMBEDDING_REVISION;
    const previousUrl = process.env.ONTOINDEX_EMBEDDING_URL;
    const previousModel = process.env.ONTOINDEX_EMBEDDING_MODEL;
    process.env.ONTOINDEX_EMBEDDING_REVISION = 'revision-b';
    delete process.env.ONTOINDEX_EMBEDDING_URL;
    delete process.env.ONTOINDEX_EMBEDDING_MODEL;
    try {
      loadMetaMock.mockResolvedValue({
        lastCommit: 'previous-commit',
        embedding_revision: 'revision-a',
        stats: { embeddings: 3 },
      });

      await expect(
        runFullAnalysis(repoDir, { embeddings: true }, { onProgress: vi.fn() }),
      ).rejects.toThrow('Embedding revision mismatch');

      expect(loadCachedEmbeddingsMock).not.toHaveBeenCalled();
      expect(runPipelineMock).not.toHaveBeenCalled();
    } finally {
      if (previousRevision === undefined) delete process.env.ONTOINDEX_EMBEDDING_REVISION;
      else process.env.ONTOINDEX_EMBEDDING_REVISION = previousRevision;
      if (previousUrl === undefined) delete process.env.ONTOINDEX_EMBEDDING_URL;
      else process.env.ONTOINDEX_EMBEDDING_URL = previousUrl;
      if (previousModel === undefined) delete process.env.ONTOINDEX_EMBEDDING_MODEL;
      else process.env.ONTOINDEX_EMBEDDING_MODEL = previousModel;
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('checks embedding identity before returning a current index with vectors', async () => {
    const repoDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gn-run-analyze-current-embedding-revision-'),
    );
    const restoreEnv = useMatchingEmbeddingIdentity('managed-test-model');
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      process.env.ONTOINDEX_EMBEDDING_REVISION = 'revision-b';
      const sourceManifest = await computeSourceManifest(repoDir, {
        includePaths: [],
        pipelineProfile: 'full',
      });
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'abc123',
        pipelineProfile: 'full',
        includePaths: [],
        sourceManifest,
        parserEvidence: {
          version: 1,
          parseErrorCount: 0,
          parseErrorFiles: [],
          truncated: false,
        },
        embedding_revision: 'revision-a',
        stats: { embeddings: 1 },
      } as any);

      await expect(
        runFullAnalysis(repoDir, { embeddings: true }, { onProgress: vi.fn() }),
      ).rejects.toThrow('Embedding revision mismatch');

      expect(runPipelineMock).not.toHaveBeenCalled();
      expect(registerRepo).not.toHaveBeenCalled();
    } finally {
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('rejects current vectors with a revision but no indexed model identity', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-missing-model-hash-'));
    const restoreEnv = useMatchingEmbeddingIdentity('managed-test-model');
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      process.env.ONTOINDEX_EMBEDDING_REVISION = 'revision-a';
      const sourceManifest = await computeSourceManifest(repoDir, {
        includePaths: [],
        pipelineProfile: 'full',
      });
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'abc123',
        pipelineProfile: 'full',
        includePaths: [],
        sourceManifest,
        parserEvidence: {
          version: 1,
          parseErrorCount: 0,
          parseErrorFiles: [],
          truncated: false,
        },
        embedding_revision: 'revision-a',
        stats: { embeddings: 1 },
      } as any);

      await expect(
        runFullAnalysis(repoDir, { embeddings: true }, { onProgress: vi.fn() }),
      ).rejects.toThrow('Embedding model identity is missing from index metadata');

      expect(runPipelineMock).not.toHaveBeenCalled();
      expect(registerRepo).not.toHaveBeenCalled();
    } finally {
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('checks actual vector rows before reusing metadata that reports zero embeddings', async () => {
    const repoDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gn-run-analyze-zero-count-with-vectors-'),
    );
    const restoreEnv = useMatchingEmbeddingIdentity('managed-test-model');
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      await prepareActiveVectorGeneration(repoDir);
      process.env.ONTOINDEX_EMBEDDING_REVISION = 'revision-a';
      const sourceManifest = await computeSourceManifest(repoDir, {
        includePaths: [],
        pipelineProfile: 'full',
      });
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'abc123',
        pipelineProfile: 'full',
        includePaths: [],
        sourceManifest,
        parserEvidence: {
          version: 1,
          parseErrorCount: 0,
          parseErrorFiles: [],
          truncated: false,
        },
        embedding_revision: 'revision-a',
        stats: { embeddings: 0 },
      } as any);
      countCachedEmbeddingsMock.mockResolvedValueOnce(1);

      await expect(
        runFullAnalysis(repoDir, { embeddings: true }, { onProgress: vi.fn() }),
      ).rejects.toThrow('metadata records zero embeddings but the active vector table contains 1');

      expect(countCachedEmbeddingsMock).toHaveBeenCalledTimes(1);
      expect(registerRepo).not.toHaveBeenCalled();
      expect(runPipelineMock).not.toHaveBeenCalled();
    } finally {
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('allows explicit embedding generation for a confirmed-empty index with a different model hash', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-empty-model-change-'));
    const restoreEnv = useMatchingEmbeddingIdentity('new-model-hash');
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      await prepareActiveVectorGeneration(repoDir);
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'previous-commit',
        model_hash: 'old-model-hash',
        pipelineProfile: 'full',
        includePaths: [],
        stats: { embeddings: 0 },
      } as any);
      countCachedEmbeddingsMock.mockResolvedValue(0);

      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'section:docs',
        label: 'Section',
        properties: { name: 'Docs', filePath: 'fixture.ts', content: '# Docs' } as any,
      });
      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockImplementation(async (query: string) => {
        if (query.includes('RETURN count(n) AS cnt')) return [{ cnt: 1 }];
        if (query.includes('RETURN count(e) AS cnt')) return [{ cnt: 1 }];
        return [];
      });

      await runFullAnalysis(repoDir, { force: true, embeddings: true }, { onProgress: vi.fn() });

      expect(countCachedEmbeddingsMock).toHaveBeenCalledTimes(2);
      expect(streamCachedEmbeddingsMock).not.toHaveBeenCalled();
      expect(embeddingPipelineMocks.runEmbeddingPipeline).toHaveBeenCalledTimes(1);
    } finally {
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('fails closed when zero-count metadata hides actual rows before changing model', async () => {
    const repoDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gn-run-analyze-zero-count-hidden-vectors-'),
    );
    const restoreEnv = useMatchingEmbeddingIdentity('new-model-hash');
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      await prepareActiveVectorGeneration(repoDir);
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'previous-commit',
        model_hash: 'old-model-hash',
        pipelineProfile: 'full',
        includePaths: [],
        stats: { embeddings: 0 },
      } as any);
      countCachedEmbeddingsMock.mockResolvedValueOnce(1);

      await expect(
        runFullAnalysis(repoDir, { force: true, embeddings: true }, { onProgress: vi.fn() }),
      ).rejects.toThrow('metadata records zero embeddings but the active vector table contains 1');

      expect(countCachedEmbeddingsMock).toHaveBeenCalledTimes(1);
      expect(runPipelineMock).not.toHaveBeenCalled();
      expect(embeddingPipelineMocks.runEmbeddingPipeline).not.toHaveBeenCalled();
    } finally {
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('does not reject an empty current index for an unrelated configured revision', async () => {
    const repoDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gn-run-analyze-empty-embedding-revision-'),
    );
    const restoreEnv = useMatchingEmbeddingIdentity('managed-test-model');
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      await prepareActiveVectorGeneration(repoDir);
      process.env.ONTOINDEX_EMBEDDING_REVISION = 'revision-b';
      const sourceManifest = await computeSourceManifest(repoDir, {
        includePaths: [],
        pipelineProfile: 'full',
      });
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'abc123',
        pipelineProfile: 'full',
        includePaths: [],
        sourceManifest,
        parserEvidence: {
          version: 1,
          parseErrorCount: 0,
          parseErrorFiles: [],
          truncated: false,
        },
        embedding_revision: 'revision-b',
        stats: { embeddings: 0 },
      } as any);

      const result = await runFullAnalysis(repoDir, { embeddings: true }, { onProgress: vi.fn() });

      expect(result.alreadyUpToDate).toBeUndefined();
      expect(runPipelineMock).toHaveBeenCalled();
    } finally {
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('keeps a legacy index with a matching row digest but reports unverified completeness', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-legacy-proof-'));
    const restoreEnv = useMatchingEmbeddingIdentity('managed-test-model');
    try {
      await fs.writeFile(path.join(repoDir, 'fixture.ts'), 'export const value = 1;\n');
      await prepareActiveVectorGeneration(repoDir);
      const sourceManifest = await computeSourceManifest(repoDir, {
        includePaths: [],
        pipelineProfile: 'full',
      });
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'abc123',
        pipelineProfile: 'full',
        includePaths: [],
        sourceManifest,
        parserEvidence: { version: 1, parseErrorCount: 0, parseErrorFiles: [], truncated: false },
        model_hash: 'managed-test-model',
        embeddingVectorIndexDigest: 'sha256:legacy',
        stats: { embeddings: 2 },
      } as any);
      const onLog = vi.fn();
      const result = await runFullAnalysis(
        repoDir,
        { embeddings: true },
        { onProgress: vi.fn(), onLog },
      );
      expect(result.alreadyUpToDate).toBe(true);
      expect(result.embeddingLifecycle?.completeness).toBe('legacy-unverified');
      expect(embeddingPipelineMocks.verifyPersistedEmbeddingRows).toHaveBeenCalledWith(
        expect.any(Function),
        2,
        'sha256:legacy',
      );
      expect(onLog).toHaveBeenCalledWith(expect.stringContaining('legacy index'));
      expect(runPipelineMock).not.toHaveBeenCalled();
    } finally {
      restoreEnv();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('passes normalized include paths through and records scoped metadata', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      await fs.mkdir(path.join(repoDir, 'sc'), { recursive: true });
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'func:lookup',
        label: 'Function',
        properties: { name: 'lookup', filePath: 'sc/source.cxx' } as any,
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, { includePaths: ['sc'] }, { onProgress: vi.fn() });

      expect(runPipelineMock).toHaveBeenCalledWith(
        repoDir,
        expect.any(Function),
        expect.objectContaining({
          includePaths: ['sc/'],
        }),
      );
      expect(saveMetaMock).toHaveBeenCalledWith(
        expect.stringContaining(path.join(repoDir, '.ontoindex', 'generations', '.staging-')),
        expect.objectContaining({
          includePaths: ['sc/'],
        }),
      );
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('does not reuse an up-to-date index when include scope changes', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      await fs.mkdir(path.join(repoDir, 'sc'), { recursive: true });
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'abc123',
        indexedAt: new Date().toISOString(),
        includePaths: ['svl/'],
        stats: { files: 1 },
      });
      const graph = createKnowledgeGraph();
      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      const result = await runFullAnalysis(
        repoDir,
        { includePaths: ['sc'] },
        { onProgress: vi.fn() },
      );

      expect(result.alreadyUpToDate).toBeUndefined();
      expect(runPipelineMock).toHaveBeenCalled();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('does not reuse an up-to-date index when the requested pipeline profile changes', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'abc123',
        indexedAt: new Date().toISOString(),
        pipelineProfile: 'full',
        stats: { files: 1 },
      });
      const graph = createKnowledgeGraph();
      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      const result = await runFullAnalysis(
        repoDir,
        { profile: 'symbols' },
        { onProgress: vi.fn() },
      );

      expect(result.alreadyUpToDate).toBeUndefined();
      expect(runPipelineMock).toHaveBeenCalledWith(
        repoDir,
        expect.any(Function),
        expect.objectContaining({ profile: 'symbols' }),
      );
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it.each([0, 2, 1005])('persists bounded parser evidence for %s failed paths', async (count) => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-parser-evidence-'));
    try {
      runPipelineMock.mockImplementation(
        async (_repoPath: string, _onProgress: unknown, options?: PipelineOptions) => {
          const files = Array.from({ length: count }, (_, i) => `src/bad${i}.ts`);
          for (const filePath of files) {
            options?.onFileDiagnostic?.({
              kind: 'parse-error',
              filePath,
              reason: 'tree-sitter parse error',
              phase: 'parse',
            });
          }
          options?.onTelemetry?.({
            event: 'parse-error-files',
            phaseName: 'parsing',
            parseErrorCount: count,
            parseErrorFiles: [...files, ...files.slice(0, 1)],
          } as Parameters<NonNullable<PipelineOptions['onTelemetry']>>[0]);
          return { graph: createKnowledgeGraph(), repoPath: repoDir, totalFileCount: count };
        },
      );
      executeQueryMock.mockResolvedValue([]);
      await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() });
      const meta = saveMetaMock.mock.calls[0][1];
      expect(meta.parserEvidence).toEqual({
        version: 1,
        parseErrorCount: count,
        parseErrorFiles: Array.from(
          { length: Math.min(count, 1000) },
          (_, i) => `src/bad${i}.ts`,
        ).sort(),
        truncated: count > 1000,
      });
      expect(meta.parserDiagnostics).toMatchObject({
        complete: true,
        parseErrorCount: count,
        degradedEntryCount: 0,
      });
      const generationPath = path.join(repoDir, '.ontoindex', 'generations', meta.generationId);
      const diagnosticsPage = await readParserDiagnosticsPage(
        generationPath,
        meta.generationId,
        meta.parserDiagnostics,
        { kind: 'parse-error', limit: 100 },
      );
      expect(diagnosticsPage).toMatchObject({ total: count, returned: Math.min(count, 100) });
      expect(diagnosticsPage.items[0]?.filePath).toBe(count > 0 ? 'src/bad0.ts' : undefined);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it.each([
    undefined,
    { version: 1 },
    { version: 1, parseErrorCount: -1, parseErrorFiles: [], truncated: false },
    { version: 1, parseErrorCount: 0.5, parseErrorFiles: [], truncated: false },
    { version: 1, parseErrorCount: 0, parseErrorFiles: ['bad.ts'], truncated: false },
  ])(
    'regenerates absent or malformed parser evidence %j despite a matching source manifest',
    async (parserEvidence) => {
      const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-parser-legacy-'));
      try {
        await fs.writeFile(path.join(repoDir, 'good.ts'), 'export const good = 1;');
        loadMetaMock.mockResolvedValue({
          repoPath: repoDir,
          lastCommit: 'abc123',
          indexedAt: new Date().toISOString(),
          pipelineProfile: 'full',
          parserEvidence,
          sourceManifest: await computeSourceManifest(repoDir, {
            includePaths: [],
            pipelineProfile: 'full',
          }),
        });
        runPipelineMock.mockResolvedValue({
          graph: createKnowledgeGraph(),
          repoPath: repoDir,
          totalFileCount: 1,
        });
        executeQueryMock.mockResolvedValue([]);
        const result = await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() });
        expect(result.alreadyUpToDate).toBeUndefined();
        expect(runPipelineMock).toHaveBeenCalledOnce();
        expect(saveMetaMock.mock.calls[0][1].parserEvidence).toEqual({
          version: 1,
          parseErrorCount: 0,
          parseErrorFiles: [],
          truncated: false,
        });
      } finally {
        await fs.rm(repoDir, { recursive: true, force: true });
      }
    },
  );

  it('reuses valid parser evidence with a matching source manifest', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-parser-valid-'));
    try {
      await fs.writeFile(path.join(repoDir, 'good.ts'), 'export const good = 1;');
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'abc123',
        indexedAt: new Date().toISOString(),
        pipelineProfile: 'full',
        parserEvidence: {
          version: 1,
          parseErrorCount: 0,
          parseErrorFiles: [],
          truncated: false,
        },
        sourceManifest: await computeSourceManifest(repoDir, {
          includePaths: [],
          pipelineProfile: 'full',
        }),
      });
      const result = await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() });
      expect(result.alreadyUpToDate).toBe(true);
      expect(runPipelineMock).not.toHaveBeenCalled();
      expect(saveMetaMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('records degraded file telemetry and grouped aggregates in metadata', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      runPipelineMock.mockImplementation(
        async (_repoPath: string, _onProgress: unknown, options?: PipelineOptions) => {
          options?.onTelemetry?.({
            event: 'scan-degraded-files',
            phaseName: 'scan',
            elapsedMs: 10,
            rssBytes: 0,
            heapUsedBytes: 0,
            heapTotalBytes: 0,
            heapLimitBytes: 0,
            graphNodes: 0,
            graphRelationships: 0,
            degradedReason: 'scan-file-size-cap',
            degradedFiles: [
              {
                filePath: 'sc/huge.bin',
                reason: 'file exceeds scan file-size cap',
              },
              {
                filePath: 'sc/huge2.bin',
                reason: 'file exceeds scan file-size cap',
              },
              {
                filePath: 'sc/huge.py',
                reason: 'file exceeds scan file-size cap',
              },
            ],
          });
          return {
            graph,
            repoPath: repoDir,
            totalFileCount: 0,
            communityResult: undefined,
            processResult: undefined,
            usedWorkerPool: false,
          };
        },
      );
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, { profile: 'symbols' }, { onProgress: vi.fn() });

      expect(saveMetaMock).toHaveBeenCalledWith(
        expect.stringContaining(path.join(repoDir, '.ontoindex', 'generations', '.staging-')),
        expect.objectContaining({
          degradedFiles: [
            {
              filePath: 'sc/huge.bin',
              reason: 'file exceeds scan file-size cap',
              phase: 'scan',
              language: 'unknown',
            },
            {
              filePath: 'sc/huge2.bin',
              reason: 'file exceeds scan file-size cap',
              phase: 'scan',
              language: 'unknown',
            },
            {
              filePath: 'sc/huge.py',
              reason: 'file exceeds scan file-size cap',
              phase: 'scan',
              language: 'python',
            },
          ],
          degradedFileAggregates: {
            sampledDegradedCount: 3,
            groups: [
              {
                cause: 'file exceeds scan file-size cap',
                phase: 'scan',
                language: 'unknown',
                count: 2,
              },
              {
                cause: 'file exceeds scan file-size cap',
                phase: 'scan',
                language: 'python',
                count: 1,
              },
            ],
            omittedGroupCount: 0,
          },
        }),
      );
      // No duplicate nested sample list: the top-level degradedFiles carries it.
      const savedMeta = saveMetaMock.mock.calls[0][1] as {
        degradedFileAggregates: { sampleFiles?: unknown };
      };
      expect(savedMeta.degradedFileAggregates.sampleFiles).toBeUndefined();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('persists lightweight parser fallback as degraded source coverage', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      await fs.writeFile(path.join(repoDir, 'source.ts'), 'export const value = 1;\n');
      runPipelineMock.mockImplementation(
        async (_repoPath: string, _onProgress: unknown, options?: PipelineOptions) => {
          options?.onTelemetry?.({
            event: 'parse-degraded-files',
            phaseName: 'parse',
            elapsedMs: 10,
            rssBytes: 0,
            heapUsedBytes: 0,
            heapTotalBytes: 0,
            heapLimitBytes: 0,
            graphNodes: 0,
            graphRelationships: 0,
            degradedReason: 'parser-lightweight-fallback',
            degradedAction: 'lightweight-fallback',
            degradedFileCount: 1,
            degradedFiles: [
              {
                filePath: 'source.ts',
                reason: 'full AST extraction unavailable; using lightweight fallback',
              },
            ],
          });
          options?.onFileDiagnostic?.({
            kind: 'degraded',
            filePath: 'source.ts',
            reason: 'full AST extraction unavailable; using lightweight fallback',
            phase: 'parse',
          });
          return {
            graph: createKnowledgeGraph(),
            repoPath: repoDir,
            totalFileCount: 1,
            usedWorkerPool: false,
          };
        },
      );

      await runFullAnalysis(repoDir, { profile: 'symbols' }, { onProgress: vi.fn() });

      expect(saveMetaMock).toHaveBeenCalledWith(
        expect.stringContaining(path.join(repoDir, '.ontoindex', 'generations', '.staging-')),
        expect.objectContaining({
          sourceManifest: expect.objectContaining({ coverage: 'degraded' }),
          degradedFiles: [
            {
              filePath: 'source.ts',
              reason: 'full AST extraction unavailable; using lightweight fallback',
              phase: 'parse',
              language: 'typescript',
            },
          ],
        }),
      );
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('persists bounded relationship distributions that sum to the total', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'func:a',
        label: 'Function',
        properties: { name: 'a', filePath: 'src/a.ts' } as any,
      });
      graph.addNode({
        id: 'func:b',
        label: 'Function',
        properties: { name: 'b', filePath: 'src/a.ts' } as any,
      });
      graph.addNode({
        id: 'file:a',
        label: 'File',
        properties: { name: 'a.ts', filePath: 'src/a.ts' } as any,
      });
      graph.addRelationship({
        id: 'rel:call-strong',
        sourceId: 'func:a',
        targetId: 'func:b',
        type: 'CALLS',
        confidence: 0.9,
        reason: 'direct',
      });
      graph.addRelationship({
        id: 'rel:call-weak',
        sourceId: 'func:b',
        targetId: 'func:a',
        type: 'CALLS',
        confidence: 0.6,
        reason: 'weak',
      });
      graph.addRelationship({
        id: 'rel:contains',
        sourceId: 'file:a',
        targetId: 'func:a',
        type: 'CONTAINS',
        confidence: 0.4,
        reason: 'contains',
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() });

      const savedMeta = saveMetaMock.mock.calls[0][1] as {
        relationshipDistributions: {
          totalRelationships: number;
          byType: Array<{ type: string; count: number }>;
          byProvenance: { extracted: number; inferred: number; ambiguous: number };
        };
      };
      const dist = savedMeta.relationshipDistributions;
      expect(dist.totalRelationships).toBe(3);
      expect(dist.byType).toEqual([
        { type: 'CALLS', count: 2 },
        { type: 'CONTAINS', count: 1 },
      ]);
      expect(dist.byProvenance).toEqual({ extracted: 1, inferred: 1, ambiguous: 1 });

      const typeSum = dist.byType.reduce((sum, entry) => sum + entry.count, 0);
      const bandSum =
        dist.byProvenance.extracted + dist.byProvenance.inferred + dist.byProvenance.ambiguous;
      expect(typeSum).toBe(dist.totalRelationships);
      expect(bandSum).toBe(dist.totalRelationships);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('writes empty relationship distributions for a graph with no relationships', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'file:a',
        label: 'File',
        properties: { name: 'a.ts', filePath: 'src/a.ts' } as any,
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() });

      const savedMeta = saveMetaMock.mock.calls[0][1] as {
        relationshipDistributions: unknown;
      };
      expect(savedMeta.relationshipDistributions).toEqual({
        totalRelationships: 0,
        byType: [],
        byProvenance: { extracted: 0, inferred: 0, ambiguous: 0 },
      });
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('reads legacy meta without relationshipDistributions and writes the new field', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      // Legacy meta: an index built before this field existed. A different
      // commit forces a rebuild so the existing meta is consumed as a reader,
      // proving legacy readers/inputs tolerate the absent aggregate field.
      loadMetaMock.mockResolvedValue({
        repoPath: repoDir,
        lastCommit: 'legacy-commit',
        indexedAt: new Date().toISOString(),
        stats: { files: 1, nodes: 1, edges: 0 },
      });
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'func:a',
        label: 'Function',
        properties: { name: 'a', filePath: 'src/a.ts' } as any,
      });
      graph.addNode({
        id: 'func:b',
        label: 'Function',
        properties: { name: 'b', filePath: 'src/a.ts' } as any,
      });
      graph.addRelationship({
        id: 'rel:a-b',
        sourceId: 'func:a',
        targetId: 'func:b',
        type: 'CALLS',
        confidence: 0.9,
        reason: 'direct',
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() });

      const savedMeta = saveMetaMock.mock.calls[0][1] as {
        relationshipDistributions: { totalRelationships: number };
      };
      expect(savedMeta.relationshipDistributions.totalRelationships).toBe(1);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('normalizes variable-size reasons into a single stable cause group', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      runPipelineMock.mockImplementation(
        async (_repoPath: string, _onProgress: unknown, options?: PipelineOptions) => {
          options?.onTelemetry?.({
            event: 'scan-degraded-files',
            phaseName: 'scan',
            elapsedMs: 10,
            rssBytes: 0,
            heapUsedBytes: 0,
            heapTotalBytes: 0,
            heapLimitBytes: 0,
            graphNodes: 0,
            graphRelationships: 0,
            degradedReason: 'scan-file-size-cap',
            degradedFiles: [
              { filePath: 'a.py', reason: 'file exceeds scan file-size cap (1024 bytes)' },
              { filePath: 'b.py', reason: 'file exceeds scan file-size cap (999999 bytes)' },
              { filePath: 'c.py', reason: 'file exceeds scan file-size cap (42 bytes)' },
            ],
          });
          return {
            graph,
            repoPath: repoDir,
            totalFileCount: 0,
            communityResult: undefined,
            processResult: undefined,
            usedWorkerPool: false,
          };
        },
      );
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, { profile: 'symbols' }, { onProgress: vi.fn() });

      const savedMeta = saveMetaMock.mock.calls[0][1] as {
        degradedFileAggregates: {
          sampledDegradedCount: number;
          groups: Array<{ cause: string; count: number }>;
          omittedGroupCount: number;
        };
      };
      expect(savedMeta.degradedFileAggregates.sampledDegradedCount).toBe(3);
      expect(savedMeta.degradedFileAggregates.groups).toEqual([
        {
          cause: 'file exceeds scan file-size cap (N bytes)',
          phase: 'scan',
          language: 'python',
          count: 3,
        },
      ]);
      expect(savedMeta.degradedFileAggregates.omittedGroupCount).toBe(0);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('dedupes a path degraded across phases and caps persisted samples', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      runPipelineMock.mockImplementation(
        async (_repoPath: string, _onProgress: unknown, options?: PipelineOptions) => {
          // 150 scan-degraded files; the first also reappears in the parse phase.
          options?.onTelemetry?.({
            event: 'scan-degraded-files',
            phaseName: 'scan',
            elapsedMs: 10,
            rssBytes: 0,
            heapUsedBytes: 0,
            heapTotalBytes: 0,
            heapLimitBytes: 0,
            graphNodes: 0,
            graphRelationships: 0,
            degradedReason: 'scan-file-size-cap',
            degradedFiles: Array.from({ length: 150 }, (_v, i) => ({
              filePath: `src/file${i}.py`,
              reason: 'file exceeds scan file-size cap',
            })),
          });
          options?.onTelemetry?.({
            event: 'parse-degraded-files',
            phaseName: 'parse',
            elapsedMs: 20,
            rssBytes: 0,
            heapUsedBytes: 0,
            heapTotalBytes: 0,
            heapLimitBytes: 0,
            graphNodes: 0,
            graphRelationships: 0,
            degradedReason: 'parse-quarantine',
            degradedFileCount: 1,
            degradedFiles: [{ filePath: 'src/file0.py', reason: 'parse quarantine' }],
          });
          options?.onFileDiagnostic?.({
            kind: 'degraded',
            filePath: 'src/file0.py',
            reason: 'parse quarantine',
            phase: 'parse',
          });
          return {
            graph,
            repoPath: repoDir,
            totalFileCount: 0,
            communityResult: undefined,
            processResult: undefined,
            usedWorkerPool: false,
          };
        },
      );
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, { profile: 'symbols' }, { onProgress: vi.fn() });

      const savedMeta = saveMetaMock.mock.calls[0][1] as {
        degradedFiles: unknown[];
        degradedFileAggregates: {
          sampledDegradedCount: number;
          groups: Array<{ phase: string; count: number }>;
        };
      };
      // First-seen phase wins for a duplicate path (scan before parse).
      expect(savedMeta.degradedFileAggregates.sampledDegradedCount).toBe(150);
      // Persisted samples are capped at 100.
      expect(savedMeta.degradedFiles).toHaveLength(100);
      const scanGroup = savedMeta.degradedFileAggregates.groups.find((g) => g.phase === 'scan');
      expect(scanGroup?.count).toBe(150);
      expect(savedMeta.degradedFileAggregates.groups.some((g) => g.phase === 'parse')).toBe(false);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('bounds persisted groups to top-N and records the omitted count', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      runPipelineMock.mockImplementation(
        async (_repoPath: string, _onProgress: unknown, options?: PipelineOptions) => {
          // 25 distinct non-numeric causes -> 25 distinct groups (> DEGRADED_GROUP_LIMIT of 20).
          options?.onTelemetry?.({
            event: 'scan-degraded-files',
            phaseName: 'scan',
            elapsedMs: 10,
            rssBytes: 0,
            heapUsedBytes: 0,
            heapTotalBytes: 0,
            heapLimitBytes: 0,
            graphNodes: 0,
            graphRelationships: 0,
            degradedReason: 'scan-file-size-cap',
            degradedFiles: Array.from({ length: 25 }, (_v, i) => ({
              filePath: `src/file${i}.py`,
              reason: `cause variant ${String.fromCharCode(65 + i)}`,
            })),
          });
          return {
            graph,
            repoPath: repoDir,
            totalFileCount: 0,
            communityResult: undefined,
            processResult: undefined,
            usedWorkerPool: false,
          };
        },
      );
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, { profile: 'symbols' }, { onProgress: vi.fn() });

      const savedMeta = saveMetaMock.mock.calls[0][1] as {
        degradedFileAggregates: {
          sampledDegradedCount: number;
          groups: unknown[];
          omittedGroupCount: number;
        };
      };
      expect(savedMeta.degradedFileAggregates.sampledDegradedCount).toBe(25);
      expect(savedMeta.degradedFileAggregates.groups).toHaveLength(20);
      expect(savedMeta.degradedFileAggregates.omittedGroupCount).toBe(5);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('leaves an analysis checkpoint for diagnostic-profile failure after a parse chunk', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      runPipelineMock.mockImplementation(
        async (_repoPath: string, _onProgress: unknown, options?: PipelineOptions) => {
          const telemetryBase = {
            rssBytes: 0,
            heapUsedBytes: 0,
            heapTotalBytes: 0,
            heapLimitBytes: 0,
          };
          options?.onTelemetry?.({
            ...telemetryBase,
            event: 'parse-plan',
            phaseName: 'parse',
            elapsedMs: 10,
            graphNodes: 4,
            graphRelationships: 3,
            chunkCount: 2,
            totalParseableFiles: 4,
            totalParseableBytes: 512,
            usedWorkerPool: true,
          });
          options?.onTelemetry?.({
            ...telemetryBase,
            event: 'parse-chunk-end',
            phaseName: 'parse',
            elapsedMs: 20,
            durationMs: 8,
            graphNodes: 7,
            graphRelationships: 5,
            chunkIndex: 1,
            chunkCount: 2,
            chunkFiles: 2,
            chunkBytes: 256,
            firstFilePath: 'src/a.ts',
            lastFilePath: 'src/b.ts',
            usedWorkerPool: true,
          });
          throw new Error('simulated interrupt');
        },
      );

      await expect(
        runFullAnalysis(repoDir, { profile: 'symbols' }, { onProgress: vi.fn() }),
      ).rejects.toThrow('simulated interrupt');

      const checkpointRaw = await fs.readFile(
        path.join(repoDir, '.ontoindex', 'analysis-checkpoint.json'),
        'utf8',
      );
      const checkpoint = JSON.parse(checkpointRaw);
      expect(checkpoint).toMatchObject({
        version: 1,
        status: 'failed',
        repoPath: '.',
        currentCommit: 'abc123',
        phase: 'parse',
        phaseStatus: 'failed',
        failure: {
          phase: 'parse',
          message: 'simulated interrupt',
        },
        stats: {
          graphNodes: 7,
          graphRelationships: 5,
          totalParseableFiles: 4,
          totalParseableBytes: 512,
          usedWorkerPool: true,
        },
      });
      expect(checkpoint.note).toContain('not a complete OntoIndex index');
      expect(checkpoint.completedParseChunks).toEqual([
        expect.objectContaining({
          chunkIndex: 1,
          chunkCount: 2,
          chunkFiles: 2,
          chunkBytes: 256,
          durationMs: 8,
          firstFilePath: 'src/a.ts',
          lastFilePath: 'src/b.ts',
          graphNodes: 7,
          graphRelationships: 5,
        }),
      ]);
      await expect(fs.stat(path.join(repoDir, '.ontoindex', 'meta.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('does not leave an analysis checkpoint for normal full-analysis failure', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      runPipelineMock.mockImplementation(
        async (_repoPath: string, _onProgress: unknown, options?: PipelineOptions) => {
          options?.onTelemetry?.({
            event: 'parse-plan',
            phaseName: 'parse',
            elapsedMs: 10,
            rssBytes: 0,
            heapUsedBytes: 0,
            heapTotalBytes: 0,
            heapLimitBytes: 0,
            graphNodes: 1,
            graphRelationships: 0,
          });
          throw new Error('full analyze failed');
        },
      );

      await expect(runFullAnalysis(repoDir, {}, { onProgress: vi.fn() })).rejects.toThrow(
        'full analyze failed',
      );

      await expect(
        fs.stat(path.join(repoDir, '.ontoindex', 'analysis-checkpoint.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('removes staging after database initialization fails and preserves the active generation', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const storagePath = path.join(repoDir, '.ontoindex');
      const previous = await createIndexGeneration(storagePath, 'previous-generation');
      await fs.writeFile(previous.lbugPath, 'previous graph');
      await fs.writeFile(previous.metaPath, '{"generationId":"previous-generation"}');
      await fs.writeFile(previous.snapshotPath, 'previous snapshot');
      await activateIndexGeneration(storagePath, previous);
      const currentPath = path.join(storagePath, 'current');
      const previousTarget = await fs.readlink(currentPath);
      vi.mocked(createIndexGeneration).mockClear();
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      const initializationError = new Error('database initialization failed');
      vi.mocked(initLbug)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(initializationError);

      await expect(runFullAnalysis(repoDir, {}, { onProgress: vi.fn() })).rejects.toBe(
        initializationError,
      );

      expect(createIndexGeneration).toHaveBeenCalledTimes(1);
      const staged = await vi.mocked(createIndexGeneration).mock.results[0].value;
      expect(initLbug).toHaveBeenCalledWith(staged.lbugPath);
      await expect(fs.stat(staged.generationPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readdir(path.join(storagePath, 'generations'))).toEqual([
        'previous-generation',
      ]);
      expect(await fs.readlink(currentPath)).toBe(previousTarget);
      expect(await fs.readFile(path.join(storagePath, 'lbug'), 'utf8')).toBe('previous graph');
      expect(await fs.readFile(path.join(storagePath, 'meta.json'), 'utf8')).toBe(
        '{"generationId":"previous-generation"}',
      );
      expect(await fs.readFile(path.join(storagePath, 'snapshot.json'), 'utf8')).toBe(
        'previous snapshot',
      );
      expect(loadGraphToLbugMock).not.toHaveBeenCalled();
      expect(saveMetaMock).not.toHaveBeenCalled();
      expect(registerRepo).not.toHaveBeenCalled();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it.each([
    'success',
    'pipeline failure',
    'database failure',
    'progress failure',
    'writer cleanup failure',
    'opt-out',
  ])('owns the retained candidate within the index generation: %s', async (outcome) => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-retention-'));
    const request: ScopeRetentionRequest = {
      deadline: Date.now() + 60_000,
      artifactAllowance: { remainingBytes: 4 * 1024 * 1024 },
    };
    const initialAllowance = request.artifactAllowance.remainingBytes;
    const failure = new Error(`retention ${outcome}`);
    let retainedStage: ScopeRetentionStage | undefined;
    let restoreWriterFaults: (() => void) | undefined;
    try {
      await fs.writeFile(path.join(repoDir, 'one.ts'), 'export const one = 1;');
      const storagePath = path.join(repoDir, '.ontoindex');
      const previous = await createIndexGeneration(storagePath, 'previous-retention-generation');
      await fs.writeFile(previous.lbugPath, 'previous graph');
      await fs.writeFile(previous.metaPath, '{"generationId":"previous-retention-generation"}');
      await fs.writeFile(previous.snapshotPath, 'previous snapshot');
      await activateIndexGeneration(storagePath, previous);
      const previousTarget = await fs.readlink(path.join(storagePath, 'current'));
      loadMetaMock.mockResolvedValue({
        lastCommit: outcome === 'success' ? 'abc123' : 'previous-commit',
        generationId: previous.generationId,
        pipelineProfile: 'full',
        includePaths: [],
        sourceManifest: await computeSourceManifest(repoDir, {
          includePaths: [],
          pipelineProfile: 'full',
        }),
        stats: { nodes: 0, edges: 0 },
      });
      vi.mocked(createIndexGeneration).mockClear();
      executeQueryMock.mockResolvedValue([]);
      const graph = createKnowledgeGraph();
      const node = {
        id: 'File:one.ts',
        label: 'File' as const,
        properties: { name: 'one.ts', filePath: 'one.ts' },
      };
      graph.addNode(node);
      runPipelineMock.mockImplementation(
        async (_repoPath: string, _onProgress: unknown, pipelineOptions?: PipelineOptions) => {
          if (outcome === 'opt-out') {
            expect(pipelineOptions?.scopeRetention).toBeUndefined();
            expect(createIndexGeneration).toHaveBeenCalledTimes(1);
          } else {
            expect(createIndexGeneration).toHaveBeenCalledTimes(1);
            const retention = pipelineOptions!.scopeRetention!;
            const stage = (retainedStage = new ScopeRetentionStage(retention));
            try {
              stage.reconcile(['one.ts']);
              expect(stage.captureGraphNode(node)).toBe(true);
              stage.markGraphNodesCaptured();
              stage.markGraphRelationshipsCaptured();
              await retention.consume(stage);
              if (outcome === 'pipeline failure') throw failure;
            } finally {
              await stage.dispose();
            }
          }
          return {
            graph,
            repoPath: repoDir,
            totalFileCount: 1,
            usedWorkerPool: false,
          };
        },
      );
      if (outcome === 'database failure') {
        vi.mocked(initLbug).mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
      }
      if (outcome === 'writer cleanup failure') {
        const writeFile = fs.writeFile.bind(fs);
        const rm = fs.rm.bind(fs);
        const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, ...args) => {
          if (String(file).endsWith('scope-retention-candidate/manifest.json')) throw failure;
          return writeFile(file, ...args);
        });
        const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
          if (String(file).endsWith('scope-retention-candidate'))
            throw new Error('inner cleanup failed');
          return rm(file, options);
        });
        restoreWriterFaults = () => {
          writeSpy.mockRestore();
          rmSpy.mockRestore();
        };
      }
      const result = runFullAnalysis(
        repoDir,
        {},
        {
          onProgress: (phase) => {
            if (outcome === 'progress failure' && phase === 'lbug') throw failure;
          },
        },
        outcome === 'opt-out' ? {} : { scopeRetention: request },
      );

      if (outcome.endsWith('failure')) {
        if (outcome === 'writer cleanup failure') {
          await expect(result).rejects.toMatchObject({
            message: 'scope-retention-candidate: cleanup failed',
            errors: [failure, expect.objectContaining({ message: 'inner cleanup failed' })],
          });
        } else {
          await expect(result).rejects.toBe(failure);
        }
        expect(await fs.readlink(path.join(storagePath, 'current'))).toBe(previousTarget);
        expect(await fs.readdir(path.join(storagePath, 'generations'))).toEqual([
          'previous-retention-generation',
        ]);
        expect(request.artifactAllowance.remainingBytes).toBe(initialAllowance);
      } else {
        await result;
        expect(createIndexGeneration).toHaveBeenCalledTimes(1);
        const candidatePath = path.join(storagePath, 'current', 'scope-retention-candidate');
        if (outcome === 'opt-out') {
          await expect(fs.stat(candidatePath)).rejects.toMatchObject({ code: 'ENOENT' });
          expect(request.artifactAllowance.remainingBytes).toBe(initialAllowance);
        } else {
          const manifest = JSON.parse(
            await fs.readFile(path.join(candidatePath, 'manifest.json'), 'utf8'),
          );
          expect(manifest).toMatchObject({
            status: 'candidate',
            seedReady: false,
            identity: {
              sourceManifestDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
              targetCommit: 'abc123',
              baseGenerationId: previous.generationId,
            },
            retention: {
              status: 'retained',
              graphNodesCaptured: true,
              graphRelationshipsCaptured: true,
            },
            families: expect.arrayContaining([
              expect.objectContaining({ name: 'graph-nodes', recordCount: 1 }),
            ]),
          });
          expect(manifest.totalRecordCount).toBe(1);
          expect(request.artifactAllowance.remainingBytes).toBe(
            initialAllowance - manifest.artifactBytes,
          );
          const graphNodes = manifest.families.find(
            (family: { name: string }) => family.name === 'graph-nodes',
          );
          expect(
            await fs.readFile(path.join(candidatePath, graphNodes.fileName), 'utf8'),
          ).toContain('File:one.ts');
        }
      }
      if (retainedStage) {
        expect(retainedStage.status).toBe('incomplete');
        expect(retainedStage.reasons).toContain('disposed');
        expect(retainedStage.graphNodeRecordCount).toBe(0);
      }
    } finally {
      restoreWriterFaults?.();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('rejects a source mutation during analysis and leaves the active graph unchanged', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const sourcePath = path.join(repoDir, 'source.ts');
      const storagePath = path.join(repoDir, '.ontoindex');
      await fs.writeFile(sourcePath, 'export const value = 1;\n');
      await fs.mkdir(storagePath, { recursive: true });
      await fs.writeFile(path.join(storagePath, 'lbug'), 'active graph');
      await fs.writeFile(path.join(storagePath, 'meta.json'), '{}');

      runPipelineMock.mockImplementation(async () => {
        await fs.writeFile(sourcePath, 'export const value = 2;\n');
        return {
          graph: createKnowledgeGraph(),
          repoPath: repoDir,
          totalFileCount: 1,
          communityResult: undefined,
          processResult: undefined,
          usedWorkerPool: false,
        };
      });
      executeQueryMock.mockResolvedValue([]);

      const failure = await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('Source inputs changed during analysis');
      expect((failure as Error).message).toContain('The previous active graph is unchanged');
      expect((failure as Error).message).toContain(
        'ONTOINDEX_AUTO_WORKSPACE=1 ontoindex analyze --workspace-graph <repo>',
      );
      expect((failure as Error).message).toContain('with an existing committed base');
      expect((failure as Error).message).toContain('subsequent edits can invalidate it');

      expect(await fs.readFile(path.join(storagePath, 'lbug'), 'utf8')).toBe('active graph');
      const generationEntries = await fs.readdir(path.join(storagePath, 'generations'));
      expect(generationEntries.filter((entry) => entry.startsWith('.staging-'))).toEqual([]);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('updates the analysis checkpoint when diagnostic-profile analysis fails after parsing', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'file:auth',
        label: 'File',
        properties: { name: 'auth.ts', filePath: 'src/auth.ts' } as any,
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      loadGraphToLbugMock.mockRejectedValueOnce(new Error('lbug load failed'));

      await expect(
        runFullAnalysis(repoDir, { profile: 'symbols' }, { onProgress: vi.fn() }),
      ).rejects.toThrow('lbug load failed');

      const checkpointRaw = await fs.readFile(
        path.join(repoDir, '.ontoindex', 'analysis-checkpoint.json'),
        'utf8',
      );
      const checkpoint = JSON.parse(checkpointRaw);
      expect(checkpoint).toMatchObject({
        version: 1,
        status: 'failed',
        phase: 'lbug',
        phaseStatus: 'failed',
        failure: {
          phase: 'lbug',
          message: 'lbug load failed',
        },
        stats: {
          graphNodes: 1,
          graphRelationships: 0,
        },
      });
      await expect(fs.stat(path.join(repoDir, '.ontoindex', 'meta.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('skips FTS indexes for empty graph labels by default', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    const previous = process.env.ONTOINDEX_CREATE_EMPTY_FTS_INDEXES;
    delete process.env.ONTOINDEX_CREATE_EMPTY_FTS_INDEXES;
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'file:auth',
        label: 'File',
        properties: { name: 'auth.ts', filePath: 'src/auth.ts' } as any,
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() });

      expect(createFTSIndexMock).toHaveBeenCalledTimes(1);
      expect(createFTSIndexMock).toHaveBeenCalledWith('File', 'file_fts', ['name', 'content']);
    } finally {
      if (previous === undefined) delete process.env.ONTOINDEX_CREATE_EMPTY_FTS_INDEXES;
      else process.env.ONTOINDEX_CREATE_EMPTY_FTS_INDEXES = previous;
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('recreates the vector index when cached embeddings are restored and generation is skipped', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-cached-vector-index-'));
    const restoreEnv = useMatchingEmbeddingIdentity('managed-test-model');
    const previousNodeLimit = process.env.ONTOINDEX_EMBEDDING_NODE_LIMIT;
    process.env.ONTOINDEX_EMBEDDING_NODE_LIMIT = '1';
    try {
      const { EMBEDDING_DIMS } = await import('../../src/core/lbug/schema.js');
      await prepareActiveVectorGeneration(repoDir);
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'Function:cached',
        label: 'Function',
        properties: { name: 'cached', filePath: 'cached.php', content: 'return 1;' } as any,
      });
      countCachedEmbeddingsMock.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
      streamCachedEmbeddingsMock.mockImplementationOnce(
        async (visit: (row: unknown) => unknown) => {
          await visit({
            nodeId: 'Function:cached',
            chunkIndex: 0,
            startLine: 1,
            endLine: 2,
            embedding: new Array(EMBEDDING_DIMS).fill(0.25),
            contentHash: 'cached-content-hash',
          });
          return 1;
        },
      );
      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockImplementation(async (query: string) => {
        if (query.includes('RETURN count(n) AS cnt')) return [{ cnt: 2 }];
        if (query.includes('RETURN count(e) AS cnt')) return [{ cnt: 1 }];
        return [];
      });

      await runFullAnalysis(repoDir, { embeddings: true }, { onProgress: vi.fn() });

      expect(streamCachedEmbeddingsMock).toHaveBeenCalledTimes(1);
      expect(countCachedEmbeddingsMock).toHaveBeenCalledTimes(2);
      expect(embeddingPipelineMocks.batchInsertEmbeddings).toHaveBeenCalledTimes(1);
      expect(embeddingPipelineMocks.createVectorIndex).toHaveBeenCalledTimes(1);
      expect(embeddingPipelineMocks.createVectorIndex).toHaveBeenCalledWith(executeQueryMock);
      expect(embeddingPipelineMocks.runEmbeddingPipeline).not.toHaveBeenCalled();
    } finally {
      restoreEnv();
      if (previousNodeLimit === undefined) delete process.env.ONTOINDEX_EMBEDDING_NODE_LIMIT;
      else process.env.ONTOINDEX_EMBEDDING_NODE_LIMIT = previousNodeLimit;
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('runs explicit embeddings when total graph nodes exceed the cap but embeddable nodes do not', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'file:docs',
        label: 'File',
        properties: { name: 'docs.md', filePath: 'docs.md' } as any,
      });
      graph.addNode({
        id: 'section:docs',
        label: 'Section',
        properties: { name: 'Docs', filePath: 'docs.md', content: '# Docs' } as any,
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      getLbugStatsMock.mockResolvedValue({ nodes: 50_459, edges: 1 });
      executeQueryMock.mockImplementation(async (query: string) => {
        if (query.includes('RETURN count(n) AS cnt')) {
          return [{ cnt: query.includes('`Section`') ? 1 : 0 }];
        }
        if (query.includes('CodeEmbedding')) return [{ cnt: 0 }];
        return [];
      });

      const result = await runFullAnalysis(repoDir, { embeddings: true }, { onProgress: vi.fn() });

      expect(result.embeddingLifecycle).toEqual({
        mode: 'preserve',
        state: 'available',
      });
      expect(embeddingPipelineMocks.runEmbeddingPipeline).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('persists model_hash in meta.json when embeddings are generated', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    const previousModelHash = process.env.ONTOINDEX_EMBEDDING_MODEL_HASH;
    const previousRevision = process.env.ONTOINDEX_EMBEDDING_REVISION;
    const previousUrl = process.env.ONTOINDEX_EMBEDDING_URL;
    const previousModel = process.env.ONTOINDEX_EMBEDDING_MODEL;
    process.env.ONTOINDEX_EMBEDDING_MODEL_HASH = 'test-embedding-hash';
    process.env.ONTOINDEX_EMBEDDING_REVISION = 'test-pinned-revision';
    delete process.env.ONTOINDEX_EMBEDDING_URL;
    delete process.env.ONTOINDEX_EMBEDDING_MODEL;
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'section:docs',
        label: 'Section',
        properties: { name: 'Docs', filePath: 'docs.md', content: '# Docs' } as any,
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockImplementation(async (query: string) => {
        if (query.includes('RETURN count(n) AS cnt')) return [{ cnt: 1 }];
        if (query.includes('RETURN count(e) AS cnt')) return [{ cnt: 7 }];
        return [];
      });
      embeddingPipelineMocks.runEmbeddingPipeline.mockResolvedValueOnce({
        vectorIndexReady: true,
        vectorIndexDigest: 'sha256:verified',
        completenessVerified: true,
      });

      const result = await runFullAnalysis(repoDir, { embeddings: true }, { onProgress: vi.fn() });

      expect(result.embeddingLifecycle?.completeness).toBe('verified');

      expect(saveMetaMock).toHaveBeenCalledWith(
        expect.stringContaining(path.join(repoDir, '.ontoindex', 'generations', '.staging-')),
        expect.objectContaining({
          model_hash: 'test-embedding-hash',
          embedding_revision: 'test-pinned-revision',
          embeddingCompletenessVersion: 1,
          stats: expect.objectContaining({
            embeddings: 7,
          }),
        }),
      );
    } finally {
      if (previousModelHash === undefined) delete process.env.ONTOINDEX_EMBEDDING_MODEL_HASH;
      else process.env.ONTOINDEX_EMBEDDING_MODEL_HASH = previousModelHash;
      if (previousRevision === undefined) delete process.env.ONTOINDEX_EMBEDDING_REVISION;
      else process.env.ONTOINDEX_EMBEDDING_REVISION = previousRevision;
      if (previousUrl === undefined) delete process.env.ONTOINDEX_EMBEDDING_URL;
      else process.env.ONTOINDEX_EMBEDDING_URL = previousUrl;
      if (previousModel === undefined) delete process.env.ONTOINDEX_EMBEDDING_MODEL;
      else process.env.ONTOINDEX_EMBEDDING_MODEL = previousModel;
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('builds and persists ANN_NEIGHBOR edges when --ann-neighbors is requested', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'func:source',
        label: 'Function',
        properties: { name: 'source', filePath: 'src/source.ts' } as any,
      });
      graph.addNode({
        id: 'func:target',
        label: 'Function',
        properties: { name: 'target', filePath: 'src/target.ts' } as any,
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 2,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockImplementation(async (query: string) => {
        if (query.includes('RETURN e.nodeId AS nodeId')) {
          return [
            {
              nodeId: 'func:source',
              embedding: [1, 0],
              chunkIndex: 0,
              contentHash: 'sha1',
            },
            {
              nodeId: 'func:target',
              embedding: [0.9, 0.1],
              chunkIndex: 0,
              contentHash: 'sha2',
            },
          ];
        }
        if (query.includes('RETURN count(e) AS cnt')) {
          return [{ cnt: 2 }];
        }
        return [];
      });

      await runFullAnalysis(repoDir, { annNeighbors: true }, { onProgress: vi.fn() });

      const persistCall = executeWithReusedStatementMock.mock.calls.find(
        (call) => String(call[0]).includes('CodeRelation') && String(call[0]).includes('MERGE'),
      );
      expect(persistCall).toBeDefined();
      expect(persistCall?.[1]).toHaveLength(2);
      expect(embeddingPipelineMocks.runEmbeddingPipeline).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('fails with an actionable message when --ann-neighbors is requested but no embeddings are produced', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      const graph = createKnowledgeGraph();
      graph.addNode({
        id: 'func:source',
        label: 'Function',
        properties: { name: 'source', filePath: 'src/source.ts' } as any,
      });

      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockImplementation(async (query: string) => {
        if (query.includes('RETURN count(e) AS cnt')) {
          return [{ cnt: 0 }];
        }
        return [];
      });

      await expect(
        runFullAnalysis(repoDir, { annNeighbors: true }, { onProgress: vi.fn() }),
      ).rejects.toThrow(/symbol-neighborhood requested, but no embeddings were generated/);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('does not queue Markdown sidecar enrichment by default', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      await fs.writeFile(path.join(repoDir, 'README.md'), '# Docs\n', 'utf8');
      const graph = createKnowledgeGraph();
      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 1,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, {}, { onProgress: vi.fn() });

      await expect(
        fs.stat(path.join(repoDir, '.ontoindex', 'enrichment', 'sidecar-store.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('skips repository AI context generation when skipAiContext is enabled', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-skip-ai-context-'));
    try {
      runPipelineMock.mockResolvedValue({
        graph: createKnowledgeGraph(),
        repoPath: repoDir,
        totalFileCount: 0,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, { skipAiContext: true }, { onProgress: vi.fn() });

      // generateAIContextFiles owns AGENTS.md, CLAUDE.md, and .claude/skills/ontoindex writes.
      expect(generateAIContextFilesMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('queues Markdown sidecar enrichment after indexing only when explicitly enabled', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-run-analyze-'));
    try {
      await fs.writeFile(path.join(repoDir, 'README.md'), '# Docs\n\nSee `runAnalyze`.\n', 'utf8');
      await fs.writeFile(path.join(repoDir, 'notes.mdx'), '# Notes\n', 'utf8');
      await fs.writeFile(path.join(repoDir, 'src.ts'), 'export const value = 1;\n', 'utf8');
      const graph = createKnowledgeGraph();
      runPipelineMock.mockResolvedValue({
        graph,
        repoPath: repoDir,
        totalFileCount: 3,
        communityResult: undefined,
        processResult: undefined,
        usedWorkerPool: false,
      });
      executeQueryMock.mockResolvedValue([]);

      await runFullAnalysis(repoDir, { markdownSidecar: true }, { onProgress: vi.fn() });

      const state = await loadSidecarStoreState(
        path.join(repoDir, '.ontoindex', 'enrichment', 'sidecar-store.json'),
      );
      expect(state.requests).toEqual([
        expect.objectContaining({
          repoId: 'snapshot-test',
          analyzerId: MARKDOWN_DOCUMENT_ANALYZER_ID,
          purpose: 'markdown-document-enrichment',
          scopeHash: expect.stringMatching(/^sha256:/),
          status: 'queued',
          durability: 'persistent',
        }),
      ]);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });
});
