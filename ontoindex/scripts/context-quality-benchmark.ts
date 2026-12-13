import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';
import { LocalBackend } from '../src/mcp/local/local-backend.js';
import { dispatchSuper } from '../src/mcp/super/dispatch.js';
import { withPreparedSuperRead } from '../src/mcp/super/names.js';
import { readActiveGenerationMeta } from '../src/storage/repo-manager.js';

const BUDGETS = [4_096, 16_000] as const;
const TASKS = [
  {
    id: 'mcp-context-dispatch',
    query: 'How does OntoIndex register and dispatch MCP tool calls, especially gn_context?',
    expectedFiles: [
      'ontoindex/src/mcp/server.ts',
      'ontoindex/src/mcp/super/dispatch.ts',
      'ontoindex/src/mcp/super/context.ts',
    ],
  },
  {
    id: 'committed-read-provenance',
    query:
      'How are committed graph reads pinned to an index generation and tagged with source provenance?',
    expectedFiles: [
      'ontoindex/src/mcp/local/local-backend.ts',
      'ontoindex/src/mcp/local/backend-overlay.ts',
      'ontoindex/src/storage/repo-manager.ts',
    ],
  },
  {
    id: 'semantic-fallback',
    query:
      'Where does semantic search detect missing embeddings and fall back to lexical retrieval?',
    expectedFiles: [
      'ontoindex/src/mcp/local/backend-search.ts',
      'ontoindex/src/core/embeddings/ann-neighbor-store.ts',
      'ontoindex/src/core/embeddings/zvec-semantic-backend.ts',
    ],
  },
  {
    id: 'workspace-preparation',
    query: 'How are workspace graph reads prepared and how are preparation timeouts handled?',
    expectedFiles: [
      'ontoindex/src/mcp/local/local-backend-repo-runtime.ts',
      'ontoindex/src/mcp/local/backend-overlay.ts',
      'ontoindex/src/mcp/super/names.ts',
    ],
  },
] as const;

type ContextPage = Record<string, unknown>;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function collectContext(
  backend: LocalBackend,
  repo: Awaited<ReturnType<LocalBackend['resolveRepo']>>,
  query: string,
  budgetBytes: number,
): Promise<{ pages: ContextPage[]; elapsedMs: number }> {
  const args = {
    action: 'context',
    query,
    read_mode: 'committed',
    budget_bytes: budgetBytes,
  };
  const started = performance.now();
  const prepared = (await withPreparedSuperRead(
    'gn_context',
    args,
    repo,
    backend,
    { automaticWorkspace: false, committedRead: true },
    async () => {
      const collected: ContextPage[] = [];
      let response = (await dispatchSuper(
        'gn_context',
        args,
        repo.id,
        undefined,
        undefined,
        backend,
      )) as ContextPage;
      collected.push(response);
      let cursor =
        typeof response.continuationCursor === 'string' ? response.continuationCursor : undefined;
      let pageCount = 1;
      while (cursor && pageCount < 100) {
        response = (await dispatchSuper(
          'gn_context',
          { action: 'context', cursor, budget_bytes: budgetBytes },
          repo.id,
          undefined,
          undefined,
          backend,
        )) as ContextPage;
        collected.push(response);
        cursor =
          typeof response.continuationCursor === 'string' ? response.continuationCursor : undefined;
        pageCount += 1;
      }
      if (cursor) throw new Error('Benchmark context exceeded 100 continuation pages.');
      return { pages: collected };
    },
  )) as { pages: ContextPage[] };
  const pages = prepared.pages;
  return { pages, elapsedMs: Number((performance.now() - started).toFixed(2)) };
}

async function collectBaseline(
  backend: LocalBackend,
  repo: Awaited<ReturnType<LocalBackend['resolveRepo']>>,
  repoPath: string,
  query: string,
): Promise<{
  report: Record<string, unknown>;
  detail?: Record<string, unknown>;
  readContext: Record<string, unknown>;
  elapsedMs: number;
}> {
  const started = performance.now();
  const prepared = (await backend.withPreparedRepoRead(
    repo,
    { needsRelationships: true, readMode: 'committed' },
    async () => {
      const report = (await dispatchSuper(
        'gn_explore',
        { query, depth: 'balanced', read_mode: 'committed' },
        repo.id,
        undefined,
        undefined,
        backend,
      )) as Record<string, unknown>;
      const firstSymbol = record(
        Array.isArray(report.topSymbols) ? report.topSymbols[0] : undefined,
      );
      const uid = typeof firstSymbol.nodeId === 'string' ? firstSymbol.nodeId : undefined;
      const detail = uid
        ? record(
            await backend.callTool('context', {
              repo: repoPath,
              uid,
              include_content: true,
            }),
          )
        : undefined;
      return { report, ...(detail ? { detail } : {}) };
    },
  )) as {
    report: Record<string, unknown>;
    detail?: Record<string, unknown>;
    readContext?: Record<string, unknown>;
  };
  return {
    report: prepared.report,
    ...(prepared.detail ? { detail: prepared.detail } : {}),
    readContext: record(prepared.readContext),
    elapsedMs: Number((performance.now() - started).toFixed(2)),
  };
}

function collectPaths(
  report: Record<string, unknown>,
  detail?: Record<string, unknown>,
  pages: ContextPage[] = [],
): string[] {
  const paths = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === 'string' && value) paths.add(value);
  };
  for (const symbol of Array.isArray(report.topSymbols) ? report.topSymbols : [])
    add(record(symbol).filePath);
  add(record(detail?.symbol).filePath);
  for (const direction of ['incoming', 'outgoing']) {
    for (const rows of Object.values(record(detail?.[direction]))) {
      if (Array.isArray(rows)) for (const row of rows) add(record(row).filePath);
    }
  }
  for (const page of pages) {
    for (const field of ['files', 'symbols', 'relationships', 'tests']) {
      const items = Array.isArray(page[field]) ? page[field] : [];
      for (const item of items) add(record(item).path);
    }
  }
  return [...paths];
}

function measureQuality(expected: readonly string[], rankedPaths: string[]) {
  const found = expected.filter((filePath) => rankedPaths.includes(filePath));
  const firstRelevantRank = rankedPaths.findIndex((filePath) => expected.includes(filePath));
  return {
    expectedFileRecall: Number((found.length / expected.length).toFixed(3)),
    expectedFilesFound: found,
    expectedFilesMissing: expected.filter((filePath) => !found.includes(filePath)),
    firstRelevantRank: firstRelevantRank >= 0 ? firstRelevantRank + 1 : null,
  };
}

async function main(): Promise<void> {
  const repoPath = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  }).trim();
  const backend = new LocalBackend({ preferredProjectPath: repoPath, watchWorkspace: false });
  try {
    const repo = await backend.resolveRepo(repoPath);
    const active = await readActiveGenerationMeta(repo.storagePath);
    const runs = [];
    for (const task of TASKS) {
      const baseline = await collectBaseline(backend, repo, repoPath, task.query);
      const baselinePaths = collectPaths(baseline.report, baseline.detail);
      const baselineBytes =
        Buffer.byteLength(JSON.stringify(baseline.report), 'utf8') +
        (baseline.detail ? Buffer.byteLength(JSON.stringify(baseline.detail), 'utf8') : 0);
      runs.push({
        taskId: task.id,
        scenario: 'legacy: gn_explore + inspect(context) on top symbol',
        query: task.query,
        expectedFiles: [...task.expectedFiles],
        rankedFiles: baselinePaths,
        quality: measureQuality(task.expectedFiles, baselinePaths),
        cost: {
          budgetBytes: null,
          requestCount: 1 + (baseline.detail ? 1 : 0),
          pageCount: 1,
          totalResponseBytes: baselineBytes,
          elapsedMs: baseline.elapsedMs,
        },
        graph: baseline.readContext,
        sourceEvidence: {
          inspectContentIncluded: Boolean(
            record(baseline.detail?.contextCompleteness).sourceIncluded,
          ),
          provenance: baseline.readContext.sourceProvenance ?? 'not-reported',
        },
      });
      for (const budgetBytes of BUDGETS) {
        const { pages, elapsedMs } = await collectContext(backend, repo, task.query, budgetBytes);
        const first = pages[0] ?? {};
        const rankedPaths = collectPaths({}, undefined, pages);
        const expected = [...task.expectedFiles];
        const totalBytes = pages.reduce(
          (sum, page) => sum + Buffer.byteLength(JSON.stringify(page), 'utf8'),
          0,
        );
        const budgetRecords = pages.map((page) => record(page.budget));
        const budgetViolations = budgetRecords.filter(
          (item) => typeof item.returnedBytes === 'number' && item.returnedBytes > budgetBytes,
        ).length;
        runs.push({
          taskId: task.id,
          scenario: 'unified: gn_context(action=context)',
          query: task.query,
          expectedFiles: expected,
          rankedFiles: rankedPaths,
          quality: measureQuality(expected, rankedPaths),
          cost: {
            budgetBytes: budgetBytes,
            requestCount: pages.length,
            pageCount: pages.length,
            firstPageBytes: Buffer.byteLength(JSON.stringify(first), 'utf8'),
            totalResponseBytes: totalBytes,
            elapsedMs,
            budgetViolations,
          },
          graph: record(first.graph),
          capabilities: record(first.capabilities),
          sourceEvidence: {
            verifiedExcerptCount: pages.reduce(
              (sum, page) => sum + (Array.isArray(page.excerpts) ? page.excerpts.length : 0),
              0,
            ),
            provenance: record(first.graph).sourceProvenance ?? 'not-reported',
          },
          warnings: Array.isArray(first.warnings) ? first.warnings : [],
        });
      }
    }
    const output = JSON.stringify(
      {
        benchmarkVersion: 1,
        repoPath,
        indexedCommit: repo.lastCommit ?? null,
        index: {
          authority: active.authority,
          sourceProvenance: active.meta?.sourceProvenance ?? null,
          generationId: active.activeGeneration?.generationId ?? null,
        },
        readMode: 'committed',
        comparison: 'legacy gn_explore + inspect(context) vs gn_context(action=context)',
        embeddingMode: 'reported by the graph query; no embedding configuration is changed',
        budgetsBytes: BUDGETS,
        taskCount: TASKS.length,
        runs,
      },
      null,
      2,
    );
    const outIndex = process.argv.indexOf('--out');
    if (outIndex >= 0) {
      const outputPath = path.resolve(
        process.argv[outIndex + 1] ?? 'benchmarks/context-quality.json',
      );
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, `${output}\n`, 'utf8');
      console.error(`Saved benchmark results to ${outputPath}`);
    }
    console.log(output);
  } finally {
    await backend.dispose();
  }
}

await main();
