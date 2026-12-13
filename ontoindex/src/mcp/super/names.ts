import { getRegisteredSuperToolNames } from '../shared/tool-registry.js';
import type { RepoHandle } from 'ontoindex-shared';
import type { LocalBackend } from '../local/local-backend.js';
import { ContextGraphRequired, withContextSourceOnlyProbe } from './context-admission.js';
import { normalizeContextAuto } from './context-auto.js';
import type { ContextParams } from './context.js';
import { realpath } from 'node:fs/promises';
import { getBatchRead } from './batch-read-cursors.js';

export type SuperTool =
  | 'gn_context'
  | 'gn_explore'
  | 'gn_explain_module'
  | 'gn_find_related'
  | 'gn_safe_edit_check'
  | 'gn_can_delete'
  | 'gn_pre_commit_audit'
  | 'gn_safe_refactor'
  | 'gn_ensure_fresh'
  | 'gn_analyze_job'
  | 'gn_quality_mode'
  | 'gn_diff_impact'
  | 'gn_review_diff'
  | 'gn_diagnose'
  | 'gn_propose_location'
  | 'gn_tool_contract'
  | 'gn_docs'
  | 'gn_audit_ingest'
  | 'gn_audit_verify'
  | 'gn_fix_history'
  | 'gn_audit_bundle'
  | 'gn_audit_lint'
  | 'gn_audit_dedupe'
  | 'gn_dispatch_prompt'
  | 'gn_audit_tombstone_create'
  | 'gn_audit_session_start'
  | 'gn_audit_session_verify'
  | 'gn_audit_session_dedupe'
  | 'gn_audit_session_bundle'
  | 'gn_audit_session_dispatch'
  | 'gn_audit_session_review_worker'
  | 'gn_audit_session_lock'
  | 'gn_audit_pr_marker_scan'
  | 'gn_audit_diff'
  | 'gn_audit_replay'
  | 'gn_audit_export'
  | 'gn_scope_guard'
  | 'gn_bundle_conflicts'
  | 'gn_audit_logic'
  | 'gn_trace_boundary'
  | 'gn_resource_trace'
  | 'gn_path_verify'
  | 'gn_test_suggestions'
  | 'gn_extract_fsm'
  | 'gn_error_topology'
  | 'gn_concurrency_audit'
  | 'gn_pressure_impact'
  | 'gn_taint_trace'
  | 'gn_abi_diff'
  | 'gn_simulate_fault'
  | 'gn_verify_diff'
  | 'gn_test_gap'
  | 'gn_worker_scope_review'
  | 'gn_help'
  | 'gn_graph_walk';

export const SUPER_NAMES = new Set<SuperTool>([...(getRegisteredSuperToolNames() as SuperTool[])]);

const GRAPH_BACKED_SUPER_TOOLS = new Set<SuperTool>([
  'gn_explore',
  'gn_explain_module',
  'gn_find_related',
  'gn_graph_walk',
  'gn_safe_edit_check',
  'gn_can_delete',
  'gn_pre_commit_audit',
  'gn_safe_refactor',
  'gn_diff_impact',
  'gn_review_diff',
  'gn_propose_location',
  'gn_docs',
]);

const WORKSPACE_READ_SUPER_TOOLS = new Set<SuperTool>([
  'gn_explore',
  'gn_explain_module',
  'gn_find_related',
  'gn_graph_walk',
  'gn_safe_edit_check',
  'gn_can_delete',
  'gn_propose_location',
  'gn_docs',
]);

/** A named target can use its own source. UIDs always require graph identity. */
export function canProbeNamedTargets(args: Record<string, unknown>): boolean {
  return (
    args.action === 'read' &&
    args.api_version !== 1 &&
    args.read_mode !== 'committed' &&
    ((Array.isArray(args.targets) &&
      args.targets.some((t) => t?.symbol) &&
      args.targets.every((t) => !t?.symbol_uid)) ||
      (typeof args.symbol === 'string' &&
        !args.symbol_uid &&
        (args.format === 'symbol' ||
          ((args.format === 'auto' || args.format === undefined) &&
            !!(args.anchored || args.track_reads || args.known_read_receipt || args.force_read)))))
  );
}

/** Identify source-only reads before any graph is prepared. */
export function isContextSourceOnlyRead(args: Record<string, unknown>): boolean {
  if (args.action === 'find') return !args.within_symbol || !!args.cursor;
  if (args.action !== 'read') return false;
  // Batch cursor admission is decided from its repository-bound state below.
  if (typeof args.cursor === 'string') return true;
  if (Array.isArray(args.targets)) {
    return args.targets.every(
      (target) =>
        target &&
        typeof target === 'object' &&
        !(target as Record<string, unknown>).symbol &&
        !(target as Record<string, unknown>).symbol_uid,
    );
  }
  if (['full', 'slice', 'focus', 'diff'].includes(String(args.format))) return true;
  const automatic = args.format === 'auto' || (args.format === undefined && args.api_version !== 1);
  return automatic && !args.symbol && !args.symbol_uid && !args.targets;
}

function isUnresolvedAutoRead(args: Record<string, unknown>): boolean {
  return (
    isContextSourceOnlyRead(args) &&
    (args.format === 'auto' || (args.format === undefined && args.api_version !== 1)) &&
    args.literal === undefined &&
    args.start_line === undefined &&
    args.end_line === undefined &&
    !args.force_read &&
    !args.track_reads &&
    !args.known_read_receipt
  );
}

/** Share graph admission and notices across direct and facade super-tool dispatch. */
export async function withPreparedSuperRead<T>(
  name: SuperTool,
  args: Record<string, unknown>,
  repo: RepoHandle,
  backend: Pick<
    LocalBackend,
    'ensureRepoInitialized' | 'withPreparedRepoRead' | 'withCommittedGraphNotice'
  >,
  options: { automaticWorkspace: boolean; committedRead: boolean },
  operation: () => Promise<T>,
): Promise<T> {
  if (name === 'gn_context')
    args = normalizeContextAuto(args as unknown as ContextParams) as unknown as Record<
      string,
      unknown
    >;
  const batch =
    name === 'gn_context' &&
    args.action === 'read' &&
    typeof args.cursor === 'string' &&
    args.cursor.startsWith('ctx-batch-v1-')
      ? getBatchRead(args.cursor, await realpath(repo.repoPath))
      : undefined;
  const batchMode = batch ? (batch.readMode ?? 'workspace') : undefined;
  if (batchMode && args.read_mode && args.read_mode !== batchMode)
    throw new Error('Batch continuation belongs to a different read mode.');
  const batchNeedsGraph =
    !!batch &&
    (batchMode === 'committed' ||
      batch.targets
        .slice(batch.index + (batch.childCursor ? 1 : 0))
        .some((target) => !!target.symbol || !!target.symbol_uid));
  const docsReadiness =
    name === 'gn_docs' && (args.action === undefined || args.action === 'readiness');
  let taskContextGraphRead =
    name === 'gn_context' &&
    (!args.cursor ||
      (typeof args.cursor === 'string' && args.cursor.startsWith('ctx-batch-v1-'))) &&
    (args.action === 'context' ||
      args.action === 'symbol' ||
      (args.action === 'find' &&
        (args.read_mode === 'committed' || !isContextSourceOnlyRead(args))) ||
      (args.action === 'read' &&
        (batchNeedsGraph || !isContextSourceOnlyRead(args) || args.read_mode === 'committed')));
  if (
    name === 'gn_context' &&
    args.read_mode !== 'committed' &&
    ((!args.cursor && (isUnresolvedAutoRead(args) || canProbeNamedTargets(args))) ||
      (batch?.localSymbols && batchNeedsGraph && batchMode === 'workspace'))
  ) {
    try {
      return await withContextSourceOnlyProbe(operation);
    } catch (error) {
      if (!(error instanceof ContextGraphRequired)) throw error;
      taskContextGraphRead = true;
    }
  }
  const graphRead = (GRAPH_BACKED_SUPER_TOOLS.has(name) || taskContextGraphRead) && !docsReadiness;
  if (graphRead) await backend.ensureRepoInitialized(repo.id);
  const preparedRead =
    (WORKSPACE_READ_SUPER_TOOLS.has(name) || taskContextGraphRead) &&
    !docsReadiness &&
    typeof backend.withPreparedRepoRead === 'function';
  const result = preparedRead
    ? await backend.withPreparedRepoRead(
        repo,
        taskContextGraphRead
          ? {
              needsRelationships: true,
              readMode: (batchMode ?? args.read_mode) === 'committed' ? 'committed' : 'workspace',
            }
          : { needsRelationships: true, wantsWorkspaceGraph: true },
        operation,
      )
    : await operation();
  return graphRead &&
    !(preparedRead && options.automaticWorkspace) &&
    !options.committedRead &&
    batchMode !== 'committed'
    ? ((await backend.withCommittedGraphNotice?.(result, repo)) ?? result)
    : result;
}
