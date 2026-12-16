import { queryRowValue as rowValueNullish } from '../../core/lbug/query-row.js';
import {
  executeParameterized,
  executeQuery,
  isLbugReady,
  getCypherReadOnlyError,
} from '../../core/lbug/pool-adapter.js';
import { collectBestChunks } from '../../core/embeddings/types.js';
import { EMBEDDING_INDEX_NAME, EMBEDDING_TABLE_NAME } from '../../core/lbug/schema.js';
import { findTopLevelResultLimit } from '../../core/cypher-limit.js';
import { resolveSemanticVectorRowsFetcher } from '../../core/embeddings/zvec-semantic-backend.js';
import {
  EmbeddingRevisionMismatchError,
  getConfiguredEmbeddingModelId,
  getConfiguredEmbeddingRevision,
  getEmbeddingRevisionMismatch,
} from '../../core/embeddings/embedding-revision.js';

interface QueryRepoHandle {
  id: string;
  /** null forbids reading vectors from a text-only workspace generation. */
  workspaceVectors?: import('./backend-overlay.js').OverlaySnapshot['workspaceVectors'] | null;
  repoPath?: string;
  storagePath?: string;
  lastCommit?: string;
  indexedAt?: string;
}

type QueryErrorResponse = { error: string };
type QueryRow = Record<string, unknown> | readonly unknown[];
type CypherQueryResult = unknown[] | QueryErrorResponse;
type MarkdownCypherResult = { markdown: string; row_count: number };

interface SymbolSearchResult {
  nodeId?: unknown;
  name: unknown;
  type: unknown;
  filePath: unknown;
  startLine?: unknown;
  endLine?: unknown;
  bm25Score?: number;
  distance?: unknown;
}

interface SymbolLookupRow {
  id: unknown;
  name: unknown;
  type: unknown;
  filePath: unknown;
  startLine: unknown;
  endLine: unknown;
}

interface EmbeddingSearchRow {
  nodeId: string;
  chunkIndex: number;
  startLine: number;
  endLine: number;
  distance: number;
}

interface NodeLookupRow {
  name: unknown;
  filePath: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isQueryRow = (value: unknown): value is QueryRow => Array.isArray(value) || isRecord(value);

const rowKeys = (row: QueryRow): string[] => Object.keys(row);

const rowKeyValue = (row: QueryRow, key: string): unknown =>
  (row as unknown as Record<string, unknown>)[key];

const stringifyRowValue = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
};

const errorMessage = (err: unknown, fallback: string): string => {
  if (err instanceof Error) return err.message || fallback;
  const message = isRecord(err) ? err['message'] : undefined;
  return typeof message === 'string' && message ? message : fallback;
};

const toSymbolLookupRow = (row: QueryRow): SymbolLookupRow => ({
  id: rowValueNullish(row, 'id', 0),
  name: rowValueNullish(row, 'name', 1),
  type: rowValueNullish(row, 'type', 2),
  filePath: rowValueNullish(row, 'filePath', 3),
  startLine: rowValueNullish(row, 'startLine', 4),
  endLine: rowValueNullish(row, 'endLine', 5),
});

const toEmbeddingSearchRow = (row: QueryRow): EmbeddingSearchRow => ({
  nodeId: String(rowValueNullish(row, 'nodeId', 0) ?? ''),
  chunkIndex: Number(rowValueNullish(row, 'chunkIndex', 1) ?? 0),
  startLine: Number(rowValueNullish(row, 'startLine', 2) ?? 0),
  endLine: Number(rowValueNullish(row, 'endLine', 3) ?? 0),
  distance: Number(rowValueNullish(row, 'distance', 4)),
});

const toNodeLookupRow = (row: QueryRow): NodeLookupRow => ({
  name: rowValueNullish(row, 'name', 0) ?? '',
  filePath: rowValueNullish(row, 'filePath', 1) ?? '',
});

/** Valid LadybugDB node labels for safe Cypher query construction */
export const VALID_NODE_LABELS = new Set([
  'File',
  'Folder',
  'Function',
  'Class',
  'Interface',
  'Method',
  'CodeElement',
  'Community',
  'Process',
  'Struct',
  'Enum',
  'Macro',
  'Typedef',
  'Union',
  'Namespace',
  'Trait',
  'Impl',
  'TypeAlias',
  'Const',
  'Static',
  'Property',
  'Record',
  'Delegate',
  'Annotation',
  'Constructor',
  'Template',
  'Module',
  'Route',
  'Tool',
]);

/** Vector distance threshold for semantic search. Wider = more recall; narrower = more precision.
 *  Override at runtime via ONTOINDEX_VECTOR_THRESHOLD env var (e.g. set to 0.6 to restore old behaviour).
 */
const VECTOR_DISTANCE_THRESHOLD = (() => {
  const raw = process.env['ONTOINDEX_VECTOR_THRESHOLD'];
  if (!raw) return 0.85;
  const parsed = parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 2) return 0.85;
  return parsed;
})();

const MAX_MCP_CYPHER_LIMIT = (() => {
  const raw = Number.parseInt(
    process.env.ONTOINDEX_MCP_CYPHER_LIMIT_MAX ?? process.env.ONTOINDEX_API_QUERY_LIMIT_MAX ?? '',
    10,
  );
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 50_000) : 5_000;
})();

export function validateMcpCypherLimit(cypher: string): string | null {
  const resultLimit = findTopLevelResultLimit(cypher);
  if (resultLimit.kind === 'missing') {
    return `MCP Cypher queries must include LIMIT ${MAX_MCP_CYPHER_LIMIT} or lower`;
  }

  if (resultLimit.kind === 'invalid') {
    return 'MCP Cypher query LIMIT must be a positive integer';
  }

  if (resultLimit.limit > MAX_MCP_CYPHER_LIMIT) {
    return `MCP Cypher query LIMIT ${resultLimit.limit} exceeds maximum ${MAX_MCP_CYPHER_LIMIT}`;
  }

  return null;
}

const isExpectedEmbeddingUnavailableError = (err: unknown): boolean => {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /CodeEmbedding.*(does not exist|not found)/i.test(msg) ||
    /(table|relation).*CodeEmbedding.*(does not exist|not found)/i.test(msg) ||
    msg.includes('Embedding model not initialized')
  );
};

export async function queryCypher(
  repo: QueryRepoHandle,
  params: { query: string },
): Promise<CypherQueryResult> {
  if (!isLbugReady(repo.id)) {
    return { error: 'LadybugDB not ready. Index may be corrupted.' };
  }

  const readOnlyError = getCypherReadOnlyError(params.query);
  if (readOnlyError) return { error: readOnlyError };

  const limitError = validateMcpCypherLimit(params.query);
  if (limitError) return { error: limitError };

  try {
    // Prepared execution: the engine refuses a second statement instead of running it.
    return await executeParameterized(repo.id, params.query, {});
  } catch (err) {
    return { error: errorMessage(err, 'Query failed') };
  }
}

/**
 * Format raw Cypher result rows as a markdown table for LLM readability.
 * Falls back to raw result if rows aren't tabular objects.
 */
export function formatCypherAsMarkdown(
  result: unknown,
): MarkdownCypherResult | QueryErrorResponse | unknown {
  if (!Array.isArray(result) || result.length === 0) return result;

  const firstRow = result[0];
  if (!isQueryRow(firstRow)) return result;

  const keys = rowKeys(firstRow);
  if (keys.length === 0) return result;

  const header = '| ' + keys.join(' | ') + ' |';
  const separator = '| ' + keys.map(() => '---').join(' | ') + ' |';
  const dataRows = result.map((row) => {
    if (!isQueryRow(row)) return '| ' + keys.map(() => '').join(' | ') + ' |';
    return '| ' + keys.map((key) => stringifyRowValue(rowKeyValue(row, key))).join(' | ') + ' |';
  });

  return {
    markdown: [header, separator, ...dataRows].join('\n'),
    row_count: result.length,
  };
}

/**
 * BM25 keyword search helper - uses LadybugDB FTS for always-fresh results
 */
export async function bm25Search(
  repo: QueryRepoHandle,
  query: string,
  limit: number,
  scope?: import('../../core/search/bm25-index.js').FTSPathScope,
): Promise<{ results: SymbolSearchResult[]; ftsUsed: boolean }> {
  const { searchFTSFromLbug } = await import('../../core/search/bm25-index.js');
  let bm25Results;
  try {
    bm25Results = await searchFTSFromLbug(query, limit, repo.id, scope);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('OntoIndex: BM25/FTS search failed (FTS indexes may not exist) -', msg);
    return { results: [], ftsUsed: false };
  }

  const ftsUsed = bm25Results.length === 0 || bm25Results[0]?.ftsUsed !== false;

  const results: SymbolSearchResult[] = [];

  for (const bm25Result of bm25Results) {
    const fullPath = bm25Result.filePath;
    try {
      // Prefer direct nodeId lookup (exact FTS-matched nodes) over filePath fallback.
      // Without this, LIMIT 3 on filePath returns arbitrary symbols rather than
      // the nodes that actually scored highest in the BM25 index.
      const nodeIds = bm25Result.nodeIds?.length ? bm25Result.nodeIds : null;
      const symbols = nodeIds
        ? await executeParameterized(
            repo.id,
            `
            MATCH (n)
            WHERE n.id IN $nodeIds
            RETURN n.id AS id, n.name AS name, label(n) AS type, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine
          `,
            { nodeIds },
          )
        : await executeParameterized(
            repo.id,
            `
            MATCH (n)
            WHERE n.filePath = $filePath
            RETURN n.id AS id, n.name AS name, label(n) AS type, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine
            LIMIT 3
          `,
            { filePath: fullPath },
          );

      const symbolRows = symbols.filter(isQueryRow).map(toSymbolLookupRow);
      if (symbolRows.length > 0) {
        for (const sym of symbolRows) {
          results.push({
            nodeId: sym.id,
            name: sym.name,
            type: sym.type,
            filePath: sym.filePath,
            startLine: sym.startLine,
            endLine: sym.endLine,
            bm25Score: bm25Result.score,
          });
        }
      } else {
        const fileName = fullPath.split('/').pop() || fullPath;
        results.push({
          name: fileName,
          type: 'File',
          filePath: bm25Result.filePath,
          bm25Score: bm25Result.score,
        });
      }
    } catch {
      const fileName = fullPath.split('/').pop() || fullPath;
      results.push({
        name: fileName,
        type: 'File',
        filePath: bm25Result.filePath,
        bm25Score: bm25Result.score,
      });
    }
  }

  return { results, ftsUsed };
}

/**
 * Semantic vector search helper
 *
 * @param intentModelOverride  Optional model id selected by the intent router.
 *   When provided before the singleton selects a model, it is passed directly
 *   to the lazy embedder after the index identity check. It never changes the
 *   process-wide embedding configuration.
 */
export async function semanticSearch(
  repo: QueryRepoHandle,
  query: string,
  limit: number,
  intentModelOverride?: string,
  onStatus?: (status: {
    status: 'available' | 'unavailable' | 'degraded';
    reason?: string;
  }) => void,
): Promise<SymbolSearchResult[]> {
  try {
    if (repo.workspaceVectors === null) {
      onStatus?.({ status: 'unavailable', reason: 'No verified workspace vectors.' });
      return [];
    }
    // Check if embedding table exists before loading the model. Use an existence
    // probe instead of COUNT(*) so every MCP query does not scan the full table.
    const tableCheck = await executeQuery(
      repo.id,
      `MATCH (e:${EMBEDDING_TABLE_NAME}) RETURN e.nodeId AS nodeId LIMIT 1`,
    );
    if (!tableCheck.length) {
      onStatus?.({ status: 'unavailable', reason: 'No indexed embeddings.' });
      return [];
    }

    const meta =
      repo.workspaceVectors ??
      (await (await import('../../storage/repo-manager.js')).loadMeta(repo.storagePath ?? repo.id));
    if (!meta?.model_hash?.trim()) {
      throw new EmbeddingRevisionMismatchError(
        'Embedding model identity is missing from index metadata; refusing semantic search against vectors with an unverified model.',
      );
    }
    const {
      embedQuery,
      getEmbeddingDims,
      getMcpEmbeddingModelId,
      isMcpEmbeddingModelSelected,
      isEmbedderReady,
    } = await import('../core/embedder.js');
    const useIntentModelOverride = Boolean(
      intentModelOverride?.trim() && !isEmbedderReady() && !isMcpEmbeddingModelSelected(),
    );
    const configuredModelId = useIntentModelOverride
      ? intentModelOverride!.trim()
      : typeof getMcpEmbeddingModelId === 'function'
        ? getMcpEmbeddingModelId()
        : getConfiguredEmbeddingModelId();
    const revisionMismatch = getEmbeddingRevisionMismatch(
      meta?.embedding_revision,
      getConfiguredEmbeddingRevision(),
      meta?.model_hash,
      useIntentModelOverride && configuredModelId !== getConfiguredEmbeddingModelId()
        ? null
        : undefined,
      configuredModelId,
    );
    if (revisionMismatch) {
      if (!repo.workspaceVectors) throw new EmbeddingRevisionMismatchError(revisionMismatch);
      onStatus?.({ status: 'unavailable', reason: revisionMismatch });
      return [];
    }

    // Apply intent-based model override on cold-start path only.
    // Once the singleton embedder is warm, the model is fixed for the process
    // lifetime — the override is a no-op but is still captured in query_intent.
    const queryVec = await embedQuery(
      query,
      useIntentModelOverride ? configuredModelId : undefined,
    );
    const dims = getEmbeddingDims();
    const queryVecStr = `[${queryVec.join(',')}]`;

    const ladybugVectorRows = async (fetchLimit: number): Promise<EmbeddingSearchRow[]> => {
      const vectorQuery = `
        CALL QUERY_VECTOR_INDEX('${EMBEDDING_TABLE_NAME}', '${EMBEDDING_INDEX_NAME}',
          CAST(${queryVecStr} AS FLOAT[${dims}]), ${fetchLimit})
        YIELD node AS emb, distance
        WITH emb, distance
        WHERE distance < ${VECTOR_DISTANCE_THRESHOLD}
        RETURN emb.nodeId AS nodeId, emb.chunkIndex AS chunkIndex,
               emb.startLine AS startLine, emb.endLine AS endLine, distance
        ORDER BY distance
      `;

      const embResults = await executeQuery(repo.id, vectorQuery);
      return embResults.filter(isQueryRow).map(toEmbeddingSearchRow);
    };

    // A base Zvec sidecar belongs to a different snapshot. Workspace vectors
    // live in the same pinned Ladybug database as their symbols and FTS index.
    const vectorPlan = repo.workspaceVectors
      ? { fetchRows: ladybugVectorRows }
      : await resolveSemanticVectorRowsFetcher(repo, queryVec, ladybugVectorRows);
    const bestChunks = await collectBestChunks(
      limit,
      vectorPlan.fetchRows as Parameters<typeof collectBestChunks>[1],
    );

    onStatus?.({ status: 'available' });

    if (bestChunks.size === 0) return [];

    const results: SymbolSearchResult[] = [];

    for (const [nodeId, chunk] of Array.from(bestChunks.entries()).slice(0, limit)) {
      const labelEndIdx = nodeId.indexOf(':');
      const label = labelEndIdx > 0 ? nodeId.substring(0, labelEndIdx) : 'Unknown';

      if (!VALID_NODE_LABELS.has(label)) continue;

      try {
        const nodeQuery =
          label === 'File'
            ? `MATCH (n:File {id: $nodeId}) RETURN n.name AS name, n.filePath AS filePath`
            : `MATCH (n:\`${label}\` {id: $nodeId}) RETURN n.name AS name, n.filePath AS filePath`;

        const nodeRows = await executeParameterized(repo.id, nodeQuery, { nodeId });
        const nodeRow = nodeRows.find(isQueryRow);
        if (nodeRow) {
          const node = toNodeLookupRow(nodeRow);
          results.push({
            nodeId,
            name: node.name,
            type: label,
            filePath: node.filePath,
            distance: chunk.distance,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
          });
        }
      } catch {}
    }

    return results;
  } catch (err) {
    if (err instanceof EmbeddingRevisionMismatchError) throw err;
    onStatus?.({
      status: isExpectedEmbeddingUnavailableError(err) ? 'unavailable' : 'degraded',
      reason: err instanceof Error ? err.message : String(err),
    });
    // Expected when embeddings are disabled — fall back to BM25-only.
    // Unexpected vector/DB/model errors are logged so degraded search is visible.
    if (!isExpectedEmbeddingUnavailableError(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`OntoIndex [semantic-search]: ${msg}`);
    }
    return [];
  }
}
