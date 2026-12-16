import { queryRowValue as rowValue } from '../../core/lbug/query-row.js';
import { executeParameterized } from '../../core/lbug/pool-adapter.js';
import { CONTENT_NODE_TABLES } from '../../core/lbug/schema.js';
import {
  isAutomaticWorkspaceEnabled,
  getOverlaySnapshot,
  isOverlayReplacedPath,
  queryOverlay,
  type OverlaySnapshot,
} from './backend-overlay.js';

interface SymbolResolutionRepoHandle {
  id: string;
  repoPath?: string;
  storagePath?: string;
}

interface CandidateForScoring {
  kind: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  content?: string;
}

interface ResolutionHints {
  file_path?: string;
  kind?: string;
  scope?: string;
}

interface ResolutionQuery {
  uid?: string;
  name?: string;
  include_content?: boolean;
}

interface ResolvedSymbol {
  id: string;
  name: string;
  type: string;
  filePath: string;
  startLine: number;
  endLine: number;
  content?: string;
  source?: 'overlay';
  graph?: 'workspace-graph';
}

interface AmbiguousSymbol extends ResolvedSymbol {
  score: number;
}

export interface SymbolIdentity {
  nodeId: string;
  uid: string;
  displayName: string;
  filePath: string;
  kind: string;
  startLine?: number;
  endLine?: number;
}

type SymbolResolutionOutcome =
  | {
      kind: 'ok';
      symbol: ResolvedSymbol;
      resolvedLabel: string;
      snapshot?: OverlaySnapshot;
    }
  | {
      kind: 'ambiguous';
      candidates: AmbiguousSymbol[];
    }
  | { kind: 'not_found'; warning?: string };

type QueryRow = Record<string, unknown> | readonly unknown[];

/** Read content by table and primary key without scanning unrelated content columns. */
export async function readNodeContent(
  run: (cypher: string, params: Record<string, unknown>) => Promise<unknown[]>,
  label: string,
  id: string,
): Promise<string | undefined> {
  if (!CONTENT_NODE_TABLES.has(label)) return undefined;
  const rows = await run(`MATCH (n:\`${label}\` {id: $id}) RETURN n.content AS content LIMIT 1`, {
    id,
  });
  return rows.length > 0
    ? (rowValue(rows[0] as QueryRow, 'content', 0) as string | undefined)
    : undefined;
}

/**
 * Score a symbol candidate for disambiguation ranking.
 */
function scoreCandidate(c: CandidateForScoring, hints: ResolutionHints): number {
  let s = 0.5;
  if (hints.file_path && c.filePath && typeof c.filePath === 'string') {
    if (c.filePath.toLowerCase().includes(hints.file_path.toLowerCase())) {
      s += 0.4;
    }
  }
  if (hints.kind && c.kind === hints.kind) {
    s += 0.2;
  }
  if (!hints.kind) {
    const priority: Record<string, number> = {
      Class: 5,
      Interface: 4,
      Function: 3,
      Method: 2,
      Constructor: 1,
    };
    s += (priority[c.kind] ?? 0) * 0.02;
  }
  s += definitionScore(c);
  return Math.min(1.0, s);
}

function definitionScore(c: CandidateForScoring): number {
  const content = c.content?.trim();
  if (content) {
    const compact = content.replace(/\s+/g, ' ');
    const hasBody = /{|=>/.test(content) || /\)\s*:\s*\n\s+\S/.test(content);
    const declarationOnly =
      compact.endsWith(';') && !content.includes('{') && !content.includes('=>');
    const stubOnly =
      /\bpass\b|\.\.\.|not implemented|unimplemented!?/.test(compact) && !content.includes('{');
    if (declarationOnly || stubOnly) return -0.12;
    if (hasBody) return 0.12;
  }
  if (typeof c.startLine === 'number' && typeof c.endLine === 'number' && c.endLine > c.startLine) {
    return 0.06;
  }
  return 0;
}

function parseSymbolRow(r: QueryRow, include_content?: boolean): ResolvedSymbol {
  return {
    id: rowValue(r, 'id', 0) as string,
    name: rowValue(r, 'name', 1) as string,
    type: (rowValue(r, 'type', 2) ?? '') as string,
    filePath: rowValue(r, 'filePath', 3) as string,
    startLine: rowValue(r, 'startLine', 4) as number,
    endLine: rowValue(r, 'endLine', 5) as number,
    ...(include_content ? { content: rowValue(r, 'content', 6) as string | undefined } : {}),
  };
}

/** Return overlay rows only when the snapshot and its lookup are both usable. */
async function readOverlayRows(
  repo: SymbolResolutionRepoHandle,
  cypher: string,
  params: Record<string, unknown>,
  pinnedSnapshot?: OverlaySnapshot,
): Promise<{ snapshot: OverlaySnapshot; rows: QueryRow[]; overlayAvailable: boolean } | undefined> {
  if (!repo.repoPath || !repo.storagePath) return undefined;
  let snapshot: OverlaySnapshot;
  try {
    snapshot =
      pinnedSnapshot ??
      (await getOverlaySnapshot({
        id: repo.id,
        repoPath: repo.repoPath,
        storagePath: repo.storagePath,
      }));
  } catch (error) {
    // Without a snapshot there is no reliable tombstone evidence to apply.
    if (isAutomaticWorkspaceEnabled()) throw error;
    return undefined;
  }
  if (!snapshot.usable) return { snapshot, rows: [], overlayAvailable: false };
  // A usable snapshot promises these identities; query errors must fail closed.
  const rows = await queryOverlay(
    { id: repo.id, repoPath: repo.repoPath, storagePath: repo.storagePath },
    cypher,
    params,
    snapshot.generation,
  );
  return {
    snapshot,
    overlayAvailable: true,
    rows: (rows as QueryRow[]).filter((row) => {
      const filePath = rowValue(row, 'filePath', 3);
      return (
        typeof filePath === 'string' &&
        (snapshot.capability === 'workspace-graph'
          ? !snapshot.tombstones.has(filePath.replace(/\\/g, '/'))
          : snapshot.overlayPaths.has(filePath.replace(/\\/g, '/')))
      );
    }),
  };
}

function filterBaseRows(
  rows: QueryRow[],
  overlay: Awaited<ReturnType<typeof readOverlayRows>>,
): { rows: QueryRow[]; tombstones: string[] } {
  if (!overlay) return { rows, tombstones: [] };
  const kept: QueryRow[] = [];
  const tombstones = new Set<string>();
  for (const row of rows) {
    const filePath = rowValue(row, 'filePath', 3);
    const normalized = typeof filePath === 'string' ? filePath.replace(/\\/g, '/') : undefined;
    if (normalized && overlay.snapshot.tombstones.has(normalized)) {
      tombstones.add(normalized);
      continue;
    }
    if (overlay.overlayAvailable && isOverlayReplacedPath(overlay.snapshot, normalized)) {
      continue;
    }
    if (overlay.overlayAvailable && overlay.snapshot.capability === 'workspace-graph') continue;
    kept.push(row);
  }
  return { rows: kept, tombstones: [...tombstones] };
}

function notFoundForTombstones(paths: string[]): SymbolResolutionOutcome {
  return paths.length > 0
    ? { kind: 'not_found', warning: `Deleted source path(s): ${paths.join(', ')}` }
    : { kind: 'not_found' };
}

export function toSymbolIdentity(symbol: ResolvedSymbol): SymbolIdentity {
  return {
    nodeId: symbol.id,
    uid: symbol.id,
    displayName: symbol.name,
    filePath: symbol.filePath,
    kind: symbol.type || '',
    ...(typeof symbol.startLine === 'number' ? { startLine: symbol.startLine } : {}),
    ...(typeof symbol.endLine === 'number' ? { endLine: symbol.endLine } : {}),
  };
}

/**
 * Shared symbol resolver used by `context` and `impact`.
 *
 * Preserves the #480 Class/Constructor preference: when the only
 * ambiguity is between a Class and its own Constructor (same name,
 * same filePath), the Class wins silently.
 */
export async function resolveSymbolCandidates(
  repo: SymbolResolutionRepoHandle,
  query: ResolutionQuery,
  hints: ResolutionHints,
  options: { snapshot?: OverlaySnapshot } = {},
): Promise<SymbolResolutionOutcome> {
  const { uid, name, include_content } = query;
  const selectClause = `n.id AS id, n.name AS name, label(n) AS type, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine`;
  const contentFor = (symbol: ResolvedSymbol, snapshot?: OverlaySnapshot) =>
    readNodeContent(
      (cypher, params) =>
        symbol.source === 'overlay'
          ? queryOverlay(
              { id: repo.id, repoPath: repo.repoPath, storagePath: repo.storagePath },
              cypher,
              params,
              snapshot?.generation,
            )
          : executeParameterized(repo.id, cypher, params),
      symbol.type,
      symbol.id,
    );

  if (uid) {
    const cypher = `MATCH (n {id: $uid})${hints.scope ? ' WHERE (n.filePath = $scope OR n.filePath STARTS WITH $scopePrefix)' : ''} RETURN ${selectClause} LIMIT 1`;
    const params = {
      uid,
      ...(hints.scope ? { scope: hints.scope, scopePrefix: `${hints.scope}/` } : {}),
    };
    const overlay = await readOverlayRows(repo, cypher, params, options.snapshot);
    const rows =
      isAutomaticWorkspaceEnabled() &&
      overlay?.overlayAvailable &&
      overlay.snapshot.capability === 'workspace-graph'
        ? []
        : await executeParameterized(repo.id, cypher, params);
    const filtered = filterBaseRows(rows as QueryRow[], overlay);
    const candidates = filtered.rows.map((row) => parseSymbolRow(row, include_content));
    if (overlay) {
      candidates.push(
        ...overlay.rows.map((row) => ({
          ...parseSymbolRow(row, include_content),
          source: 'overlay' as const,
          ...(overlay?.snapshot.capability === 'workspace-graph'
            ? { graph: 'workspace-graph' as const }
            : {}),
        })),
      );
    }
    if (candidates.length === 0) return notFoundForTombstones(filtered.tombstones);
    const symbol = candidates[0];
    if (include_content) symbol.content = await contentFor(symbol, overlay?.snapshot);
    return { kind: 'ok', symbol, resolvedLabel: symbol.type, snapshot: overlay?.snapshot };
  }

  if (!name) return { kind: 'not_found' };

  const isCanonicalOrPathQualified = name.includes('/') || name.includes(':');
  const isOwnerQualified = !isCanonicalOrPathQualified && name.includes('.');
  let whereClause: string;
  const queryParams: Record<string, unknown> = { symName: name };
  if (hints.file_path) {
    whereClause = `WHERE n.name = $symName AND n.filePath CONTAINS $filePath`;
    queryParams.filePath = hints.file_path;
  } else if (isCanonicalOrPathQualified) {
    whereClause = `WHERE n.id = $symName OR n.name = $symName`;
  } else if (isOwnerQualified) {
    whereClause = `WHERE n.name = $symName OR n.id ENDS WITH $qualifiedSuffix`;
    queryParams.qualifiedSuffix = `:${name}`;
  } else {
    whereClause = `WHERE n.name = $symName`;
  }

  if (hints.scope) {
    whereClause = `WHERE (${whereClause.slice(6)}) AND (n.filePath = $scope OR n.filePath STARTS WITH $scopePrefix)`;
    queryParams.scope = hints.scope;
    queryParams.scopePrefix = `${hints.scope}/`;
  }
  const cypher = `MATCH (n) ${whereClause} RETURN ${selectClause} LIMIT 20`;
  const overlay = await readOverlayRows(repo, cypher, queryParams, options.snapshot);
  const rows =
    isAutomaticWorkspaceEnabled() &&
    overlay?.overlayAvailable &&
    overlay.snapshot.capability === 'workspace-graph'
      ? []
      : await executeParameterized(repo.id, cypher, queryParams);
  const filtered = filterBaseRows(rows as QueryRow[], overlay);
  const baseRows = filtered.rows;
  const normalized: ResolvedSymbol[] = [
    ...baseRows.map((r) => parseSymbolRow(r, include_content)),
    ...(overlay?.rows ?? []).map((r) => ({
      ...parseSymbolRow(r, include_content),
      source: 'overlay' as const,
      ...(overlay?.snapshot.capability === 'workspace-graph'
        ? { graph: 'workspace-graph' as const }
        : {}),
    })),
  ];

  if (normalized.length === 0) return notFoundForTombstones(filtered.tombstones);

  if (!hints.kind && normalized.length > 1) {
    const ambiguousType = normalized.some((s) => s.type === 'Constructor');
    if (ambiguousType) {
      const candidateIds = normalized.map((s) => s.id).filter(Boolean);
      const workspaceSnapshot =
        overlay?.snapshot.capability === 'workspace-graph' ? overlay.snapshot : undefined;
      for (const label of ['Class', 'Interface']) {
        const labelCypher = `MATCH (n:\`${label}\`) WHERE n.id IN $candidateIds RETURN n.id AS id LIMIT 1`;
        // A workspace graph is the whole truth; the base index lacks its new classes.
        const labelRows = await (
          workspaceSnapshot
            ? queryOverlay(
                { id: repo.id, repoPath: repo.repoPath, storagePath: repo.storagePath },
                labelCypher,
                { candidateIds },
                workspaceSnapshot.generation,
              )
            : executeParameterized(repo.id, labelCypher, { candidateIds })
        ).catch(() => []);
        if (labelRows.length > 0) {
          const preferredId = rowValue(labelRows[0] as QueryRow, 'id', 0);
          const preferred = normalized.find((s) => s.id === preferredId);
          if (preferred) {
            if (include_content) preferred.content = await contentFor(preferred, overlay?.snapshot);
            return {
              kind: 'ok',
              symbol: preferred,
              resolvedLabel: label,
              snapshot: overlay?.snapshot,
            };
          }
        }
      }
    }
  }

  if (normalized.length === 1) {
    if (include_content) {
      normalized[0].content = await contentFor(normalized[0], overlay?.snapshot);
    }
    return {
      kind: 'ok',
      symbol: normalized[0],
      resolvedLabel: normalized[0].type,
      snapshot: overlay?.snapshot,
    };
  }

  const scored: AmbiguousSymbol[] = await Promise.all(
    normalized.map(async (s) => {
      const content = await contentFor(s, overlay?.snapshot);
      return {
        ...s,
        ...(include_content ? { content } : {}),
        score: scoreCandidate(
          {
            kind: s.type,
            filePath: s.filePath || '',
            startLine: s.startLine,
            endLine: s.endLine,
            content,
          },
          hints,
        ),
      };
    }),
  );
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const fpA = (a.filePath || '').length;
    const fpB = (b.filePath || '').length;
    if (fpA !== fpB) return fpA - fpB;
    return String(a.id).localeCompare(String(b.id));
  });

  if (scored.length >= 2 && scored[0].score >= 0.95 && scored[0].score - scored[1].score > 0.09) {
    return {
      kind: 'ok',
      symbol: scored[0],
      resolvedLabel: scored[0].type,
      snapshot: overlay?.snapshot,
    };
  }

  return { kind: 'ambiguous', candidates: scored };
}
