import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getLanguageFromFilename } from 'ontoindex-shared';
import { executeParameterized } from '../../core/lbug/pool-adapter.js';
import { queryRowValue as rowValueNullish } from '../../core/lbug/query-row.js';
import { classifyLbugOpenError, retryLbugBufferPoolRead } from '../../core/lbug/open-error.js';
import { createKnowledgeGraph } from '../../core/graph/graph.js';
import { createASTCache } from '../../core/ingestion/ast-cache.js';
import { processParsing } from '../../core/ingestion/parsing-processor.js';
import { createResolutionContext } from '../../core/ingestion/model/resolution-context.js';
import { isLanguageAvailable } from '../../core/tree-sitter/parser-loader.js';
import { execFileText } from '../../core/process/exec-file.js';
import {
  IMPACT_RELATION_CONFIDENCE,
  VALID_RELATION_TYPES,
  clampImpactDepth,
  isTestFilePath,
  resolveRelationTypes,
  runImpactKernel,
  type ImpactKernelRawCounts,
} from '../../core/impact/impact-kernel.js';
import { resolveSymbolCandidates, toSymbolIdentity } from './backend-symbol-resolution.js';
import {
  isAutomaticWorkspaceEnabled,
  getCommittedRead,
  getOverlaySnapshot,
  queryOverlay,
  isAuthoritativePath,
} from './backend-overlay.js';

interface ImpactRepoHandle {
  id: string;
  name: string;
  repoPath?: string;
  storagePath?: string;
}

export { IMPACT_RELATION_CONFIDENCE, VALID_RELATION_TYPES, isTestFilePath };

type QueryRow = Record<string, unknown> | readonly unknown[];
type ImpactSymbolRow = QueryRow;
type ProcessImpactRow = QueryRow;
type ProcessMinStepRow = QueryRow;
type ModuleImpactRow = QueryRow;

interface ImpactedNode {
  depth: number;
  id: string;
  name: unknown;
  type: unknown;
  filePath: string;
  relationType: string | undefined;
  confidence: number;
  dirty?: true;
}

interface AffectedProcess {
  name: string;
  type: string;
  filePath: string;
  affected_process_count: number;
  total_hits: number;
  earliest_broken_step: number | null;
}

interface AffectedModule {
  name: string;
  hits: number;
  impact: 'direct' | 'indirect' | 'unknown';
}

type ImpactDirection = ImpactParams['direction'];
type ImpactRisk = 'UNKNOWN' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
type ResolutionReason =
  | 'selector-invalid'
  | 'not-in-index'
  | 'dirty-file-not-indexed'
  | 'untracked-file-not-indexed'
  | 'deleted-file'
  | 'ambiguous'
  | 'unsupported-language'
  | 'source-status-failed'
  | 'source-parse-failed';

interface ImpactCandidate {
  uid: string;
  name: string;
  kind: string;
  filePath: string;
  line: number | undefined;
  score: number;
}

interface ImpactBaseResult {
  target: {
    id?: string;
    name: unknown;
    type?: string;
    filePath?: unknown;
  };
  direction: ImpactDirection;
  impactedCount: number;
  risk: ImpactRisk;
  error?: string;
  resolutionReason?: ResolutionReason;
  resolutionStatus?: 'graph' | 'source-only';
  graphImpactAvailable?: boolean;
  source?: 'overlay' | 'workspace-graph';
}

interface ImpactErrorResult extends ImpactBaseResult {
  risk: 'UNKNOWN';
  error: string;
  suggestion?: string;
  warnings?: string[];
}

interface ImpactAmbiguousResult extends ImpactBaseResult {
  status: 'ambiguous';
  message: string;
  risk: 'UNKNOWN';
  candidates: ImpactCandidate[];
  resolutionReason: 'ambiguous';
}

interface ImpactSourceOnlyResult extends ImpactBaseResult {
  risk: 'UNKNOWN';
  resolutionStatus: 'source-only';
  graphImpactAvailable: false;
  resolutionReason: 'dirty-file-not-indexed' | 'untracked-file-not-indexed';
  sourceIdentity: {
    nodeId: string;
    name: string;
    kind: string;
    filePath: string;
    startLine?: number;
    endLine?: number;
    sourceDigest: string;
  };
  suggestion: string;
}

interface ImpactSuccessResult extends ImpactBaseResult {
  target: {
    id: string;
    name: unknown;
    type: string;
    filePath: unknown;
  };
  risk: ImpactRisk;
  partial?: true;
  traversalComplete?: false;
  warnings?: string[];
  summary: {
    direct: number;
    processes_affected: number;
    modules_affected: number;
  };
  affected_processes: AffectedProcess[];
  affected_modules: AffectedModule[];
  byDepth: Record<number, ImpactedNode[]>;
  rawCounts?: ImpactKernelRawCounts;
}

interface ImpactOverlayResult extends ImpactBaseResult {
  target: ImpactBaseResult['target'] & {
    startLine: number;
    endLine: number;
    source: 'overlay';
  };
  source: 'overlay';
  risk: 'UNKNOWN';
  graphImpactAvailable: false;
  message: string;
  impacted: [];
  byDepth: Record<number, never[]>;
}

type ImpactResult =
  | ImpactErrorResult
  | ImpactAmbiguousResult
  | ImpactSourceOnlyResult
  | ImpactOverlayResult
  | ImpactSuccessResult;

export function impactResultCompleteness(
  result: ImpactResult | undefined,
): 'complete' | 'partial' | 'failed' {
  if (!result || result.error || (result.risk === 'UNKNOWN' && !result.impactedCount)) {
    return 'failed';
  }
  if (
    ('partial' in result && result.partial === true) ||
    ('traversalComplete' in result && result.traversalComplete === false)
  ) {
    return 'partial';
  }
  return 'complete';
}

function logQueryError(context: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`OntoIndex [${context}]: ${msg}`);
}

function rowStringOr(row: QueryRow, key: string, index: number, fallback = ''): string {
  const value = rowValueNullish(row, key, index);
  return value === null || value === undefined ? fallback : String(value);
}

function numberOrInfinity(value: unknown): number {
  if (value === null || value === undefined) return Infinity;
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : Infinity;
}

type ImpactParams = {
  target: string;
  target_uid?: string;
  nodeId?: string;
  file_path?: string;
  kind?: string;
  direction: 'upstream' | 'downstream';
  maxDepth?: number;
  relationTypes?: string[];
  includeTests?: boolean;
  minConfidence?: number;
  signal?: AbortSignal;
};

function retryCalls(repoName: string, nodeId: string, name: string): string[] {
  return [
    `inspect({ action: "context", repo: "${repoName}", uid: "${nodeId}" })`,
    `impact({ action: "symbol", repo: "${repoName}", target_uid: "${nodeId}", target: "${name}" })`,
  ];
}

export async function runImpact(
  repo: ImpactRepoHandle,
  params: ImpactParams,
): Promise<ImpactResult> {
  try {
    return await impactImpl(repo, params);
  } catch (err: unknown) {
    if (classifyLbugOpenError(err) === 'resource') throw err;
    return {
      error: (err instanceof Error ? err.message : String(err)) || 'Impact analysis failed',
      target: { name: params.target },
      direction: params.direction,
      impactedCount: 0,
      risk: 'UNKNOWN',
      suggestion: 'The graph query failed — try ontoindex context <symbol> as a fallback',
    };
  }
}

export const DIRTY_MENTION_MAX_FILES = 100;
export const DIRTY_MENTION_MAX_BYTES = 256 * 1024;

/** Conservative evidence of callers absent from the committed graph. */
export async function findDirtyMentions(
  repoPath: string,
  dirtyPaths: ReadonlySet<string>,
  name: string,
): Promise<string[]> {
  if (!name || dirtyPaths.size === 0) return [];
  const root = await fs.realpath(repoPath).catch(() => undefined);
  if (!root) return [];
  const pattern = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  const mentions: string[] = [];
  for (const filePath of [...dirtyPaths].slice(0, DIRTY_MENTION_MAX_FILES)) {
    if (!getLanguageFromFilename(filePath)) continue;
    const absolute = path.resolve(root, filePath);
    if (!absolute.startsWith(`${root}${path.sep}`)) continue;
    const canonical = await fs.realpath(absolute).catch(() => undefined);
    if (!canonical || !canonical.startsWith(`${root}${path.sep}`)) continue;
    const handle = await fs.open(canonical, 'r').catch(() => undefined);
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > DIRTY_MENTION_MAX_BYTES) continue;
      const buffer = Buffer.alloc(DIRTY_MENTION_MAX_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (pattern.test(buffer.toString('utf8', 0, bytesRead))) mentions.push(filePath);
    } catch {
      // Missing or unreadable dirty files provide no mention evidence.
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
  return mentions;
}

async function impactImpl(repo: ImpactRepoHandle, params: ImpactParams): Promise<ImpactResult> {
  throwIfAborted(params.signal);
  const { target, direction } = params;
  if (!target?.trim() && !params.target_uid && !params.nodeId) {
    return unknownImpact(
      params,
      'selector-invalid',
      'A non-empty target or target_uid is required.',
    );
  }
  const maxDepth = clampImpactDepth(params.maxDepth);
  const relationTypes = resolveRelationTypes(params.relationTypes);
  const includeTests = params.includeTests ?? false;
  const minConfidence = params.minConfidence ?? 0;

  let outcome: Awaited<ReturnType<typeof resolveSymbolCandidates>> | undefined;
  let dirtyPaths: ReadonlySet<string> | undefined;
  let tombstones: ReadonlySet<string> | undefined;
  const automaticWorkspace = isAutomaticWorkspaceEnabled();
  if (repo.repoPath && repo.storagePath) {
    const snapshot = await getOverlaySnapshot({
      id: repo.id,
      repoPath: repo.repoPath,
      storagePath: repo.storagePath,
    }).catch((error) => {
      if (automaticWorkspace) throw error;
      return undefined;
    });
    if (
      automaticWorkspace &&
      snapshot &&
      !snapshot.usable &&
      (snapshot.dirtyPaths.size > 0 || (snapshot.configPaths?.size ?? 0) > 0)
    ) {
      throw new Error(snapshot.reason ?? 'Automatic workspace snapshot is unavailable');
    }
    dirtyPaths = snapshot?.dirtyPaths;
    tombstones = snapshot?.tombstones;
    if (snapshot?.usable) {
      // Dirty-file source fallback returns early, so try the overlay first.
      outcome = await resolveSymbolCandidates(
        repo,
        { uid: params.target_uid ?? params.nodeId, name: target },
        { file_path: params.file_path, kind: params.kind },
        { snapshot },
      );
    }
  }

  if (
    !getCommittedRead(repo.id) &&
    !automaticWorkspace &&
    (outcome?.kind !== 'ok' || outcome.symbol.source !== 'overlay')
  ) {
    const sourceFallback = await resolveSourceOnly(repo, params);
    if (sourceFallback?.kind === 'found') return sourceOnlyImpact(sourceFallback, direction);
    if (sourceFallback?.kind === 'unavailable') {
      return unknownImpact(
        params,
        sourceFallback.reason,
        `Current source could not resolve '${target}' in '${params.file_path}'.`,
      );
    }
  }

  outcome ??= await resolveSymbolCandidates(
    repo,
    { uid: params.target_uid ?? params.nodeId, name: target },
    { file_path: params.file_path, kind: params.kind },
  );

  if (outcome.kind === 'not_found') {
    const missing = params.target_uid ?? params.nodeId ?? target;
    return {
      error: `Target '${missing}' not found`,
      target: { name: target },
      direction,
      impactedCount: 0,
      risk: 'UNKNOWN',
      resolutionReason: 'not-in-index',
      graphImpactAvailable: false,
      ...(outcome.warning !== undefined && { warnings: [outcome.warning] }),
    };
  }

  if (outcome.kind === 'ambiguous') {
    return {
      status: 'ambiguous',
      message: `Found ${outcome.candidates.length} symbols matching '${target}'. Use target_uid, file_path, or kind to disambiguate.`,
      target: { name: target },
      direction,
      impactedCount: 0,
      risk: 'UNKNOWN',
      resolutionReason: 'ambiguous',
      candidates: outcome.candidates.map((c) => ({
        ...toSymbolIdentity(c),
        uid: c.id,
        name: c.name,
        kind: c.type,
        filePath: c.filePath,
        line: c.startLine,
        score: Number(c.score.toFixed(2)),
        ...(c.source ? { source: c.source } : {}),
        suggestedNextCalls: retryCalls(repo.name, c.id, c.name),
      })),
    };
  }

  const sym = {
    id: outcome.symbol.id,
    name: outcome.symbol.name,
    filePath: outcome.symbol.filePath,
  };
  const symType = outcome.resolvedLabel || outcome.symbol.type || '';

  throwIfAborted(params.signal);
  const workspaceSnapshot =
    outcome.symbol.graph === 'workspace-graph' ? outcome.snapshot : undefined;
  if (workspaceSnapshot && !isAuthoritativePath(workspaceSnapshot, sym.filePath)) {
    return {
      ...unknownImpact(
        params,
        'source-parse-failed',
        'The target file failed to parse; an empty result is not proof of zero impact.',
      ),
      source: 'workspace-graph',
    };
  }
  if (outcome.symbol.source === 'overlay' && !workspaceSnapshot) {
    return {
      target: {
        ...sym,
        type: symType,
        startLine: outcome.symbol.startLine,
        endLine: outcome.symbol.endLine,
        source: 'overlay',
      },
      direction,
      source: 'overlay',
      risk: 'UNKNOWN',
      graphImpactAvailable: false,
      impactedCount: 0,
      impacted: [],
      byDepth: {},
      message:
        'Graph impact is unavailable for uncommitted symbols: the overlay contains symbols only. Empty results do not mean zero callers or zero impact.',
    };
  }
  const result = await runImpactBFS(repo, sym, symType, direction, {
    maxDepth,
    relationTypes,
    includeTests,
    minConfidence,
    dirtyPaths: workspaceSnapshot ? undefined : dirtyPaths,
    query:
      workspaceSnapshot && repo.repoPath && repo.storagePath
        ? (cypher, queryParams) =>
            queryOverlay(
              { id: repo.id, repoPath: repo.repoPath!, storagePath: repo.storagePath! },
              cypher,
              queryParams,
              workspaceSnapshot.generation,
            )
        : undefined,
    signal: params.signal,
  });
  if (workspaceSnapshot) {
    result.source = 'workspace-graph';
    result.graphImpactAvailable = true;
  }
  if (!automaticWorkspace && !workspaceSnapshot && repo.repoPath && dirtyPaths?.size) {
    const candidates = new Set(
      [...dirtyPaths].filter(
        (filePath) =>
          !tombstones?.has(filePath) &&
          filePath.replace(/\\/g, '/') !== sym.filePath.replace(/\\/g, '/'),
      ),
    );
    const mentions = await findDirtyMentions(repo.repoPath, candidates, sym.name);
    if (mentions.length > 0) {
      result.partial = true;
      result.traversalComplete = false;
      result.warnings = [
        ...(result.warnings ?? []),
        ...mentions.map(
          (filePath) =>
            `Dirty file ${filePath} mentions ${sym.name}; callers added there are not in the graph`,
        ),
      ];
    }
  }
  return result;
}

function sourceOnlyImpact(
  source: Extract<Awaited<ReturnType<typeof resolveSourceOnly>>, { kind: 'found' }>,
  direction: ImpactDirection,
): ImpactSourceOnlyResult {
  return {
    target: { id: source.nodeId, name: source.name, type: source.type, filePath: source.filePath },
    direction,
    impactedCount: 0,
    risk: 'UNKNOWN',
    resolutionStatus: 'source-only',
    graphImpactAvailable: false,
    resolutionReason: source.reason,
    sourceIdentity: {
      nodeId: source.nodeId,
      name: source.name,
      kind: source.type,
      filePath: source.filePath,
      ...(source.startLine !== undefined ? { startLine: source.startLine } : {}),
      ...(source.endLine !== undefined ? { endLine: source.endLine } : {}),
      sourceDigest: source.sourceDigest,
    },
    suggestion:
      'Current source proves symbol identity, but graph impact is unavailable. Re-analyze this repository before treating impact as authoritative.',
  };
}

function unknownImpact(
  params: ImpactParams,
  resolutionReason: ResolutionReason,
  error: string,
): ImpactErrorResult {
  return {
    error,
    target: { name: params.target },
    direction: params.direction,
    impactedCount: 0,
    risk: 'UNKNOWN',
    resolutionReason,
    graphImpactAvailable: false,
  };
}

async function resolveSourceOnly(
  repo: ImpactRepoHandle,
  params: ImpactParams,
): Promise<
  | {
      kind: 'found';
      reason: 'dirty-file-not-indexed' | 'untracked-file-not-indexed';
      nodeId: string;
      name: string;
      type: string;
      filePath: string;
      startLine?: number;
      endLine?: number;
      sourceDigest: string;
    }
  | { kind: 'unavailable'; reason: Exclude<ResolutionReason, 'selector-invalid'> }
  | null
> {
  if (!repo.repoPath || !params.file_path) return null;
  const filePath = params.file_path.replace(/\\/g, '/');
  const absolutePath = path.resolve(repo.repoPath, filePath);
  const repoRoot = path.resolve(repo.repoPath);
  if (absolutePath !== repoRoot && !absolutePath.startsWith(`${repoRoot}${path.sep}`)) {
    return { kind: 'unavailable', reason: 'not-in-index' };
  }

  const stat = await fs.stat(absolutePath).catch(() => null);
  const status = await fileStatus(repoRoot, filePath).catch(() => 'unknown' as const);
  if (status === 'unknown') {
    // Some registered repositories are graph stores without a source checkout.
    // With no current file to overlay, continue with graph resolution.
    return stat ? { kind: 'unavailable', reason: 'source-status-failed' } : null;
  }
  if (status === 'deleted') return { kind: 'unavailable', reason: 'deleted-file' };
  if (status !== 'dirty' && status !== 'untracked') return null;
  if (!stat) return { kind: 'unavailable', reason: 'deleted-file' };
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
    return { kind: 'unavailable', reason: 'source-parse-failed' };
  }
  const language = getLanguageFromFilename(filePath);
  if (!language || !isLanguageAvailable(language)) {
    return { kind: 'unavailable', reason: 'unsupported-language' };
  }

  const content = await fs.readFile(absolutePath, 'utf8');
  const graph = createKnowledgeGraph();
  const context = createResolutionContext();
  const astCache = createASTCache(1);
  try {
    await processParsing(
      graph,
      [{ path: filePath, content }],
      repoRoot,
      context.model.symbols,
      astCache,
    );
  } catch {
    return { kind: 'unavailable', reason: 'source-parse-failed' };
  } finally {
    astCache.clear();
  }

  const target = params.target?.trim() ?? '';
  const targetUid = params.target_uid ?? params.nodeId;
  const simpleTarget = target.split(/::|\./).pop() ?? target;
  const matches = graph.nodes.filter((node) => {
    const name = String(node.properties?.name ?? '');
    return node.id === targetUid || name === target || name === simpleTarget || node.id === target;
  });
  if (matches.length !== 1) {
    return { kind: 'unavailable', reason: matches.length > 1 ? 'ambiguous' : 'not-in-index' };
  }
  const node = matches[0];
  return {
    kind: 'found',
    reason: status === 'untracked' ? 'untracked-file-not-indexed' : 'dirty-file-not-indexed',
    nodeId: node.id,
    name: String(node.properties?.name ?? simpleTarget),
    type: node.label,
    filePath: String(node.properties?.filePath ?? filePath),
    startLine: numberProperty(node.properties?.startLine),
    endLine: numberProperty(node.properties?.endLine),
    sourceDigest: createHash('sha256').update(content).digest('hex'),
  };
}

async function fileStatus(
  repoPath: string,
  filePath: string,
): Promise<'clean' | 'dirty' | 'untracked' | 'deleted'> {
  const output = await execFileText('git', ['status', '--porcelain=v1', '--', filePath], {
    cwd: repoPath,
    timeoutMs: 5_000,
    maxBuffer: 1024 * 1024,
  });
  const code = output.slice(0, 2);
  if (code === '??') return 'untracked';
  if (code.includes('D')) return 'deleted';
  return code.trim() ? 'dirty' : 'clean';
}

function numberProperty(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason instanceof Error ? signal.reason.message : signal.reason;
  throw new Error(reason ? `Impact analysis aborted: ${reason}` : 'Impact analysis aborted');
}

export async function runImpactBFS(
  repo: ImpactRepoHandle,
  sym: ImpactSymbolRow,
  symType: string,
  direction: 'upstream' | 'downstream',
  opts: {
    maxDepth: number;
    relationTypes: string[];
    includeTests: boolean;
    minConfidence: number;
    dirtyPaths?: ReadonlySet<string>;
    query?: (cypher: string, params: Record<string, unknown>) => Promise<unknown[]>;
    signal?: AbortSignal;
  },
): Promise<ImpactSuccessResult> {
  const executeQuery =
    opts.query ??
    ((cypher: string, params: Record<string, unknown>) =>
      executeParameterized(repo.id, cypher, params));
  const query = async (cypher: string, params: Record<string, unknown>): Promise<unknown[]> => {
    throwIfAborted(opts.signal);
    const rows = await retryLbugBufferPoolRead(() => {
      throwIfAborted(opts.signal);
      return executeQuery(cypher, params);
    }, opts.signal);
    return rows;
  };
  const symId = String(rowValueNullish(sym, 'id', 0) || '');
  const kernel = await runImpactKernel(
    repo,
    {
      id: symId,
      name: rowValueNullish(sym, 'name', 1),
      type: symType,
      filePath: rowValueNullish(sym, 'filePath', 2),
    },
    {
      direction,
      maxDepth: opts.maxDepth,
      relationTypes: opts.relationTypes,
      includeTests: opts.includeTests,
      minConfidence: opts.minConfidence,
      dirtyPaths: opts.dirtyPaths,
      query: opts.query,
      signal: opts.signal,
    },
  );
  const impacted = kernel.impacted;
  const grouped = kernel.byDepth;
  const warnings = [...kernel.warnings];
  let partial = kernel.partial;
  let enrichmentFailed = false;
  const enrichmentFailure = (context: string, error: unknown): void => {
    if (classifyLbugOpenError(error) === 'resource') throw error;
    logQueryError(context, error);
    partial = true;
    enrichmentFailed = true;
    warnings.push(
      `${context} query failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  };
  const directCount = (grouped[1] || []).length;
  let affectedProcesses: AffectedProcess[] = [];
  let affectedModules: AffectedModule[] = [];

  if (impacted.length > 0) {
    const CHUNK_SIZE = 100;
    const MAX_CHUNKS = parseInt(process.env.IMPACT_MAX_CHUNKS || '10', 10);

    const entryPointMap = new Map<
      string,
      {
        name: string;
        type: string;
        filePath: string;
        affected_process_count: number;
        total_hits: number;
        earliest_broken_step: number;
      }
    >();

    const processToEntryPoint = new Map<string, string>();
    const processesMissingMinStep = new Set<string>();

    let chunksProcessed = 0;
    for (
      let i = 0;
      i < impacted.length && chunksProcessed < MAX_CHUNKS && !opts.signal?.aborted;
      i += CHUNK_SIZE, chunksProcessed++
    ) {
      const chunk = impacted.slice(i, i + CHUNK_SIZE);
      const ids = chunk.map((item) => String(item.id ?? ''));

      try {
        const rows = (await query(
          `
          MATCH (s)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
          WHERE s.id IN $ids
          WITH p, COUNT(DISTINCT s.id) AS hits, MIN(r.step) AS minStep
          RETURN p.id AS pId, p.heuristicLabel AS name, p.processType AS processType,
                 p.entryPointId AS entryPointId, hits, minStep, p.stepCount AS stepCount
        `,
          { ids },
        )) as ProcessImpactRow[];
        // Look entry points up separately. Joining them per process row with an unlabeled
        // `(ep {id: p.entryPointId})` can exhaust a small committed read buffer.
        const entryPointIds = [
          ...new Set(
            rows.map((row) => rowValueNullish(row, 'entryPointId', 3)).filter((id) => id != null),
          ),
        ];
        const entryPoints = new Map<unknown, QueryRow>();
        if (entryPointIds.length > 0 && !opts.signal?.aborted) {
          const epRows = (await query(
            `MATCH (ep) WHERE ep.id IN $entryPointIds
             RETURN ep.id AS id, ep.name AS name, label(ep) AS type, ep.filePath AS filePath`,
            { entryPointIds },
          )) as QueryRow[];
          for (const epRow of epRows) entryPoints.set(rowValueNullish(epRow, 'id', 0), epRow);
        }

        for (const row of rows) {
          const pId = rowValueNullish(row, 'pId', 0);
          const epId = rowValueNullish(row, 'entryPointId', 3) ?? rowValueNullish(row, 'pId', 0);
          if (pId) processToEntryPoint.set(String(pId), String(epId));
          const epRow = entryPoints.get(rowValueNullish(row, 'entryPointId', 3)) ?? {};

          const epNameRaw =
            rowValueNullish(epRow, 'name', 1) ?? rowValueNullish(row, 'name', 1) ?? 'unknown';
          const epName =
            typeof epNameRaw === 'string' && epNameRaw.trim().length > 0
              ? epNameRaw.trim()
              : 'unknown';

          const epTypeRaw = rowValueNullish(epRow, 'type', 2) ?? '';
          const epType =
            typeof epTypeRaw === 'string' && epTypeRaw.trim().length > 0
              ? epTypeRaw.trim()
              : 'Function';

          const epFilePathRaw = rowValueNullish(epRow, 'filePath', 3) ?? '';
          const epFilePath =
            typeof epFilePathRaw === 'string' ? epFilePathRaw : String(epFilePathRaw);
          const hitsRaw = rowValueNullish(row, 'hits', 4) ?? 0;
          const hits = typeof hitsRaw === 'number' ? hitsRaw : Number(hitsRaw) || 0;
          const minStep = rowValueNullish(row, 'minStep', 5);
          if (minStep === null || minStep === undefined) {
            if (pId) processesMissingMinStep.add(String(pId));
          }
          const entryPointId = String(epId);
          if (!entryPointMap.has(entryPointId)) {
            entryPointMap.set(entryPointId, {
              name: epName,
              type: epType,
              filePath: epFilePath,
              affected_process_count: 0,
              total_hits: 0,
              earliest_broken_step: Infinity,
            });
          }
          const ep = entryPointMap.get(entryPointId)!;
          ep.affected_process_count += 1;
          ep.total_hits += hits;
          ep.earliest_broken_step = Math.min(ep.earliest_broken_step, numberOrInfinity(minStep));
        }
      } catch (e) {
        enrichmentFailure('impact:process-chunk', e);
      }
    }

    if (processesMissingMinStep.size > 0 && !opts.signal?.aborted) {
      try {
        const pIds = Array.from(processesMissingMinStep);
        const allImpactedIds = impacted.map((it) => String(it.id ?? ''));
        const missingRows = (await query(
          `
          MATCH (s)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
          WHERE p.id IN $pIds AND s.id IN $ids
          RETURN p.id AS pid, MIN(r.step) AS minStep
        `,
          { pIds, ids: allImpactedIds },
        )) as ProcessMinStepRow[];

        for (const mr of missingRows) {
          const pid = rowValueNullish(mr, 'pid', 0);
          const minStep = rowValueNullish(mr, 'minStep', 1);
          const epId = processToEntryPoint.get(String(pid));
          if (!epId) continue;
          const ep = entryPointMap.get(epId);
          if (!ep) continue;
          ep.earliest_broken_step = Math.min(ep.earliest_broken_step, numberOrInfinity(minStep));
        }
      } catch (e) {
        enrichmentFailure('impact:process-chunk-backfill', e);
      }
    }

    if (chunksProcessed * CHUNK_SIZE < impacted.length) {
      partial = true;
    }

    affectedProcesses = Array.from(entryPointMap.values())
      .map((ep) => ({
        ...ep,
        earliest_broken_step: ep.earliest_broken_step === Infinity ? null : ep.earliest_broken_step,
      }))
      .sort((a, b) => b.total_hits - a.total_hits);

    const maxItems = Math.min(impacted.length, MAX_CHUNKS * CHUNK_SIZE);
    const cappedImpacted = impacted.slice(0, maxItems);
    const allIdsArr = cappedImpacted.map((i) => String(i.id ?? ''));
    const d1Items = (grouped[1] || []).slice(0, maxItems);
    const d1IdsArr = d1Items.map((i) => String(i.id ?? ''));

    const moduleHitsMap = new Map<string, number>();
    const directModuleSet = new Set<string>();
    let classifiedDirectIds = 0;

    const runModuleChunk = async (idsChunk: string[]) => {
      if (!idsChunk || idsChunk.length === 0) return;
      try {
        const rows = (await query(
          `
          MATCH (s)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
          WHERE s.id IN $ids
          RETURN c.heuristicLabel AS name, COUNT(DISTINCT s.id) AS hits
          ORDER BY hits DESC
          LIMIT 20
        `,
          { ids: idsChunk },
        )) as ModuleImpactRow[];

        for (const r of rows) {
          const name = rowValueNullish(r, 'name', 0) ?? null;
          const hitsRaw = rowValueNullish(r, 'hits', 1) || 0;
          const hits = typeof hitsRaw === 'number' ? hitsRaw : Number(hitsRaw) || 0;
          if (!name) continue;
          const moduleName = String(name);
          moduleHitsMap.set(moduleName, (moduleHitsMap.get(moduleName) || 0) + hits);
        }
      } catch (e) {
        enrichmentFailure('impact:module-chunk', e);
      }
    };

    for (let i = 0; i < allIdsArr.length && !opts.signal?.aborted; i += CHUNK_SIZE) {
      const chunkIds = allIdsArr.slice(i, i + CHUNK_SIZE);
      await runModuleChunk(chunkIds);
    }

    const runDirectModuleChunk = async (idsChunk: string[]) => {
      if (!idsChunk || idsChunk.length === 0) return;
      try {
        const rows = (await query(
          `
          MATCH (s)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
          WHERE s.id IN $ids
          RETURN DISTINCT c.heuristicLabel AS name
        `,
          { ids: idsChunk },
        )) as ModuleImpactRow[];
        for (const r of rows) {
          const name = rowValueNullish(r, 'name', 0) ?? null;
          if (name) directModuleSet.add(String(name));
        }
        classifiedDirectIds += idsChunk.length;
      } catch (e) {
        enrichmentFailure('impact:direct-module-chunk', e);
      }
    };

    for (let i = 0; i < d1IdsArr.length && !opts.signal?.aborted; i += CHUNK_SIZE) {
      const chunkIds = d1IdsArr.slice(i, i + CHUNK_SIZE);
      await runDirectModuleChunk(chunkIds);
    }

    const moduleRows = Array.from(moduleHitsMap.entries())
      .map(([name, hits]) => ({ name, hits }))
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 20);

    const directModuleRows = Array.from(directModuleSet).map((name) => ({ name }));

    const directModuleNameSet = new Set(directModuleRows.map((r) => r.name));
    affectedModules = moduleRows.map((r) => {
      const name = r.name;
      const hits = r.hits;
      return {
        name,
        hits,
        impact: directModuleNameSet.has(name)
          ? 'direct'
          : !kernel.partial && classifiedDirectIds === directCount
            ? 'indirect'
            : 'unknown',
      };
    });
  }

  if (opts.signal?.aborted) {
    partial = true;
    enrichmentFailed = true;
    warnings.push('Impact analysis aborted: enrichment cancelled');
  }

  const processCount = affectedProcesses.length;
  const moduleCount = affectedModules.length;
  let risk: ImpactSuccessResult['risk'] = 'LOW';
  if (kernel.traversalFailed || enrichmentFailed) {
    risk = 'UNKNOWN';
  } else if (directCount >= 30 || processCount >= 5 || moduleCount >= 5 || impacted.length >= 200) {
    risk = 'CRITICAL';
  } else if (directCount >= 15 || processCount >= 3 || moduleCount >= 3 || impacted.length >= 100) {
    risk = 'HIGH';
  } else if (directCount >= 5 || impacted.length >= 30) {
    risk = 'MEDIUM';
  }

  return {
    target: {
      id: symId,
      name: rowValueNullish(sym, 'name', 1),
      type: symType,
      filePath: rowValueNullish(sym, 'filePath', 2),
    },
    direction,
    impactedCount: impacted.length,
    risk,
    ...(partial && { partial: true }),
    ...((kernel.traversalFailed || enrichmentFailed) && { traversalComplete: false as const }),
    ...(warnings.length > 0 && { warnings }),
    summary: {
      direct: directCount,
      processes_affected: processCount,
      modules_affected: moduleCount,
    },
    affected_processes: affectedProcesses,
    affected_modules: affectedModules,
    byDepth: grouped,
    rawCounts: {
      ...kernel.rawCounts,
      riskReasons: [
        ...kernel.rawCounts.riskReasons,
        ...(partial && !kernel.rawCounts.riskReasons.includes('traversal_partial')
          ? ['traversal_partial']
          : []),
        ...(processCount >= 5
          ? [`process_count>=5:${processCount}`]
          : processCount >= 3
            ? [`process_count>=3:${processCount}`]
            : []),
        ...(moduleCount >= 5
          ? [`module_count>=5:${moduleCount}`]
          : moduleCount >= 3
            ? [`module_count>=3:${moduleCount}`]
            : []),
      ],
    },
  };
}

export async function impactByUid(
  repo: ImpactRepoHandle,
  uid: string,
  direction: string,
  opts: {
    maxDepth: number;
    relationTypes: string[];
    minConfidence: number;
    includeTests: boolean;
    signal?: AbortSignal;
  },
): Promise<ImpactSuccessResult | null> {
  let rows: ImpactSymbolRow[];
  throwIfAborted(opts.signal);
  try {
    rows = (await executeParameterized(
      repo.id,
      `MATCH (n) WHERE n.id = $uid
       RETURN n.id AS id, n.name AS name, n.filePath AS filePath, label(n) AS type
       LIMIT 1`,
      { uid },
    )) as ImpactSymbolRow[];
    throwIfAborted(opts.signal);
  } catch (error) {
    if (classifyLbugOpenError(error) === 'resource') throw error;
    throwIfAborted(opts.signal);
    return null;
  }
  if (!rows?.length) return null;

  const sym = rows[0];
  const labelRaw = rowValueNullish(sym, 'type', 3);
  const symType = typeof labelRaw === 'string' && labelRaw.trim().length > 0 ? labelRaw.trim() : '';
  const dir: 'upstream' | 'downstream' = direction === 'downstream' ? 'downstream' : 'upstream';

  const relationTypes = resolveRelationTypes(opts.relationTypes);

  try {
    return await runImpactBFS(repo, sym, symType, dir, {
      maxDepth: opts.maxDepth,
      relationTypes,
      includeTests: opts.includeTests,
      minConfidence: opts.minConfidence,
      signal: opts.signal,
    });
  } catch (error) {
    if (classifyLbugOpenError(error) === 'resource') throw error;
    throwIfAborted(opts.signal);
    return null;
  }
}
