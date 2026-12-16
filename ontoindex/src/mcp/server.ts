import { withToolCallTelemetry } from './local/tool-telemetry.js';
import { isAutomaticWorkspaceEnabled } from './local/backend-overlay.js';
import { readActiveGenerationMeta } from '../storage/repo-manager.js';
/**
 * MCP Server (Multi-Repo)
 *
 * Model Context Protocol server that runs on stdio.
 * External AI tools (Cursor, Claude) spawn this process and
 * communicate via stdin/stdout using the MCP protocol.
 *
 * Supports multiple indexed repositories via the global registry.
 *
 * Tools: list_repos, query, cypher, context, impact, detect_changes, rename
 * Resources: repos, repo/{name}/context, repo/{name}/clusters, ...
 */

import { findOversizedArgument } from './shared/arg-limits.js';
import { createIdleTracker, resolveIdleExitMs } from './shared/idle-exit.js';
import { openPoolCount } from '../core/lbug/pool-adapter.js';
import { createRequire } from 'module';
import { realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { UriTemplate } from '@modelcontextprotocol/sdk/shared/uriTemplate.js';
import { CompatibleStdioServerTransport } from './compatible-stdio-transport.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import { INTERNAL_TOOL_HANDLERS } from './tools.js';
import {
  dispatchFacade,
  getInternalMethod,
  getAuditFacadeSuperTool,
  type FacadeTool,
} from './facade/dispatch.js';
import { attachRepoScopeIdentity } from './shared/response-envelope.js';
import { isMarkedInvocationError } from './shared/invocation-error.js';
import { projectResponseSourceLines } from './shared/response-source-lines.js';
import { compactResults } from './shared/compact-results.js';
import {
  compactContextChecks,
  compactReadLines,
  DeliveredReadTracker,
  DeliveredSourceLines,
  TaskCursorModes,
} from './shared/context-wire.js';
import { TaskMemory } from './super/task-memory.js';
import { normalizeContextAuto } from './super/context-auto.js';
import { contextErrorDetails } from './super/context-errors.js';
import { GuidedNavigation, guidedTools } from './super/guided-navigation.js';
import { compactOpenSlice } from './super/context-open-slice.js';
import { profileContext } from './super/context-perf.js';
import type { ContextParams } from './super/context.js';
import {
  SUPER_NAMES,
  canProbeNamedTargets,
  isContextSourceOnlyRead,
  withPreparedSuperRead,
  type SuperTool,
} from './super/names.js';
import {
  getMcpStartupProfileFromEnv,
  getPublicToolDefinitions,
  isRepoOptionalSuperToolName,
} from './shared/tool-registry.js';
import { realStdoutWrite } from './core/lbug-adapter.js';
import type { LocalBackend } from './local/local-backend.js';
import {
  getResourceDefinitions,
  getResourceTemplates,
  parseResourceUri,
  readResource,
} from './resources.js';
import {
  boundMcpErrorText,
  MCP_RESPONSE_MAX_BYTES,
  pageMcpResponse,
  serializedMcpToolResultBytes,
  validateResponseBudget,
} from './shared/response-pages.js';

const MAX_PROMPT_ARGUMENT_BYTES = 4096;
const CONTEXT_READ_OPERATIONS = {
  tool: 'gn_context',
  actions: ['context', 'read', 'find', 'symbol'],
} as const;

const COMMITTED_READ_OPERATIONS: ReadonlyArray<{ tool: string; actions?: readonly string[] }> = [
  { tool: 'inspect', actions: ['context', 'related', 'explore'] },
  { tool: 'impact', actions: ['symbol', 'batch'] },
  { tool: 'search', actions: ['semantic', 'cypher'] },
  { tool: 'audit', actions: ['safe_edit_check', 'can_delete'] },
  { tool: 'gn_explore' },
  CONTEXT_READ_OPERATIONS,
  { tool: 'gn_find_related' },
  { tool: 'gn_safe_edit_check' },
  { tool: 'gn_can_delete' },
];
const WORKSPACE_READ_OPERATIONS = [
  { tool: 'search', actions: ['semantic'] },
  { tool: 'inspect', actions: ['context'] },
  CONTEXT_READ_OPERATIONS,
  { tool: 'impact', actions: ['symbol'] },
] as const;
const WORKSPACE_READ_SUPPORTED = WORKSPACE_READ_OPERATIONS.map(
  ({ tool, actions }) => `${tool} ${actions.join('|')}`,
).join(', ');
const COMMITTED_READ_SUPPORTED = COMMITTED_READ_OPERATIONS.map(({ tool, actions }) =>
  actions ? `${tool} ${actions.join('|')}` : tool,
).join(', ');

// Explicit because the registry labels discover (sync writes group files) and gn_ensure_fresh (autoAnalyze starts a job) read_only; docs is omitted because it persists a sidecar manifest.
const READ_ONLY_TOOL_NAMES = new Set([
  'search',
  'inspect',
  'impact',
  'gn_help',
  'gn_tool_contract',
  'gn_explore',
  'gn_context',
  'gn_find_related',
  'gn_explain_module',
]);

export function getMcpShutdownGraceMs(): number {
  const raw = Number.parseInt(process.env.ONTOINDEX_MCP_SHUTDOWN_GRACE_MS ?? '', 10);
  return Number.isFinite(raw) && raw >= 100 && raw <= 60_000 ? raw : 5000;
}

/** Bound cleanup without changing the backend's disposal contract. Resolves false when the grace expired. */
export async function withShutdownGrace(
  cleanup: Promise<unknown>,
  graceMs = getMcpShutdownGraceMs(),
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      cleanup.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          process.stderr.write('[ontoindex:mcp] shutdown grace expired; forcing exit\n');
          resolve(false);
        }, graceMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface StackLike {
  stack?: unknown;
}

function hasStack(value: unknown): value is StackLike {
  return (
    (typeof value === 'object' || typeof value === 'function') && value !== null && 'stack' in value
  );
}

function formatUnhandledRejectionReason(reason: unknown): string {
  if (hasStack(reason) && reason.stack) {
    return String(reason.stack);
  }
  return String(reason);
}

interface RepoIdentity {
  repoLabel: string;
  repoPath: string;
}

function readRepoIdentity(value: unknown): RepoIdentity | null {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return null;
  const candidate = value as Record<string, unknown>;
  const repoLabel = typeof candidate.repoLabel === 'string' ? candidate.repoLabel : undefined;
  const repoPath = typeof candidate.repoPath === 'string' ? candidate.repoPath : undefined;
  return repoLabel && repoPath ? { repoLabel, repoPath } : null;
}

function formatToolCallErrorMessage(
  error: unknown,
  repo?: RepoIdentity | null,
  committedFallbackAvailable = false,
): string {
  const message = error instanceof Error ? error.message : String(error);
  const candidate =
    error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  const code =
    typeof candidate?.code === 'string' &&
    [
      'workspace_busy',
      'workspace_build_failed',
      'workspace_too_large',
      'workspace_timeout',
      'workspace_cancelled',
      'workspace_coverage_incomplete',
    ].includes(candidate.code)
      ? candidate.code
      : undefined;
  const diagnostic = candidate?.diagnostics as Record<string, unknown> | undefined;
  const failureDiagnostic = diagnostic;
  const phases = ['planning', 'lock', 'recheck', 'build', 'release', 'verification'];
  const reasons = [
    'planning_failed',
    'lock_failed',
    'snapshot_failed',
    'inputs_changed',
    'build_failed',
    'timeout',
    'cancelled',
    'unstoppable',
    'release_failed',
    'capability_missing',
    'generation_unreadable',
    'input_refused',
    'coverage_degraded',
  ];
  const systemCodes = ['EACCES', 'EPERM', 'ENOSPC', 'ENOENT', 'EMFILE', 'ENFILE', 'EIO', 'EROFS'];
  const safeRefusalPath = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.startsWith('/') &&
    !/[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) &&
    !/^[A-Za-z]:/.test(value) &&
    value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
  const diagnostics =
    code === 'workspace_too_large' &&
    diagnostic &&
    typeof diagnostic === 'object' &&
    Number.isSafeInteger(diagnostic.observedIndexedFiles) &&
    (diagnostic.observedIndexedFiles as number) >= 0 &&
    Number.isSafeInteger(diagnostic.maxIndexedFiles) &&
    (diagnostic.maxIndexedFiles as number) > 0 &&
    diagnostic.requiredCapability === 'workspace-graph'
      ? {
          observedIndexedFiles: diagnostic.observedIndexedFiles,
          maxIndexedFiles: diagnostic.maxIndexedFiles,
          requiredCapability: 'workspace-graph',
        }
      : undefined;
  const failure =
    code === 'workspace_build_failed' &&
    failureDiagnostic &&
    typeof failureDiagnostic === 'object' &&
    phases.includes(failureDiagnostic.phase as string) &&
    reasons.includes(failureDiagnostic.reason as string)
      ? {
          phase: failureDiagnostic.phase,
          reason: failureDiagnostic.reason,
          ...(systemCodes.includes(failureDiagnostic.systemCode as string)
            ? { systemCode: failureDiagnostic.systemCode }
            : {}),
          ...(failureDiagnostic.reason === 'input_refused' &&
          safeRefusalPath(failureDiagnostic.path) &&
          (failureDiagnostic.refusalKind === 'symlink' ||
            failureDiagnostic.refusalKind === 'non-regular')
            ? {
                path: failureDiagnostic.path,
                refusalKind: failureDiagnostic.refusalKind,
              }
            : {}),
        }
      : undefined;
  const timeout =
    code === 'workspace_timeout' &&
    diagnostic &&
    typeof diagnostic === 'object' &&
    ['planning', 'build', 'wait'].includes(diagnostic.phase as string) &&
    Number.isSafeInteger(diagnostic.elapsedMs) &&
    (diagnostic.elapsedMs as number) >= 0 &&
    Number.isSafeInteger(diagnostic.budgetMs) &&
    (diagnostic.budgetMs as number) >= 0 &&
    ['running', 'none'].includes(diagnostic.build as string)
      ? {
          phase: diagnostic.phase,
          elapsedMs: diagnostic.elapsedMs,
          budgetMs: diagnostic.budgetMs,
          build: diagnostic.build,
        }
      : undefined;
  const coverage =
    code === 'workspace_coverage_incomplete' && typeof diagnostic?.reason === 'string'
      ? { reason: diagnostic.reason.trim().slice(0, 300) }
      : undefined;
  const safeDiagnostics = diagnostics ?? failure ?? timeout ?? coverage;
  return boundMcpErrorText(
    (boundedMessage) =>
      repo || code
        ? JSON.stringify(
            {
              error: boundedMessage,
              ...(repo ? { repoLabel: repo.repoLabel, repoPath: repo.repoPath } : {}),
              ...(code ? { code } : {}),
              ...(safeDiagnostics ? { diagnostics: safeDiagnostics } : {}),
              ...(committedFallbackAvailable &&
              (code === 'workspace_too_large' || code === 'workspace_build_failed')
                ? {
                    remediation: {
                      read_mode: 'committed',
                      message:
                        'Explicitly set read_mode="committed" to query the last index. Check readContext.sourceProvenance and readContext.workingTreeIncluded to determine whether uncommitted source is included. Manual overlays and live enrichment are excluded. Do not automatically retry or reindex.' +
                        (code === 'workspace_too_large'
                          ? ' To prepare a separate bounded workspace graph while preserving the committed index, explicitly run `ONTOINDEX_AUTO_WORKSPACE=1 ontoindex analyze --workspace-graph` in the repository. Rerun this command after workspace inputs change.'
                          : '') +
                        (failure?.reason === 'input_refused'
                          ? ' The working tree contains an input the workspace capture refuses, such as a tracked symlink or non-regular input; exclude it with .ontoindexignore where allowed or run ontoindex analyze.' +
                            (failure.path && failure.refusalKind
                              ? ` Refused input: ${failure.path} (${failure.refusalKind}).`
                              : '')
                          : '') +
                        (failure?.reason === 'coverage_degraded'
                          ? ' The published workspace graph reports degraded coverage. Inspect the analysis diagnostics and correct the reported issues before explicitly rebuilding.'
                          : ''),
                    },
                  }
                : {}),
              ...(code && typeof candidate?.retryable === 'boolean'
                ? { retryable: candidate.retryable }
                : {}),
            },
            null,
            2,
          )
        : `Error: ${boundedMessage}`,
    message,
  );
}

/**
 * Next-step hints appended to tool responses.
 *
 * Agents often stop after one tool call. These hints guide them to the
 * logical next action, creating a self-guiding workflow without hooks.
 *
 * Design: Each hint is a short, actionable instruction (not a suggestion).
 * The hint references the specific tool/resource to use next.
 */
export function getNextStepHint(
  toolName: string,
  args: Record<string, unknown> | undefined,
): string {
  const repo = args?.repo;
  const repoParam =
    (repo ? `, repo: "${repo}"` : '') +
    (args?.read_mode === 'workspace' ? ', read_mode: "workspace"' : '');
  const scopeHint = repoParam ? ` Keep ${repoParam.slice(2)} in subsequent calls.` : '';
  const repoPath = repo || '{name}';
  if (args?.read_mode === 'committed') {
    const committedParam = `${repoParam}, read_mode: "committed"`;
    if (toolName === 'search' && args.action === 'semantic') {
      return `\n\n---\n**Next:** Use inspect({action: "context", uid: "<result_uid>"${committedParam}}) to inspect a result from the last index. Check readContext.sourceProvenance and readContext.workingTreeIncluded to determine whether uncommitted source is included. Manual overlays and live enrichment remain excluded.`;
    }
    if (toolName === 'inspect' && args.action === 'context') {
      return `\n\n---\n**Next:** Use impact({action: "symbol", target_uid: "<result_uid>", direction: "upstream"${committedParam}}) to inspect indexed dependents.`;
    }
    if (toolName === 'inspect') {
      return `\n\n---\n**Next:** If planning changes, use impact({action: "symbol", target: "<name>", direction: "upstream"${committedParam}}) to check blast radius.`;
    }
  }

  switch (toolName) {
    case 'list_repos':
      return `\n\n---\n**Next:** READ ontoindex://repo/${repoPath}/context for any repo above to get its overview and check staleness. Outside MCP, the CLI equivalent is \`ontoindex list\`.${scopeHint}`;

    case 'query':
      return `\n\n---\n**Next:** To understand a specific symbol in depth, use inspect({action: "context", name: "<symbol_name>"${repoParam}}) to see categorized refs and process participation.`;

    case 'parser_diagnostics': {
      const source =
        args?.source === 'committed'
          ? 'committed'
          : args?.source === 'workspace-overlay'
            ? 'workspace-overlay'
            : args?.read_mode === 'workspace'
              ? 'workspace-overlay'
              : undefined;
      const sourceParam = source ? ', source: "' + source + '"' : '';
      const diagnosticRepoParam = repo ? ', repo: "' + repo + '"' : '';
      return (
        '\n\n---\n**Next:** Continue with inspect({action: "diagnostics"' +
        sourceParam +
        ', generation: "<generation>", cursor: "<cursor>"' +
        diagnosticRepoParam +
        '}) to page the same diagnostic source. Keep the returned generation and cursor together when continuing.'
      );
    }

    case 'context':
      return `\n\n---\n**Next:** If planning changes, use impact({action: "symbol", target: "${args?.name || '<name>'}", direction: "upstream"${repoParam}}) to check blast radius. To see execution flows, READ ontoindex://repo/${repoPath}/processes.`;

    case 'impact':
      return `\n\n---\n**Next:** Review depth-1 direct dependents first; they are the closest dependents, not proof of breakage. To check affected execution flows, READ ontoindex://repo/${repoPath}/processes.${scopeHint}`;

    case 'detect_changes':
      return `\n\n---\n**Next:** Review affected processes. Use inspect({action: "context", ...${repoParam}}) on high-risk changed symbols. READ ontoindex://repo/${repoPath}/process/{name} for full execution traces. For explicit post-edit verification, then run gn_verify_diff({ expectedFiles: ["<file>"], expectedSymbols: ["<symbol>"]${repoParam} }) and gn_test_gap({ executedTests: ["<test>"]${repoParam} }).`;

    case 'cycle_detect':
      return `\n\n---\n**Next:** Pick a representative cycle member and run impact({action: "symbol", target: "<name>", direction: "upstream"${repoParam}}) to see what keeps the cycle relevant. Use inspect({action: "context", name: "<name>"${repoParam}}) to inspect the concrete edges inside the cycle.`;

    case 'coupling_matrix':
      return `\n\n---\n**Next:** Inspect the most unstable module, then use search({action: "semantic", query: "<module name>"${repoParam}}) or search({action: "cypher", query: "MATCH ... RETURN ... LIMIT 50"${repoParam}}) to see the concrete cross-module edges behind its Ca/Ce score.`;

    case 'migration_progress':
      return `\n\n---\n**Next:** Start with remaining_files[0], then use gn_verify_diff({ expectedFiles: ["<file>"], expectedSymbols: ["<symbol>"]${repoParam} }) after each migration slice to keep the blast radius controlled.`;

    case 'boundary_violations':
      return `\n\n---\n**Next:** Pick one violating source file and run inspect({action: "context", name: "<symbol>", file_path: "<source_file>"${repoParam}}) or impact({action: "symbol", target: "<symbol>", direction: "downstream"${repoParam}}) before untangling the dependency.`;

    case 'type_coverage':
      return `\n\n---\n**Next:** Start with the highest-risk finding, then use inspect({action: "context", name: "<enclosing_symbol>"${repoParam}}) to inspect callers before tightening the type boundary.`;

    case 'rename':
      return `\n\n---\n**Next:** Rename is preview-only (refactor({action: "rename", target: "<symbol>", new_name: "<new>", dry_run: true${repoParam}})); review the candidate list, edit the affected files directly, then run gn_verify_diff({ expectedSymbols: ["<renamed_symbol>"], expectedFiles: ["<expected_file>"]${repoParam} }) and gn_test_gap({ executedTests: ["<test>"]${repoParam} }).`;

    case 'rename_symbol':
      return `\n\n---\n**Next:** Rename is preview-only (refactor({action: "rename", target: "<symbol>", new_name: "<new>", dry_run: true${repoParam}})); review the candidate list, edit the affected files directly, then run gn_verify_diff({ expectedSymbols: ["<renamed_symbol>"], expectedFiles: ["<expected_file>"]${repoParam} }) and gn_test_gap({ executedTests: ["<test>"]${repoParam} }).`;

    case 'cypher':
      return `\n\n---\n**Next:** To explore a result symbol, use inspect({action: "context", name: "<name>"${repoParam}}). For schema reference, READ ontoindex://repo/${repoPath}/schema.`;

    case 'route_map':
      return `\n\n---\n**Next:** To trace the impact of a specific route, use impact({action: "route", route: "<method> <path>"${repoParam}}). For a handler's blast radius, use impact({action: "symbol", target: "<handler>"${repoParam}}).`;

    case 'tool_map':
      return `\n\n---\n**Next:** For details on any discovered tool, use inspect({action: "context", name: "<tool_name>"${repoParam}}).`;

    case 'analysis_catalog':
      return `\n\n---\n**Next:** READ ontoindex://repo/${repoPath}/analysis-packs and ontoindex://repo/${repoPath}/analysis-suites to inspect the discovered pack and suite manifests in resource form.${scopeHint}`;

    case 'audit_rerun':
      return `\n\n---\n**Next:** Review the rerun status for each finding, then update the source audit file or fix the still-live findings before rerunning the audit.${scopeHint}`;

    case 'pattern_audit':
      return `\n\n---\n**Next:** Start with the highest-signal finding, then use inspect({action: "evidence", targets: ["<file>:<line>"]${repoParam}}) or inspect({action: "context", name: "<symbol>"${repoParam}}) to inspect the risky code in place.`;

    case 'build_residue_audit':
      return `\n\n---\n**Next:** Triage build-output matches first. If they are real leakage, inspect the source file and the emitting build path before changing filters or bundling logic.${scopeHint}`;

    case 'cross_doc_drift':
      return `\n\n---\n**Next:** Update the stale plan/audit docs or fix the still-open findings, then rerun audit({action: "drift"${repoParam}}) to confirm the documentation matches reality.`;

    case 'evidence_pack':
      return `\n\n---\n**Next:** Use the snippets to verify the implementation detail you care about, then switch to inspect({action: "context", name: "<symbol>"${repoParam}}) if you need callers, callees, or process participation.`;

    case 'graph_diff':
      return `\n\n---\n**Next:** Inspect the highest-signal added or removed edge, then use inspect({action: "context", uid: "<symbol_uid>"${repoParam}}) or impact({action: "symbol", target: "<name>", direction: "upstream"${repoParam}}) to understand the architectural consequence.`;

    case 'hotspot_analysis':
      return `\n\n---\n**Next:** Take the top hotspot file and run search({action: "repomap", focus: ["<file>"]${repoParam}}) or impact({action: "symbol", target: "<symbol>", direction: "upstream"${repoParam}}) before refactoring it.`;

    case 'impact_batch':
      return `\n\n---\n**Next:** Review shared callers in the union result first, then drill into the riskiest symbol with inspect({action: "context", name: "<name>"${repoParam}}) before changing multiple targets together.`;

    case 'tech_debt':
      return `\n\n---\n**Next:** Start with the top-ranked symbol, then use impact({action: "symbol", target: "<name>", direction: "upstream"${repoParam}}) to confirm the real blast radius before refactoring it.`;

    case 'verification_gap':
      return `\n\n---\n**Next:** Add or update tests for the uncovered files, then rerun gn_test_gap({${repoParam ? ` ${repoParam.slice(2)} ` : ''}}) to confirm coverage moved from uncovered to covered.`;

    case 'ipc_trace':
      return `\n\n---\n**Next:** Follow the traced bridge steps into inspect({action: "context", name: "<symbol>"${repoParam}}) or inspect({action: "evidence", targets: ["<file>:<line>"]${repoParam}}) to inspect the native boundary in detail.`;

    case 'requirements_trace':
      return `\n\n---\n**Next:** Review uncovered or weakly-linked requirement IDs first, then add the missing implementation/test trace points before rerunning audit({action: "requirements"${repoParam}}).`;

    case 'dead_code':
      return `\n\n---\n**Next:** Start with the highest-confidence unreached symbols, then use inspect({action: "context", name: "<symbol>"${repoParam}}) or impact({action: "symbol", target: "<symbol>", direction: "upstream"${repoParam}}) before deleting anything.`;

    case 'shape_check':
      return `\n\n---\n**Next:** If the shape diverges, use impact({action: "symbol", target: "<symbol>", direction: "downstream"${repoParam}}) to see callers that assume the old shape.`;

    case 'api_impact':
      return `\n\n---\n**Next:** For each downstream symbol, run inspect({action: "context", name: "<name>"${repoParam}}) before changing the route signature.`;

    case 'repomap':
      return `\n\n---\n**Next:** Review the top-ranked symbols; to dig into a specific one, use inspect({action: "context", name: "<name>"${repoParam}}). For a downstream impact check, use impact({action: "symbol", target: "<name>", direction: "downstream"${repoParam}}).`;

    case 'route':
      return `\n\n---\n**Next:** Call the suggested tool directly. If the classification misses, fall back to search({action: "semantic", query: "..."${repoParam}}).`;

    case 'session':
      return `\n\n---\n**Next:** After set/get, use list({ action: "list", session_id: "${args?.session_id || '<id>'}"${repoParam} }) to see all keys for this session.`;

    case 'group_list':
      return `\n\n---\n**Next:** For cross-member impact, call impact({action: "symbol", target: "<symbol>"${repo ? repoParam : `, repo: "@<groupName>"${repoParam}`}}).`;

    case 'group_sync':
      return `\n\n---\n**Next:** After sync, discover({action: "repos"${repoParam}}) to verify fresh indexedAt. For a fresh query, use search({action: "semantic", query: "<term>"${repo ? repoParam : `, repo: "@<groupName>"${repoParam}`}}).`;

    case 'sandbox':
      return `\n\n---\n**Next:** Sandbox apply is unavailable. Review the staged preview, edit files directly, then verify with gn_verify_diff({ changedFiles: [...], expectedFiles: [...]${repoParam} }).`;

    case 'replace_symbol':
      return `\n\n---\n**Next:** Previewed with dry_run? Rerun replace_symbol({ uid: "${args?.uid || '<uid>'}", new_body: "...", dry_run: false, confirm: true${repoParam} }) to write. Then run gn_verify_diff({ expectedSymbols: ["<symbol>"], expectedFiles: ["<file>"]${repoParam} }) and gn_test_gap({ executedTests: ["<test>"]${repoParam} }) to verify the rewrite didn't regress callers.`;

    case 'get_symbol_info':
      return `\n\n---\n**Next:** Use the returned UID with refactor({action: "rename", uid: "<uid>", new_name: "...", dry_run: true${repoParam}}) to review zero-ambiguity rename candidates; then edit files directly and verify. Use update_symbol_body({ uid: "<uid>", new_body: "..."${repoParam} }) to rewrite the implementation.`;

    case 'update_symbol_body':
      return `\n\n---\n**Next:** Run gn_verify_diff({ expectedSymbols: ["<symbol>"], expectedFiles: ["<file>"]${repoParam} }) and gn_test_gap({ executedTests: ["<test>"]${repoParam} }) to verify the rewrite didn't regress callers.`;

    case 'extract_function':
      return `\n\n---\n**Next:** Run gn_verify_diff({ expectedSymbols: ["<source_symbol>", "<extracted_symbol>"], expectedFiles: ["<file>"]${repoParam} }) and gn_test_gap({ executedTests: ["<test>"]${repoParam} }) to verify no unexpected side effects from the extraction.`;

    case 'move_symbol':
      return `\n\n---\n**Next:** Run gn_verify_diff({ expectedSymbols: ["<moved_symbol>"], expectedFiles: ["<old_file>", "<new_file>"]${repoParam} }) and gn_test_gap({ executedTests: ["<test>"]${repoParam} }) to verify no unexpected side effects from the move.`;

    case 'discover':
      return `\n\n---\n**Next:** Use search({action: "semantic", query: "..."${repoParam}}) to find code, or inspect({action: "context", name: "..."${repoParam}}) for a symbol deep-dive.`;
    case 'search':
      if (
        !args?.read_mode &&
        args?.action === 'semantic' &&
        args?.consume_enrichment_facts !== true
      ) {
        return `\n\n---\n**Next:** To include opt-in sidecar context, rerun search({action: "semantic", query: "...", consume_enrichment_facts: true, include_passive_related_facts: true, include_markdown_context: true${repoParam}}), then inspect({action: "context", target: "<symbol>"${repoParam}}) for a result.`;
      }
      if (
        !args?.read_mode &&
        args?.action === 'semantic' &&
        args?.include_markdown_context === true
      ) {
        return `\n\n---\n**Next:** Use inspect({action: "context", target: "<symbol>", consume_enrichment_facts: true${repoParam}}) for code refs, or rerun search with include_markdown_ppr: true to include bounded Markdown document PPR metadata.`;
      }
      return `\n\n---\n**Next:** Use inspect({action: "context", name: "<symbol>"${repoParam}}) to explore a result in depth.`;
    case 'inspect':
      return `\n\n---\n**Next:** If planning changes, use impact({action: "symbol", target: "<name>", direction: "upstream"${repoParam}}) to check blast radius.`;
    case 'audit':
      return `\n\n---\n**Next:** Use inspect({action: "evidence", targets: ["<file>:<line>"]${repoParam}}) to collect code snippets for the top finding.`;
    case 'refactor':
      return `\n\n---\n**Next:** Run gn_verify_diff({ expectedFiles: ["<file>"], expectedSymbols: ["<symbol>"]${repoParam} }) and gn_test_gap({ executedTests: ["<test>"]${repoParam} }) to verify no unexpected side effects from the change.`;
    case 'manage':
      return `\n\n---\n**Next:** Use search({action: "semantic", query: "..."${repoParam}}) to continue exploring the codebase.`;

    // Legacy tool names — still return useful hints
    case 'explore':
      return `\n\n---\n**Next:** If planning changes, use impact({action: "symbol", target: "<name>", direction: "upstream"${repoParam}}).`;
    case 'overview':
      return `\n\n---\n**Next:** To drill into an area, READ ontoindex://repo/${repoPath}/cluster/{name}. To see execution flows, READ ontoindex://repo/${repoPath}/processes.${scopeHint}`;

    default:
      return '';
  }
}

async function dispatchLazySuper(
  name: SuperTool,
  params: Record<string, unknown>,
  repoId: string,
  backend?: import('./super/safe-refactor.js').RefactorBackend,
  context?: { repoPath: string; projectCwd?: string | null },
  readBackend?: Pick<
    LocalBackend,
    'resolveRepo' | 'ensureRepoInitialized' | 'withPreparedRepoRead' | 'callTool'
  >,
  contextOptions?: import('./super/context.js').ContextDispatchOptions,
): Promise<unknown> {
  const { dispatchSuper } = await import('./super/dispatch.js');
  if (readBackend && name === 'gn_context')
    return dispatchSuper(name, params, repoId, backend, context, readBackend, contextOptions);
  if (readBackend) return dispatchSuper(name, params, repoId, backend, context, readBackend);
  if (context) return dispatchSuper(name, params, repoId, backend, context);
  return backend
    ? dispatchSuper(name, params, repoId, backend)
    : dispatchSuper(name, params, repoId);
}

/**
 * Create a configured MCP Server with all handlers registered.
 * Transport-agnostic — caller connects the desired transport.
 */
export function createMCPServer(
  backend: LocalBackend,
  options: { full?: boolean; transport?: 'stdio' | 'http'; projectCwd?: string } = {},
): Server {
  const require = createRequire(import.meta.url);
  const pkgVersion: string = require('../../package.json').version;
  const server = new Server(
    {
      name: 'ontoindex',
      version: pkgVersion,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  const activeRequests = new Set<Promise<unknown>>();
  const deliveredReads = new DeliveredReadTracker();
  const taskMemory = new TaskMemory();
  // HTTP clients can reuse a task label. Never let a label alone cross a client boundary.
  const artifactPrefix = randomUUID() + '\0';
  const taskCursorModes = new TaskCursorModes();
  let automaticBaselines: Promise<import('./super/context.js').AutomaticReadBaselines> | undefined;
  let checkInbox: Promise<import('./super/check-inbox.js').CheckInbox> | undefined;
  const deliveredSource = new DeliveredSourceLines();
  const sharedReads = process.env.ONTOINDEX_SHARED_READS === '1';
  const navigationV2 = process.env.ONTOINDEX_NAVIGATION_V2 === '1';
  const taskMemoryV2 = process.env.ONTOINDEX_TASK_MEMORY_V2 === '1';
  let closing = false;
  let closePromise: Promise<void> | undefined;
  function trackRequest<T>(
    operation: () => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T> {
    if (closing) return Promise.reject(new McpError(ErrorCode.InternalError, 'Server is closing.'));
    const pending = Promise.resolve().then(() =>
      typeof backend.withOperation === 'function'
        ? backend.withOperation(operation, options)
        : operation(),
    );
    activeRequests.add(pending);
    void pending.then(
      () => activeRequests.delete(pending),
      () => activeRequests.delete(pending),
    );
    return pending;
  }
  const closeTransport = server.close.bind(server);
  server.close = () => {
    closing = true;
    closePromise ??= Promise.resolve().then(async () => {
      try {
        await closeTransport();
      } finally {
        await Promise.allSettled([...activeRequests]);
      }
    });
    return closePromise;
  };

  // Handle list resources request
  server.setRequestHandler(ListResourcesRequestSchema, () =>
    trackRequest(async () => {
      const resources = getResourceDefinitions();
      return {
        resources: resources.map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        })),
      };
    }),
  );

  // Handle list resource templates request (for dynamic resources)
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () =>
    trackRequest(async () => {
      const templates = getResourceTemplates();
      return {
        resourceTemplates: templates.map((t) => ({
          uriTemplate: t.uriTemplate,
          name: t.name,
          description: t.description,
          mimeType: t.mimeType,
        })),
      };
    }),
  );

  // Handle read resource request
  server.setRequestHandler(ReadResourceRequestSchema, (request) =>
    trackRequest(async () => {
      const { uri } = request.params;

      try {
        const content = await readResource(uri, backend);
        const parsed = parseResourceUri(uri);
        let canonicalUri = uri;
        if (parsed.kind === 'repo') {
          canonicalUri =
            `ontoindex://repo/${encodeURIComponent(parsed.repoName)}/${parsed.resourceType}` +
            (parsed.param === undefined ? '' : `/${encodeURIComponent(parsed.param)}`);
        } else if (parsed.kind === 'group') {
          canonicalUri = `ontoindex://group/${encodeURIComponent(parsed.groupName)}/${parsed.resourceType}`;
        }
        const resource =
          getResourceDefinitions().find((entry) => entry.uri === canonicalUri) ??
          getResourceTemplates().find((entry) =>
            new UriTemplate(entry.uriTemplate).match(canonicalUri),
          );
        const response = {
          contents: [
            {
              uri,
              mimeType: resource?.mimeType ?? 'text/plain',
              text: boundMcpErrorText(
                (text) => text,
                content,
                MCP_RESPONSE_MAX_BYTES,
                (text) =>
                  Buffer.byteLength(
                    JSON.stringify({
                      contents: [{ uri, mimeType: resource?.mimeType ?? 'text/plain', text }],
                    }),
                    'utf8',
                  ),
              ),
            },
          ],
        };
        if (Buffer.byteLength(JSON.stringify(response), 'utf8') > MCP_RESPONSE_MAX_BYTES) {
          throw new Error('Resource response exceeded the byte limit.');
        }
        return response;
      } catch (err: unknown) {
        const classified =
          err instanceof McpError && (err.code === ErrorCode.InvalidParams || err.code === -32002);
        const code = classified ? err.code : ErrorCode.InternalError;
        const message = classified ? err.message : 'Resource read failed.';
        // Reserve protocol framing and the SDK's error-code prefix; never echo backend data.
        throw new McpError(
          code,
          boundMcpErrorText(
            (text) => text,
            message,
            MCP_RESPONSE_MAX_BYTES - 1024,
            (text) => Buffer.byteLength(JSON.stringify({ code, message: text }), 'utf8'),
          ),
        );
      }
    }),
  );

  // Handle list tools request
  const startupProfile = getMcpStartupProfileFromEnv();
  const activeTools = options.full
    ? INTERNAL_TOOL_HANDLERS
    : getPublicToolDefinitions({ startupProfile });
  const guide =
    !options.full &&
    process.env.ONTOINDEX_GUIDED_TOOLS === '1' &&
    activeTools.some((tool) => tool.name === 'gn_context')
      ? new GuidedNavigation()
      : undefined;
  // Helper to remove strict constraints from schemas for better LLM (e.g. Gemini) compatibility
  function relaxSchemaForClient(schema: any): any {
    if (Array.isArray(schema)) {
      return schema.map(relaxSchemaForClient);
    }
    if (schema !== null && typeof schema === 'object') {
      const relaxed: any = {};
      for (const [k, v] of Object.entries(schema)) {
        if (['default', 'minimum', 'maximum', 'minLength'].includes(k)) continue;
        relaxed[k] = relaxSchemaForClient(v);
      }
      return relaxed;
    }
    return schema;
  }

  server.setRequestHandler(ListToolsRequestSchema, () =>
    trackRequest(async () => ({
      tools: [
        ...activeTools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: relaxSchemaForClient(
            withResponseCursor(
              COMMITTED_READ_OPERATIONS.some((operation) => operation.tool === tool.name)
                ? {
                    ...tool.inputSchema,
                    properties: {
                      ...(tool.inputSchema as any).properties,
                      read_mode: {
                        type: 'string',
                        enum: WORKSPACE_READ_OPERATIONS.some(
                          (operation) => operation.tool === tool.name,
                        )
                          ? ['committed', 'workspace']
                          : ['committed'],
                        description: `Explicit indexed-commit or workspace view; both exclude live enrichment. Committed supports: ${COMMITTED_READ_SUPPORTED}. Workspace supports: ${WORKSPACE_READ_SUPPORTED}.`,
                      },
                    },
                  }
                : tool.inputSchema,
            ),
          ),
          ...(READ_ONLY_TOOL_NAMES.has(tool.name)
            ? { annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }
            : {}),
        })),
        ...(guide ? guidedTools : []),
      ],
    })),
  );

  // Handle tool calls — append next-step hints to guide agent workflow
  const FACADE_NAMES = new Set<string>([
    'discover',
    'search',
    'inspect',
    'impact',
    'audit',
    'refactor',
    'manage',
    'docs',
  ]);
  server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
    withToolCallTelemetry(
      (() => {
        const { name, arguments: args } = request.params;
        if (!options.full && FACADE_NAMES.has(name) && typeof args?.action === 'string') {
          try {
            return (
              getAuditFacadeSuperTool(name as FacadeTool, args.action) ??
              getInternalMethod(name as FacadeTool, args.action)
            );
          } catch {
            // Invalid mappings still record the incoming tool call.
          }
        }
        return name;
      })(),
      request.params.arguments,
      async (scope) => {
        const response = await trackRequest(
          async () => {
            const { name: called, arguments: args } = request.params;
            const name = guide?.supports(called) ? 'gn_context' : called;
            let typedArgs = (args ?? {}) as Record<string, unknown>;
            let normalizationError: unknown;
            let invalidContextArgs = false;
            try {
              if (guide && name === 'gn_context') {
                const oversized = findOversizedArgument(typedArgs);
                if (oversized) throw new Error(`Invalid arguments for ${called}: ${oversized}`);
                typedArgs = guide.route(called, typedArgs);
              }
              if (name === 'gn_context')
                typedArgs = normalizeContextAuto(
                  typedArgs as unknown as ContextParams,
                ) as unknown as Record<string, unknown>;
            } catch (error) {
              normalizationError = error;
              invalidContextArgs = name === 'gn_context';
            }
            let repoIdentity: RepoIdentity | null = null;
            let taskReadMode: string | undefined = String(typedArgs.read_mode ?? 'workspace');
            const supportedCommittedRead = COMMITTED_READ_OPERATIONS.some(
              ({ tool, actions }) =>
                name === tool &&
                (!actions || actions.some((action) => action === typedArgs.action)),
            );
            const supportedWorkspaceRead = WORKSPACE_READ_OPERATIONS.some(
              ({ tool, actions }) =>
                name === tool && actions.some((action) => action === typedArgs.action),
            );
            const committedFallbackAvailable =
              supportedCommittedRead &&
              !options.full &&
              (typedArgs.read_mode === undefined || typedArgs.read_mode === 'workspace') &&
              typeof typedArgs.repo === 'string' &&
              typedArgs.repo.trim().length > 0 &&
              !typedArgs.repo.startsWith('@') &&
              typedArgs.include_lsp_refs !== true &&
              typedArgs.consume_enrichment_facts !== true &&
              typedArgs.include_passive_related_facts !== true &&
              typedArgs.include_markdown_context !== true &&
              (!typedArgs.retrieval_policy || typedArgs.retrieval_policy === 'graph-only');

            try {
              if (normalizationError) throw normalizationError;
              const oversized = findOversizedArgument(typedArgs);
              if (oversized) throw new Error(`Invalid arguments for ${name}: ${oversized}`);
              const responseBudgetBytes = validateResponseBudget(typedArgs.response_budget_bytes);
              if (name === 'gn_context' && !options.full) {
                const { validateContextParams } = await import('./super/context.js');
                try {
                  validateContextParams(
                    typedArgs as unknown as Parameters<typeof validateContextParams>[0],
                  );
                } catch (error) {
                  invalidContextArgs = true;
                  throw error;
                }
              }
              if (
                name === 'gn_context' &&
                typeof typedArgs.cursor === 'string' &&
                typeof typedArgs.task_id === 'string' &&
                typedArgs.task_id
              ) {
                const repo = await backend.resolveRepo(typedArgs.repo as string | undefined);
                taskReadMode = taskCursorModes.get(
                  await realpath(repo.repoPath),
                  typedArgs.task_id,
                  typedArgs.action,
                  typedArgs.cursor,
                );
              }
              const committedRead = typedArgs.read_mode === 'committed';
              const workspaceRead = typedArgs.read_mode === 'workspace';
              const memoryAction =
                name === 'gn_context' &&
                (typedArgs.action === 'resume' || typedArgs.action === 'reset');
              const taskAction =
                name === 'gn_context' &&
                ['artifact', 'batch', 'handoff'].includes(String(typedArgs.action));
              if (typedArgs.read_mode !== undefined) {
                if (
                  (!committedRead && !workspaceRead) ||
                  (!(committedRead ? supportedCommittedRead : supportedWorkspaceRead) &&
                    !memoryAction &&
                    !(taskAction && typedArgs.action === 'handoff')) ||
                  options.full ||
                  typeof typedArgs.repo !== 'string' ||
                  !typedArgs.repo.trim() ||
                  typedArgs.repo.startsWith('@')
                ) {
                  const reason =
                    !committedRead && !workspaceRead
                      ? `Unsupported read_mode value: ${String(typedArgs.read_mode)}.`
                      : !(committedRead ? supportedCommittedRead : supportedWorkspaceRead)
                        ? `Received ${name}/${String(typedArgs.action)}.`
                        : options.full
                          ? 'Explicit reads are unavailable in full-backend mode.'
                          : 'Missing single repository or received a repository group.';
                  throw new Error(
                    `read_mode=${workspaceRead ? 'workspace' : 'committed'} requires an explicit single repository and a supported navigation operation. ${reason} Committed supported: ${COMMITTED_READ_SUPPORTED}. Workspace supported: ${WORKSPACE_READ_SUPPORTED}.`,
                  );
                }
                if (
                  typedArgs.include_lsp_refs === true ||
                  typedArgs.consume_enrichment_facts === true ||
                  typedArgs.include_passive_related_facts === true ||
                  typedArgs.include_markdown_context === true ||
                  typedArgs.include_markdown_ppr === true ||
                  (typedArgs.retrieval_policy && typedArgs.retrieval_policy !== 'graph-only')
                ) {
                  throw new Error(
                    `${committedRead ? 'Committed' : 'Workspace'} reads do not support live or external enrichment.`,
                  );
                }
              }
              if (options.transport === 'http' && name === 'gn_quality_mode') {
                throw new Error(
                  'gn_quality_mode is unavailable over HTTP because it changes process-wide configuration.',
                );
              }
              const responseCursor =
                typeof typedArgs.response_cursor === 'string'
                  ? typedArgs.response_cursor
                  : undefined;
              if (responseCursor) {
                const page = await pageMcpResponse({
                  tool: name,
                  args: typedArgs,
                  cursor: responseCursor,
                  responseBudgetBytes,
                });
                if (
                  typeof typedArgs.task_id === 'string' &&
                  typedArgs.task_id &&
                  typeof typedArgs.repo === 'string'
                ) {
                  try {
                    const repo = await backend.resolveRepo(typedArgs.repo);
                    const root = await realpath(repo.repoPath);
                    taskMemory.account(
                      root,
                      `${typedArgs.task_id}\u0000${String(typedArgs.read_mode ?? 'workspace')}`,
                      name,
                      typedArgs,
                      page.text,
                      [],
                      undefined,
                    );
                  } catch {
                    /* A continuation must remain available when accounting cannot resolve its scope. */
                  }
                }
                return { content: [{ type: 'text', text: page.text }] };
              }

              let automaticSnapshotId: string | undefined;
              let captureSession: string | undefined;
              const captureWarnings = new Set<string>();
              const execute = async () => {
                let result: unknown;
                if (!options.full && SUPER_NAMES.has(name as SuperTool)) {
                  if (isRepoOptionalSuperToolName(name)) {
                    result = await dispatchLazySuper(name as SuperTool, typedArgs, '');
                  } else {
                    const repo = await backend.resolveRepo(typedArgs.repo as string | undefined);
                    repoIdentity = {
                      repoLabel: repo.name ?? repo.id,
                      repoPath: repo.repoPath,
                    };
                    if (
                      name === 'gn_context' &&
                      taskReadMode &&
                      typeof typedArgs.task_id === 'string' &&
                      typedArgs.task_id &&
                      [
                        'context',
                        'read',
                        'find',
                        'symbol',
                        ...(navigationV2 ? ['changes'] : []),
                        'resume',
                        'artifact',
                        'batch',
                        'handoff',
                      ].includes(String(typedArgs.action))
                    ) {
                      const root = await realpath(repo.repoPath);
                      const mode = taskReadMode;
                      const inbox = await (checkInbox ??= import('./super/check-inbox.js').then(
                        ({ CheckInbox }) => new CheckInbox(),
                      ));
                      captureSession = inbox.key(root, typedArgs.task_id, mode);
                      const checks = await inbox.collect(captureSession, root);
                      for (const check of checks) {
                        if (!inbox.isCurrent(root, typedArgs.task_id, mode, captureSession)) break;
                        await taskMemory.delivered(
                          root,
                          `${typedArgs.task_id}\u0000${mode}`,
                          { action: 'output', path: check.handle },
                          {
                            outcomeSource: 'capture-metadata',
                            exitCode: check.exitCode,
                            signal: check.signal,
                          },
                        );
                        if (taskMemoryV2)
                          taskMemory.scheduleCheckpoint(root, `${typedArgs.task_id}\u0000${mode}`);
                        if (mode === 'workspace' && process.env.ONTOINDEX_ARTIFACTS !== '0') {
                          try {
                            const { contextStore } = await import('./super/context-store.js');
                            const indexed = await contextStore(
                              root,
                              artifactPrefix + typedArgs.task_id + '\0workspace',
                              { op: 'put', path: check.handle, id: check.handle.slice(8) },
                              4096,
                            );
                            if (!indexed.complete)
                              captureWarnings.add(
                                'Partial capture index. Inspect the original log via its capture handle.',
                              );
                          } catch {
                            captureWarnings.add(
                              'Capture indexing failed. Use the original capture handle; search results may be incomplete.',
                            );
                          }
                        }
                      }
                      const sources = await inbox.collectSources(captureSession, root);
                      if (mode === 'workspace')
                        for (const source of sources) {
                          if (!inbox.isCurrent(root, typedArgs.task_id, mode, captureSession))
                            break;
                          if (!sharedReads) {
                            if (source.startLine === undefined)
                              deliveredReads.externalRead(
                                root,
                                typedArgs.task_id,
                                source.path,
                                source.sha256,
                              );
                            continue;
                          }
                          const { verifySourceRead } = await import('./super/check-inbox.js');
                          const lines = await verifySourceRead(root, source);
                          if (
                            !lines ||
                            !inbox.isCurrent(root, typedArgs.task_id, mode, captureSession)
                          )
                            continue;
                          if (source.startLine === undefined)
                            deliveredReads.externalRead(
                              root,
                              typedArgs.task_id,
                              source.path,
                              source.sha256,
                            );
                          deliveredSource.delivered(
                            JSON.stringify([root, typedArgs.task_id, mode]),
                            'gn_context',
                            {
                              action: 'read',
                              path: source.path,
                              lines,
                            },
                          );
                        }
                    }
                    if (taskAction) {
                      const { taskOperation } = await import('./super/context-operations.js');
                      const root = await realpath(repo.repoPath);
                      const available =
                        wireLimit -
                        serializedMcpToolResultBytes(JSON.stringify(repoIdentity)) -
                        300;
                      if (available < 512) throw new Error('Increase the task operation budget.');
                      const data = await taskOperation(
                        root,
                        typedArgs,
                        taskMemory,
                        available,
                        async (member) => {
                          const scoped = { ...member, repo: root, task_id: typedArgs.task_id };
                          const nested = await withPreparedSuperRead(
                            'gn_context',
                            scoped,
                            repo,
                            backend,
                            {
                              automaticWorkspace: isAutomaticWorkspaceEnabled(),
                              committedRead: false,
                            },
                            () =>
                              dispatchLazySuper(
                                'gn_context',
                                scoped,
                                repo.id,
                                undefined,
                                undefined,
                                backend,
                                {
                                  repackContext: member.action === 'context',
                                  maxDiscoveryBytes: Number(member.budget_bytes),
                                },
                              ),
                          );
                          return projectResponseSourceLines('gn_context', member.action, nested);
                        },
                        artifactPrefix,
                      );
                      return attachRepoScopeIdentity(data, repo);
                    }
                    if (memoryAction) {
                      const root = await realpath(repo.repoPath);
                      const id = `${String(typedArgs.task_id ?? '')}\u0000${String(typedArgs.read_mode ?? 'workspace')}`;
                      taskMemory.setBudget(root, id, typedArgs.task_budget_tokens);
                      result =
                        typedArgs.action === 'reset'
                          ? { version: 1, action: 'reset', cleared: true, scope: 'mcp-session' }
                          : await taskMemory.resume(
                              root,
                              id,
                              typedArgs.decisions as string[] | undefined,
                              typedArgs.open_issues as string[] | undefined,
                            );
                      if (typedArgs.api_version === 1 && result && typeof result === 'object')
                        delete (result as Record<string, unknown>).guidance;
                      return attachRepoScopeIdentity(result, repo);
                    }
                    const operation = () =>
                      dispatchLazySuper(
                        name as SuperTool,
                        typedArgs,
                        repo.id,
                        name === 'gn_safe_refactor'
                          ? {
                              repoPath: repo.repoPath,
                              callTool: backend.callTool.bind(backend),
                            }
                          : undefined,
                        name === 'gn_diagnose'
                          ? { repoPath: repo.repoPath, projectCwd: options.projectCwd ?? null }
                          : name === 'gn_audit_logic'
                            ? { repoPath: repo.repoPath }
                            : undefined,
                        name === 'gn_test_gap' || name === 'gn_verify_diff' || name === 'gn_context'
                          ? backend
                          : undefined,
                        {
                          automaticSnapshotId,
                          repackContext:
                            name === 'gn_context' &&
                            typedArgs.action === 'context' &&
                            !typedArgs.cursor,
                          reserveEvidence: taskFraction === 1,
                          maxDiscoveryBytes: wireLimit,
                          rankingHistory: (root, id, query) =>
                            taskMemory.rankingHistory(root, id, query),
                        },
                      );
                    const superResult = await withPreparedSuperRead(
                      name as SuperTool,
                      typedArgs,
                      repo,
                      backend,
                      { automaticWorkspace: isAutomaticWorkspaceEnabled(), committedRead },
                      operation,
                    );
                    result = attachRepoScopeIdentity(superResult, repo);
                  }
                } else if (!options.full && FACADE_NAMES.has(name)) {
                  const action = typedArgs.action as string;
                  if (!action) throw new Error(`Tool "${name}" requires an "action" parameter.`);
                  result = await dispatchFacade(name as FacadeTool, action, typedArgs, backend);
                } else {
                  result = await backend.callTool(name, typedArgs);
                }
                scope.setResponseSize(Buffer.byteLength(JSON.stringify(result ?? ''), 'utf8'));
                return result;
              };
              const workspaceSourceOnlyRead =
                name === 'gn_context' &&
                workspaceRead &&
                (isContextSourceOnlyRead(typedArgs) || canProbeNamedTargets(typedArgs));
              const executeRead = async (): Promise<unknown> => {
                if (
                  !memoryAction &&
                  !taskAction &&
                  (committedRead || (workspaceRead && !workspaceSourceOnlyRead))
                ) {
                  const repo = await backend.resolveRepo(typedArgs.repo as string);
                  repoIdentity = { repoLabel: repo.name ?? repo.id, repoPath: repo.repoPath };
                  await backend.ensureRepoInitialized(repo.id);
                  return backend.withPreparedRepoRead(
                    repo,
                    {
                      needsRelationships: true,
                      readMode: committedRead ? 'committed' : 'workspace',
                    },
                    execute,
                  );
                }
                return execute();
              };
              const isContext = name === 'gn_context' && !options.full;
              const run = isContext
                ? () => profileContext(String(typedArgs.action), executeRead)
                : executeRead;
              const baselineStore = isContext
                ? await (automaticBaselines ??= import('./super/context.js').then(
                    ({ AutomaticReadBaselines }) => new AutomaticReadBaselines(),
                  ))
                : undefined;
              if (
                isContext &&
                typedArgs.action === 'read' &&
                typedArgs.api_version !== 1 &&
                (options.transport !== 'http' || typeof typedArgs.task_id === 'string') &&
                typedArgs.read_mode !== 'committed' &&
                typeof typedArgs.path === 'string' &&
                (typedArgs.format === undefined || typedArgs.format === 'auto') &&
                !typedArgs.cursor &&
                typedArgs.force_read !== true &&
                typedArgs.anchored !== true &&
                !typedArgs.known_read_receipt &&
                !typedArgs.track_reads &&
                !typedArgs.targets &&
                !typedArgs.symbol &&
                !typedArgs.symbol_uid &&
                !typedArgs.start_line &&
                !typedArgs.end_line &&
                !typedArgs.literal
              ) {
                const repo = await backend.resolveRepo(typedArgs.repo as string | undefined);
                automaticSnapshotId = baselineStore!.get(
                  await realpath(repo.repoPath),
                  typedArgs.task_id,
                  'workspace',
                  typedArgs.path,
                );
              }
              const isChanges =
                isContext &&
                (Boolean(automaticSnapshotId) ||
                  typedArgs.action === 'changes' ||
                  typedArgs.format === 'diff' ||
                  (typeof typedArgs.cursor === 'string' &&
                    typedArgs.cursor.startsWith('ctx-snapshot-diff-v1-')));
              const originalBudget = typedArgs.budget_bytes;
              const originalTokens = typedArgs.token_budget;
              const requestedBytes = typeof originalBudget === 'number' ? originalBudget : 16_000;
              const requestedTokens =
                typeof originalTokens === 'number'
                  ? originalTokens
                  : isContext
                    ? (await import('./super/context.js')).defaultContextTokenBudget(
                        typedArgs as never,
                      )
                    : 4_000;
              const effectiveBytes =
                typedArgs.api_version === 1 ? requestedBytes : Math.min(requestedBytes, 40_000);
              const effectiveTokens =
                typedArgs.api_version === 1 ? requestedTokens : Math.min(requestedTokens, 10_000);
              const wireLimit = Math.min(
                effectiveBytes,
                effectiveTokens * 4,
                responseBudgetBytes ?? MCP_RESPONSE_MAX_BYTES,
                MCP_RESPONSE_MAX_BYTES,
              );
              let innerBudget = Math.min(effectiveBytes, effectiveTokens * 4);
              let taskFraction = 1;
              if (
                isContext &&
                typedArgs.action === 'context' &&
                !typedArgs.cursor &&
                typedArgs.api_version !== 1 &&
                typedArgs.force_read !== true &&
                (!navigationV2 || (originalBudget === undefined && originalTokens === undefined))
              ) {
                const { adaptiveContextTokenBudget } = await import('./super/context.js');
                innerBudget = Math.min(
                  innerBudget,
                  adaptiveContextTokenBudget(typedArgs as never) * 4,
                );
              }
              if (
                isContext &&
                taskReadMode &&
                typeof typedArgs.task_id === 'string' &&
                typedArgs.task_id &&
                typedArgs.repo &&
                !memoryAction
              ) {
                const repo = await backend.resolveRepo(typedArgs.repo as string);
                const root = await realpath(repo.repoPath);
                const id = `${typedArgs.task_id}\u0000${taskReadMode}`;
                taskMemory.setBudget(root, id, typedArgs.task_budget_tokens);
                const mode = taskMemory.budgetMode(root, id);
                // Explicit budgets, formats, forced reads and continuation pages are disclosures.
                if (
                  !typedArgs.cursor &&
                  typedArgs.api_version !== 1 &&
                  originalBudget === undefined &&
                  originalTokens === undefined &&
                  typedArgs.force_read !== true &&
                  typedArgs.anchored !== true &&
                  (typedArgs.action === 'context' ||
                    (typedArgs.action === 'read' &&
                      (typedArgs.format === undefined || typedArgs.format === 'auto')))
                ) {
                  taskFraction = { normal: 1, compact: 0.75, tight: 0.5, critical: 0.25 }[mode];
                }
              }
              let result: unknown;
              let projectedResult: unknown;
              let deliveredSourceScope: string | undefined;
              let retryPage: ((budget: number) => Promise<Record<string, unknown>>) | undefined;
              try {
                if (isContext) {
                  if (typeof originalBudget === 'number') typedArgs.budget_bytes = effectiveBytes;
                  if (typeof originalTokens === 'number') typedArgs.token_budget = effectiveTokens;
                }
                if (isChanges) {
                  innerBudget = Math.min(innerBudget, Math.max(1536, Math.floor(wireLimit * 0.75)));
                  typedArgs.budget_bytes = innerBudget;
                } else if (
                  isContext &&
                  (typedArgs.action === 'context' ||
                    (typedArgs.action === 'read' &&
                      ['outline', 'signatures'].includes(String(typedArgs.format ?? 'outline')))) &&
                  innerBudget > 2048
                ) {
                  innerBudget = Math.max(1024, Math.floor(innerBudget * 0.8));
                  typedArgs.budget_bytes = innerBudget;
                }
                // Scale the space above the minimum page size, even for small symbol lookups.
                if (taskFraction < 1 && innerBudget > 1024)
                  innerBudget = 1024 + Math.floor((innerBudget - 1024) * taskFraction);
                if (
                  isContext &&
                  compactOpenSlice({
                    ...typedArgs,
                    budget_bytes: originalBudget,
                    token_budget: originalTokens,
                  })
                )
                  innerBudget = Math.min(innerBudget, 4000);
                if (isContext && innerBudget < Math.min(effectiveBytes, effectiveTokens * 4))
                  typedArgs.budget_bytes = innerBudget;
                for (let attempt = 0; ; attempt++) {
                  if (isContext && attempt > 0) typedArgs.budget_bytes = innerBudget;
                  try {
                    if (retryPage) {
                      const previous = result as Record<string, unknown>;
                      const page = await retryPage(innerBudget);
                      result = { ...previous, ...page };
                      if (typedArgs.action === 'context' || typedArgs.action === 'find') {
                        const merged = result as Record<string, unknown>;
                        if (!('continuationCursor' in page)) delete merged.continuationCursor;
                        if (Array.isArray(previous.warnings) && Array.isArray(page.warnings))
                          merged.warnings = [...new Set([...previous.warnings, ...page.warnings])];
                      }
                    } else result = await run();
                  } catch (error) {
                    if (
                      attempt !== 0 ||
                      isChanges ||
                      innerBudget >= Math.min(effectiveBytes, effectiveTokens * 4)
                    )
                      throw error;
                    innerBudget = Math.min(effectiveBytes, effectiveTokens * 4);
                    typedArgs.budget_bytes = innerBudget;
                    result = await run();
                  }
                  if (
                    isContext &&
                    typedArgs.action === 'context' &&
                    typeof typedArgs.query === 'string' &&
                    repoIdentity?.repoPath
                  ) {
                    await taskMemory.rerank(
                      await realpath(repoIdentity.repoPath),
                      `${String(typedArgs.task_id ?? '')}\u0000${String(typedArgs.read_mode ?? 'workspace')}`,
                      typedArgs.query,
                      result,
                    );
                  }
                  projectedResult = projectResponseSourceLines(name, typedArgs.action, result);
                  repoIdentity ??= readRepoIdentity(result);
                  if (
                    isContext &&
                    typedArgs.action === 'context' &&
                    typedArgs.api_version !== 1 &&
                    !typedArgs.cursor &&
                    typedArgs.force_read !== true &&
                    typedArgs.read_mode !== 'committed' &&
                    typeof typedArgs.task_id === 'string' &&
                    typedArgs.task_id &&
                    repoIdentity?.repoPath
                  ) {
                    const cursorAvailable =
                      process.env.ONTOINDEX_TASK_DEDUP === '1'
                        ? (await import('./super/context.js')).isContextPackageCursorAvailable
                        : undefined;
                    const memoryRoot = await realpath(repoIdentity.repoPath);
                    projectedResult = await taskMemory.suppressContext(
                      memoryRoot,
                      `${typedArgs.task_id}\u0000workspace`,
                      projectedResult,
                      typedArgs,
                      cursorAvailable ? (cursor) => cursorAvailable(memoryRoot, cursor) : undefined,
                    );
                  }
                  if (
                    isContext &&
                    typedArgs.action === 'find' &&
                    typedArgs.api_version !== 1 &&
                    typeof typedArgs.task_id === 'string' &&
                    typedArgs.task_id &&
                    repoIdentity?.repoPath
                  ) {
                    projectedResult = await taskMemory.suppressFind(
                      await realpath(repoIdentity.repoPath),
                      `${typedArgs.task_id}\u0000${String(typedArgs.read_mode ?? 'workspace')}`,
                      typedArgs,
                      projectedResult,
                    );
                  }
                  const inspectResult =
                    name === 'inspect' &&
                    !options.full &&
                    typedArgs.action === 'context' &&
                    projectedResult &&
                    typeof projectedResult === 'object' &&
                    !Array.isArray(projectedResult)
                      ? (projectedResult as Record<string, unknown>)
                      : undefined;
                  const inspectSymbol =
                    inspectResult?.symbol &&
                    typeof inspectResult.symbol === 'object' &&
                    !Array.isArray(inspectResult.symbol)
                      ? (inspectResult.symbol as Record<string, unknown>)
                      : undefined;
                  const inspectSource =
                    inspectResult?.status === 'found' && typeof inspectSymbol?.content === 'string';
                  if (
                    ((isContext &&
                      typedArgs.api_version !== 1 &&
                      (typedArgs.action === 'context' ||
                        typedArgs.action === 'read' ||
                        typedArgs.action === 'find')) ||
                      inspectSource ||
                      (name === 'search' && typedArgs.action === 'semantic')) &&
                    repoIdentity?.repoPath &&
                    (options.transport !== 'http' || typeof typedArgs.task_id === 'string')
                  ) {
                    const root = inspectSource
                      ? await realpath(repoIdentity.repoPath).catch(() => undefined)
                      : await realpath(repoIdentity.repoPath);
                    if (root) {
                      deliveredSourceScope = taskReadMode
                        ? JSON.stringify([root, typedArgs.task_id ?? null, taskReadMode])
                        : undefined;
                      if (
                        deliveredSourceScope &&
                        typedArgs.force_read !== true &&
                        !(isContext && typedArgs.cursor) &&
                        !(name === 'search' && typedArgs.include_content === true) &&
                        typedArgs.anchored !== true &&
                        (projectedResult as Record<string, unknown>)?.anchored !== true &&
                        !(
                          isContext &&
                          typedArgs.action === 'read' &&
                          (typedArgs.cursor ||
                            ![undefined, 'auto', 'slice'].includes(
                              typedArgs.format as string | undefined,
                            ))
                        )
                      ) {
                        projectedResult = deliveredSource.suppress(
                          deliveredSourceScope,
                          name,
                          projectedResult,
                        );
                      }
                    }
                  }
                  if (!isContext) break;
                  if (
                    typedArgs.api_version !== 1 &&
                    typedArgs.anchored !== true &&
                    (projectedResult as Record<string, unknown>)?.anchored !== true
                  ) {
                    // A continuation does not carry the original format choice.
                    // Keep its existing shape rather than guessing that it was automatic.
                    const automatic =
                      !typedArgs.cursor &&
                      typedArgs.force_read !== true &&
                      (typedArgs.format === undefined || typedArgs.format === 'auto');
                    projectedResult = compactReadLines(projectedResult, automatic);
                    if (automatic && typedArgs.action === 'context' && !typedArgs.cursor)
                      projectedResult = compactContextChecks(projectedResult);
                  }
                  if (
                    captureSession &&
                    typedArgs.api_version !== 1 &&
                    projectedResult &&
                    typeof projectedResult === 'object' &&
                    serializedMcpToolResultBytes(
                      JSON.stringify({
                        ...(projectedResult as Record<string, unknown>),
                        captureSession,
                      }),
                    ) +
                      200 <=
                      wireLimit
                  ) {
                    (projectedResult as Record<string, unknown>).captureSession = captureSession;
                  }
                  if (
                    navigationV2 &&
                    typedArgs.action === 'changes' &&
                    typedArgs.api_version !== 1 &&
                    typeof typedArgs.task_id === 'string' &&
                    typedArgs.task_id &&
                    repoIdentity?.repoPath &&
                    projectedResult &&
                    typeof projectedResult === 'object'
                  ) {
                    const previous = await taskMemory.resume(
                      await realpath(repoIdentity.repoPath),
                      `${typedArgs.task_id}\u0000${String(typedArgs.read_mode ?? 'workspace')}`,
                    );
                    if (Array.isArray(previous.checks) && previous.checks.length) {
                      const checks = {
                        records: previous.checks.slice(-3),
                        limitation:
                          'Recorded outcomes may predate this diff and do not establish branch coverage.',
                      };
                      if (
                        serializedMcpToolResultBytes(
                          JSON.stringify({
                            ...(projectedResult as Record<string, unknown>),
                            observedChecks: checks,
                          }),
                        ) +
                          200 <=
                        wireLimit
                      )
                        (projectedResult as Record<string, unknown>).observedChecks = checks;
                    }
                  }
                  if (
                    typedArgs.action === 'context' &&
                    typedArgs.api_version !== 1 &&
                    typedArgs.force_read !== true &&
                    !typedArgs.cursor &&
                    typeof typedArgs.task_id === 'string' &&
                    typedArgs.task_id &&
                    typeof typedArgs.query === 'string' &&
                    repoIdentity?.repoPath &&
                    projectedResult &&
                    typeof projectedResult === 'object'
                  ) {
                    const guidance = await taskMemory.guidance(
                      await realpath(repoIdentity.repoPath),
                      `${typedArgs.task_id}\u0000${String(typedArgs.read_mode ?? 'workspace')}`,
                      typedArgs.query,
                    );
                    if (
                      guidance &&
                      serializedMcpToolResultBytes(
                        JSON.stringify({
                          ...(projectedResult as Record<string, unknown>),
                          guidance,
                        }),
                      ) +
                        200 <=
                        wireLimit
                    )
                      (projectedResult as Record<string, unknown>).guidance = guidance;
                  }
                  if (
                    typedArgs.action === 'context' &&
                    typedArgs.api_version !== 1 &&
                    typeof typedArgs.task_id === 'string' &&
                    !(projectedResult as Record<string, unknown> | undefined)?.repeatedEvidence &&
                    typeof typedArgs.query === 'string' &&
                    !typedArgs.cursor &&
                    repoIdentity?.repoPath &&
                    projectedResult &&
                    typeof projectedResult === 'object'
                  ) {
                    const previous = await taskMemory.resume(
                      await realpath(repoIdentity.repoPath),
                      `${typedArgs.task_id}\u0000${String(typedArgs.read_mode ?? 'workspace')}`,
                    );
                    const words = (value: string) =>
                      new Set(value.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? []);
                    const before = words(typeof previous.query === 'string' ? previous.query : '');
                    const related = [...words(typedArgs.query)].some((word) => before.has(word));
                    const count = [
                      'files',
                      'symbols',
                      'relationships',
                      'tests',
                      'reads',
                      'changes',
                      'checks',
                      'decisions',
                      'openIssues',
                    ].reduce(
                      (sum, key) =>
                        sum +
                        (Array.isArray(previous[key]) ? (previous[key] as unknown[]).length : 0),
                      0,
                    );
                    const resume = {
                      available: true,
                      instruction:
                        'Use gn_context action resume with this task_id for prior delivered evidence.',
                    };
                    if (
                      related &&
                      count &&
                      serializedMcpToolResultBytes(
                        JSON.stringify({
                          ...(projectedResult as Record<string, unknown>),
                          taskResume: resume,
                        }),
                      ) +
                        200 <=
                        wireLimit
                    ) {
                      (projectedResult as Record<string, unknown>).taskResume = resume;
                    }
                  }
                  const projected = projectedResult as Record<string, unknown>;
                  if (captureWarnings.size)
                    projected.warnings = [
                      ...new Set([
                        ...(Array.isArray(projected.warnings) ? projected.warnings : []),
                        ...captureWarnings,
                      ]),
                    ];
                  if (taskAction)
                    projected.budget = {
                      requestedBytes,
                      requestedTokens,
                      effectiveBytes: wireLimit,
                      returnedBytes: 0,
                      estimatedTokens: 0,
                      truncated: projected.complete === false,
                    };
                  if (memoryAction || typedArgs.action === 'find')
                    projected.budget = {
                      requestedBytes,
                      requestedTokens,
                      effectiveBytes: wireLimit,
                      returnedBytes: 0,
                      estimatedTokens: 0,
                      truncated: Boolean(projected.continuationCursor),
                    };
                  const budget =
                    projected && typeof projected === 'object'
                      ? (projected.budget as Record<string, unknown> | undefined)
                      : undefined;
                  if (budget) {
                    budget.requestedBytes = requestedBytes;
                    budget.requestedTokens = requestedTokens;
                    budget.effectiveBytes = wireLimit;
                    const corrections: Record<string, unknown> = {};
                    if (effectiveBytes !== requestedBytes)
                      corrections.budget_bytes = {
                        requested: requestedBytes,
                        used: effectiveBytes,
                      };
                    if (effectiveTokens !== requestedTokens)
                      corrections.token_budget = {
                        requested: requestedTokens,
                        used: effectiveTokens,
                      };
                    if (Object.keys(corrections).length) budget.corrections = corrections;
                    for (let i = 0; i < 6; i++) {
                      const bytes = serializedMcpToolResultBytes(
                        JSON.stringify(projectedResult),
                        isMarkedInvocationError(result),
                      );
                      budget.returnedBytes = bytes;
                      budget.estimatedTokens = Math.ceil(bytes / 4);
                    }
                  }
                  const wireBytes = serializedMcpToolResultBytes(
                    JSON.stringify(projectedResult),
                    isMarkedInvocationError(result),
                  );
                  const retryControl = (
                    projectedResult as Record<
                      symbol,
                      { retry?: typeof retryPage; release?: () => Promise<void> }
                    >
                  )[Symbol.for('ontoindex.context.pageRetry')];
                  if (wireBytes <= wireLimit) {
                    await retryControl?.release?.();
                    break;
                  }
                  // put, delete and save must never be replayed by response fitting.
                  if (taskAction)
                    throw new Error(
                      'Task operation response exceeds wire budget. Increase the budget or narrow the request.',
                    );
                  if (
                    isChanges ||
                    (typedArgs.action === 'context' && !typedArgs.cursor) ||
                    typedArgs.action === 'find'
                  ) {
                    retryPage = retryControl?.retry;
                    if ((isChanges || typedArgs.action === 'find') && !retryPage)
                      throw new Error(
                        `gn_context ${String(typedArgs.action)} page needs ${wireBytes} serialized bytes; increase the budget.`,
                      );
                  }
                  const retryFloor = typedArgs.action === 'find' && retryPage ? 512 : 1024;
                  if (innerBudget <= retryFloor)
                    throw new Error(
                      `gn_context diagnostics and source cannot fit within ${wireLimit} serialized bytes.`,
                    );
                  innerBudget =
                    attempt >= 7
                      ? retryFloor
                      : Math.max(
                          retryFloor,
                          Math.min(
                            innerBudget - 1,
                            Math.floor(innerBudget * Math.min(0.88, (0.9 * wireLimit) / wireBytes)),
                          ),
                        );
                }
              } finally {
                if (isContext) {
                  if (originalBudget === undefined) delete typedArgs.budget_bytes;
                  else typedArgs.budget_bytes = originalBudget;
                  if (originalTokens === undefined) delete typedArgs.token_budget;
                  else typedArgs.token_budget = originalTokens;
                }
              }
              let readKey: string | undefined;
              let recordVersion: (() => void) | undefined;
              const contextRead =
                name === 'gn_context' &&
                typedArgs.action === 'read' &&
                typedArgs.api_version !== 1 &&
                projectedResult !== null &&
                !typedArgs.targets &&
                typedArgs.anchored !== true &&
                (projectedResult as Record<string, unknown>)?.anchored !== true &&
                (options.transport !== 'http' || typeof typedArgs.task_id === 'string') &&
                typedArgs.track_reads === undefined &&
                !typedArgs.known_read_receipt &&
                typeof projectedResult === 'object' &&
                !Array.isArray(projectedResult);
              if (contextRead) {
                const read = projectedResult as Record<string, unknown>;
                readKey = deliveredReads.key(
                  typedArgs,
                  read,
                  repoIdentity?.repoPath ? await realpath(repoIdentity.repoPath) : '',
                );
                if (
                  readKey &&
                  !typedArgs.cursor &&
                  typedArgs.force_read !== true &&
                  deliveredReads.has(readKey)
                ) {
                  const unchanged: Record<string, unknown> = {
                    ...read,
                    ...(read.budget && typeof read.budget === 'object'
                      ? { budget: { ...(read.budget as Record<string, unknown>) } }
                      : {}),
                    status: 'unchanged',
                    lines: [],
                    linesText: '',
                    truncation: undefined,
                    range: undefined,
                    repeatRead: {
                      reused: true,
                      instruction: 'Use force_read: true to read the source again.',
                    },
                    continuationCursor: undefined,
                  };
                  const budget = unchanged.budget as Record<string, unknown> | undefined;
                  if (budget) {
                    budget.truncated = false;
                    for (let i = 0; i < 6; i++) {
                      const bytes = serializedMcpToolResultBytes(JSON.stringify(unchanged));
                      budget.returnedBytes = bytes;
                      budget.estimatedTokens = Math.ceil(bytes / 4);
                    }
                  }
                  if (serializedMcpToolResultBytes(JSON.stringify(unchanged)) <= wireLimit)
                    projectedResult = unchanged;
                } else if (readKey && !typedArgs.cursor) {
                  const version = deliveredReads.prepareDelta(readKey, read);
                  recordVersion = version?.delivered;
                  if (version?.delta && typedArgs.force_read !== true) {
                    const delta: Record<string, unknown> = version.delta;
                    if (read.budget && typeof read.budget === 'object') {
                      const budget = { ...read.budget } as Record<string, unknown>;
                      delta.budget = budget;
                      for (let i = 0; i < 6; i++) {
                        const bytes = serializedMcpToolResultBytes(JSON.stringify(delta));
                        budget.returnedBytes = bytes;
                        budget.estimatedTokens = Math.ceil(bytes / 4);
                      }
                    }
                    const bytes = serializedMcpToolResultBytes(JSON.stringify(delta));
                    if (
                      bytes <= wireLimit &&
                      bytes < serializedMcpToolResultBytes(JSON.stringify(read))
                    )
                      projectedResult = delta;
                  }
                }
              }
              if (
                guide &&
                isContext &&
                !isMarkedInvocationError(result) &&
                projectedResult &&
                typeof projectedResult === 'object' &&
                !Array.isArray(projectedResult)
              ) {
                const original = projectedResult as Record<string, unknown>;
                projectedResult = guide.deliver(typedArgs, original, (candidate) => {
                  if (candidate.budget && typeof candidate.budget === 'object') {
                    const budget = { ...candidate.budget } as Record<string, unknown>;
                    candidate.budget = budget;
                    for (let i = 0; i < 6; i++) {
                      const bytes = serializedMcpToolResultBytes(JSON.stringify(candidate));
                      budget.returnedBytes = bytes;
                      budget.estimatedTokens = Math.ceil(bytes / 4);
                    }
                  }
                  return serializedMcpToolResultBytes(JSON.stringify(candidate)) <= wireLimit;
                });
              }
              const wireResult =
                isContext &&
                process.env.ONTOINDEX_COMPACT_RESULTS === '1' &&
                typedArgs.api_version !== 1 &&
                typedArgs.force_read !== true &&
                typedArgs.anchored !== true &&
                !typedArgs.cursor &&
                (typedArgs.action === 'find' ||
                  (typedArgs.action === 'read' &&
                    Array.isArray(typedArgs.targets) &&
                    typedArgs.targets.every(
                      (target) =>
                        target.format !== 'full' &&
                        (target.symbol || target.symbol_uid || target.start_line !== undefined),
                    ) &&
                    (typedArgs.format === undefined ||
                      typedArgs.format === 'auto' ||
                      typedArgs.format === 'slice')))
                  ? compactResults(projectedResult)
                  : projectedResult;
              const resultText =
                typeof wireResult === 'string'
                  ? wireResult
                  : JSON.stringify(wireResult, null, name === 'gn_context' ? undefined : 2);
              if (
                process.env.ONTOINDEX_ARTIFACTS !== '0' &&
                repoIdentity?.repoPath &&
                taskReadMode === 'workspace' &&
                typeof typedArgs.task_id === 'string' &&
                typedArgs.task_id &&
                !isMarkedInvocationError(result) &&
                ((isContext && ['context', 'find', 'symbol'].includes(String(typedArgs.action))) ||
                  name === 'search' ||
                  name === 'inspect') &&
                Buffer.byteLength(resultText) >= 8192
              ) {
                try {
                  const { archiveNavigation } = await import('./super/context-operations.js');
                  await archiveNavigation(
                    await realpath(repoIdentity.repoPath),
                    artifactPrefix + typedArgs.task_id + '\0workspace',
                    projectedResult,
                  );
                } catch {
                  // Auxiliary indexing cannot invalidate or replay an otherwise successful read.
                  console.error(
                    '[ontoindex] Navigation page was not indexed. Original response and continuation remain available.',
                  );
                }
              }
              const hint =
                responseBudgetBytes === undefined && !isContext
                  ? getNextStepHint(name, typedArgs)
                  : '';
              const page = isContext
                ? { text: resultText, paged: false }
                : await pageMcpResponse({
                    tool: name,
                    args: typedArgs,
                    text: resultText + hint,
                    identityText: resultText,
                    responseBudgetBytes,
                    isError: isMarkedInvocationError(result),
                  });
              if (
                contextRead &&
                !page.paged &&
                (projectedResult as Record<string, unknown>).status !== 'unchanged'
              ) {
                recordVersion?.();
                deliveredReads.delivered(
                  readKey,
                  typedArgs.cursor,
                  (projectedResult as Record<string, unknown>).continuationCursor,
                  repoIdentity?.repoPath ? await realpath(repoIdentity.repoPath) : undefined,
                  typedArgs.task_id,
                );
              }
              if (memoryAction && repoIdentity?.repoPath) {
                const root = await realpath(repoIdentity.repoPath);
                const id = `${String(typedArgs.task_id ?? '')}\u0000${String(typedArgs.read_mode ?? 'workspace')}`;
                if (typedArgs.action === 'reset') {
                  taskMemory.reset(root, id);
                  taskCursorModes.reset(
                    root,
                    String(typedArgs.task_id ?? ''),
                    String(typedArgs.read_mode ?? 'workspace'),
                  );
                  deliveredReads.reset(
                    root,
                    typedArgs.task_id,
                    String(typedArgs.read_mode ?? 'workspace'),
                  );
                  baselineStore!.reset(
                    root,
                    typedArgs.task_id,
                    String(typedArgs.read_mode ?? 'workspace'),
                  );
                  deliveredSource.reset(
                    JSON.stringify([
                      root,
                      typedArgs.task_id ?? null,
                      typedArgs.read_mode ?? 'workspace',
                    ]),
                  );
                  if (typeof typedArgs.task_id === 'string' && checkInbox)
                    (await checkInbox).reset(
                      root,
                      typedArgs.task_id,
                      String(typedArgs.read_mode ?? 'workspace'),
                    );
                } else {
                  taskMemory.commitNotes(
                    root,
                    id,
                    typedArgs.decisions as string[] | undefined,
                    typedArgs.open_issues as string[] | undefined,
                  );
                  if (taskMemoryV2) taskMemory.scheduleCheckpoint(root, id);
                }
              }
              if (
                isContext &&
                !memoryAction &&
                !isMarkedInvocationError(result) &&
                repoIdentity?.repoPath
              ) {
                if (!typedArgs.cursor) {
                  const memoryArgs =
                    projectedResult &&
                    typeof projectedResult === 'object' &&
                    (projectedResult as Record<string, unknown>).action === 'changes'
                      ? { ...typedArgs, action: 'changes' }
                      : typedArgs;
                  await taskMemory.delivered(
                    await realpath(repoIdentity.repoPath),
                    `${String(typedArgs.task_id ?? '')}\u0000${String(typedArgs.read_mode ?? 'workspace')}`,
                    memoryArgs,
                    projectedResult,
                  );
                  if (taskMemoryV2)
                    taskMemory.scheduleCheckpoint(
                      await realpath(repoIdentity.repoPath),
                      `${String(typedArgs.task_id ?? '')}\u0000${String(typedArgs.read_mode ?? 'workspace')}`,
                    );
                  if (
                    !page.paged &&
                    typedArgs.action === 'context' &&
                    typedArgs.api_version !== 1 &&
                    typedArgs.read_mode !== 'committed' &&
                    typeof typedArgs.task_id === 'string' &&
                    typedArgs.task_id
                  )
                    await taskMemory.recordContext(
                      await realpath(repoIdentity.repoPath),
                      `${typedArgs.task_id}\u0000workspace`,
                      projectedResult,
                      typedArgs,
                    );
                  if (
                    !page.paged &&
                    typedArgs.action === 'find' &&
                    typedArgs.api_version !== 1 &&
                    typeof typedArgs.task_id === 'string' &&
                    typedArgs.task_id
                  )
                    await taskMemory.recordFind(
                      await realpath(repoIdentity.repoPath),
                      `${typedArgs.task_id}\u0000${String(typedArgs.read_mode ?? 'workspace')}`,
                      typedArgs,
                      projectedResult,
                    );
                }
                if (
                  !page.paged &&
                  taskReadMode &&
                  typedArgs.action === 'read' &&
                  typedArgs.api_version !== 1 &&
                  (options.transport !== 'http' || typeof typedArgs.task_id === 'string') &&
                  projectedResult &&
                  typeof projectedResult === 'object' &&
                  !Array.isArray(projectedResult)
                ) {
                  baselineStore!.record(
                    await realpath(repoIdentity.repoPath),
                    typedArgs.task_id,
                    taskReadMode,
                    typeof typedArgs.path === 'string' ? typedArgs.path : undefined,
                    projectedResult as Record<string, unknown>,
                    typeof typedArgs.cursor === 'string' ? typedArgs.cursor : undefined,
                  );
                }
              }
              if (!page.paged && !isMarkedInvocationError(result) && deliveredSourceScope) {
                deliveredSource.delivered(deliveredSourceScope, name, projectedResult);
              }
              if (
                repoIdentity?.repoPath &&
                taskReadMode &&
                typeof typedArgs.task_id === 'string' &&
                typedArgs.task_id &&
                typedArgs.action !== 'reset'
              ) {
                const root = await realpath(repoIdentity.repoPath);
                const id = `${typedArgs.task_id}\u0000${taskReadMode}`;
                taskMemory.setBudget(root, id, typedArgs.task_budget_tokens);
                taskMemory.account(
                  root,
                  id,
                  name,
                  typedArgs,
                  page.text,
                  page.paged ? [] : deliveredSource.extract(name, projectedResult),
                  projectedResult,
                  isMarkedInvocationError(result),
                );
                if (
                  isContext &&
                  !isMarkedInvocationError(result) &&
                  !page.paged &&
                  projectedResult &&
                  typeof projectedResult === 'object'
                )
                  taskCursorModes.set(
                    root,
                    typedArgs.task_id,
                    (projectedResult as Record<string, unknown>).action ?? typedArgs.action,
                    (projectedResult as Record<string, unknown>).continuationCursor,
                    taskReadMode,
                  );
              }
              return {
                content: [{ type: 'text', text: page.text }],
                ...(isMarkedInvocationError(result) ? { isError: true } : {}),
              };
            } catch (error) {
              scope.setResponseSize(0);
              scope.fail(error);
              const scopedRepoIdentity = repoIdentity ?? readRepoIdentity(error);
              let errorCommittedFallbackAvailable = false;
              const errorCandidate =
                error !== null && typeof error === 'object'
                  ? (error as Record<string, unknown>)
                  : undefined;
              if (
                committedFallbackAvailable &&
                !extra?.signal?.aborted &&
                (errorCandidate?.code === 'workspace_too_large' ||
                  errorCandidate?.code === 'workspace_build_failed')
              ) {
                let timeout: ReturnType<typeof setTimeout> | undefined;
                const lookupTimedOut = Symbol('generation metadata lookup timed out');
                try {
                  const generation = await Promise.race([
                    (async () => {
                      const repo = await backend.resolveRepo(typedArgs.repo as string);
                      return readActiveGenerationMeta(repo.storagePath);
                    })(),
                    new Promise<typeof lookupTimedOut>((resolve) => {
                      timeout = setTimeout(() => resolve(lookupTimedOut), 1000);
                    }),
                  ]);
                  errorCommittedFallbackAvailable =
                    generation !== lookupTimedOut &&
                    !!generation?.meta?.lastCommit &&
                    generation.authority !== 'untrusted';
                } catch {
                  // Unknown trust cannot enable committed-read remediation.
                } finally {
                  if (timeout) clearTimeout(timeout);
                }
              }
              let errorText = formatToolCallErrorMessage(
                error,
                scopedRepoIdentity,
                errorCommittedFallbackAvailable,
              );
              if (guide && name === 'gn_context' && !normalizationError)
                errorText = guide.error(typedArgs, errorText);
              if (
                scopedRepoIdentity?.repoPath &&
                taskReadMode &&
                typeof typedArgs.task_id === 'string' &&
                typedArgs.task_id &&
                typedArgs.action !== 'reset'
              ) {
                const root = await realpath(scopedRepoIdentity.repoPath).catch(() => undefined);
                if (root)
                  taskMemory.account(
                    root,
                    `${typedArgs.task_id}\u0000${taskReadMode}`,
                    name,
                    typedArgs,
                    errorText,
                    [],
                    undefined,
                    true,
                  );
              }
              return {
                content: [
                  {
                    type: 'text',
                    text: errorText,
                  },
                ],
                ...(name === 'gn_context'
                  ? {
                      structuredContent: contextErrorDetails(
                        error,
                        (args ?? {}) as Record<string, unknown>,
                        invalidContextArgs,
                      ),
                    }
                  : {}),
                isError: true,
              };
            }
          },
          { signal: extra?.signal },
        );
        return response;
      },
    ),
  );

  // Handle list prompts request
  server.setRequestHandler(ListPromptsRequestSchema, () =>
    trackRequest(async () => ({
      prompts: [
        {
          name: 'detect_impact',
          description:
            'Analyze the impact of your current changes before committing. Guides through scope selection, change detection, process analysis, and risk assessment.',
          arguments: [
            {
              name: 'scope',
              description: 'What to analyze: unstaged, staged, all, or compare',
              required: false,
            },
            { name: 'base_ref', description: 'Branch/commit for compare scope', required: false },
          ],
        },
        {
          name: 'generate_map',
          description:
            'Generate architecture documentation from the knowledge graph. Creates a codebase overview with execution flows and mermaid diagrams.',
          arguments: [
            {
              name: 'repo',
              description: 'Repository name (omit if only one indexed)',
              required: false,
            },
          ],
        },
      ],
    })),
  );

  // Handle get prompt request
  server.setRequestHandler(GetPromptRequestSchema, (request) =>
    trackRequest(async () => {
      const { name, arguments: args } = request.params;
      const argument = (key: string): string => {
        const value = args?.[key];
        if (value === undefined) return '';
        if (
          typeof value !== 'string' ||
          Buffer.byteLength(value, 'utf8') > MAX_PROMPT_ARGUMENT_BYTES
        ) {
          throw new McpError(ErrorCode.InvalidParams, 'Invalid prompt argument.');
        }
        return value;
      };
      const boundedPrompt = <T>(response: T): T => {
        if (Buffer.byteLength(JSON.stringify(response), 'utf8') > MCP_RESPONSE_MAX_BYTES) {
          throw new McpError(ErrorCode.InvalidParams, 'Prompt response exceeded the byte limit.');
        }
        return response;
      };

      if (name === 'detect_impact') {
        const scope = argument('scope') || 'all';
        const baseRef = argument('base_ref');
        if (!['unstaged', 'staged', 'all', 'compare'].includes(scope)) {
          throw new McpError(ErrorCode.InvalidParams, 'Invalid impact scope.');
        }
        return boundedPrompt({
          messages: [
            {
              role: 'user' as const,
              content: {
                type: 'text' as const,
                text: `Analyze the impact of my current code changes before committing.

Follow these steps:
1. Run \`impact(${JSON.stringify({ action: 'diff', scope, ...(baseRef ? { base_ref: baseRef } : {}) })})\` to find what changed and affected processes
2. For each changed symbol in critical processes, run \`inspect({action: "context", name: "<symbol>"})\` to see its full reference graph
3. For any high-risk items (many callers or cross-process), run \`impact({action: "symbol", target: "<symbol>", direction: "upstream"})\` for blast radius
4. Summarize: changes, affected processes, risk level, and recommended actions

Present the analysis as a clear risk report.`,
              },
            },
          ],
        });
      }

      if (name === 'generate_map') {
        const repo = argument('repo');
        return boundedPrompt({
          messages: [
            {
              role: 'user' as const,
              content: {
                type: 'text' as const,
                text: `Generate architecture documentation for this codebase using the knowledge graph.

Follow these steps:
1. READ \`ontoindex://repo/${repo || '{name}'}/context\` for codebase stats
2. READ \`ontoindex://repo/${repo || '{name}'}/clusters\` to see all functional areas
3. READ \`ontoindex://repo/${repo || '{name}'}/processes\` to see all execution flows
4. For the top 5 most important processes, READ \`ontoindex://repo/${repo || '{name}'}/process/{name}\` for step-by-step traces
5. Generate a mermaid architecture diagram showing the major areas and their connections
6. Write an ARCHITECTURE.md file with: overview, functional areas, key execution flows, and the mermaid diagram`,
              },
            },
          ],
        });
      }

      throw new McpError(ErrorCode.InvalidParams, 'Unknown prompt.');
    }),
  );

  return server;
}

function withResponseCursor(schema: any): any {
  if (!schema || schema.type !== 'object') return schema;
  return {
    ...schema,
    properties: {
      ...(schema.properties ?? {}),
      response_cursor: {
        type: 'string',
        description:
          'Opaque continuation cursor returned by a truncated response. Repeat the same tool request with this value to read the next immutable UTF-8 JSON-text page.',
      },
      response_budget_bytes: {
        type: 'integer',
        description:
          'Optional positive safe-integer logical response budget in serialized MCP bytes.',
      },
    },
  };
}

/**
 * Start the MCP server on stdio transport (for CLI use).
 */
export async function startMCPServer(
  backend: LocalBackend,
  options: { full?: boolean; projectCwd?: string } = {},
): Promise<void> {
  const server = createMCPServer(backend, options);

  // Use the shared stdout reference captured at module-load time by the
  // lbug-adapter.  Avoids divergence if anything patches stdout between
  // module load and server start.
  const _safeStdout = new Proxy(process.stdout, {
    get(target, prop, receiver) {
      if (prop === 'write') return realStdoutWrite;
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const transport = new CompatibleStdioServerTransport(process.stdin, _safeStdout);
  const trace = ['1', 'true', 'yes'].includes(
    process.env.ONTOINDEX_MCP_STARTUP_TRACE?.toLowerCase() ?? '',
  );

  // Graceful shutdown helper and listeners must be ready before connect, which
  // may observe an already-closed stdio stream or emit errors while starting.
  let shuttingDown = false;
  let shutdownExitCode = 0;
  const shutdown = async (exitCode: number, reason: string) => {
    shutdownExitCode = Math.max(shutdownExitCode, exitCode);
    // Repeated signals do not cut cleanup short; the grace deadline is the only bound.
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(
      boundMcpErrorText(
        (message) => `[ontoindex:mcp] shutting down: ${message} (exit ${shutdownExitCode})\n`,
        reason.replace(/[\r\n]/g, ' '),
      ),
    );
    const completed = await withShutdownGrace(
      (async () => {
        // close fences admission synchronously; disposal cancels builders that
        // admitted readers may be waiting on, so both must drain together.
        const closing = (async () => server.close())();
        const disposing = (async () => backend.dispose())();
        const results = await Promise.allSettled([closing, disposing]);
        for (const [index, result] of results.entries()) {
          if (result.status === 'rejected') {
            shutdownExitCode = 1;
            process.stderr.write(
              `[ontoindex:mcp] ${index === 0 ? 'server close' : 'backend disposal'} failed: ${boundMcpErrorText((message) => message, String(result.reason))}\n`,
            );
          }
        }
      })(),
    );
    if (!completed) shutdownExitCode = 1;
    process.exit(shutdownExitCode);
  };

  // Wrapped: Node passes the signal name to handlers, and process.exit()
  // throws ERR_INVALID_ARG_TYPE on a string exit code.
  process.on('SIGINT', () => void shutdown(0, 'SIGINT'));
  process.on('SIGTERM', () => void shutdown(0, 'SIGTERM'));
  // uncaughtException is fatal; unhandledRejection is logged but non-fatal (availability-first).
  process.on('uncaughtException', (err) => {
    process.stderr.write(`OntoIndex MCP uncaughtException: ${err?.stack || err}\n`);
    shutdown(1, 'uncaughtException');
  });
  process.on('unhandledRejection', (reason: unknown) => {
    process.stderr.write(
      `OntoIndex MCP unhandledRejection: ${formatUnhandledRejectionReason(reason)}\n`,
    );
  });
  // stdin end/close/error means the parent process is gone.
  process.stdin.on('end', () => void shutdown(0, 'stdin end'));
  process.stdin.on('close', () => void shutdown(0, 'stdin close'));
  process.stdin.on('error', (error) => void shutdown(0, `stdin error: ${error.message}`));
  process.stdout.on('error', (error) => void shutdown(0, `stdout error: ${error.message}`));
  // stderr is diagnostic only; a closed reader must not interrupt server shutdown.
  process.stderr.on('error', () => {});
  if (process.stdin.destroyed || process.stdin.readableEnded)
    void shutdown(0, 'stdin already closed');

  const idleMs = resolveIdleExitMs(process.env.ONTOINDEX_MCP_IDLE_EXIT_MS);
  if (idleMs !== null) {
    process.stderr.write(
      `[ontoindex] idle exit enabled after ${idleMs} ms; clients must restart the MCP connection to resume\n`,
    );
    const requests = new Set<string>();
    const idleTracker = createIdleTracker({
      idleMs,
      isBusy: () => openPoolCount() > 0,
      onIdle: () => {
        process.stderr.write(
          `[ontoindex] idle for ${idleMs} ms; exiting (restart the MCP client connection to resume)\n`,
        );
        void shutdown(0, 'idle');
      },
    });
    const checkIntervalMs = Math.min(30_000, idleMs / 4);
    const idleTimer = setInterval(() => idleTracker.check(), checkIntervalMs);
    idleTimer.unref();

    const onmessage = transport.onmessage;
    transport.onmessage = (message) => {
      if ('method' in message) {
        idleTracker.touch();
        if ('id' in message) {
          const key = `${typeof message.id}:${String(message.id)}`;
          requests.add(key);
          idleTracker.begin();
        }
      }
      onmessage?.(message);
    };
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      let requestKey: string | undefined;
      if (!('method' in message) && 'id' in message) {
        requestKey = `${typeof message.id}:${String(message.id)}`;
      }
      try {
        return await send(message, options);
      } finally {
        if (requestKey !== undefined && requests.delete(requestKey)) idleTracker.end();
      }
    };
  }

  if (trace) console.error('[ontoindex:mcp:init] server.connect: start');
  try {
    await server.connect(transport);
  } catch (error) {
    if (trace)
      console.error(
        `[ontoindex:mcp:init] server.connect: failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    throw error;
  }
}
