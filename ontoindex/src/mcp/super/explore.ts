/**
 * gn_explore — concept-level discovery super-function (Phase 1 W1a).
 *
 * Composes primitives to produce a structured ExploreReport from a free-text
 * query.
 *
 * Pure facade — no caching, no DB writes, no process-global side effects.
 */

import { queryRowValue as rowValue } from '../../core/lbug/query-row.js';
import { registryRepoIds, resolveRegistryEntry } from '../shared/target-context.js';
import {
  classifyIntent,
  type Intent,
  type IntentClassification,
} from '../../core/search/intent-classifier.js';
import path from 'path';
import { getFileSkeleton } from '../../core/search/skeleton.js';
import { mapLimited } from './map-limited.js';
import { computeGraphPath, type GraphPathEdge } from '../../core/search/graph-path.js';
import { executeParameterized, initLbug } from '../../core/lbug/pool-adapter.js';
import { query as backendQuery, type RetrievalDiagnostics } from '../local/backend-search.js';
import {
  projectReadFirstFiles,
  type ReadFirstFileFact,
  type ReadFirstProjection,
} from '../shared/read-first-projection.js';

// Re-export so callers can use IntentLabel without importing intent-classifier.
export type IntentLabel = Intent;

export interface ExploreParams {
  read_mode?: 'committed';
  query: string;
  depth?: 'shallow' | 'balanced' | 'deep'; // default: 'balanced'
  qualityMode?: 'fast' | 'balanced' | 'thorough'; // default: 'balanced'
  includeSkeletons?: boolean; // default: true
  includeCitations?: boolean; // default: true
  profile?: 'task-pack' | 'retrieval-diagnostics';
  format?: 'json' | 'files'; // default: 'json'
}

interface SymbolRetryExamples {
  inspect: string;
  impact: string;
}

interface ExploreNextCallSymbol {
  nodeId: string;
  name: string;
}

interface ExploreTaskPack {
  query: string;
  intent: IntentLabel;
  topFiles: Array<{ filePath: string; reason: string }>;
  topSymbols: Array<{ nodeId: string; name: string; filePath: string }>;
  nextCalls: string[];
  warnings: string[];
  readFirstFiles: Array<{ filePath: string; reason: string; source: string }>;
  omittedCounts: {
    invalid: number;
    duplicate: number;
    truncated: number;
    total: number;
  };
}

export interface ExploreFilesReport {
  version: 1;
  query: {
    original: string;
    classified: { intent: IntentLabel; confidence: number };
  };
  readFirstFiles: ReadFirstProjection['readFirstFiles'];
  omittedCounts: ReadFirstProjection['omittedCounts'];
  warnings: string[];
  nextCalls?: string[];
}

export interface ExploreReport {
  version: 1;
  query: {
    original: string;
    classified: { intent: IntentLabel; confidence: number };
  };
  topProcesses: Array<{
    name: string;
    description: string;
    keySymbols: string[];
    relevanceScore: number;
  }>;
  topSymbols: Array<{
    nodeId: string;
    name: string;
    skeleton?: string;
    filePath: string;
    cluster: string;
    citations?: GraphPathEdge[];
    coChangedFiles: string[];
    retryExamples?: SymbolRetryExamples;
  }>;
  clusters: Array<{ name: string; role: string; fileCount: number; keyFiles: string[] }>;
  suggestedEntryPoints: Array<{
    type: 'process' | 'symbol' | 'file';
    nodeId: string;
    rationale: string;
  }>;
  taskPack?: ExploreTaskPack;
  retrievalDiagnostics?: RetrievalDiagnostics;
  warnings: string[];
}

/** Skeleton depth per intent class — mirrors backend-search.ts internal table. */
const SKELETON_DEPTH_BY_INTENT: Record<Intent, number> = {
  'calls-of': 2,
  'cross-file-impact': 2,
  'nl-conceptual': 3,
  ambiguous: 3,
};

/** Top-N symbols to process per depth setting. */
const TOP_N_BY_DEPTH: Record<NonNullable<ExploreParams['depth']>, number> = {
  shallow: 3,
  balanced: 5,
  deep: 10,
};
const TASK_PACK_TOP_SYMBOLS = 3;
const TASK_PACK_READ_FIRST_MAX_FILES = 5;
const ENRICH_SYMBOL_CONCURRENCY = 2;

type QueryRow = Record<string, unknown> | readonly unknown[];

interface QuerySymbol {
  nodeId?: unknown;
  id?: unknown;
  filePath?: unknown;
  name?: unknown;
  process_id?: unknown;
}

interface QueryProcess {
  id?: unknown;
  summary?: unknown;
  heuristicLabel?: unknown;
  label?: unknown;
  priority?: unknown;
}

interface ExploreQueryResult {
  warning?: string;
  processes?: QueryProcess[];
  process_symbols?: QuerySymbol[];
  definitions?: QuerySymbol[];
  retrieval_diagnostics?: RetrievalDiagnostics;
}

function rowString(row: QueryRow, key: string, index: number): string {
  return (rowValue(row, key, index) ?? '') as string;
}

function retryExamples(
  repoId: string,
  nodeId: string,
  name: string,
  readMode?: 'committed',
): SymbolRetryExamples {
  const mode = readMode === 'committed' ? ', read_mode: "committed"' : '';
  return {
    inspect: `inspect({ action: "context", repo: "${repoId}", uid: "${nodeId}"${mode} })`,
    impact: `impact({ action: "symbol", repo: "${repoId}", target_uid: "${nodeId}", target: "${name}"${mode} })`,
  };
}

function buildReadFirstFacts(symbols: Array<{ filePath: string }>): ReadFirstFileFact[] {
  return symbols.map((sym, index) => ({
    filePath: sym.filePath,
    reason: index === 0 ? 'top-ranked symbol file' : `symbol candidate #${index + 1}`,
    priority: index,
    source: 'definition',
  }));
}

function buildNextCalls(
  repoId: string,
  query: string,
  firstSymbol?: ExploreNextCallSymbol,
  readMode?: 'committed',
): string[] {
  const mode = readMode === 'committed' ? ', read_mode: "committed"' : '';
  return firstSymbol
    ? [
        `inspect({ action: "context", repo: "${repoId}", uid: "${firstSymbol.nodeId}"${mode} })`,
        `impact({ action: "symbol", repo: "${repoId}", target_uid: "${firstSymbol.nodeId}", target: "${firstSymbol.name}"${mode} })`,
      ]
    : [`gn_explore({ repo: "${repoId}", query: "${query}", depth: "deep"${mode} })`];
}

function buildTaskPack(
  repoId: string,
  query: string,
  intent: IntentLabel,
  symbols: ExploreReport['topSymbols'],
  warnings: string[],
  readMode?: 'committed',
): ExploreTaskPack {
  const topSymbols = symbols.slice(0, TASK_PACK_TOP_SYMBOLS).map((sym) => ({
    nodeId: sym.nodeId,
    name: sym.name,
    filePath: sym.filePath,
  }));
  const topFiles = Array.from(new Set(topSymbols.map((sym) => sym.filePath).filter(Boolean)))
    .slice(0, TASK_PACK_TOP_SYMBOLS)
    .map((filePath, index) => ({
      filePath,
      reason: index === 0 ? 'top-ranked symbol file' : 'related top symbol file',
    }));
  const firstSymbol = topSymbols[0];
  const readFirstProjection = projectReadFirstFiles(buildReadFirstFacts(topSymbols), {
    maxFiles: TASK_PACK_READ_FIRST_MAX_FILES,
  });
  const nextCalls = buildNextCalls(repoId, query, firstSymbol, readMode);

  return {
    query,
    intent,
    topFiles,
    topSymbols,
    nextCalls,
    warnings: warnings.slice(0, 3),
    readFirstFiles: readFirstProjection.readFirstFiles,
    omittedCounts: readFirstProjection.omittedCounts,
  };
}

// ---------------------------------------------------------------------------
// Cypher helpers (best-effort — failures push a warning, do not throw).
// ---------------------------------------------------------------------------

async function fetchCluster(
  repoId: string,
  nodeId: string,
): Promise<{ name: string; role: string } | null> {
  try {
    const rows = await executeParameterized(
      repoId,
      `MATCH (n {id: $nodeId})-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
       RETURN c.heuristicLabel AS name
       LIMIT 1`,
      { nodeId },
    );
    if (rows.length === 0) return null;
    const row = rows[0] as QueryRow;
    return {
      name: rowString(row, 'name', 0),
      role: '',
    };
  } catch {
    return null;
  }
}

async function fetchCoChangedFiles(repoId: string, filePath: string): Promise<string[]> {
  try {
    const rows = await executeParameterized(
      repoId,
      `MATCH (f:File {filePath: $path})-[r:CodeRelation {type: 'CO_CHANGED_WITH'}]-(other:File)
       RETURN other.filePath AS otherPath, r.confidence AS cnt
       ORDER BY r.confidence DESC
       LIMIT 5`,
      { path: filePath },
    );
    return (rows as QueryRow[]).map((row) => rowString(row, 'otherPath', 0)).filter(Boolean);
  } catch {
    return [];
  }
}

async function fetchClusterFileCount(repoId: string, clusterName: string): Promise<number> {
  try {
    const rows = await executeParameterized(
      repoId,
      `MATCH (f:File)-[:CodeRelation {type: 'IN_COMMUNITY'}]->(c:Community {heuristicLabel: $name})
       RETURN count(f) AS cnt
       LIMIT 1`,
      { name: clusterName },
    );
    if (rows.length === 0) return 0;
    const row = rows[0] as QueryRow;
    return Number(rowValue(row, 'cnt', 0) ?? 0);
  } catch {
    return 0;
  }
}

async function fetchClusterKeyFiles(repoId: string, clusterName: string): Promise<string[]> {
  try {
    const rows = await executeParameterized(
      repoId,
      `MATCH (f:File)-[:CodeRelation {type: 'IN_COMMUNITY'}]->(c:Community {heuristicLabel: $name})
       RETURN f.filePath AS fp
       LIMIT 3`,
      { name: clusterName },
    );
    return (rows as QueryRow[]).map((row) => rowString(row, 'fp', 0)).filter(Boolean);
  } catch {
    return [];
  }
}

import { listRegisteredRepos, resolveActiveIndexGeneration } from '../../storage/repo-manager.js';

// ---------------------------------------------------------------------------
// Main export.
// ---------------------------------------------------------------------------

export async function gnExplore(
  repoId: string,
  params: ExploreParams & { format: 'files' },
): Promise<ExploreFilesReport>;
export async function gnExplore(
  repoId: string,
  params: ExploreParams & { format?: 'json' },
  projection?: 'context',
): Promise<ExploreReport>;
export async function gnExplore(
  repoId: string,
  params: ExploreParams,
): Promise<ExploreReport | ExploreFilesReport>;
export async function gnExplore(
  repoId: string,
  params: ExploreParams,
  projection?: 'context',
): Promise<ExploreReport | ExploreFilesReport> {
  const warnings: string[] = [];
  const allRepos = await listRegisteredRepos();
  // Resolve through the shared registry resolver so names, paths and canonical ids all work and
  // two repositories with the same name are an explicit ambiguity, never a silent first pick.
  const selection = resolveRegistryEntry(allRepos, repoId);
  if (selection.status === 'ambiguous') throw new Error(selection.action);
  if (selection.status !== 'ok') throw new Error(`Repository not found: ${repoId}`);
  const repo = selection.entry;
  const canonicalRepoId = registryRepoIds(allRepos).get(repo) as string;
  const resolvedRepo = { ...repo, id: canonicalRepoId, repoPath: repo.path };
  const activeGeneration = await resolveActiveIndexGeneration(repo.storagePath);
  await initLbug(
    canonicalRepoId,
    activeGeneration?.lbugPath ?? path.join(repo.storagePath, 'lbug'),
  );

  // --- 1. Classify intent -------------------------------------------------
  const classification: IntentClassification = classifyIntent(params.query);
  const intent: Intent = classification.intent;

  // --- 2. Run query primitive (ensemble applied internally) ---------------
  let queryResult: ExploreQueryResult;
  try {
    queryResult = (await backendQuery(resolvedRepo as any, {
      query: params.query,
      include_citations: params.includeCitations !== false,
      ...(projection === 'context' || params.includeSkeletons === false
        ? { include_skeleton: false }
        : {}),
      intent_ensemble: true,
      retrieval_diagnostics: params.profile === 'retrieval-diagnostics',
    })) as ExploreQueryResult;
  } catch (err) {
    warnings.push(`query primitive failed: ${err instanceof Error ? err.message : String(err)}`);
    queryResult = { processes: [], process_symbols: [], definitions: [] };
  }
  if (queryResult.warning) warnings.push(queryResult.warning);

  // --- 3. Select top-N symbols ------------------------------------------
  const depth = params.depth ?? 'balanced';
  const topN = TOP_N_BY_DEPTH[depth];

  const allSymbols: QuerySymbol[] = [
    ...(queryResult.process_symbols ?? []),
    ...(queryResult.definitions ?? []),
  ];
  const candidateSymbols = allSymbols.filter((s) => s && (s.nodeId || s.id)).slice(0, topN);
  const topSymbolSummaries = candidateSymbols.map((sym) => ({
    nodeId: (sym.nodeId ?? sym.id ?? '') as string,
    name: (sym.name ?? '') as string,
    filePath: (sym.filePath ?? '') as string,
  }));
  const nextCalls = buildNextCalls(repoId, params.query, topSymbolSummaries[0], params.read_mode);
  const readFirstProjection = projectReadFirstFiles(buildReadFirstFacts(topSymbolSummaries), {
    maxFiles: TASK_PACK_READ_FIRST_MAX_FILES,
  });

  if (params.format === 'files') {
    const report: ExploreFilesReport = {
      version: 1,
      query: {
        original: params.query,
        classified: {
          intent: classification.intent,
          confidence: classification.confidence,
        },
      },
      readFirstFiles: readFirstProjection.readFirstFiles,
      omittedCounts: readFirstProjection.omittedCounts,
      warnings,
      nextCalls,
    };

    return report;
  }

  // --- 4. Enrich each symbol with bounded DB concurrency -----------------
  const skeletonDepth = SKELETON_DEPTH_BY_INTENT[intent] ?? 3;
  const includeSkeletons = params.includeSkeletons !== false;
  const includeCitations = params.includeCitations !== false;

  // Context consumes ranked identities and process diagnostics only.
  const clusterMap = new Map<string, { role: string }>();
  const clusterByNode = new Map<string, { role: string }>();
  const enrichedSymbols: ExploreReport['topSymbols'] =
    projection === 'context'
      ? topSymbolSummaries.map((symbol) => ({ ...symbol, cluster: '', coChangedFiles: [] }))
      : await mapLimited(candidateSymbols, ENRICH_SYMBOL_CONCURRENCY, async (sym) => {
          const nodeId = (sym.nodeId ?? sym.id ?? '') as string;
          const filePath = (sym.filePath ?? '') as string;
          const name = (sym.name ?? '') as string;

          // Skeleton
          let skeleton: string | undefined;
          if (includeSkeletons && filePath) {
            try {
              const text = await getFileSkeleton(canonicalRepoId, filePath, skeletonDepth);
              if (text) skeleton = text;
            } catch {
              // best-effort
            }
          }

          // Citations (graph-path BFS)
          let citations: GraphPathEdge[] | undefined;
          if (includeCitations && nodeId) {
            try {
              citations = await computeGraphPath(canonicalRepoId, nodeId);
            } catch {
              // best-effort
            }
          }

          // Cluster
          const clusterInfo = nodeId ? await fetchCluster(canonicalRepoId, nodeId) : null;
          const cluster = clusterInfo?.name ?? '';
          if (clusterInfo && cluster) clusterByNode.set(nodeId, clusterInfo);

          // Co-changed files
          const coChangedFiles = filePath
            ? await fetchCoChangedFiles(canonicalRepoId, filePath)
            : [];

          return {
            nodeId,
            name,
            ...(skeleton !== undefined ? { skeleton } : {}),
            filePath,
            cluster,
            ...(citations !== undefined ? { citations } : {}),
            coChangedFiles,
            ...(nodeId
              ? { retryExamples: retryExamples(repoId, nodeId, name, params.read_mode) }
              : {}),
          };
        });

  // --- 5. Top processes -------------------------------------------------
  const rawProcesses: QueryProcess[] = queryResult.processes ?? [];
  const topProcesses = rawProcesses.slice(0, topN).map((p) => ({
    name: (p.id ?? '') as string,
    description: (p.summary ?? p.heuristicLabel ?? p.label ?? '') as string,
    keySymbols: (queryResult.process_symbols ?? [])
      .filter((s) => s.process_id === p.id)
      .slice(0, 3)
      .map((s) => s.name ?? '') as string[],
    relevanceScore: (p.priority ?? 0) as number,
  }));

  // Preserve rank order independent of the completion order of graph requests.
  for (const sym of enrichedSymbols) {
    if (sym.cluster && !clusterMap.has(sym.cluster))
      clusterMap.set(sym.cluster, { role: clusterByNode.get(sym.nodeId)?.role ?? '' });
  }

  const clusters = await mapLimited(
    Array.from(clusterMap.entries()).slice(0, 3),
    ENRICH_SYMBOL_CONCURRENCY,
    async ([name, { role }]) => {
      const fileCount = await fetchClusterFileCount(canonicalRepoId, name);
      const keyFiles = await fetchClusterKeyFiles(canonicalRepoId, name);
      return { name, role, fileCount, keyFiles };
    },
  );

  // --- 7. Suggested entry points (max 3) --------------------------------
  const suggestedEntryPoints: ExploreReport['suggestedEntryPoints'] = [];

  // Top process when available
  if (topProcesses.length > 0) {
    suggestedEntryPoints.push({
      type: 'process',
      nodeId: topProcesses[0].name,
      rationale: `Top-ranked process: ${topProcesses[0].description || topProcesses[0].name}`,
    });
  }

  // Top symbol with non-trivial relevance
  const topSym = enrichedSymbols[0];
  if (topSym?.nodeId && suggestedEntryPoints.length < 3) {
    suggestedEntryPoints.push({
      type: 'symbol',
      nodeId: topSym.nodeId,
      rationale: `Top-ranked symbol: ${topSym.name}`,
    });
  }

  // File of top symbol
  if (topSym?.filePath && suggestedEntryPoints.length < 3) {
    suggestedEntryPoints.push({
      type: 'file',
      nodeId: topSym.filePath,
      rationale: `File containing top-ranked symbol: ${topSym.name}`,
    });
  }

  return {
    version: 1,
    query: {
      original: params.query,
      classified: {
        intent: classification.intent,
        confidence: classification.confidence,
      },
    },
    topProcesses,
    topSymbols: enrichedSymbols,
    clusters,
    suggestedEntryPoints,
    ...(params.profile === 'task-pack'
      ? {
          taskPack: buildTaskPack(
            repoId,
            params.query,
            classification.intent,
            enrichedSymbols,
            warnings,
            params.read_mode,
          ),
        }
      : {}),
    ...(params.profile === 'retrieval-diagnostics' && queryResult.retrieval_diagnostics
      ? { retrievalDiagnostics: queryResult.retrieval_diagnostics }
      : {}),
    warnings,
  };
}
