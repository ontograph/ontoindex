/**
 * Local Backend (Multi-Repo)
 *
 * Provides tool implementations using local .ontoindex/ indexes.
 * Supports multiple indexed repositories via a global registry.
 * LadybugDB connections are opened lazily per repo on first query.
 * Automatic workspace reads prepare dirty workspace graphs at the read gate;
 * setting ONTOINDEX_AUTO_WORKSPACE=0 preserves legacy overlay snapshot behavior.
 */

import path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { canonicalRepoId, registryRepoIds } from '../shared/target-context.js';
import { attachWorkspaceSearchWarning } from '../shared/workspace-search-warning.js';
import fs from 'fs/promises';
import {
  isAutomaticWorkspaceEnabled,
  evictOverlayState,
  withPinnedOverlay,
  withPinnedBaseSnapshot,
  withCommittedRead,
  getOverlaySnapshot,
  type OverlaySnapshot,
} from './backend-overlay.js';
import { RepoHandle, BackendPort } from 'ontoindex-shared';
import { hasToolCallTelemetryScope, withToolCallTelemetry } from './tool-telemetry.js';

import { maybeScheduleAutoRefresh, maybeScheduleWorkspacePrebuild } from './auto-refresh.js';
import { planDirtyOverlay } from '../../core/analyze-delta.js';
import { sourceManifestDigest } from '../../core/indexing/source-manifest.js';
import {
  initLbug,
  closeLbug,
  isLbugReady,
  isLbugDbPathReady,
  getLbugDbPath,
  withPinnedGeneration,
} from '../../core/lbug/pool-adapter.js';
export { isWriteQuery } from '../../core/lbug/pool-adapter.js';
import { classifyLbugOpenError, LbugOpenError } from '../../core/lbug/open-error.js';
// Embedding imports are lazy (dynamic import) to avoid loading onnxruntime-node
// at MCP server startup — crashes on unsupported Node ABI versions (#89)
// git utilities available if needed
// import { isGitRepo, getCurrentCommit, getGitRoot } from '../../storage/git.js';
import {
  listRegisteredRepos,
  isValidParserEvidence,
  resolveActiveIndexGeneration,
  readActiveGenerationMeta,
  acquireIndexGenerationPin,
  acquireOverlayGenerationPin,
  readIndexGenerationMeta,
  type RegistryEntry,
} from '../../storage/repo-manager.js';
import {
  decodeParserDiagnosticsCursor,
  isValidParserDiagnosticsSummary,
  readParserDiagnosticsPage,
} from '../../core/ingestion/parser-diagnostics.js';
import {
  appendIndexCapabilityWarnings,
  loadIndexCapabilityWarnings,
} from '../../storage/index-capabilities.js';
import { GroupService, type GroupToolPort } from '../../core/group/service.js';
import { resolveAtGroupMemberRepoPath } from '../../core/group/resolve-at-member.js';
import {
  consumeEnrichmentFacts,
  expandPassiveGraph,
  getSidecarStorePath,
  loadSidecarStoreState,
  MARKDOWN_DOCUMENT_ANALYZER_ID,
  runMarkdownDocumentPpr,
  resolveRetrievalPolicy,
  selectPassiveFactCandidates,
  type EnrichmentFact,
  type EnrichmentFactConsumptionRejectionReason,
  type EnrichmentRecord,
  type EnrichmentRecordStatus,
  type EnrichmentSnapshot,
  type EnrichmentReadPolicyDecision,
  type MarkdownDocumentPprEdge,
  type MarkdownDocumentPprNode,
  type MarkdownDocumentPprResult,
  type PassiveFactQueryTarget,
  type PassiveGraphFactCandidate,
  type RetrievalPolicyConfig,
  type RetrievalPolicyName,
  type SidecarRequestStatus,
} from '../../core/ingestion/enrichment/index.js';
import {
  scoreMarkdownChunks,
  resolveMarkdownLinkTarget,
  applyMarkdownLinkBonus,
  tokenizeMarkdownQueryText,
} from '../../core/ingestion/enrichment/markdown-query-ranking.js';
import { detectChanges as detectChangesImpl } from './backend-detect-changes.js';
import { LbugGraphIdentityProvider } from '../../core/ingestion/enrichment/markdown-graph-identity-provider.js';
import {
  resolveMentionTexts,
  type MentionResolutionSummary,
  type ResolvedMentionTarget,
} from '../../core/ingestion/enrichment/markdown-mention-resolution.js';
import { impactByUid as impactByUidImpl, runImpact } from './backend-impact.js';
import { formatCypherAsMarkdown, queryCypher } from './backend-query.js';
import { query as queryImpl } from './backend-search.js';
import { context as contextImpl } from './backend-context.js';
import { runContextNeighborhood } from './backend-context-neighborhood.js';
import {
  routeMap as routeMapImpl,
  shapeCheck as shapeCheckImpl,
  OverviewResult,
} from './backend-overview.js';
import { apiImpact as apiImpactImpl, toolMap as toolMapImpl } from './backend-api-analysis.js';
import {
  queryClusterDetail as queryClusterDetailImpl,
  queryClusters as queryClustersImpl,
  queryProcessDetail as queryProcessDetailImpl,
  queryProcesses as queryProcessesImpl,
} from './backend-resources.js';
import { renameSymbol } from './backend-rename.js';
import { runRepomap } from './backend-repomap.js';
import { runAuditRerun } from './backend-audit-rerun.js';
import { runBuildResidueAudit } from './backend-build-residue.js';
import { runCrossDocDrift } from './backend-cross-doc-drift.js';
import { runEvidencePack } from './backend-evidence-pack.js';
import { runGraphDiff } from './backend-graph-diff.js';
import { runHotspotAnalysis } from './backend-hotspot-analysis.js';
import { runImpactBatch } from './backend-impact-batch.js';
import { runTechDebt } from './backend-tech-debt.js';
import { runVerificationGap } from './backend-verification-gap.js';
import { runIpcTrace } from './backend-ipc-trace.js';
import { runRequirementsTrace } from './backend-requirements-trace.js';
import { runDeadCode } from './backend-dead-code.js';
import { runAuditReport } from './backend-audit-report.js';
import { runPatternAudit } from './backend-pattern-audit.js';
import { runAnalysisCatalog } from './backend-analysis-catalog.js';
import { runCycleDetect } from './backend-cycle-detect.js';
import { runCouplingMatrix } from './backend-coupling-matrix.js';
import { runMigrationProgress } from './backend-migration-progress.js';
import { runBoundaryViolations } from './backend-boundary-violations.js';
import { runTypeCoverage } from './backend-type-coverage.js';
import { routeTool } from './backend-route.js';
import { runDocsMcpAction } from '../super/docs.js';
import { manageSession } from './backend-session.js';
import {
  sandbox as sandboxImpl,
  replaceSymbol as replaceSymbolImpl,
  getSymbolInfo as getSymbolInfoImpl,
  updateSymbolBody as updateSymbolBodyImpl,
  extractFunctionByUid as extractFunctionByUidImpl,
  moveSymbolByUid as moveSymbolByUidImpl,
} from './backend-symbol-mutations.js';
import { canonicalize } from './path-util.js';
import { RepoIdleTracker } from './repo-idle-tracker.js';
import { normalizeLimit } from './tool-utils.js';
import {
  buildAvailableRepoLabels,
  acquireWorkspaceWatch,
  committedGraphNotice,
  ensureRepoInitialized,
  forgetWorkspaceRuntime,
  hasWorkspaceBuild,
  prepareWorkspaceRead,
  verifyWorkspaceBaseManifest,
  workspacePreparationDeadlineMs,
  resolveRepoFromHandles,
  safeRefusalPath,
  WorkspacePreparationError,
} from './local-backend-repo-runtime.js';
import {
  formatRepoResolutionError,
  repoResolutionEnvironmentFromProcess,
} from '../shared/repo-resolution-errors.js';
import { attachRepoScopeIdentity } from '../shared/response-envelope.js';
import { TOOL_SCHEMAS } from './tool-params.js';
import type {
  AnalysisCatalogParams,
  ApiImpactParams,
  AuditReportParams,
  AuditRerunParams,
  BoundaryViolationsParams,
  BuildResidueAuditParams,
  ContextParams,
  CouplingMatrixParams,
  CrossDocDriftParams,
  CypherParams,
  CycleDetectParams,
  DeadCodeParams,
  DetectChangesParams,
  EvidencePackParams,
  ExtractFunctionParams,
  GetSymbolInfoParams,
  GraphDiffParams,
  HotspotAnalysisParams,
  ImpactBatchParams,
  ImpactParams,
  IpcTraceParams,
  MigrationProgressParams,
  MoveSymbolParams,
  DocsMcpParams,
  OverviewParams,
  ParserDiagnosticsParams,
  PatternAuditParams,
  QueryParams,
  RenameByUidParams,
  RenameParams,
  RepomapParams,
  ReplaceSymbolParams,
  RequirementsTraceParams,
  RouteIntentParams,
  RouteMapParams,
  SandboxParams,
  SessionParams,
  ShapeCheckParams,
  TechDebtParams,
  ToolMapParams,
  TypeCoverageParams,
  UpdateSymbolBodyParams,
  VerificationGapParams,
} from './tool-params.js';
// AI context generation is CLI-only (ontoindex analyze)
// import { generateAIContextFiles } from '../../cli/ai-context.js';

export { VALID_NODE_LABELS } from './backend-query.js';
export {
  isTestFilePath,
  VALID_RELATION_TYPES,
  IMPACT_RELATION_CONFIDENCE,
} from './backend-impact.js';

interface CodebaseContext {
  projectName: string;
  stats: {
    fileCount: number;
    functionCount: number;
    communityCount: number;
    processCount: number;
  };
}

type NormalizedToolParams = Record<string, unknown>;
type RepoToolHandler = (repo: RepoHandle, params: NormalizedToolParams) => Promise<unknown>;
type GlobalToolHandler = (params: unknown) => Promise<unknown>;
type RepoAgnosticToolName = (typeof REPO_AGNOSTIC_TOOL_NAMES)[number];
type QueryResult = Awaited<ReturnType<typeof queryImpl>>;
type CypherQueryResult = Awaited<ReturnType<typeof queryCypher>>;
type ContextResult = Awaited<ReturnType<typeof contextImpl>>;
type RenameResult = Awaited<ReturnType<typeof renameSymbol>>;
type RenameLookupResult = ContextResult &
  (
    | {
        symbol: { name: string; filePath?: string; startLine?: number };
        incoming: {
          calls?: Array<{ filePath?: string }>;
          imports?: Array<{ filePath?: string }>;
          extends?: Array<{ filePath?: string }>;
          implements?: Array<{ filePath?: string }>;
        };
      }
    | { error: unknown }
    | { status: 'ambiguous'; candidates?: unknown }
  );
type ImpactResult = Awaited<ReturnType<typeof runImpact>>;
type ImpactByUidResult = Awaited<ReturnType<typeof impactByUidImpl>>;
type GetSymbolInfoResult = Awaited<ReturnType<typeof getSymbolInfoImpl>>;
type UpdateSymbolBodyResult = Awaited<ReturnType<typeof updateSymbolBodyImpl>>;
type ExtractFunctionByUidResult = Awaited<ReturnType<typeof extractFunctionByUidImpl>>;
type MoveSymbolByUidResult = Awaited<ReturnType<typeof moveSymbolByUidImpl>>;
type QueryClustersResult = Awaited<ReturnType<typeof queryClustersImpl>>;
type QueryProcessesResult = Awaited<ReturnType<typeof queryProcessesImpl>>;
type QueryClusterDetailResult = Awaited<ReturnType<typeof queryClusterDetailImpl>>;
type QueryProcessDetailResult = Awaited<ReturnType<typeof queryProcessDetailImpl>>;
type QueryClusterDetailWrapperResult = QueryClusterDetailResult &
  (
    | { error: string; cluster?: never; members?: never }
    | {
        error?: undefined;
        cluster: {
          id: unknown;
          label: string | undefined;
          heuristicLabel: string | undefined;
          cohesion: number;
          symbolCount: number;
          subCommunities: number;
        };
        members: Array<{ name: unknown; type: unknown; filePath: unknown }>;
      }
  );
type QueryProcessDetailWrapperResult = QueryProcessDetailResult &
  (
    | { error: string; process?: never; steps?: never; truncated?: never; stepLimit?: never }
    | {
        error?: undefined;
        process: {
          id: unknown;
          label: unknown;
          heuristicLabel: unknown;
          processType: unknown;
          stepCount: number;
          truncated: boolean;
        };
        truncated: boolean;
        stepLimit: number;
        steps: Array<{ step: unknown; name: unknown; type: unknown; filePath: unknown }>;
      }
  );
type ListReposResult = Array<{
  name: string;
  path: string;
  indexedAt: string;
  lastCommit: string;
  stats?: RepoHandle['stats'];
}>;

type EnrichmentStatusCounts = Record<EnrichmentRecordStatus, number>;
type EnrichmentRequestCounts = Pick<Record<SidecarRequestStatus, number>, 'queued' | 'running'>;
type PassiveGraphExpansionUnknown = ReturnType<typeof expandPassiveGraph<unknown>>;
type LocalEnrichmentExplanation = {
  retrievers: Array<Record<string, unknown> & { name: string }>;
};
type MarkdownDocsSourcePlane = 'markdown-docs-sidecar';
type MarkdownDocsEvidenceSource = {
  sourcePlane: MarkdownDocsSourcePlane;
  analyzerId: string;
  analyzerVersion: string;
  sourceIndexId: string;
  sourceCommitHash: string;
  filePath: string;
  fileHash: string;
  status: EnrichmentRecordStatus;
  freshnessReason: EnrichmentReadPolicyDecision['freshness']['reason'];
  readPolicyReason: EnrichmentReadPolicyDecision['reason'];
  partial: boolean;
  used: boolean;
  rejectionReason?: EnrichmentFactConsumptionRejectionReason;
  pathReasons?: string[];
};
type MarkdownDocsEvidenceFact = {
  kind: string;
  mention?: string;
  lineSpan?: { start: number; end: number };
  requirementId?: string;
  title?: string;
  criterion?: string;
  method?: string;
  path?: string;
  routeKey?: string;
  resolutionStatus?: string;
  resolutionReason?: string;
  candidates?: unknown[];
};
type MarkdownRelatedDoc = {
  docPath: string;
  fileHash?: string;
  sourceCommitHash?: string;
  chunkCount: number;
  sourcePlane: MarkdownDocsSourcePlane;
  freshness: MarkdownDocsEvidenceSource[];
  degradedReasons?: string[];
  pathReasons?: string[];
};
type MarkdownRelatedChunk = {
  chunkKey?: string;
  docPath: string;
  fileHash?: string;
  sourceCommitHash?: string;
  headingPath: string[];
  lineSpan: { start: number; end: number };
  chunkIndex?: number;
  normalizedAnchor?: string;
  contentHash?: string;
  excerpt?: string;
  sourcePlane: MarkdownDocsSourcePlane;
  freshness: MarkdownDocsEvidenceSource[];
  degradedReasons?: string[];
  pathReasons?: string[];
  evidence?: MarkdownDocsEvidenceFact[];
};
type RetrievalPolicyMetadata = {
  name: RetrievalPolicyName;
  sourcePlanes: RetrievalPolicyConfig['sourcePlanes'];
  docsExpansion: boolean;
  passiveExpansion: boolean;
  neighborhood: RetrievalPolicyConfig['neighborhood'];
  pathReasons: string[];
  freshness?: MarkdownDocsEvidenceMetadata['freshness'];
  truncation?: MarkdownDocsEvidenceMetadata['limits'];
  skipReasons?: Record<string, number>;
};
type MarkdownDocsEvidenceMetadata = {
  sourcePlane: MarkdownDocsSourcePlane;
  freshness: {
    statusCounts: Partial<Record<EnrichmentRecordStatus, number>>;
    reasonCounts: Partial<Record<EnrichmentReadPolicyDecision['freshness']['reason'], number>>;
  };
  skipReasons: Partial<Record<EnrichmentFactConsumptionRejectionReason, number>>;
  degraded: {
    partialRecordCount: number;
    staleRecordCount: number;
    ambiguousLinkCount: number;
    staleLinkCount: number;
  };
  ambiguousLinks: MarkdownDocsEvidenceFact[];
  staleLinks: MarkdownDocsEvidenceFact[];
  limits: {
    maxRelatedDocs: number;
    maxRelatedChunks: number;
    relatedDocCount: number;
    relatedChunkCount: number;
    relatedDocsTruncated: boolean;
    relatedChunksTruncated: boolean;
    truncated: boolean;
  };
};
type MarkdownContextMetadata = {
  relatedDocs: MarkdownRelatedDoc[];
  relatedChunks: MarkdownRelatedChunk[];
  markdownPpr?: MarkdownDocumentPprResult;
  docsEvidence: MarkdownDocsEvidenceMetadata;
  explanation: LocalEnrichmentExplanation;
};
type MarkdownContextFactEntry = {
  fact: EnrichmentFact;
  source: MarkdownDocsEvidenceSource;
};
interface LocalEnrichmentConsumptionOptions {
  query?: string;
  consumeFacts?: boolean;
  includePassiveRelatedFacts?: boolean;
  includeMarkdownContext?: boolean;
  includeMarkdownPpr?: boolean;
  allowLowConfidence?: boolean;
  allowSafetyCriticalImpact?: boolean;
  safetyCriticalImpact?: boolean;
  passiveTargets?: PassiveFactQueryTarget[];
  primaryResults?: readonly unknown[];
  retrievalPolicy?: RetrievalPolicyConfig;
}

type LocalEnrichmentConsumptionMetadata =
  | {
      used: false;
      factConsumption?: never;
      facts?: never;
    }
  | {
      used: boolean;
      factConsumption: ReturnType<typeof consumeEnrichmentFacts>['summary'];
      visibleRecords: ReturnType<typeof consumeEnrichmentFacts>['visibleRecords'];
      facts?: EnrichmentFact[];
      mentionResolution?: MentionResolutionSummary;
      mentionTargets?: Record<
        string,
        {
          status: 'resolved' | 'ambiguous';
          targets: ResolvedMentionTarget[];
          candidateCount?: number;
        }
      >;
      relatedFacts?: PassiveGraphExpansionUnknown['relatedFacts'];
      relatedSymbols?: PassiveGraphExpansionUnknown['relatedSymbols'];
      relatedIdentities?: PassiveGraphExpansionUnknown['relatedIdentities'];
      relatedDocs?: MarkdownRelatedDoc[];
      relatedChunks?: MarkdownRelatedChunk[];
      markdownPpr?: MarkdownDocumentPprResult;
      docsEvidence?: MarkdownDocsEvidenceMetadata;
      retrievalPolicy?: RetrievalPolicyMetadata;
      explanation?: LocalEnrichmentExplanation;
      summary?: {
        passiveFactSelection: ReturnType<typeof selectPassiveFactCandidates>['summary'];
        passiveGraphExpansion: PassiveGraphExpansionUnknown['summary'];
      };
    };

type LocalEnrichmentMetadata =
  | ({
      status: 'available';
      recordStatusCounts: EnrichmentStatusCounts;
      requests: EnrichmentRequestCounts;
      lock: {
        ownerId: string;
        heartbeatAt: string;
      } | null;
    } & LocalEnrichmentConsumptionMetadata)
  | ({
      status: 'unavailable';
      reason: 'missing-store';
      recordStatusCounts: EnrichmentStatusCounts;
      requests: EnrichmentRequestCounts;
      lock: null;
    } & LocalEnrichmentConsumptionMetadata)
  | ({
      status: 'error';
      error: string;
      recordStatusCounts: EnrichmentStatusCounts;
      requests: EnrichmentRequestCounts;
      lock: null;
    } & LocalEnrichmentConsumptionMetadata);

const ENRICHMENT_RECORD_STATUSES: readonly EnrichmentRecordStatus[] = [
  'queued',
  'running',
  'complete',
  'partial',
  'failed',
  'cancelled',
  'stale',
  'superseded',
];
const MARKDOWN_DOCS_SOURCE_PLANE: MarkdownDocsSourcePlane = 'markdown-docs-sidecar';
const MAX_MARKDOWN_RELATED_DOCS = 5;
const MAX_MARKDOWN_RELATED_CHUNKS = 10;
const MAX_MARKDOWN_FACTS_PER_CHUNK_KIND = 25;

function emptyEnrichmentRecordStatusCounts(): EnrichmentStatusCounts {
  return Object.fromEntries(
    ENRICHMENT_RECORD_STATUSES.map((status) => [status, 0]),
  ) as EnrichmentStatusCounts;
}

function emptyEnrichmentRequestCounts(): EnrichmentRequestCounts {
  return { queued: 0, running: 0 };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isObjectResponse(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function passiveTargetsFromQueryResult(result: QueryResult): PassiveFactQueryTarget[] {
  if (!isObjectResponse(result)) return [];
  const targets: PassiveFactQueryTarget[] = [];
  const seen = new Set<string>();
  for (const item of [
    ...arrayField(result, 'definitions'),
    ...arrayField(result, 'process_symbols'),
  ]) {
    if (!isObjectResponse(item)) continue;
    if (typeof item.id === 'string') {
      addPassiveTarget(targets, seen, { type: 'symbol', id: item.id });
    }
    if (typeof item.filePath === 'string') {
      addPassiveTarget(targets, seen, { type: 'file', filePath: item.filePath });
    }
  }
  for (const process of arrayField(result, 'processes')) {
    if (isObjectResponse(process) && typeof process.id === 'string') {
      addPassiveTarget(targets, seen, { type: 'process', id: process.id });
    }
  }
  return targets;
}

function primaryResultsFromQueryResult(result: QueryResult): readonly unknown[] {
  if (!isObjectResponse(result)) return [];
  return arrayField(result, 'definitions');
}

function passiveTargetsFromContextResult(result: ContextResult): PassiveFactQueryTarget[] {
  if (!isObjectResponse(result)) return [];
  const targets: PassiveFactQueryTarget[] = [];
  const seen = new Set<string>();
  const symbol = result.symbol;
  if (isObjectResponse(symbol)) {
    if (typeof symbol.uid === 'string') {
      addPassiveTarget(targets, seen, { type: 'symbol', id: symbol.uid });
    }
    if (typeof symbol.filePath === 'string') {
      addPassiveTarget(targets, seen, { type: 'file', filePath: symbol.filePath });
    }
  }
  for (const process of arrayField(result, 'processes')) {
    if (isObjectResponse(process) && typeof process.id === 'string') {
      addPassiveTarget(targets, seen, { type: 'process', id: process.id });
    }
  }
  return targets;
}

function primaryResultsFromContextResult(result: ContextResult): readonly unknown[] {
  if (!isObjectResponse(result)) return [];
  return isObjectResponse(result.symbol) ? [result.symbol] : [];
}

function arrayField(record: Record<string, unknown>, key: string): unknown[] {
  const value = record[key];
  return Array.isArray(value) ? value : [];
}

function addPassiveTarget(
  targets: PassiveFactQueryTarget[],
  seen: Set<string>,
  target: PassiveFactQueryTarget,
): void {
  const key = `${target.type}:${target.id ?? ''}:${target.filePath ?? ''}:${target.fileHash ?? ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  targets.push(target);
}

function attachRetrievalPolicyMetadata<T>(
  result: T,
  enrichment: Record<string, unknown> | undefined,
  policy: RetrievalPolicyConfig | undefined,
): T {
  if (!policy || !isObjectResponse(result)) return result;
  return {
    ...result,
    retrievalPolicy: enrichment?.retrievalPolicy ?? {
      name: policy.name,
      sourcePlanes: policy.sourcePlanes,
      docsExpansion: policy.docsExpansion,
      passiveExpansion: policy.passiveExpansion,
      neighborhood: policy.neighborhood,
      pathReasons: [policy.pathReason],
      ...retrievalPolicySkipMetadata(enrichment),
    },
    ...(Array.isArray(enrichment?.relatedDocs) && { relatedDocs: enrichment.relatedDocs }),
  } as T;
}

function retrievalPolicySkipMetadata(enrichment: Record<string, unknown> | undefined): {
  skipReasons?: Record<string, number>;
} {
  if (enrichment?.status === 'unavailable' && enrichment.reason === 'missing-store') {
    return { skipReasons: { 'sidecar-missing': 1 } };
  }
  if (enrichment?.status === 'error') {
    return { skipReasons: { 'sidecar-error': 1 } };
  }
  return {};
}

function passiveCandidateKey(candidate: PassiveGraphFactCandidate): string {
  return [
    candidate.record.analyzerId,
    candidate.record.analyzerVersion,
    candidate.record.sourceIndexId,
    candidate.record.sourceCommitHash,
    candidate.record.filePath,
    candidate.record.fileHash,
    JSON.stringify(candidate.fact),
  ].join('\0');
}

function extractMarkdownContextMetadata(
  entries: readonly MarkdownContextFactEntry[],
  options: { query?: string; includePpr?: boolean; retrievalPolicy?: RetrievalPolicyConfig } = {},
): MarkdownContextMetadata {
  const policy = options.retrievalPolicy;
  const policyPathReasons = policy ? [policy.pathReason] : undefined;
  const filteredEntries = filterMarkdownEntriesByPolicy(entries, policy);
  let relatedChunks: MarkdownRelatedChunk[] = [];
  const docs = new Map<string, MarkdownRelatedDoc>();
  const chunksByKey = new Map<string, MarkdownRelatedChunk>();
  const chunkEvidence = new Map<string, MarkdownDocsEvidenceFact[]>();
  const freshnessStatusCounts: MarkdownDocsEvidenceMetadata['freshness']['statusCounts'] = {};
  const freshnessReasonCounts: MarkdownDocsEvidenceMetadata['freshness']['reasonCounts'] = {};
  const skipReasons: MarkdownDocsEvidenceMetadata['skipReasons'] = {};
  const ambiguousLinks: MarkdownDocsEvidenceFact[] = [];
  const staleLinks: MarkdownDocsEvidenceFact[] = [];
  let partialRecordCount = 0;
  let staleRecordCount = 0;

  for (const { fact, source } of filteredEntries) {
    freshnessStatusCounts[source.status] = (freshnessStatusCounts[source.status] ?? 0) + 1;
    freshnessReasonCounts[source.freshnessReason] =
      (freshnessReasonCounts[source.freshnessReason] ?? 0) + 1;
    if (source.rejectionReason) {
      skipReasons[source.rejectionReason] = (skipReasons[source.rejectionReason] ?? 0) + 1;
    }
    if (source.partial) partialRecordCount += 1;
    if (source.status === 'stale' || source.rejectionReason === 'stale-rejected') {
      staleRecordCount += 1;
    }

    const evidence = toMarkdownDocsEvidenceFact(fact);
    const sourceChunkKey = markdownFactSourceChunkKey(fact);
    if (evidence && sourceChunkKey) {
      const list = chunkEvidence.get(sourceChunkKey) ?? [];
      list.push(evidence);
      chunkEvidence.set(sourceChunkKey, list);
      const chunk = chunksByKey.get(sourceChunkKey);
      if (chunk) chunk.evidence = list;
      if (evidence.resolutionStatus === 'ambiguous') ambiguousLinks.push(evidence);
      if (evidence.resolutionStatus === 'stale') staleLinks.push(evidence);
    }

    if (!isMarkdownChunkFact(fact)) continue;
    const chunk = toMarkdownRelatedChunk(fact, source);
    const evidenceList = chunk.chunkKey ? chunkEvidence.get(chunk.chunkKey) : undefined;
    if (evidenceList && evidenceList.length > 0) chunk.evidence = evidenceList;
    relatedChunks.push(chunk);
    if (chunk.chunkKey) chunksByKey.set(chunk.chunkKey, chunk);
    const docKey = `${chunk.docPath}\0${chunk.fileHash ?? ''}\0${chunk.sourceCommitHash ?? ''}`;
    const doc = docs.get(docKey);
    if (doc) {
      doc.chunkCount += 1;
      const sourceKey = JSON.stringify(source);
      if (!doc.freshness.some((entry) => JSON.stringify(entry) === sourceKey)) {
        doc.freshness.push(source);
      }
      doc.degradedReasons = mergeDegradedReasons(
        doc.degradedReasons,
        degradedReasonsForSource(source),
      );
      doc.pathReasons = mergeDegradedReasons(doc.pathReasons, policyPathReasons ?? []);
    } else {
      docs.set(docKey, {
        docPath: chunk.docPath,
        fileHash: chunk.fileHash,
        sourceCommitHash: chunk.sourceCommitHash,
        chunkCount: 1,
        sourcePlane: MARKDOWN_DOCS_SOURCE_PLANE,
        freshness: [source],
        degradedReasons: degradedReasonsForSource(source),
        ...(policyPathReasons && { pathReasons: policyPathReasons }),
      });
    }
  }

  const hasQuery = tokenizeMarkdownQueryText(options.query).length > 0;
  const chunkScores = hasQuery ? scoreMarkdownChunks(options.query, relatedChunks) : undefined;
  // Policy-driven expansion is graph-driven: rank by query but keep unmatched chunks.
  const dropUnmatchedChunks = options.retrievalPolicy === undefined;
  if (chunkScores) {
    const links: Array<{ fromChunkKey: string; targetDocPath: string }> = [];
    for (const { fact } of filteredEntries) {
      if (
        fact.kind !== 'markdown-link' ||
        typeof fact.fromChunkKey !== 'string' ||
        typeof fact.href !== 'string'
      )
        continue;
      const chunk = chunksByKey.get(fact.fromChunkKey);
      if (!chunk) continue;
      const targetDocPath = resolveMarkdownLinkTarget(chunk.docPath, fact.href);
      if (targetDocPath !== undefined)
        links.push({ fromChunkKey: fact.fromChunkKey, targetDocPath });
    }
    applyMarkdownLinkBonus(chunkScores, relatedChunks, links);
    if (dropUnmatchedChunks) {
      relatedChunks = relatedChunks.filter(
        (chunk) => chunk.chunkKey && chunkScores.has(chunk.chunkKey),
      );
    }
    relatedChunks.sort(
      (left, right) =>
        (chunkScores.get(right.chunkKey ?? '') ?? 0) -
          (chunkScores.get(left.chunkKey ?? '') ?? 0) || compareMarkdownChunks(left, right),
    );
  } else {
    relatedChunks.sort(compareMarkdownChunks);
  }
  if (chunkScores) {
    const chunkCounts = new Map<string, number>();
    for (const chunk of relatedChunks) {
      const docKey = `${chunk.docPath}\0${chunk.fileHash ?? ''}\0${chunk.sourceCommitHash ?? ''}`;
      chunkCounts.set(docKey, (chunkCounts.get(docKey) ?? 0) + 1);
    }
    for (const [docKey, doc] of docs) {
      doc.chunkCount = chunkCounts.get(docKey) ?? 0;
    }
  }
  const firstChunkIndex = new Map<string, number>();
  relatedChunks.forEach((chunk, index) => {
    if (!firstChunkIndex.has(chunk.docPath)) firstChunkIndex.set(chunk.docPath, index);
  });
  const allRelatedDocs = chunkScores
    ? [...docs.values()]
        .filter((doc) => doc.chunkCount > 0)
        .sort(
          (left, right) =>
            (firstChunkIndex.get(left.docPath) ?? Number.MAX_SAFE_INTEGER) -
              (firstChunkIndex.get(right.docPath) ?? Number.MAX_SAFE_INTEGER) ||
            left.docPath.localeCompare(right.docPath),
        )
    : [...docs.values()].sort((left, right) => left.docPath.localeCompare(right.docPath));
  const relatedDocs = allRelatedDocs.slice(0, MAX_MARKDOWN_RELATED_DOCS);
  const boundedRelatedChunks = relatedChunks.slice(0, MAX_MARKDOWN_RELATED_CHUNKS);
  const relatedDocsTruncated = allRelatedDocs.length > relatedDocs.length;
  const relatedChunksTruncated = relatedChunks.length > boundedRelatedChunks.length;
  const markdownPpr =
    options.includePpr === true
      ? runMarkdownDocumentPpr(
          ...createMarkdownPprArgs(
            filteredEntries.map((entry) => entry.fact),
            boundedRelatedChunks,
          ),
        )
      : undefined;

  return {
    relatedDocs,
    relatedChunks: boundedRelatedChunks,
    ...(markdownPpr && { markdownPpr }),
    docsEvidence: {
      sourcePlane: MARKDOWN_DOCS_SOURCE_PLANE,
      freshness: {
        statusCounts: freshnessStatusCounts,
        reasonCounts: freshnessReasonCounts,
      },
      skipReasons,
      degraded: {
        partialRecordCount,
        staleRecordCount,
        ambiguousLinkCount: ambiguousLinks.length,
        staleLinkCount: staleLinks.length,
      },
      ambiguousLinks: ambiguousLinks.slice(0, MAX_MARKDOWN_RELATED_CHUNKS),
      staleLinks: staleLinks.slice(0, MAX_MARKDOWN_RELATED_CHUNKS),
      limits: {
        maxRelatedDocs: MAX_MARKDOWN_RELATED_DOCS,
        maxRelatedChunks: MAX_MARKDOWN_RELATED_CHUNKS,
        relatedDocCount: allRelatedDocs.length,
        relatedChunkCount: relatedChunks.length,
        relatedDocsTruncated,
        relatedChunksTruncated,
        truncated: relatedDocsTruncated || relatedChunksTruncated,
      },
    },
    explanation: {
      retrievers: [
        {
          name: 'markdown-passive-graph',
          factCount: entries.length,
          docCount: allRelatedDocs.length,
          chunkCount: relatedChunks.length,
          ...(relatedChunks.length === 0 && { degradedReasons: { 'missing-markdown-facts': 1 } }),
          ...((relatedDocsTruncated || relatedChunksTruncated) && {
            truncated: true,
            limits: {
              maxRelatedDocs: MAX_MARKDOWN_RELATED_DOCS,
              maxRelatedChunks: MAX_MARKDOWN_RELATED_CHUNKS,
            },
          }),
        },
      ],
    },
  };
}

function filterMarkdownEntriesByPolicy(
  entries: readonly MarkdownContextFactEntry[],
  policy: RetrievalPolicyConfig | undefined,
): MarkdownContextFactEntry[] {
  if (!policy?.markdownFactKinds) return [...entries];
  const allowedKinds = new Set(policy.markdownFactKinds);
  const chunkKeys = new Set<string>();
  for (const { fact } of entries) {
    if (!isObjectResponse(fact) || !allowedKinds.has(String(fact.kind))) continue;
    const chunkKey = markdownFactSourceChunkKey(fact);
    if (chunkKey) chunkKeys.add(chunkKey);
  }
  return entries.filter(({ fact }) => {
    if (!isObjectResponse(fact)) return false;
    if (allowedKinds.has(String(fact.kind))) return true;
    return fact.kind === 'markdown-chunk' && chunkKeys.has(String(fact.chunkKey ?? ''));
  });
}

function createRetrievalPolicyMetadata(
  policy: RetrievalPolicyConfig,
  markdownContext: MarkdownContextMetadata | undefined,
): RetrievalPolicyMetadata {
  return {
    name: policy.name,
    sourcePlanes: policy.sourcePlanes,
    docsExpansion: policy.docsExpansion,
    passiveExpansion: policy.passiveExpansion,
    neighborhood: policy.neighborhood,
    pathReasons: [policy.pathReason],
    ...(markdownContext && {
      freshness: markdownContext.docsEvidence.freshness,
      truncation: markdownContext.docsEvidence.limits,
      skipReasons: markdownContext.docsEvidence.skipReasons,
    }),
  };
}

function addPolicyPathReasons<T>(
  values: readonly T[],
  policy: RetrievalPolicyConfig | undefined,
): T[] {
  if (!policy) return [...values];
  return values.map((value) =>
    isObjectResponse(value) ? ({ ...value, pathReasons: [policy.pathReason] } as T) : value,
  );
}

function createMarkdownPprArgs(
  facts: readonly EnrichmentFact[],
  seedChunks: readonly MarkdownRelatedChunk[],
): [
  nodes: MarkdownDocumentPprNode[],
  edges: MarkdownDocumentPprEdge[],
  options: Parameters<typeof runMarkdownDocumentPpr>[2],
] {
  const nodes = new Map<string, MarkdownDocumentPprNode>();
  const edges: MarkdownDocumentPprEdge[] = [];
  const seedIds = seedChunks
    .map((chunk) => chunk.chunkKey)
    .filter((chunkKey): chunkKey is string => typeof chunkKey === 'string' && chunkKey.length > 0);

  for (const chunk of seedChunks) {
    if (chunk.chunkKey === undefined) continue;
    const docId = markdownDocNodeId(chunk.docPath);
    const sectionId = markdownSectionNodeId(chunk.docPath, chunk.headingPath);
    addMarkdownPprNode(nodes, { id: docId, type: 'doc' });
    addMarkdownPprNode(nodes, { id: sectionId, type: 'section' });
    addMarkdownPprNode(nodes, { id: chunk.chunkKey, type: 'chunk' });
    addMarkdownPprEdge(edges, docId, sectionId, 'has-section');
    addMarkdownPprEdge(edges, sectionId, chunk.chunkKey, 'has-chunk');
    addMarkdownPprEdge(edges, chunk.chunkKey, sectionId, 'same-section');
    addMarkdownPprEdge(edges, chunk.chunkKey, docId, 'same-doc');
  }

  for (const fact of facts) {
    if (!isObjectResponse(fact)) continue;
    const chunkKey = typeof fact.chunkKey === 'string' ? fact.chunkKey : undefined;
    if (chunkKey === undefined || !nodes.has(chunkKey)) continue;
    if (fact.kind === 'markdown-code-mention') {
      const mentionId = `markdown-mention:${chunkKey}:${stableJson(fact.target ?? fact.mention ?? '')}`;
      addMarkdownPprNode(nodes, { id: mentionId, type: 'mention' });
      addMarkdownPprEdge(edges, chunkKey, mentionId, 'mentions');
      addMarkdownPprEdge(edges, mentionId, chunkKey, 'mention-source');
    } else if (fact.kind === 'markdown-entity') {
      const entityId =
        typeof fact.entityKey === 'string'
          ? fact.entityKey
          : `markdown-entity:${chunkKey}:${stableJson(fact.label ?? '')}`;
      addMarkdownPprNode(nodes, { id: entityId, type: 'entity' });
      addMarkdownPprEdge(edges, chunkKey, entityId, 'has-entity');
      addMarkdownPprEdge(edges, entityId, chunkKey, 'entity-source');
    } else if (fact.kind === 'markdown-link') {
      const linkId =
        typeof fact.href === 'string'
          ? `markdown-link:${fact.href}`
          : `markdown-link:${chunkKey}:${stableJson(fact)}`;
      addMarkdownPprNode(nodes, { id: linkId, type: 'link' });
      addMarkdownPprEdge(edges, chunkKey, linkId, 'links-to');
      addMarkdownPprEdge(edges, linkId, chunkKey, 'cites');
    }
  }

  return [
    [...nodes.values()].sort((left, right) => left.id.localeCompare(right.id)),
    edges.sort((left, right) =>
      [left.from, left.to, left.type]
        .join('\0')
        .localeCompare([right.from, right.to, right.type].join('\0')),
    ),
    {
      seedIds,
      allowedNodeTypes: ['doc', 'section', 'chunk', 'entity', 'link', 'mention'],
      topK: 8,
      maxHops: 2,
      maxVisitedNodes: 25,
      restartProbability: 0.15,
    },
  ];
}

function addMarkdownPprNode(
  nodes: Map<string, MarkdownDocumentPprNode>,
  node: MarkdownDocumentPprNode,
): void {
  if (!nodes.has(node.id)) nodes.set(node.id, node);
}

function addMarkdownPprEdge(
  edges: MarkdownDocumentPprEdge[],
  from: string,
  to: string,
  type: string,
): void {
  edges.push({ from, to, type });
}

function markdownDocNodeId(docPath: string): string {
  return `markdown-doc:${docPath}`;
}

function markdownSectionNodeId(docPath: string, headingPath: readonly string[]): string {
  return `markdown-section:${docPath}:${headingPath.join('/')}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (isObjectResponse(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function isMarkdownChunkFact(fact: EnrichmentFact): fact is EnrichmentFact & {
  kind: 'markdown-chunk';
  docPath: string;
  headingPath: string[];
  lineSpan: { start: number; end: number };
  chunkKey?: string;
  fileHash?: string;
  sourceCommitHash?: string;
  chunkIndex?: number;
  normalizedAnchor?: string;
  contentHash?: string;
  excerpt?: string;
} {
  if (!isObjectResponse(fact)) return false;
  if (fact.kind !== 'markdown-chunk') return false;
  if (typeof fact.docPath !== 'string') return false;
  if (
    !Array.isArray(fact.headingPath) ||
    !fact.headingPath.every((part) => typeof part === 'string')
  ) {
    return false;
  }
  const lineSpan = fact.lineSpan;
  return (
    isObjectResponse(lineSpan) &&
    typeof lineSpan.start === 'number' &&
    typeof lineSpan.end === 'number'
  );
}

function toMarkdownRelatedChunk(
  fact: EnrichmentFact & {
    kind: 'markdown-chunk';
    docPath: string;
    headingPath: string[];
    lineSpan: { start: number; end: number };
    chunkKey?: string;
    fileHash?: string;
    sourceCommitHash?: string;
    chunkIndex?: number;
    normalizedAnchor?: string;
    contentHash?: string;
    excerpt?: string;
  },
  source: MarkdownDocsEvidenceSource,
): MarkdownRelatedChunk {
  const degradedReasons = degradedReasonsForSource(source);
  return {
    chunkKey: typeof fact.chunkKey === 'string' ? fact.chunkKey : undefined,
    docPath: fact.docPath,
    fileHash: typeof fact.fileHash === 'string' ? fact.fileHash : undefined,
    sourceCommitHash: typeof fact.sourceCommitHash === 'string' ? fact.sourceCommitHash : undefined,
    headingPath: fact.headingPath,
    lineSpan: fact.lineSpan,
    chunkIndex: typeof fact.chunkIndex === 'number' ? fact.chunkIndex : undefined,
    normalizedAnchor: typeof fact.normalizedAnchor === 'string' ? fact.normalizedAnchor : undefined,
    contentHash: typeof fact.contentHash === 'string' ? fact.contentHash : undefined,
    excerpt: typeof fact.excerpt === 'string' ? fact.excerpt : undefined,
    sourcePlane: MARKDOWN_DOCS_SOURCE_PLANE,
    freshness: [source],
    ...(degradedReasons.length > 0 && { degradedReasons }),
    ...(source.pathReasons && { pathReasons: source.pathReasons }),
  };
}

function isMarkdownDocumentFact(fact: EnrichmentFact): boolean {
  return (
    isObjectResponse(fact) && typeof fact.kind === 'string' && fact.kind.startsWith('markdown-')
  );
}

function markdownFactSourceChunkKey(fact: EnrichmentFact): string | undefined {
  if (!isObjectResponse(fact)) return undefined;
  if (typeof fact.sourceChunkKey === 'string') return fact.sourceChunkKey;
  if (typeof fact.chunkKey === 'string') return fact.chunkKey;
  if (typeof fact.fromChunkKey === 'string') return fact.fromChunkKey;
  return undefined;
}

function boundMarkdownFacts(
  facts: readonly EnrichmentFact[],
  chunks: readonly MarkdownRelatedChunk[],
): { facts: EnrichmentFact[]; omittedByChunkCap: number } {
  const keys = new Set(chunks.map((chunk) => chunk.chunkKey).filter(Boolean));
  const counts = new Map<string, Map<EnrichmentFact['kind'], number>>();
  let omittedByChunkCap = 0;
  const boundedFacts = facts.filter((fact) => {
    if (!isMarkdownDocumentFact(fact)) return true;
    if (fact.kind === 'markdown-code-mention' && fact.resolutionStatus === 'unresolved')
      return false;
    const key = markdownFactSourceChunkKey(fact);
    if (key === undefined || !keys.has(key)) return false;
    let kindCounts = counts.get(key);
    if (!kindCounts) {
      kindCounts = new Map();
      counts.set(key, kindCounts);
    }
    const count = kindCounts.get(fact.kind) ?? 0;
    if (count >= MAX_MARKDOWN_FACTS_PER_CHUNK_KIND) {
      omittedByChunkCap++;
      return false;
    }
    kindCounts.set(fact.kind, count + 1);
    return true;
  });
  return { facts: boundedFacts, omittedByChunkCap };
}

function toMarkdownDocsEvidenceFact(fact: EnrichmentFact): MarkdownDocsEvidenceFact | undefined {
  if (!isObjectResponse(fact)) return undefined;
  if (
    fact.kind !== 'markdown-requirement' &&
    fact.kind !== 'markdown-acceptance-criterion' &&
    fact.kind !== 'markdown-api-spec' &&
    fact.kind !== 'markdown-code-mention'
  ) {
    return undefined;
  }
  const evidence: MarkdownDocsEvidenceFact = { kind: String(fact.kind) };
  if (
    fact.kind === 'markdown-code-mention' &&
    isObjectResponse(fact.evidence) &&
    typeof fact.evidence.text === 'string' &&
    fact.evidence.text.length <= 120
  ) {
    evidence.mention = fact.evidence.text;
  }
  const lineSpan =
    isObjectResponse(fact.lineSpan) && typeof fact.lineSpan.start === 'number'
      ? fact.lineSpan
      : isObjectResponse(fact.evidence) &&
          isObjectResponse(fact.evidence.lineSpan) &&
          typeof fact.evidence.lineSpan.start === 'number'
        ? fact.evidence.lineSpan
        : undefined;
  if (
    isObjectResponse(lineSpan) &&
    typeof lineSpan.start === 'number' &&
    typeof lineSpan.end === 'number'
  ) {
    evidence.lineSpan = { start: lineSpan.start, end: lineSpan.end };
  }
  if (typeof fact.requirementId === 'string') evidence.requirementId = fact.requirementId;
  if (typeof fact.title === 'string') evidence.title = fact.title;
  if (typeof fact.criterion === 'string') evidence.criterion = fact.criterion;
  if (typeof fact.method === 'string') evidence.method = fact.method;
  if (typeof fact.path === 'string') evidence.path = fact.path;
  if (typeof fact.routeKey === 'string') evidence.routeKey = fact.routeKey;
  if (typeof fact.resolutionStatus === 'string') evidence.resolutionStatus = fact.resolutionStatus;
  if (typeof fact.resolutionReason === 'string') evidence.resolutionReason = fact.resolutionReason;
  if (Array.isArray(fact.candidates)) evidence.candidates = fact.candidates.slice(0, 5);
  return evidence;
}

function degradedReasonsForSource(source: MarkdownDocsEvidenceSource): string[] {
  const reasons: string[] = [];
  if (source.partial) reasons.push('partial');
  if (source.status === 'stale' || source.rejectionReason === 'stale-rejected')
    reasons.push('stale');
  if (source.rejectionReason) reasons.push(source.rejectionReason);
  return [...new Set(reasons)];
}

function mergeDegradedReasons(
  left: string[] | undefined,
  right: readonly string[],
): string[] | undefined {
  if ((left?.length ?? 0) === 0 && right.length === 0) return undefined;
  return [...new Set([...(left ?? []), ...right])];
}

function createMarkdownDocsEvidenceSource(
  record: EnrichmentRecord,
  decision: EnrichmentReadPolicyDecision,
  rejectionReason?: EnrichmentFactConsumptionRejectionReason,
  retrievalPolicy?: RetrievalPolicyConfig,
): MarkdownDocsEvidenceSource {
  return {
    sourcePlane: MARKDOWN_DOCS_SOURCE_PLANE,
    analyzerId: record.analyzerId,
    analyzerVersion: record.analyzerVersion,
    sourceIndexId: record.sourceIndexId,
    sourceCommitHash: record.sourceCommitHash,
    filePath: record.filePath,
    fileHash: record.fileHash,
    status: record.status,
    freshnessReason: decision.freshness.reason,
    readPolicyReason: decision.reason,
    partial: decision.partial,
    used: rejectionReason === undefined,
    ...(rejectionReason && { rejectionReason }),
    ...(retrievalPolicy && { pathReasons: [retrievalPolicy.pathReason] }),
  };
}

function shouldIncludeDegradedMarkdownRecord(
  record: EnrichmentRecord,
  reason: EnrichmentFactConsumptionRejectionReason,
): boolean {
  return (
    record.records.some(isMarkdownDocumentFact) &&
    (reason === 'stale-rejected' || record.status === 'stale')
  );
}

function compareMarkdownChunks(left: MarkdownRelatedChunk, right: MarkdownRelatedChunk): number {
  return (
    left.docPath.localeCompare(right.docPath) ||
    left.lineSpan.start - right.lineSpan.start ||
    (left.chunkIndex ?? 0) - (right.chunkIndex ?? 0) ||
    (left.chunkKey ?? '').localeCompare(right.chunkKey ?? '')
  );
}

function isStartupTraceEnabled(): boolean {
  const raw = process.env.ONTOINDEX_MCP_STARTUP_TRACE?.toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function logStartupTrace(message: string, startedAt?: number): void {
  if (!isStartupTraceEnabled()) return;
  const suffix = startedAt === undefined ? '' : ` (${Date.now() - startedAt}ms)`;
  console.error(`[ontoindex:mcp:init] ${message}${suffix}`);
}

const REPO_AGNOSTIC_TOOL_NAMES = [
  'list_repos',
  'gn_help',
  'gn_tool_contract',
  'gn_quality_mode',
] as const;

const REPO_AGNOSTIC_TOOL_METHODS = new Set<string>(REPO_AGNOSTIC_TOOL_NAMES);

export interface ReadRequestContext {
  repoId: string;
  snapshot: OverlaySnapshot;
  deadline: number;
  signal?: AbortSignal;
  release(): Promise<void>;
}

const readRequestContext = new AsyncLocalStorage<ReadRequestContext>();

export function getReadRequestContext(): ReadRequestContext | undefined {
  return readRequestContext.getStore();
}

// These operations retain their existing diagnosis, history, and mutation guards.
const UNGATED_REPO_TOOLS = new Set([
  'gn_diagnose', // Diagnosis must remain available when preparation fails.
  'analysis_catalog', // Reports available analysis metadata.
  'session', // Persists session state rather than reading the graph.
  'detect_changes',
  'graph_diff', // Preserve explicitly selected Git references.
  'audit_rerun', // Audit lifecycle owns its own freshness and mutation guards.
  'rename',
  'rename_symbol', // Rename preview/apply shares mutation guards.
  'sandbox',
  'replace_symbol',
  'update_symbol_body',
  'extract_function',
  'move_symbol', // Mutation owners.
]);

const RELATIONSHIP_TOOLS = new Set([
  'context',
  'impact',
  'impact_batch',
  'api_impact',
  'cycle_detect',
  'coupling_matrix',
  'boundary_violations',
  'hotspot_analysis',
  'dead_code',
  'tech_debt',
  'audit_report',
  'ipc_trace',
  'evidence_pack',
]);

// Plain search ranks on the working-tree graph once one exists, so it asks for the build too.
// Unlike RELATIONSHIP_TOOLS it degrades to the committed index when the build is refused.
const WORKSPACE_GRAPH_TOOLS = new Set([...RELATIONSHIP_TOOLS, 'query', 'repomap', 'search']);
// Graph-preferring tools whose answers stay correct on the symbols overlay. `query` is the
// semantic search behind MCP search/semantic (raw Cypher is `cypher`); repomap traverses
// edges, so it keeps the committed fallback.
const SYMBOL_OVERLAY_FALLBACK_TOOLS = new Set(['query', 'search']);

const COMMITTED_FALLBACK_CODES = new Set([
  'workspace_busy',
  'workspace_too_large',
  'workspace_timeout',
]);
const UNCOVERED_DIRTY_SAMPLE = 10;

function truncatePathSample(file: string): string {
  return file.length > 256 ? `${file.slice(0, 255)}…` : file;
}

/** Name the dirty source files a committed-index answer cannot see; never throws. */
async function describeUncoveredDirtyPaths(repo: RepoHandle): Promise<string> {
  try {
    const plan = await planDirtyOverlay(repo.repoPath);
    const paths = [
      ...new Set([...plan.includePaths, ...plan.uncoveredPaths, ...plan.tombstones]),
    ].sort();
    if (paths.length === 0) return '';
    const sample = paths.slice(0, UNCOVERED_DIRTY_SAMPLE).map(truncatePathSample).join(', ');
    const more =
      paths.length > UNCOVERED_DIRTY_SAMPLE
        ? ` and ${paths.length - UNCOVERED_DIRTY_SAMPLE} more`
        : '';
    return ` ${paths.length} uncommitted source file(s) are not in this answer: ${sample}${more}.`;
  } catch {
    return ' Uncommitted source files could not be listed.';
  }
}

function workspacePreparationError(error: unknown): Error & { code: string; retryable?: boolean } {
  if (error instanceof WorkspacePreparationError) {
    return Object.assign(
      new Error(`workspace_preparation_failed: ${error.code}`, { cause: error }),
      {
        code: error.code,
        retryable: error.code === 'workspace_busy' || error.code === 'workspace_timeout',
        ...(error.code === 'workspace_timeout' && error.timeout
          ? {
              diagnostics: {
                phase: error.timeout.phase,
                elapsedMs: error.timeout.elapsedMs,
                budgetMs: error.timeout.budgetMs,
                build: error.timeout.build,
              },
            }
          : {}),
        ...(error.code === 'workspace_build_failed' && error.failure
          ? {
              diagnostics: {
                phase: error.failure.phase,
                reason: error.failure.reason,
                ...(error.failure.systemCode ? { systemCode: error.failure.systemCode } : {}),
                ...(error.failure.reason === 'input_refused' &&
                safeRefusalPath(error.failure.path) &&
                (error.failure.refusalKind === 'symlink' ||
                  error.failure.refusalKind === 'non-regular')
                  ? { path: error.failure.path, refusalKind: error.failure.refusalKind }
                  : {}),
              },
            }
          : {}),
        ...(error.code === 'workspace_coverage_incomplete' && error.diagnostics
          ? { diagnostics: { reason: error.diagnostics.reason } }
          : {}),
        ...(error.code === 'workspace_too_large' && error.diagnostics
          ? {
              diagnostics: {
                observedIndexedFiles: error.diagnostics.observedIndexedFiles,
                maxIndexedFiles: error.diagnostics.maxIndexedFiles,
                requiredCapability: error.diagnostics.requiredCapability,
              },
            }
          : {}),
      },
    );
  }
  return Object.assign(new Error('workspace_preparation_failed', { cause: error }), {
    code: 'workspace_preparation_failed',
  });
}

function isRepoAgnosticToolName(method: string): method is RepoAgnosticToolName {
  return REPO_AGNOSTIC_TOOL_METHODS.has(method);
}

/** Compile-time set of all valid MCP tool method names. */
const KNOWN_METHODS = new Set<string>([
  ...REPO_AGNOSTIC_TOOL_NAMES,
  'query',
  'cypher',
  'context',
  'parser_diagnostics',
  'impact',
  'gn_diagnose',
  'detect_changes',
  'cycle_detect',
  'coupling_matrix',
  'migration_progress',
  'boundary_violations',
  'type_coverage',
  'rename',
  'rename_symbol',
  'search',
  'explore',
  'overview',
  'route_map',
  'shape_check',
  'tool_map',
  'api_impact',
  'repomap',
  'route',
  'analysis_catalog',
  'session',
  'pattern_audit',
  'audit_rerun',
  'build_residue_audit',
  'cross_doc_drift',
  'evidence_pack',
  'graph_diff',
  'hotspot_analysis',
  'impact_batch',
  'tech_debt',
  'verification_gap',
  'community_evidence_pack',
  'ipc_trace',
  'requirements_trace',
  'audit_report',
  'dead_code',
  'sandbox',
  'replace_symbol',
  'get_symbol_info',
  'update_symbol_body',
  'extract_function',
  'move_symbol',
  'discover',
  'search',
  'inspect',
  'impact',
  'audit',
  'refactor',
  'manage',
  'docs',
]);

/**
 * Construction-time knobs. `confirmWrites` is the master switch for
 * mutation tools (replace_symbol, sandbox apply, …): when `false`, any
 * confirmed write still fails closed. Defaults to `false` so a
 * caller that forgets to pass options can never mutate an index.
 */
interface LocalBackendOptions {
  readonly watchWorkspace?: boolean;
  readonly confirmWrites?: boolean;
  readonly repoFilter?: string;
  readonly preferredProjectPath?: string;
}

export class LocalBackend implements BackendPort {
  private repos: Map<string, RepoHandle> = new Map();
  private contextCache: Map<string, CodebaseContext> = new Map();
  private initializedRepos: Set<string> = new Set();
  private reinitPromises: Map<string, Promise<void>> = new Map();
  private lastStalenessCheck: Map<string, number> = new Map();
  private repoIdle = new RepoIdleTracker();
  private idleTimer: NodeJS.Timeout | undefined;
  private initPromise: Promise<boolean> | null = null;
  private groupToolSvc: GroupService | null = null;
  private analysisLocks: Map<string, Promise<void>> = new Map();
  private removingRepo = false;
  private disposing = false;
  private operations = new Set<Promise<unknown>>();
  private workspaceWatches = new Map<string, Promise<{ release(): Promise<void> }>>();
  private watchCleanup = new Set<Promise<void>>();
  private watchCleanupErrors: unknown[] = [];
  private readonly watchWorkspace: boolean;
  private operationContext = new AsyncLocalStorage<{ signal?: AbortSignal }>();
  private readonly confirmWrites: boolean;
  private readonly repoFilter?: string;
  private readonly preferredProjectPath?: string;
  private readonly globalToolHandlers: Record<RepoAgnosticToolName, GlobalToolHandler>;
  private readonly repoToolHandlers: Record<string, RepoToolHandler>;

  constructor(options: LocalBackendOptions = {}) {
    this.watchWorkspace = options.watchWorkspace === true;
    this.confirmWrites = options.confirmWrites === true;
    this.repoFilter = options.repoFilter?.trim() || undefined;
    this.preferredProjectPath = options.preferredProjectPath
      ? path.resolve(options.preferredProjectPath)
      : undefined;
    this.globalToolHandlers = {
      list_repos: async () => this.listRepos(),
      gn_quality_mode: async (params) => {
        const { gnQualityMode } = await import('../super/quality-mode.js');
        return gnQualityMode(params as any);
      },
      gn_help: async (params) => {
        const { gnHelp } = await import('../super/help.js');
        return gnHelp(params as any);
      },
      gn_tool_contract: async (params) => {
        const { gnToolContract } = await import('../super/tool-contract.js');
        return gnToolContract(params as any);
      },
    };
    this.repoToolHandlers = {
      query: (repo, params) => this.query(repo, params as QueryParams),
      cypher: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return formatCypherAsMarkdown(await queryCypher(repo, params as CypherParams));
      },
      context: (repo, params) => this.context(repo, params as ContextParams),
      parser_diagnostics: (repo, params) =>
        this.parserDiagnostics(repo, params as ParserDiagnosticsParams),
      impact: (repo, params) => {
        const impactParams = params as ImpactParams;
        return this.impact(repo, {
          ...impactParams,
          target: impactParams.target ?? '',
          direction: impactParams.direction === 'downstream' ? 'downstream' : 'upstream',
        });
      },
      gn_diagnose: async (repo, params) => {
        const { gnDiagnose } = await import('../super/diagnose.js');
        return gnDiagnose(repo.id, params as any, {
          repoPath: repo.repoPath,
          projectCwd: this.preferredProjectPath ?? null,
        });
      },
      detect_changes: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return detectChangesImpl(repo, params as DetectChangesParams);
      },
      cycle_detect: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runCycleDetect(repo, params as CycleDetectParams);
      },
      coupling_matrix: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runCouplingMatrix(repo, params as CouplingMatrixParams);
      },
      migration_progress: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runMigrationProgress(repo, params as MigrationProgressParams);
      },
      boundary_violations: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runBoundaryViolations(repo, params as BoundaryViolationsParams);
      },
      type_coverage: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runTypeCoverage(repo, params as TypeCoverageParams);
      },
      rename: (repo, params) => this.rename(repo, params as RenameParams),
      rename_symbol: (repo, params) => this.renameByUid(repo, params as RenameByUidParams),
      search: (repo, params) => this.query(repo, params as QueryParams),
      explore: (repo, params) => {
        const contextParams = params as ContextParams;
        return this.context(repo, { name: contextParams.name, ...contextParams });
      },
      overview: (repo, params) => this.overview(repo, params as OverviewParams),
      route_map: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return routeMapImpl(repo, params as RouteMapParams);
      },
      shape_check: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return shapeCheckImpl(repo, params as ShapeCheckParams);
      },
      tool_map: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return toolMapImpl(repo, params as ToolMapParams);
      },
      api_impact: async (repo, params) => {
        const apiParams = params as ApiImpactParams;
        if (apiParams.file) canonicalize(repo.repoPath, apiParams.file);
        await this.ensureInitialized(repo.id);
        return apiImpactImpl(repo, apiParams);
      },
      repomap: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runRepomap(repo, params as RepomapParams);
      },
      route: (repo, params) => routeTool(repo, params as RouteIntentParams),
      analysis_catalog: (repo, params) => runAnalysisCatalog(repo, params as AnalysisCatalogParams),
      session: (repo, params) => manageSession(repo, params as SessionParams),
      pattern_audit: (repo, params) => runPatternAudit(repo, params as PatternAuditParams),
      audit_rerun: (repo, params) => runAuditRerun(repo, params as AuditRerunParams),
      build_residue_audit: (repo, params) =>
        runBuildResidueAudit(repo, params as BuildResidueAuditParams),
      cross_doc_drift: (repo, params) => runCrossDocDrift(repo, params as CrossDocDriftParams),
      evidence_pack: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runEvidencePack(repo, params as EvidencePackParams);
      },
      graph_diff: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runGraphDiff(repo, params as GraphDiffParams);
      },
      hotspot_analysis: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runHotspotAnalysis(repo, params as HotspotAnalysisParams);
      },
      impact_batch: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runImpactBatch(repo, params as ImpactBatchParams);
      },
      tech_debt: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runTechDebt(repo, params as TechDebtParams);
      },
      verification_gap: (repo, params) => runVerificationGap(repo, params as VerificationGapParams),
      ipc_trace: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runIpcTrace(repo, params as IpcTraceParams);
      },
      requirements_trace: (repo, params) =>
        runRequirementsTrace(repo, params as RequirementsTraceParams),
      audit_report: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runAuditReport(repo, params as AuditReportParams);
      },
      dead_code: async (repo, params) => {
        await this.ensureInitialized(repo.id);
        return runDeadCode(repo, params as DeadCodeParams);
      },
      sandbox: (repo, params) => this.sandbox(repo, params as SandboxParams),
      replace_symbol: (repo, params) => this.replaceSymbol(repo, params as ReplaceSymbolParams),
      get_symbol_info: (repo, params) => this.getSymbolInfo(repo, params as GetSymbolInfoParams),
      update_symbol_body: (repo, params) =>
        this.updateSymbolBody(repo, params as UpdateSymbolBodyParams),
      extract_function: (repo, params) =>
        this.extractFunctionByUid(repo, params as ExtractFunctionParams),
      move_symbol: (repo, params) => this.moveSymbolByUid(repo, params as MoveSymbolParams),
      docs: (repo, params) => runDocsMcpAction(repo, params as DocsMcpParams),
    };
  }

  /**
   * Cross-repo group tools (CLI). Shares logic with MCP `group_*` handlers.
   */
  getGroupService(): GroupService {
    this.assertAvailable();
    if (!this.groupToolSvc) {
      const operationSignal = (signal?: AbortSignal): AbortSignal | undefined => {
        const inherited = this.operationContext.getStore()?.signal;
        return inherited && signal ? AbortSignal.any([inherited, signal]) : (inherited ?? signal);
      };
      const port: GroupToolPort = {
        resolveRepo: (p) => this.resolveRepo(p),
        // With the workspace flag on, group fan-out must use the same gate and pinned generation
        // as the public tools; flag off keeps the direct handlers.
        impact: (r, p, options) => {
          const signal = operationSignal(options?.signal);
          return this.withOperation(
            () => {
              this.throwIfInitAborted(signal);
              return isAutomaticWorkspaceEnabled()
                ? this.dispatchRepoTool('impact', { ...p, repo: r.id, signal })
                : this.impact(r as RepoHandle, { ...p, signal });
            },
            { signal },
          );
        },
        query: (r, p) =>
          this.withOperation(() =>
            isAutomaticWorkspaceEnabled()
              ? this.dispatchRepoTool('query', { ...p, repo: r.id })
              : this.query(r as RepoHandle, p),
          ),
        impactByUid: (id, uid, d, o) => {
          const signal = operationSignal(o.signal);
          return this.withOperation(() => this.impactByUid(id, uid, d, { ...o, signal }), {
            signal,
          });
        },
        context: (r, p) =>
          this.withOperation(() =>
            isAutomaticWorkspaceEnabled()
              ? this.dispatchRepoTool('context', { ...p, repo: r.id })
              : this.context(r as RepoHandle, p),
          ),
      };
      this.groupToolSvc = new GroupService(port);
    }
    return this.groupToolSvc;
  }

  private withRepoLock<T>(repoId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.analysisLocks.get(repoId) ?? Promise.resolve();
    const next = prev.then(fn);
    const tail = next.then(
      () => {},
      () => {},
    );
    this.analysisLocks.set(repoId, tail);
    void tail.then(() => {
      if (this.analysisLocks.get(repoId) === tail) this.analysisLocks.delete(repoId);
    });
    return next;
  }

  private assertAvailable(): void {
    if (this.removingRepo) throw new Error('Repository removal is in progress');
  }

  /** Admit work before yielding so removal cannot miss an accepted operation. */
  withOperation<T>(fn: () => Promise<T>, options?: { signal?: AbortSignal }): Promise<T> {
    if (this.disposing) throw new Error('backend is shutting down');
    this.assertAvailable();
    const context = options ?? this.operationContext.getStore() ?? {};
    const operation = Promise.resolve().then(() => this.operationContext.run(context, fn));
    this.operations.add(operation);
    void operation.then(
      () => {
        this.operations.delete(operation);
        this.pruneRetiredRepoState();
      },
      () => {
        this.operations.delete(operation);
        this.pruneRetiredRepoState();
      },
    );
    return operation;
  }

  async withRepoRemoval<T>(name: string, repoPath: string, remove: () => Promise<T>): Promise<T> {
    this.assertAvailable();
    this.removingRepo = true;
    let id = this.repoId(name, repoPath);
    try {
      await Promise.allSettled([
        ...this.operations,
        ...(this.initPromise ? [this.initPromise] : []),
      ]);
      await Promise.allSettled([...this.analysisLocks.values(), ...this.reinitPromises.values()]);
      // Registry initialization may have published the target after removal began.
      id = this.repoId(name, repoPath);
      await this.closeRepoConnections(name, repoPath);
      return await remove();
    } finally {
      this.repos.delete(id);
      evictOverlayState(id);
      this.contextCache.delete(id);
      this.initializedRepos.delete(id);
      this.lastStalenessCheck.delete(id);
      this.reinitPromises.delete(id);
      this.analysisLocks.delete(id);
      this.initPromise = null;
      this.removingRepo = false;
    }
  }

  async closeRepoConnections(name: string, repoPath: string): Promise<void> {
    const id = this.repoId(name, repoPath);
    const target = this.repos.get(id);
    const ids = new Set([id]);
    for (const handle of this.repos.values()) {
      if (
        path.resolve(handle.repoPath) === path.resolve(repoPath) ||
        (target && handle.lbugPath === target.lbugPath)
      )
        ids.add(handle.id);
    }
    for (const repoId of ids) {
      await this.releaseWorkspaceWatch(repoId);
      await this.withRepoLock(repoId, () => closeLbug(repoId));
      this.initializedRepos.delete(repoId);
      this.lastStalenessCheck.delete(repoId);
      this.reinitPromises.delete(repoId);
    }
  }

  // ─── Initialization ──────────────────────────────────────────────

  /**
   * Initialize from the global registry.
   * Returns true if at least one repo is available.
   */
  async init(options: { signal?: AbortSignal } = {}): Promise<boolean> {
    this.assertAvailable();
    this.throwIfInitAborted(options.signal);

    if (!this.initPromise) {
      const refreshPromise = this.withOperation(async () => {
        await this.refreshRepos(options.signal);
        return this.repos.size > 0;
      });
      this.initPromise = refreshPromise;
      void refreshPromise
        .finally(() => {
          if (this.initPromise === refreshPromise) {
            this.initPromise = null;
          }
        })
        .catch(() => {});
    }

    const currentInit = this.initPromise;
    try {
      return await this.waitForInit(currentInit, options.signal);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' && this.initPromise === currentInit) {
        this.initPromise = null;
      }
      throw err;
    }
  }

  /**
   * Re-read the global registry and update the in-memory repo map.
   * New repos are added, existing repos are updated, removed repos are pruned.
   * LadybugDB connections for removed repos are NOT closed (they idle-timeout naturally).
   */
  private makeInitAbortError(): Error {
    const err = new Error('LocalBackend initialization aborted');
    err.name = 'AbortError';
    return err;
  }

  private throwIfInitAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw this.makeInitAbortError();
    }
  }

  private waitForInit(promise: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
    if (!signal) return promise;
    this.throwIfInitAborted(signal);

    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => reject(this.makeInitAbortError());
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject).finally(() => {
        signal.removeEventListener('abort', onAbort);
      });
    });
  }

  private async refreshRepos(signal?: AbortSignal): Promise<void> {
    const startedAt = Date.now();
    logStartupTrace('refresh repos: start');
    const registry = await this.loadRegisteredReposForBackend(signal);
    const entries = registry.filter((entry) => this.matchesRepoFilter(entry));
    this.throwIfInitAborted(signal);
    logStartupTrace(
      `refresh repos: ${entries.length} registry entr${entries.length === 1 ? 'y' : 'ies'} matched`,
      startedAt,
    );
    const freshIds = new Set<string>();
    const freshRepos = new Map<string, RepoHandle>();
    const freshContextCache = new Map<string, CodebaseContext>();

    const entryIds = registryRepoIds(registry);
    for (const entry of entries) {
      this.throwIfInitAborted(signal);
      const id = entryIds.get(entry)!;
      freshIds.add(id);

      const storagePath = entry.storagePath;
      const activeGeneration = await resolveActiveIndexGeneration(storagePath);
      const lbugPath = activeGeneration?.lbugPath ?? path.join(storagePath, 'lbug');

      // MCP startup must be read-only. Warn about stale Kuzu indexes here, but
      // leave deletion/pruning to explicit maintenance commands.
      const hasOldKuzu = await fs
        .stat(path.join(storagePath, 'kuzu'))
        .then(() => true)
        .catch(() => false);
      if (hasOldKuzu) {
        let hasLbug = true;
        try {
          await fs.access(lbugPath);
        } catch {
          hasLbug = false;
        }
        if (!hasLbug) {
          console.error(
            `OntoIndex: "${entry.name}" has a stale KuzuDB index. Run: ontoindex analyze ${entry.path}`,
          );
        }
      }

      this.throwIfInitAborted(signal);
      const handle: RepoHandle = {
        id,
        name: entry.name,
        repoPath: entry.path,
        storagePath,
        lbugPath,
        indexedAt: entry.indexedAt,
        lastCommit: entry.lastCommit,
        stats: entry.stats,
      };

      freshRepos.set(id, handle);

      // Build lightweight context (no LadybugDB needed)
      const s = entry.stats || {};
      freshContextCache.set(id, {
        projectName: entry.name,
        stats: {
          fileCount: s.files || 0,
          functionCount: s.nodes || 0,
          communityCount: s.communities || 0,
          processCount: s.processes || 0,
        },
      });
    }

    this.throwIfInitAborted(signal);
    for (const id of this.workspaceWatches.keys()) {
      const previous = this.repos.get(id);
      const fresh = freshRepos.get(id);
      if (!fresh || previous?.repoPath !== fresh.repoPath) await this.releaseWorkspaceWatch(id);
    }
    this.repos = freshRepos;
    this.contextCache = freshContextCache;
    logStartupTrace(`refresh repos: cache updated with ${freshRepos.size} repo(s)`, startedAt);

    this.pruneRetiredRepoState();
    for (const pendingMap of [this.analysisLocks, this.reinitPromises]) {
      for (const [id, pending] of pendingMap) {
        if (freshIds.has(id)) continue;
        const retire = () => {
          if (pendingMap.get(id) === pending) pendingMap.delete(id);
          this.pruneRetiredRepoState();
        };
        void pending.then(retire, retire);
      }
    }
    logStartupTrace('refresh repos: complete', startedAt);
  }

  /** Start the idle sweep on first use. Only the automatic workspace route holds runtime state. */
  private trackRepoUse(repoId: string): () => void {
    if (!isAutomaticWorkspaceEnabled() || this.disposing) return () => {};
    this.repoIdle.begin(repoId);
    if (!this.idleTimer) {
      this.idleTimer = setInterval(() => void this.evictIdleRepos(), 15_000);
      this.idleTimer.unref();
    }
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.repoIdle.end(repoId);
    };
  }

  /** Release runtime state of repos idle for 60 s, or beyond the eight most recent idle ones. */
  async evictIdleRepos(): Promise<string[]> {
    const evicted: string[] = [];
    for (const id of this.repoIdle.candidates()) {
      if (this.disposing || this.removingRepo) break;
      if (this.analysisLocks.has(id) || this.reinitPromises.has(id) || hasWorkspaceBuild(id)) {
        continue;
      }
      try {
        await this.withRepoLock(id, async () => {
          // Recheck under the repo lock: a request may have arrived while we waited.
          if (!this.repoIdle.candidates().includes(id) || hasWorkspaceBuild(id)) return;
          await this.releaseWorkspaceWatch(id);
          this.initializedRepos.delete(id);
          this.lastStalenessCheck.delete(id);
          forgetWorkspaceRuntime(id);
          evictOverlayState(id);
          await closeLbug(id);
          this.repoIdle.forget(id);
          evicted.push(id);
        });
      } catch (error) {
        console.error(`Failed to evict idle repository ${id}:`, error);
      }
    }
    return evicted;
  }

  private pruneRetiredRepoState(): void {
    if (this.operations.size > 0) return;
    for (const id of this.workspaceWatches.keys()) {
      if (this.repos.has(id)) continue;
      const cleanup = this.releaseWorkspaceWatch(id);
      this.watchCleanup.add(cleanup);
      void cleanup
        .catch((error) => this.watchCleanupErrors.push(error))
        .finally(() => {
          this.watchCleanup.delete(cleanup);
        });
    }
    for (const id of new Set([...this.initializedRepos, ...this.lastStalenessCheck.keys()])) {
      if (this.repos.has(id) || this.analysisLocks.has(id) || this.reinitPromises.has(id)) continue;
      this.initializedRepos.delete(id);
      this.lastStalenessCheck.delete(id);
      evictOverlayState(id);
      const retiredPath = getLbugDbPath(id);
      if (
        retiredPath &&
        [...this.repos.values()].some(
          (handle) => path.resolve(handle.lbugPath) === path.resolve(retiredPath),
        )
      )
        continue;
      void closeLbug(id).catch((error) =>
        console.error(`Failed to close retired repository ${id}:`, error),
      );
    }
  }

  private repoIdFromHandles(
    name: string,
    repoPath: string,
    repos: Map<string, RepoHandle>,
  ): string {
    return this.uniqueRepoId(name, repoPath, repos);
  }

  /** Generate a stable repo ID, extending the path digest only on collisions. */
  private uniqueRepoId(name: string, repoPath: string, repos: Map<string, RepoHandle>): string {
    return canonicalRepoId(name, repoPath, repos);
  }

  /** Generate a stable repo ID from name + path. */
  private repoId(name: string, repoPath: string): string {
    return this.uniqueRepoId(name, repoPath, this.repos);
  }

  private matchesRepoFilter(entry: RegistryEntry): boolean {
    if (!this.repoFilter) return true;

    const filter = this.repoFilter.toLowerCase();
    if (entry.name.toLowerCase() === filter) return true;

    const resolvedFilter = path.resolve(this.repoFilter);
    if (path.resolve(entry.path) === resolvedFilter) return true;

    return false;
  }

  private abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    this.throwIfInitAborted(signal);

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(this.makeInitAbortError());
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject).finally(() => {
        signal.removeEventListener('abort', onAbort);
      });
    });
  }

  private async loadRegisteredReposForBackend(signal?: AbortSignal): Promise<RegistryEntry[]> {
    const startedAt = Date.now();
    logStartupTrace('registry load: start');
    const entries = await this.abortable(listRegisteredRepos({ validate: false }), signal);
    this.throwIfInitAborted(signal);
    logStartupTrace(
      `registry load: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} loaded`,
      startedAt,
    );
    const filtered = entries.filter((entry) => this.matchesRepoFilter(entry));
    if (this.repoFilter) {
      logStartupTrace(
        `registry filter "${this.repoFilter}": ${filtered.length}/${entries.length} matched`,
        startedAt,
      );
    }
    return entries;
  }

  // ─── Repo Resolution ─────────────────────────────────────────────

  /**
   * Resolve which repo to use.
   * - If repoParam is given, match by name or path
   * - If only 1 repo, use it
   * - If 0 or multiple without param, throw with helpful message
   *
   * On a miss, re-reads the registry once in case a new repo was indexed
   * while the MCP server was running.
   */
  async resolveRepo(repoParam?: string): Promise<RepoHandle> {
    this.assertAvailable();
    const result = this.resolveRepoFromCache(repoParam);
    if (result.kind === 'resolved') return result.repo;

    // Miss — refresh registry and try once more
    await this.init();
    const retried = this.resolveRepoFromCache(repoParam);
    if (retried.kind === 'resolved') return retried.repo;

    // Still no match — throw with helpful message
    if (this.repos.size === 0) {
      throw new Error('No indexed repositories. Run: ontoindex analyze');
    }
    const unresolvedRepos =
      retried.kind === 'ambiguous' ? retried.candidates : [...this.repos.values()];
    const unresolvedRepoMap = new Map(unresolvedRepos.map((handle) => [handle.id, handle]));
    const labels = buildAvailableRepoLabels(unresolvedRepoMap);
    const candidates = unresolvedRepos.map((handle, index) => ({
      label: labels[index] ?? handle.name,
      path: handle.repoPath,
    }));

    if (repoParam) {
      throw new Error(
        formatRepoResolutionError({
          reason: retried.kind === 'ambiguous' ? 'ambiguous' : 'not-found',
          requestedRepo: repoParam,
          candidates,
          environment: repoResolutionEnvironmentFromProcess(),
          preferredRetryLabel: candidates[0]?.label,
          intendedPath:
            retried.kind === 'ambiguous' ? candidates[0]?.path : path.resolve(repoParam),
        }),
      );
    }
    throw new Error(
      formatRepoResolutionError({
        reason: 'ambiguous',
        candidates,
        environment: repoResolutionEnvironmentFromProcess(),
        preferredRetryLabel: candidates[0]?.label,
      }),
    );
  }

  /**
   * Try to resolve a repo from the in-memory cache. Returns null on miss.
   */
  private resolveRepoFromCache(repoParam?: string): ReturnType<typeof resolveRepoFromHandles> {
    return resolveRepoFromHandles(this.repos, repoParam, this.preferredProjectPath);
  }

  // ─── Lazy LadybugDB Init ────────────────────────────────────────────

  private async ensureInitialized(repoId: string): Promise<void> {
    this.assertAvailable();
    const requestContext = getReadRequestContext();
    const preparation = requestContext?.repoId === repoId ? requestContext : undefined;
    return this.withRepoLock(repoId, () => {
      this.assertAvailable();
      const handle = this.repos.get(repoId);
      if (!handle) throw new Error(`Unknown repo: ${repoId}`);
      return ensureRepoInitialized({
        repoId,
        handle,
        initializedRepos: this.initializedRepos,
        reinitPromises: this.reinitPromises,
        lastStalenessCheck: this.lastStalenessCheck,
        isLbugReady,
        isLbugDbPathReady,
        initLbug,
        closeLbug,
        ...(preparation && Number.isFinite(preparation.deadline)
          ? { deadline: preparation.deadline }
          : {}),
        ...(preparation?.signal ? { signal: preparation.signal } : {}),
      });
    });
  }

  async ensureRepoInitialized(repoId: string): Promise<void> {
    return this.ensureInitialized(repoId);
  }

  /** Add a notice to a result from a tool that reads the committed graph directly. */
  async withCommittedGraphNotice<T>(result: T, repo: RepoHandle): Promise<T> {
    const notice = await committedGraphNotice(repo);
    if (!notice || !result || typeof result !== 'object' || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    const warnings = Array.isArray(record.warnings) ? record.warnings : [];
    return { ...record, warnings: [...warnings, notice] } as T;
  }

  private async parserDiagnostics(
    repo: RepoHandle,
    params: ParserDiagnosticsParams,
  ): Promise<Record<string, unknown>> {
    const cursorState = params.cursor
      ? decodeParserDiagnosticsCursor(params.cursor, {
          source: params.source,
          kind: params.diagnostic_kind,
          limit: params.limit,
        })
      : undefined;
    const source = params.source ?? cursorState?.source ?? 'committed';
    const kind = params.diagnostic_kind ?? cursorState?.kind ?? 'all';
    const offset = cursorState?.offset ?? params.offset ?? 0;
    const limit = cursorState?.limit ?? params.limit ?? 50;
    let generation = params.generation ?? cursorState?.generation;
    let generationPath: string;
    let summary: unknown;
    let release: (() => Promise<void>) | undefined;

    const unavailable = async (reason: string): Promise<Record<string, unknown>> => {
      await release?.().catch(() => {});
      release = undefined;
      return {
        available: false,
        complete: false,
        source,
        generation: generation ?? null,
        reason,
        total: null,
        returned: 0,
        truncated: null,
        items: [],
      };
    };
    if (generation !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(generation)) {
      throw new Error('Invalid parser diagnostics generation id.');
    }
    if (
      (source !== 'committed' && source !== 'workspace-overlay') ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (offset > 0 && !generation && !cursorState) ||
      (cursorState !== undefined && params.offset !== undefined) ||
      (params.generation !== undefined &&
        cursorState &&
        params.generation !== cursorState.generation)
    ) {
      throw new Error('Invalid parser diagnostics page request.');
    }

    if (source === 'committed') {
      const generationsPath = path.join(repo.storagePath, 'generations');
      const rootStat = await fs.lstat(generationsPath).catch(() => null);
      if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
        return unavailable('generation_storage_unavailable');
      }
      const canonicalRoot = await fs.realpath(generationsPath);
      if (generation === undefined) {
        generation = (await resolveActiveIndexGeneration(repo.storagePath))?.generationId;
        if (!generation) return unavailable('no_published_generation');
      }
      generationPath = path.join(canonicalRoot, generation);
      if (path.dirname(generationPath) !== canonicalRoot) {
        throw new Error('Invalid parser diagnostics generation id.');
      }
      const generationStat = await fs.lstat(generationPath).catch(() => null);
      if (!generationStat?.isDirectory() || generationStat.isSymbolicLink()) {
        return unavailable('generation_not_retained');
      }
      try {
        const pin = await acquireIndexGenerationPin(path.join(generationPath, 'lbug'));
        release = pin.release;
        const expectedDatabase = path.join(await fs.realpath(generationPath), 'lbug');
        if (path.resolve(pin.dbPath) !== path.resolve(expectedDatabase)) {
          await release();
          release = undefined;
          return unavailable('generation_changed_during_read');
        }
      } catch {
        return unavailable('generation_not_retained');
      }
      const metaPath = path.join(generationPath, 'meta.json');
      const metaStat = await fs.lstat(metaPath).catch(() => null);
      if (!metaStat?.isFile() || metaStat.isSymbolicLink()) {
        return unavailable('generation_metadata_unavailable');
      }
      try {
        const meta = await readIndexGenerationMeta(generationPath);
        if (meta?.generationId !== generation) return unavailable('generation_metadata_mismatch');
        summary = meta.parserDiagnostics;
      } catch {
        return unavailable('generation_metadata_unavailable');
      }
    } else {
      const overlayPath = path.join(repo.storagePath, 'overlay');
      const overlayStat = await fs.lstat(overlayPath).catch(() => null);
      if (!overlayStat?.isDirectory() || overlayStat.isSymbolicLink()) {
        return unavailable('workspace_overlay_unavailable');
      }
      const canonicalOverlay = await fs.realpath(overlayPath);
      if (generation === undefined) {
        const currentPath = path.join(canonicalOverlay, 'CURRENT');
        const currentStat = await fs.lstat(currentPath).catch(() => null);
        if (!currentStat?.isFile() || currentStat.isSymbolicLink()) {
          return unavailable('workspace_overlay_unavailable');
        }
        generation = (await fs.readFile(currentPath, 'utf8')).trim();
      }
      if (!generation || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(generation)) {
        return unavailable('workspace_overlay_unavailable');
      }
      generationPath = path.join(canonicalOverlay, generation);
      if (path.dirname(generationPath) !== canonicalOverlay) {
        throw new Error('Invalid parser diagnostics generation id.');
      }
      const generationStat = await fs.lstat(generationPath).catch(() => null);
      if (!generationStat?.isDirectory() || generationStat.isSymbolicLink()) {
        return unavailable('generation_not_retained');
      }
      try {
        const pin = await acquireOverlayGenerationPin(generationPath);
        release = pin.release;
      } catch {
        return unavailable('generation_not_retained');
      }
      const basePath = path.join(generationPath, 'base.json');
      const baseStat = await fs.lstat(basePath).catch(() => null);
      if (!baseStat?.isFile() || baseStat.isSymbolicLink()) {
        return unavailable('generation_metadata_unavailable');
      }
      try {
        const base = JSON.parse(await fs.readFile(basePath, 'utf8')) as Record<string, unknown>;
        summary = base.parserDiagnostics;
      } catch {
        return unavailable('generation_metadata_unavailable');
      }
    }

    try {
      if (!generation) return await unavailable('generation_not_retained');
      if (!isValidParserDiagnosticsSummary(summary)) {
        return unavailable('complete_diagnostics_unavailable');
      }
      const page = await readParserDiagnosticsPage(generationPath, generation, summary, {
        source,
        kind,
        limit,
        ...(cursorState ? { cursor: params.cursor } : { offset }),
      });
      return { available: true, source, ...page };
    } catch (error) {
      if (error instanceof Error && /offset exceeds the total/.test(error.message)) throw error;
      return unavailable('diagnostic_data_incomplete_or_invalid');
    } finally {
      await release?.().catch(() => {});
    }
  }

  /** Committed-graph notice for a resource read, or undefined when nothing is uncommitted. */
  async committedGraphNoticeFor(repoParam?: string): Promise<string | undefined> {
    return committedGraphNotice(await this.resolveRepo(repoParam));
  }

  // ─── Public Getters ──────────────────────────────────────────────

  /**
   * Get context for a specific repo (or the single repo if only one).
   */
  getContext(repoId?: string): CodebaseContext | null {
    if (repoId && this.contextCache.has(repoId)) {
      return this.contextCache.get(repoId)!;
    }
    if (this.repos.size === 1) {
      return this.contextCache.values().next().value ?? null;
    }
    return null;
  }

  /**
   * List all registered repos with their metadata.
   * Re-reads the global registry so newly indexed repos are discovered
   * without restarting the MCP server.
   */
  async listRepos(options: { refresh?: boolean } = {}): Promise<ListReposResult> {
    this.assertAvailable();
    if (options.refresh !== false) {
      await this.init();
    }
    return [...this.repos.values()].map((h) => ({
      name: h.name,
      path: h.repoPath,
      indexedAt: h.indexedAt,
      lastCommit: h.lastCommit,
      stats: h.stats,
    }));
  }

  // ─── Tool Dispatch ───────────────────────────────────────────────

  async callTool(method: string, params: unknown): Promise<unknown> {
    return this.withOperation(async () => {
      if (hasToolCallTelemetryScope()) return this._callToolImpl(method, params);
      return withToolCallTelemetry(method, this.normalizeToolParams(params), async (scope) => {
        scope.setResponseSize(Buffer.byteLength(JSON.stringify(''), 'utf8'));
        const result = await this._callToolImpl(method, params);
        try {
          scope.setResponseSize(Buffer.byteLength(JSON.stringify(result ?? ''), 'utf8'));
        } catch {
          scope.setResponseSize(0);
        }
        return result;
      });
    });
  }

  private async _callToolImpl(method: string, params: unknown): Promise<unknown> {
    if (!KNOWN_METHODS.has(method) && !method.startsWith('group_')) {
      throw new Error(`Unknown tool method: ${method}`);
    }
    if (typeof params !== 'object' || params === null) {
      throw new Error(
        `MCP tool "${method}" requires an object params argument, got ${params === null ? 'null' : typeof params}`,
      );
    }
    const normalized = this.normalizeToolParams(params);

    const schema = TOOL_SCHEMAS[method];
    if (schema) {
      const validation = schema.loose().safeParse(normalized);
      if (!validation.success) {
        const issues = validation.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; ');
        throw new Error(`Invalid arguments for ${method}: ${issues}`);
      }
    }

    if (isRepoAgnosticToolName(method)) {
      return this.globalToolHandlers[method](normalized);
    }

    if (method.startsWith('group_')) {
      return this.handleGroupTool(method, normalized);
    }

    if (this.isGroupRepoDispatch(method, normalized)) {
      return this.callToolAtGroupRepo(method, normalized);
    }

    return this.dispatchRepoTool(method, normalized);
  }

  private normalizeToolParams(params: unknown): NormalizedToolParams {
    const normalized =
      params && typeof params === 'object' ? { ...(params as Record<string, unknown>) } : {};
    const nodeId = typeof normalized.nodeId === 'string' ? normalized.nodeId : undefined;
    if (nodeId) {
      normalized.uid ??= nodeId;
      normalized.target_uid ??= nodeId;
    }
    return normalized;
  }

  private isGroupRepoDispatch(method: string, params: NormalizedToolParams): boolean {
    if (method !== 'impact' && method !== 'query' && method !== 'context') return false;
    return typeof params.repo === 'string' && params.repo.startsWith('@');
  }

  private async dispatchRepoTool(method: string, params: NormalizedToolParams): Promise<unknown> {
    const repo = await this.resolveRepo(this.getRepoParam(params));
    const handler = Object.hasOwn(this.repoToolHandlers, method)
      ? this.repoToolHandlers[method]
      : undefined;
    if (!handler) throw new Error(`Unknown tool: ${method}`);
    const endUse = this.trackRepoUse(repo.id);
    try {
      return await this.dispatchTrackedRepoTool(repo, method, params, handler);
    } finally {
      endUse();
    }
  }

  private async retainWorkspaceWatch(repo: RepoHandle): Promise<void> {
    if (!this.watchWorkspace || !isAutomaticWorkspaceEnabled()) return;
    if (this.disposing) throw new Error('backend is shutting down');
    let pending = this.workspaceWatches.get(repo.id);
    if (!pending) {
      pending = acquireWorkspaceWatch(repo);
      this.workspaceWatches.set(repo.id, pending);
    }
    try {
      await pending;
    } catch (error) {
      if (this.workspaceWatches.get(repo.id) === pending) this.workspaceWatches.delete(repo.id);
      throw error;
    }
    if (this.disposing) throw new Error('backend is shutting down');
  }

  private async releaseWorkspaceWatch(repoId: string): Promise<void> {
    const pending = this.workspaceWatches.get(repoId);
    if (!pending) return;
    this.workspaceWatches.delete(repoId);
    await (await pending).release();
  }

  /** Admit a callback through the same prepared, pinned read scope as tool dispatch. */
  async withPreparedRepoRead<T>(
    repo: RepoHandle,
    options: {
      needsRelationships: boolean;
      wantsWorkspaceGraph?: boolean;
      readMode?: 'committed' | 'workspace';
    },
    operation: () => Promise<T>,
  ): Promise<T> {
    const endUse = this.trackRepoUse(repo.id);
    try {
      if (getReadRequestContext()?.repoId === repo.id) return await operation();
      if (options.readMode === 'committed') {
        const selected = await readActiveGenerationMeta(repo.storagePath);
        if (!selected.meta?.lastCommit || selected.authority === 'untrusted') {
          throw new Error(
            'Committed read unavailable: indexed commit identity is unknown. This index has no trusted commit (for example, it was built with analyze --skip-git); committed reads need an index built from a git commit. Run ontoindex analyze in a git checkout to enable them.',
          );
        }
        const databasePath =
          selected.activeGeneration?.lbugPath ?? path.join(repo.storagePath, 'lbug');
        const pin = await acquireIndexGenerationPin(databasePath);
        try {
          return await withPinnedGeneration(repo.id, pin.dbPath, () =>
            withCommittedRead(
              repo.id,
              selected.activeGeneration?.generationId ?? selected.meta!.lastCommit!,
              async () => {
                const snapshot = await getOverlaySnapshot(repo);
                return readRequestContext.run(
                  {
                    repoId: repo.id,
                    snapshot,
                    deadline: Infinity,
                    signal: this.operationContext.getStore()?.signal,
                    async release() {},
                  },
                  async () => {
                    const result = await operation();
                    if (!result || typeof result !== 'object' || Array.isArray(result)) {
                      throw new Error('Committed read requires a structured result.');
                    }
                    const provenance = selected.meta?.sourceProvenance?.kind ?? 'unknown';
                    return {
                      ...result,
                      readContext: {
                        mode: 'committed',
                        indexedCommit: selected.meta!.lastCommit,
                        generation: selected.activeGeneration?.generationId ?? null,
                        sourceProvenance: provenance,
                        workingTreeIncluded:
                          provenance === 'commit'
                            ? false
                            : provenance === 'working-tree'
                              ? true
                              : null,
                        excludedEvidence: [
                          ...(provenance !== 'working-tree' ? ['uncommitted source changes'] : []),
                          'manual overlays',
                          'live LSP references',
                        ],
                      },
                      warnings: [
                        ...(Array.isArray((result as any).warnings)
                          ? (result as any).warnings
                          : []),
                        provenance === 'commit'
                          ? 'Explicit committed-index read: uncommitted source changes and live enrichment are excluded.'
                          : 'Committed index provenance is not verified; working-tree bytes may be included.',
                      ],
                    } as T;
                  },
                );
              },
            ),
          );
        } finally {
          await pin.release();
        }
      }
      if (options.readMode === 'workspace' && !isAutomaticWorkspaceEnabled()) {
        throw workspacePreparationError(
          new WorkspacePreparationError('workspace_coverage_incomplete', undefined, undefined, {
            reason: 'automatic workspace is disabled (ONTOINDEX_AUTO_WORKSPACE)',
          }),
        );
      }
      const deadline = performance.now() + workspacePreparationDeadlineMs();
      const signal = this.operationContext.getStore()?.signal;
      let snapshot: OverlaySnapshot;
      try {
        snapshot = await prepareWorkspaceRead({
          repo,
          needsRelationships: options.readMode === 'workspace' || options.needsRelationships,
          wantsWorkspaceGraph: options.readMode === 'workspace' || options.wantsWorkspaceGraph,
          ...(options.readMode === 'workspace' ? { requireVerifiedBase: true } : {}),
          deadline,
          signal,
          beforeSnapshot: () => this.retainWorkspaceWatch(repo),
        });
      } catch (error) {
        throw workspacePreparationError(error);
      }
      let workspaceMeta: Awaited<ReturnType<typeof readActiveGenerationMeta>> | undefined;
      if (options.readMode === 'workspace') {
        workspaceMeta = await readActiveGenerationMeta(repo.storagePath);
        const graph =
          snapshot.usable &&
          snapshot.capability === 'workspace-graph' &&
          snapshot.coverage !== 'degraded' &&
          snapshot.uncoveredPaths.size === 0;
        const base =
          !snapshot.usable &&
          snapshot.dirtyPaths.size === 0 &&
          (snapshot.configPaths?.size ?? 0) === 0 &&
          snapshot.baseMatches === true &&
          (snapshot.baseProvenance === 'commit' || snapshot.baseVerified === true);
        if (!graph && !base) {
          throw workspacePreparationError(
            new WorkspacePreparationError('workspace_coverage_incomplete', undefined, undefined, {
              reason: snapshot.reason ?? 'workspace graph coverage is incomplete',
            }),
          );
        }
      }
      // withPinnedOverlay owns the actual generation lease and releases it on exit.
      // Keep the request hook idempotent for downstream preparation ownership.
      let released = false;
      const context: ReadRequestContext = {
        repoId: repo.id,
        snapshot,
        deadline,
        signal,
        async release() {
          if (released) return;
          released = true;
        },
      };
      try {
        return await readRequestContext.run(context, async () => {
          const runOperation = async () => {
            const result = await operation();
            if (options.readMode !== 'workspace') return result;
            if (!result || typeof result !== 'object' || Array.isArray(result)) {
              throw new Error('Workspace read requires a structured result.');
            }
            const sourceManifest = workspaceMeta?.meta?.sourceManifest;
            const coverage = snapshot.usable ? snapshot.coverage : sourceManifest?.coverage;
            const parserEvidence = workspaceMeta?.meta?.parserEvidence;
            const validParserEvidence = isValidParserEvidence(parserEvidence);
            const parseErrorPathCount = snapshot.usable
              ? snapshot.parseErrorPaths.size
              : validParserEvidence
                ? parserEvidence!.parseErrorCount
                : null;
            const parseErrorPaths = snapshot.usable
              ? [...snapshot.parseErrorPaths]
              : validParserEvidence
                ? [...new Set(parserEvidence!.parseErrorFiles)]
                : [];
            const sampledParseErrorPaths = parseErrorPaths.sort().slice(0, 10);
            const parseErrorPathSample = sampledParseErrorPaths.map(truncatePathSample);
            const partial =
              parseErrorPathCount === null ||
              parseErrorPathCount > 0 ||
              (!snapshot.usable && parserEvidence?.truncated === true) ||
              coverage !== 'complete';
            return {
              ...result,
              readContext: {
                mode: 'workspace',
                workingTreeIncluded: true,
                source: snapshot.usable ? 'workspace-graph' : 'base',
                generation: snapshot.usable
                  ? (snapshot.generation ?? null)
                  : (workspaceMeta?.activeGeneration?.generationId ?? null),
                baseCommit: snapshot.baseCommit ?? null,
                inputDigest: snapshot.usable
                  ? (snapshot.manifestDigest ?? null)
                  : sourceManifest
                    ? sourceManifestDigest(sourceManifest)
                    : null,
                semanticCoverage: partial ? 'partial' : 'complete',
                parseErrorPathCount,
                parseErrorPathSample,
                parseErrorPathSampleTruncated:
                  parseErrorPathCount === null
                    ? null
                    : parseErrorPathCount > parseErrorPathSample.length ||
                      sampledParseErrorPaths.some(
                        (file, index) => file !== parseErrorPathSample[index],
                      ) ||
                      (!snapshot.usable && parserEvidence?.truncated === true),
              },
              ...(partial
                ? {
                    warnings: [
                      ...(Array.isArray((result as any).warnings) ? (result as any).warnings : []),
                      'Negative lookups and impact completeness are not authoritative because semantic coverage is partial.',
                    ],
                  }
                : {}),
            } as T;
          };
          if (!snapshot.usable) {
            if (options.readMode !== 'workspace') return runOperation();
            if (
              (workspaceMeta?.activeGeneration?.generationId ?? null) !==
              (snapshot.baseGenerationId ?? null)
            ) {
              throw workspacePreparationError(
                new WorkspacePreparationError(
                  'workspace_coverage_incomplete',
                  undefined,
                  undefined,
                  { reason: 'index generation changed during preparation; retry' },
                ),
              );
            }
            const pin = await acquireIndexGenerationPin(
              workspaceMeta?.activeGeneration?.lbugPath ?? path.join(repo.storagePath, 'lbug'),
            );
            try {
              const result = await withPinnedGeneration(repo.id, pin.dbPath, () =>
                withPinnedBaseSnapshot(repo.id, snapshot, runOperation),
              );
              if (snapshot.baseVerifiedDirty) {
                const current = await readActiveGenerationMeta(repo.storagePath);
                if (
                  (current.activeGeneration?.generationId ?? null) !== snapshot.baseGenerationId ||
                  !(await verifyWorkspaceBaseManifest(repo, snapshot.baseGenerationId ?? null))
                ) {
                  throw workspacePreparationError(
                    new WorkspacePreparationError(
                      'workspace_coverage_incomplete',
                      undefined,
                      undefined,
                      { reason: 'workspace inputs or index generation changed during read; retry' },
                    ),
                  );
                }
              }
              return result;
            } finally {
              await pin.release();
            }
          }
          let enteredHandler = false;
          try {
            return await withPinnedOverlay(repo, snapshot, () => {
              enteredHandler = true;
              return runOperation();
            });
          } catch (error) {
            if (
              !enteredHandler &&
              (error instanceof LbugOpenError ||
                errorMessage(error).includes('overlay generation no longer available'))
            ) {
              throw workspacePreparationError(error);
            }
            throw error;
          }
        });
      } finally {
        await context.release();
      }
    } finally {
      endUse();
    }
  }

  private async dispatchTrackedRepoTool(
    repo: RepoHandle,
    method: string,
    params: NormalizedToolParams,
    handler: RepoToolHandler,
  ): Promise<unknown> {
    const invoke = () => handler(repo, params);
    let preparationNote: string | undefined;
    const metadataOnlyReadiness =
      method === 'docs' && (params.action === undefined || params.action === 'readiness');
    const refreshWarning =
      UNGATED_REPO_TOOLS.has(method) ||
      metadataOnlyReadiness ||
      /(?:analyze|ensure_fresh)/.test(method)
        ? Promise.resolve(undefined)
        : new Promise<string | undefined>((resolve) => {
            const timer = setTimeout(() => resolve(undefined), 1500);
            void maybeScheduleAutoRefresh(repo).then((warning) => {
              clearTimeout(timer);
              resolve(warning);
            });
          });
    let committedFallbackNote: string | undefined;
    let result: unknown;
    if (UNGATED_REPO_TOOLS.has(method) || metadataOnlyReadiness) {
      result = await invoke();
    } else {
      try {
        result = await this.withPreparedRepoRead(
          repo,
          {
            needsRelationships: RELATIONSHIP_TOOLS.has(method),
            wantsWorkspaceGraph: WORKSPACE_GRAPH_TOOLS.has(method),
            ...(SYMBOL_OVERLAY_FALLBACK_TOOLS.has(method) && isAutomaticWorkspaceEnabled()
              ? { readMode: 'workspace' as const }
              : {}),
          },
          async () => {
            preparationNote = getReadRequestContext()?.snapshot.preparationNote;
            return invoke();
          },
        );
      } catch (error) {
        // A refused working-tree graph (too large, or busy/slow while a refresh is
        // scheduled) must not block navigation: answer from the labelled committed index.
        const code = (error as { code?: unknown }).code;
        if (
          !COMMITTED_FALLBACK_CODES.has(code as string) ||
          (code !== 'workspace_too_large' && (await refreshWarning) === undefined)
        ) {
          throw error;
        }
        // Search only prefers the graph: the symbols overlay has no repository-size gate
        // and still covers bounded dirty edits, so try it before the committed index.
        if (code === 'workspace_too_large' && SYMBOL_OVERLAY_FALLBACK_TOOLS.has(method)) {
          let overlayReady = false;
          try {
            result = await this.withPreparedRepoRead(
              repo,
              { needsRelationships: false },
              async () => {
                overlayReady = true;
                const snapshot = getReadRequestContext()?.snapshot;
                const overlayResult = await invoke();
                if (
                  !overlayResult ||
                  typeof overlayResult !== 'object' ||
                  Array.isArray(overlayResult)
                ) {
                  return overlayResult;
                }
                const uncoveredPaths = [...(snapshot?.uncoveredPaths ?? [])].sort();
                const uncoveredPathSample = uncoveredPaths.slice(0, 10).map(truncatePathSample);
                return {
                  ...overlayResult,
                  readContext: {
                    mode: 'workspace',
                    source: 'symbols-overlay',
                    semanticCoverage: 'partial',
                    workingTreeIncluded: true,
                    indexedCommit: snapshot?.baseCommit ?? null,
                    generation: snapshot?.generation ?? null,
                    excludedEvidence: [
                      'working-tree relationships',
                      ...((snapshot?.uncoveredPaths.size ?? 0) > 0
                        ? ['uncovered dirty paths']
                        : []),
                    ],
                    uncoveredPathCount: snapshot?.uncoveredPaths.size ?? 0,
                    uncoveredPathSample,
                    uncoveredPathSampleTruncated:
                      uncoveredPaths.length > 10 ||
                      uncoveredPaths.some((file) => file.length > 256),
                  },
                };
              },
            );
            committedFallbackNote = `Working-tree graph unavailable (${code}); answered from the committed index plus the uncommitted-symbols overlay. Ranking omits working-tree relationships.`;
          } catch (overlayError) {
            // Only an unavailable overlay (too many or unsupported dirty edits) falls back;
            // a failure of the search itself is reported as is.
            if (overlayReady) throw overlayError;
          }
        }
        if (committedFallbackNote === undefined) {
          const dirtyNote = await describeUncoveredDirtyPaths(repo);
          try {
            result = await this.withPreparedRepoRead(
              repo,
              { needsRelationships: RELATIONSHIP_TOOLS.has(method), readMode: 'committed' },
              invoke,
            );
          } catch {
            // No trustworthy committed index either: report the original refusal.
            throw error;
          }
          const refreshing = (await refreshWarning) !== undefined;
          committedFallbackNote = `Working-tree ${code === 'workspace_too_large' ? 'graph' : 'read'} unavailable (${code}); answered from the committed index${refreshing ? ' while it refreshes' : ''} (see readContext.indexedCommit).${dirtyNote} Verify uncommitted and newly committed code from source.`;
          if (code === 'workspace_too_large' && RELATIONSHIP_TOOLS.has(method)) {
            const note = await new Promise<string | undefined>((resolve) => {
              const timer = setTimeout(() => resolve(undefined), 1500);
              void maybeScheduleWorkspacePrebuild(repo)
                .catch(() => undefined)
                .then((warning) => {
                  clearTimeout(timer);
                  resolve(warning);
                });
            });
            if (note) committedFallbackNote += ` ${note}`;
          }
        }
      }
    }
    const autoRefreshNote = await refreshWarning;
    const notes = [preparationNote, autoRefreshNote, committedFallbackNote].filter(
      (note) => note !== undefined,
    );
    if (notes.length && isObjectResponse(result)) {
      const existing = (result as { warnings?: unknown }).warnings;
      result = {
        ...(result as Record<string, unknown>),
        warnings: [...(Array.isArray(existing) ? existing : []), ...notes],
      };
    }
    if (method !== 'query' && method !== 'context' && method !== 'impact') {
      return isObjectResponse(result) ? attachRepoScopeIdentity(result, repo) : result;
    }
    const warnings = await loadIndexCapabilityWarnings(repo.storagePath);
    const enriched = appendIndexCapabilityWarnings(result, warnings);
    return isObjectResponse(enriched) ? attachRepoScopeIdentity(enriched, repo) : enriched;
  }

  private async readLocalEnrichmentMetadata(
    repo: RepoHandle,
    options: LocalEnrichmentConsumptionOptions = {},
  ): Promise<LocalEnrichmentMetadata> {
    const recordStatusCounts = emptyEnrichmentRecordStatusCounts();
    const requests = emptyEnrichmentRequestCounts();
    const storePath = getSidecarStorePath(repo.storagePath);

    try {
      await fs.access(storePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return {
          used: false,
          status: 'error',
          error: errorMessage(error),
          recordStatusCounts,
          requests,
          lock: null,
        };
      }
      return {
        used: false,
        status: 'unavailable',
        reason: 'missing-store',
        recordStatusCounts,
        requests,
        lock: null,
      };
    }

    try {
      const state = await loadSidecarStoreState(storePath);
      for (const record of state.enrichments) {
        recordStatusCounts[record.status] += 1;
      }
      for (const request of state.requests) {
        if (request.status === 'queued' || request.status === 'running') {
          requests[request.status] += 1;
        }
      }
      const base = {
        used: false,
        status: 'available',
        recordStatusCounts,
        requests,
        lock: state.lock
          ? {
              ownerId: state.lock.ownerId,
              heartbeatAt: state.lock.heartbeatAt,
            }
          : null,
      } satisfies LocalEnrichmentMetadata;

      if (options.consumeFacts !== true) return base;

      const sourceIndexId = this.inferCurrentEnrichmentSourceIndexId(repo, state);
      if (sourceIndexId === undefined) return base;

      const snapshots = new Map<string, EnrichmentSnapshot>();
      const allFacts: EnrichmentFact[] = [];
      const markdownEntries: MarkdownContextFactEntry[] = [];
      const passiveCandidates: PassiveGraphFactCandidate[] = [];
      const seenPassiveCandidates = new Set<string>();
      const allVisibleRecords: ReturnType<typeof consumeEnrichmentFacts>['visibleRecords'] = [];
      const summary: ReturnType<typeof consumeEnrichmentFacts>['summary'] = {
        visibleRecordCount: 0,
        usedRecordCount: 0,
        usedFactCount: 0,
        rejectedRecordCount: 0,
        partialRecordCount: 0,
        rejectionReasons: {},
      };
      const passiveSelectionSummary: ReturnType<typeof selectPassiveFactCandidates>['summary'] = {
        candidateCount: 0,
        rejectedRecordCount: 0,
        rejectionReasons: {},
      };

      for (const record of state.enrichments) {
        const snapshotKey = `${record.filePath}\0${record.fileHash}`;
        let snapshot = snapshots.get(snapshotKey);
        if (!snapshot) {
          snapshot = {
            sourceIndexId,
            sourceCommitHash: repo.lastCommit,
            schemaVersion: record.schemaVersion,
            analyzerVersion: record.analyzerVersion,
            filePath: record.filePath,
            fileHash: record.fileHash,
          };
          snapshots.set(snapshotKey, snapshot);
        }

        if (options.includePassiveRelatedFacts === true) {
          for (const target of options.passiveTargets ?? []) {
            const selected = selectPassiveFactCandidates([record], snapshot, target, {
              allowLowConfidence: options.allowLowConfidence === true,
            });
            for (const candidate of selected.candidates) {
              const key = passiveCandidateKey(candidate);
              if (!seenPassiveCandidates.has(key)) {
                seenPassiveCandidates.add(key);
                passiveCandidates.push(candidate);
              }
            }
            passiveSelectionSummary.candidateCount += selected.summary.candidateCount;
            passiveSelectionSummary.rejectedRecordCount += selected.summary.rejectedRecordCount;
            for (const [reason, count] of Object.entries(selected.summary.rejectionReasons)) {
              passiveSelectionSummary.rejectionReasons[
                reason as keyof typeof passiveSelectionSummary.rejectionReasons
              ] =
                (passiveSelectionSummary.rejectionReasons[
                  reason as keyof typeof passiveSelectionSummary.rejectionReasons
                ] ?? 0) + count;
            }
          }
        }

        const consumed = consumeEnrichmentFacts([record], snapshot, {
          consumeFacts: true,
          allowLowConfidence: options.allowLowConfidence === true,
          allowSafetyCriticalImpact: options.allowSafetyCriticalImpact === true,
          safety: options.safetyCriticalImpact === true ? 'safety-critical-impact' : 'standard',
        });

        for (const usedRecord of consumed.usedRecords) {
          const source = createMarkdownDocsEvidenceSource(
            usedRecord.record,
            usedRecord.decision,
            undefined,
            options.retrievalPolicy,
          );
          for (const fact of usedRecord.facts) {
            if (isMarkdownDocumentFact(fact)) markdownEntries.push({ fact, source });
          }
        }
        for (const rejectedRecord of consumed.rejectedRecords) {
          if (!shouldIncludeDegradedMarkdownRecord(rejectedRecord.record, rejectedRecord.reason))
            continue;
          const source = createMarkdownDocsEvidenceSource(
            rejectedRecord.record,
            rejectedRecord.decision,
            rejectedRecord.reason,
            options.retrievalPolicy,
          );
          for (const fact of rejectedRecord.record.records) {
            if (isMarkdownDocumentFact(fact)) markdownEntries.push({ fact, source });
          }
        }

        allFacts.push(...consumed.facts);
        allVisibleRecords.push(...consumed.visibleRecords);
        summary.visibleRecordCount += consumed.summary.visibleRecordCount;
        summary.usedRecordCount += consumed.summary.usedRecordCount;
        summary.usedFactCount += consumed.summary.usedFactCount;
        summary.rejectedRecordCount += consumed.summary.rejectedRecordCount;
        summary.partialRecordCount += consumed.summary.partialRecordCount;
        for (const [reason, count] of Object.entries(consumed.summary.rejectionReasons)) {
          summary.rejectionReasons[reason as keyof typeof summary.rejectionReasons] =
            (summary.rejectionReasons[reason as keyof typeof summary.rejectionReasons] ?? 0) +
            count;
        }
      }

      passiveSelectionSummary.candidateCount = passiveCandidates.length;
      const passiveExpansion =
        options.includePassiveRelatedFacts === true
          ? expandPassiveGraph(options.primaryResults ?? [], passiveCandidates, {
              topK: 5,
              maxDepth: 1,
              allowedIdentityTypes: ['symbol', 'file', 'process', 'cluster'],
              snapshot:
                snapshots.values().next().value ??
                ({
                  sourceIndexId,
                  sourceCommitHash: repo.lastCommit,
                  filePath: '',
                  fileHash: '',
                } satisfies EnrichmentSnapshot),
            })
          : undefined;
      const markdownContext =
        options.includeMarkdownContext === true
          ? extractMarkdownContextMetadata(markdownEntries, {
              query: options.query,
              includePpr: options.includeMarkdownPpr,
              retrievalPolicy: options.retrievalPolicy,
            })
          : undefined;
      let mentionResolution: MentionResolutionSummary | undefined;
      let mentionTargets: Extract<
        LocalEnrichmentConsumptionMetadata,
        { factConsumption: unknown }
      >['mentionTargets'];
      if (markdownContext) {
        mentionTargets = {};
        mentionResolution = { status: 'ok', lookups: 0 };
        try {
          const mentionEvidence = markdownContext.relatedChunks
            .filter((chunk) => !chunk.degradedReasons?.length)
            .flatMap((chunk) => chunk.evidence ?? [])
            .filter(
              (evidence) =>
                evidence.kind === 'markdown-code-mention' && typeof evidence.mention === 'string',
            );
          if (mentionEvidence.length > 0) {
            const { resolutions, summary } = await resolveMentionTexts(
              mentionEvidence.map((evidence) => evidence.mention!),
              new LbugGraphIdentityProvider({ repoId: repo.id }),
            );
            mentionResolution = summary;
            const returnedMentions = new Set(mentionEvidence.map((evidence) => evidence.mention!));
            mentionTargets = Object.fromEntries(
              [...resolutions].flatMap(([text, resolution]) =>
                returnedMentions.has(text) && resolution.status !== 'unresolved'
                  ? [[text, { ...resolution, status: resolution.status }]]
                  : [],
              ),
            );
          }
        } catch {
          mentionResolution = { status: 'skipped', lookups: 0, reason: 'error' };
        }
      }
      const retrievalPolicyMetadata = options.retrievalPolicy
        ? createRetrievalPolicyMetadata(options.retrievalPolicy, markdownContext)
        : undefined;
      const explanation: LocalEnrichmentExplanation | undefined =
        passiveExpansion || markdownContext
          ? {
              retrievers: [
                ...(passiveExpansion?.explanation.retrievers ?? []),
                ...(markdownContext?.explanation.retrievers ?? []),
              ],
            }
          : undefined;
      const returnedMarkdownDocPaths = new Set(
        markdownContext?.relatedChunks.map((chunk) => chunk.docPath),
      );
      const visibleRecords = markdownContext
        ? allVisibleRecords.filter(
            (record) =>
              record.analyzerId !== MARKDOWN_DOCUMENT_ANALYZER_ID ||
              returnedMarkdownDocPaths.has(record.filePath),
          )
        : allVisibleRecords;
      const { facts, omittedByChunkCap } = markdownContext
        ? boundMarkdownFacts(allFacts, markdownContext.relatedChunks)
        : { facts: allFacts, omittedByChunkCap: 0 };

      return {
        ...base,
        used: allFacts.length > 0,
        factConsumption: summary,
        visibleRecords,
        facts,
        ...(markdownContext && {
          mentionResolution,
          mentionTargets,
          factsBound: {
            perChunkKindLimit: MAX_MARKDOWN_FACTS_PER_CHUNK_KIND,
            omittedByChunkCap,
            totalFactCount: allFacts.length,
            totalVisibleRecordCount: allVisibleRecords.length,
            truncated:
              facts.length < allFacts.length || visibleRecords.length < allVisibleRecords.length,
          },
        }),
        ...(passiveExpansion && {
          relatedFacts: passiveExpansion.relatedFacts,
          relatedSymbols: addPolicyPathReasons(
            passiveExpansion.relatedSymbols,
            options.retrievalPolicy,
          ),
          relatedIdentities: addPolicyPathReasons(
            passiveExpansion.relatedIdentities,
            options.retrievalPolicy,
          ),
          summary: {
            passiveFactSelection: passiveSelectionSummary,
            passiveGraphExpansion: passiveExpansion.summary,
          },
        }),
        ...(markdownContext && {
          relatedDocs: markdownContext.relatedDocs,
          relatedChunks: markdownContext.relatedChunks,
          ...(markdownContext.markdownPpr && { markdownPpr: markdownContext.markdownPpr }),
          docsEvidence: markdownContext.docsEvidence,
        }),
        ...(retrievalPolicyMetadata && { retrievalPolicy: retrievalPolicyMetadata }),
        ...(explanation && { explanation }),
      };
    } catch (error) {
      return {
        used: false,
        status: 'error',
        error: errorMessage(error),
        recordStatusCounts,
        requests,
        lock: null,
      };
    }
  }

  private inferCurrentEnrichmentSourceIndexId(
    repo: RepoHandle,
    state: Awaited<ReturnType<typeof loadSidecarStoreState>>,
  ): string | undefined {
    if (state.lock?.sourceIndexId) return state.lock.sourceIndexId;
    const activeRequest = state.requests.find(
      (request) => request.status === 'queued' || request.status === 'running',
    );
    if (activeRequest) return activeRequest.sourceIndexId;
    const currentRecord = state.enrichments.find(
      (record) =>
        record.sourceCommitHash === repo.lastCommit &&
        (record.status === 'complete' || record.status === 'partial'),
    );
    return currentRecord?.sourceIndexId;
  }

  private async withLocalEnrichmentMetadata<T>(
    repo: RepoHandle,
    result: T,
    options: LocalEnrichmentConsumptionOptions = {},
  ): Promise<T> {
    if (!isObjectResponse(result)) return result;
    const metadata = await this.readLocalEnrichmentMetadata(repo, options);
    const enrichment =
      options.consumeFacts === true
        ? metadata
        : {
            used: false,
            status: metadata.status,
            ...(metadata.status === 'unavailable' ? { reason: metadata.reason } : {}),
            ...(metadata.status === 'error' ? { reason: metadata.error } : {}),
          };
    return {
      ...result,
      enrichment,
    } as T;
  }

  private getRepoParam(params: NormalizedToolParams): string | undefined {
    return typeof params.repo === 'string' ? params.repo : undefined;
  }

  // ─── Tool Implementations ────────────────────────────────────────

  /**
   * Query tool — process-grouped search.
   *
   * 1. Hybrid search (BM25 + semantic) to find matching symbols
   * 2. Trace each match to its process(es) via STEP_IN_PROCESS
   * 3. Group by process, rank by aggregate relevance + internal cluster cohesion
   * 4. Return: { processes, process_symbols, definitions }
   */
  private async query(
    repo: RepoHandle,
    params: {
      query: string;
      task_context?: string;
      goal?: string;
      limit?: number;
      max_symbols?: number;
      include_content?: boolean;
      consume_enrichment_facts?: boolean;
      include_passive_related_facts?: boolean;
      include_markdown_context?: boolean;
      include_markdown_ppr?: boolean;
      allow_low_confidence?: boolean;
      retrieval_policy?: string;
    },
  ): Promise<QueryResult> {
    return (await attachWorkspaceSearchWarning(
      await this.queryUnwarned(repo, params),
      params as unknown as Record<string, unknown>,
      repo.id,
    )) as QueryResult;
  }

  private async queryUnwarned(
    repo: RepoHandle,
    params: Parameters<LocalBackend['query']>[1],
  ): Promise<QueryResult> {
    await this.ensureInitialized(repo.id);
    const result = await queryImpl(repo as any, params);
    const retrievalPolicy = resolveRetrievalPolicy(params.retrieval_policy);
    const enriched = await this.withLocalEnrichmentMetadata(repo, result, {
      query: params.query,
      consumeFacts:
        params.consume_enrichment_facts === true || retrievalPolicy?.docsExpansion === true,
      includePassiveRelatedFacts:
        retrievalPolicy?.passiveExpansion === true ||
        (params.consume_enrichment_facts === true && params.include_passive_related_facts === true),
      includeMarkdownContext:
        retrievalPolicy?.docsExpansion === true ||
        (params.consume_enrichment_facts === true &&
          params.include_passive_related_facts === true &&
          params.include_markdown_context === true),
      includeMarkdownPpr:
        params.consume_enrichment_facts === true &&
        params.include_passive_related_facts === true &&
        params.include_markdown_context === true &&
        params.include_markdown_ppr === true,
      allowLowConfidence: params.allow_low_confidence,
      passiveTargets: passiveTargetsFromQueryResult(result),
      primaryResults: primaryResultsFromQueryResult(result),
      retrievalPolicy,
    });
    const enrichedRecord: Record<string, unknown> | undefined = isObjectResponse(enriched)
      ? enriched
      : undefined;
    const enrichmentValue = enrichedRecord?.enrichment;
    const enrichment = isObjectResponse(enrichmentValue) ? enrichmentValue : undefined;
    if (
      retrievalPolicy ||
      (params.consume_enrichment_facts === true && params.include_passive_related_facts === true)
    ) {
      return attachRetrievalPolicyMetadata(
        {
          ...enriched,
          explanation: enrichment?.explanation,
        } as unknown as QueryResult,
        enrichment,
        retrievalPolicy,
      );
    }
    return enriched;
  }

  async executeCypher(repoName: string, query: string): Promise<CypherQueryResult> {
    return this.withOperation(async () => {
      const repo = await this.resolveRepo(repoName);
      await this.ensureInitialized(repo.id);
      return queryCypher(repo, { query });
    });
  }

  private async overview(
    repo: RepoHandle,
    params: { showClusters?: boolean; showProcesses?: boolean; limit?: number },
  ): Promise<OverviewResult> {
    await this.ensureInitialized(repo.id);

    const limit = normalizeLimit(params.limit, 20);
    const result: OverviewResult = {
      repo: repo.name,
      repoPath: repo.repoPath,
      stats: repo.stats,
      indexedAt: repo.indexedAt,
      lastCommit: repo.lastCommit,
    };

    if (params.showClusters !== false) {
      result.clusters = (await queryClustersImpl(repo, limit)).clusters;
    }

    if (params.showProcesses !== false) {
      result.processes = (await queryProcessesImpl(repo, limit)).processes;
    }

    return result;
  }

  /**
   * Context tool — 360-degree symbol view with categorized refs.
   * Disambiguation (ranked) when multiple symbols share a name.
   * UID-based direct lookup. No cluster in output.
   */
  private async context(
    repo: RepoHandle,
    params: {
      name?: string;
      uid?: string;
      file_path?: string;
      kind?: string;
      include_content?: boolean;
      consume_enrichment_facts?: boolean;
      include_passive_related_facts?: boolean;
      include_markdown_context?: boolean;
      include_markdown_ppr?: boolean;
      allow_low_confidence?: boolean;
      retrieval_policy?: string;
      neighborhood_mode?: ContextParams['neighborhood_mode'];
      depth?: number;
      limit?: number;
      maxCandidates?: number;
      route?: string;
      process_id?: string;
      requirement_id?: string;
      api_doc_id?: string;
      doc_path?: string;
    },
  ): Promise<ContextResult> {
    if (params.file_path) canonicalize(repo.repoPath, params.file_path);
    await this.ensureInitialized(repo.id);
    if (params.neighborhood_mode) {
      return runContextNeighborhood(repo, params) as Promise<ContextResult>;
    }
    const result = await contextImpl(repo, params);
    const retrievalPolicy = resolveRetrievalPolicy(params.retrieval_policy);
    const enriched = await this.withLocalEnrichmentMetadata(repo, result, {
      consumeFacts:
        params.consume_enrichment_facts === true || retrievalPolicy?.docsExpansion === true,
      includePassiveRelatedFacts:
        retrievalPolicy?.passiveExpansion === true ||
        (params.consume_enrichment_facts === true && params.include_passive_related_facts === true),
      includeMarkdownContext:
        retrievalPolicy?.docsExpansion === true ||
        (params.consume_enrichment_facts === true &&
          params.include_passive_related_facts === true &&
          params.include_markdown_context === true),
      includeMarkdownPpr:
        params.consume_enrichment_facts === true &&
        params.include_passive_related_facts === true &&
        params.include_markdown_context === true &&
        params.include_markdown_ppr === true,
      allowLowConfidence: params.allow_low_confidence,
      passiveTargets: passiveTargetsFromContextResult(result as ContextResult),
      primaryResults: primaryResultsFromContextResult(result as ContextResult),
      retrievalPolicy,
    });
    const enrichedRecord: Record<string, unknown> | undefined = isObjectResponse(enriched)
      ? enriched
      : undefined;
    const enrichmentValue = enrichedRecord?.enrichment;
    const enrichment = isObjectResponse(enrichmentValue) ? enrichmentValue : undefined;
    if (
      retrievalPolicy ||
      (params.consume_enrichment_facts === true && params.include_passive_related_facts === true)
    ) {
      return attachRetrievalPolicyMetadata(
        {
          ...(enriched as Record<string, unknown>),
          explanation: enrichment?.explanation,
        } as unknown as ContextResult,
        enrichment,
        retrievalPolicy,
      );
    }
    return enriched;
  }

  /**
   * Rename tool — multi-file coordinated rename using graph + text search.
   * Graph refs are tagged "graph" (high confidence).
   * Additional refs found via text search are tagged "text_search" (lower confidence).
   */
  private async rename(
    repo: RepoHandle,
    params: {
      symbol_name?: string;
      symbol_uid?: string;
      new_name: string;
      file_path?: string;
      dry_run?: boolean;
      confirm?: boolean;
    },
  ): Promise<RenameResult> {
    if (params.file_path) canonicalize(repo.repoPath, params.file_path);
    await this.ensureInitialized(repo.id);
    return renameSymbol(
      repo,
      params,
      (name, uid, filePath) =>
        this.context(repo, {
          name,
          uid,
          file_path: filePath,
        }) as Promise<RenameLookupResult>,
      { confirmWrites: this.confirmWrites },
    );
  }

  /**
   * rename_symbol — UID-anchored rename. Resolves symbol by UID then delegates
   * to the same renameSymbol engine as `rename`, guaranteeing zero-ambiguity.
   */
  private async renameByUid(
    repo: RepoHandle,
    params: {
      uid: string;
      new_name: string;
      dry_run?: boolean;
      confirm?: boolean;
    },
  ): Promise<RenameResult> {
    await this.ensureInitialized(repo.id);
    return renameSymbol(
      repo,
      {
        symbol_uid: params.uid,
        new_name: params.new_name,
        dry_run: params.dry_run,
        confirm: params.confirm,
      },
      (name, uid, filePath) =>
        this.context(repo, { name, uid, file_path: filePath }) as Promise<RenameLookupResult>,
      { confirmWrites: this.confirmWrites },
    );
  }

  private async impact(
    repo: RepoHandle,
    params: {
      target: string;
      target_uid?: string;
      file_path?: string;
      kind?: string;
      direction: 'upstream' | 'downstream';
      maxDepth?: number;
      relationTypes?: string[];
      includeTests?: boolean;
      minConfidence?: number;
      consume_enrichment_facts?: boolean;
      allow_low_confidence?: boolean;
      allow_safety_critical_enrichment?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<ImpactResult> {
    if (params.file_path) canonicalize(repo.repoPath, params.file_path);
    await this.ensureInitialized(repo.id);
    return this.withLocalEnrichmentMetadata(repo, await runImpact(repo, params), {
      consumeFacts: params.consume_enrichment_facts,
      allowLowConfidence: params.allow_low_confidence,
      allowSafetyCriticalImpact: params.allow_safety_critical_enrichment,
      safetyCriticalImpact: true,
    });
  }

  /**
   * UID-based impact for cross-repo fan-out. Same result shape as `impact`.
   * Returns null if the repo is unknown, the UID is missing, or analysis fails.
   * Classified resource failures throw their original error for cross-repo fan-out.
   */
  async impactByUid(
    repoId: string,
    uid: string,
    direction: string,
    opts: {
      maxDepth: number;
      relationTypes: string[];
      minConfidence: number;
      includeTests: boolean;
      signal?: AbortSignal;
    },
  ): Promise<ImpactByUidResult | null> {
    const rethrowResourceFailure = (error: unknown): void => {
      let cause = error;
      let resource: unknown;
      // Preparation and native-open wrappers retain causes. Bound work and cycles.
      for (let depth = 0; depth < 8; depth++) {
        if (classifyLbugOpenError(cause) === 'resource') resource = cause;
        if (typeof cause !== 'object' || cause === null || !('cause' in cause)) break;
        try {
          cause = cause.cause;
        } catch {
          break;
        }
      }
      if (resource !== undefined) throw resource;
    };
    try {
      this.throwIfInitAborted(opts.signal);
      await this.init();
      this.throwIfInitAborted(opts.signal);
      await this.ensureInitialized(repoId);
      this.throwIfInitAborted(opts.signal);
    } catch (error) {
      rethrowResourceFailure(error);
      this.throwIfInitAborted(opts.signal);
      if (error instanceof Error && error.name === 'AbortError') throw error;
      return null;
    }

    const repo = this.repos.get(repoId);
    if (!repo) return null;
    if (isAutomaticWorkspaceEnabled()) {
      // Same gate and pinned workspace generation as the public `impact` tool.
      try {
        const routed = (await this.dispatchRepoTool('impact', {
          repo: repoId,
          target: uid,
          target_uid: uid,
          direction: direction === 'downstream' ? 'downstream' : 'upstream',
          maxDepth: opts.maxDepth,
          relationTypes: opts.relationTypes,
          minConfidence: opts.minConfidence,
          includeTests: opts.includeTests,
          ...(opts.signal ? { signal: opts.signal } : {}),
        })) as Record<string, unknown> | null;
        if (!routed || 'error' in routed || routed.status === 'ambiguous') {
          this.throwIfInitAborted(opts.signal);
          return null;
        }
        if (opts.signal?.aborted) {
          const rawCounts = routed.rawCounts as { riskReasons?: string[] } | undefined;
          return {
            ...routed,
            risk: 'UNKNOWN',
            partial: true,
            traversalComplete: false,
            warnings: [
              ...(Array.isArray(routed.warnings) ? routed.warnings : []),
              'Impact analysis aborted: routed analysis cancelled',
            ],
            ...(rawCounts
              ? {
                  rawCounts: {
                    ...rawCounts,
                    riskReasons: [
                      ...new Set([...(rawCounts.riskReasons ?? []), 'traversal_partial']),
                    ],
                  },
                }
              : {}),
          } as unknown as ImpactByUidResult;
        }
        return routed as unknown as ImpactByUidResult;
      } catch (error) {
        rethrowResourceFailure(error);
        this.throwIfInitAborted(opts.signal);
        if (error instanceof Error && error.name === 'AbortError') throw error;
        return null;
      }
    }
    return impactByUidImpl(repo, uid, direction, opts);
  }

  private handleGroupTool(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'group_list':
        return this.groupList(params);
      case 'group_sync':
        return this.groupSync(params);
      default:
        throw new Error(
          `Unknown group tool: ${method}. Removed tools: use repo "@<groupName>" on impact, query, or context (optional "/<memberPath>"), or MCP resources.`,
        );
    }
  }

  /**
   * Dispatch impact/query/context when `repo` is `@groupName` or `@groupName/memberPath`
   * (group mode — not the global indexed-repo `repo` parameter).
   */
  private async callToolAtGroupRepo(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    await this.init();

    if (
      params.service !== undefined &&
      params.service !== null &&
      String(params.service).trim() === ''
    ) {
      return { error: 'service must not be an empty string' };
    }

    const raw = String(params.repo).slice(1);
    const slash = raw.indexOf('/');
    const groupName = (slash === -1 ? raw : raw.slice(0, slash)).trim();
    const memberRest = slash === -1 ? undefined : raw.slice(slash + 1).trim() || undefined;

    const resolved = await resolveAtGroupMemberRepoPath(groupName, memberRest);
    if (resolved.ok === false) return { error: resolved.error };

    const svc = this.getGroupService();
    if (method === 'impact') {
      const impactArgs: Record<string, unknown> = {
        name: groupName,
        repo: resolved.repoPath,
        target: params.target,
        direction: params.direction,
      };
      if (params.maxDepth !== undefined) impactArgs.maxDepth = params.maxDepth;
      if (params.crossDepth !== undefined) impactArgs.crossDepth = params.crossDepth;
      if (params.relationTypes !== undefined) impactArgs.relationTypes = params.relationTypes;
      if (params.includeTests !== undefined) impactArgs.includeTests = params.includeTests;
      if (params.minConfidence !== undefined) impactArgs.minConfidence = params.minConfidence;
      if (params.service !== undefined && params.service !== null)
        impactArgs.service = params.service;
      if (typeof params.subgroup === 'string') impactArgs.subgroup = params.subgroup;
      if (params.timeoutMs !== undefined) impactArgs.timeoutMs = params.timeoutMs;
      if (params.timeout !== undefined) impactArgs.timeout = params.timeout;
      return svc.groupImpact(impactArgs);
    }
    if (method === 'query') {
      const {
        repo: _repo,
        name: _name,
        subgroup: _subgroup,
        subgroupExact: _exact,
        ...queryOptions
      } = params;
      const queryArgs: Record<string, unknown> = {
        ...queryOptions,
        name: groupName,
        query: params.query,
      };
      if (typeof params.task_context === 'string') queryArgs.task_context = params.task_context;
      if (typeof params.goal === 'string') queryArgs.goal = params.goal;
      if (typeof params.limit === 'number') queryArgs.limit = params.limit;
      if (typeof params.max_symbols === 'number') queryArgs.max_symbols = params.max_symbols;
      if (params.include_content !== undefined) queryArgs.include_content = params.include_content;
      if (params.service !== undefined && params.service !== null)
        queryArgs.service = params.service;
      if (memberRest !== undefined) {
        queryArgs.subgroup = memberRest;
        queryArgs.subgroupExact = true;
      }
      return svc.groupQuery(queryArgs);
    }
    if (method === 'context') {
      const targetSym =
        typeof params.target === 'string' && params.target.trim() !== ''
          ? params.target.trim()
          : typeof params.name === 'string' && params.name.trim() !== ''
            ? params.name.trim()
            : undefined;
      const contextArgs: Record<string, unknown> = {
        name: groupName,
        target: targetSym,
      };
      if (typeof params.uid === 'string') contextArgs.uid = params.uid;
      if (typeof params.file_path === 'string') contextArgs.file_path = params.file_path;
      if (params.include_content !== undefined)
        contextArgs.include_content = params.include_content;
      if (params.service !== undefined && params.service !== null)
        contextArgs.service = params.service;
      if (memberRest !== undefined) {
        contextArgs.subgroup = memberRest;
        contextArgs.subgroupExact = true;
      }
      return svc.groupContext(contextArgs);
    }
    throw new Error(`Internal: unsupported group-repo tool ${method}`);
  }

  private async groupList(params: Record<string, unknown>): Promise<unknown> {
    return this.getGroupService().groupList(params);
  }

  private async groupSync(params: Record<string, unknown>): Promise<unknown> {
    return this.getGroupService().groupSync(params);
  }

  /**
   * MCP resource body for `ontoindex://group/{name}/contracts` (Issue #794).
   */
  async readGroupContractsResource(
    groupName: string,
    filter: { type?: string; repo?: string; unmatchedOnly?: boolean },
  ): Promise<string> {
    try {
      const params: Record<string, unknown> = { name: groupName };
      if (filter.type !== undefined) params.type = filter.type;
      if (filter.repo !== undefined) params.repo = filter.repo;
      if (filter.unmatchedOnly === true) params.unmatchedOnly = true;
      const raw = await this.getGroupService().groupContracts(params);
      return LocalBackend.formatGroupResourcePayload(raw);
    } catch (e) {
      return `error: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /**
   * MCP resource body for `ontoindex://group/{name}/status` (Issue #794).
   */
  async readGroupStatusResource(groupName: string): Promise<string> {
    try {
      const raw = await this.getGroupService().groupStatus({ name: groupName });
      return LocalBackend.formatGroupResourcePayload(raw);
    } catch (e) {
      return `error: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  private static formatGroupResourcePayload(raw: unknown): string {
    if (raw && typeof raw === 'object' && 'error' in raw) {
      const err = (raw as { error?: unknown }).error;
      if (typeof err === 'string' && err.length > 0) {
        return `error: ${err}`;
      }
    }
    return JSON.stringify(raw, null, 2);
  }

  /**
   * Replace-symbol tool — structured rewrite of a symbol's body.
   *
   * Two-layer gate:
   *   1. `dry_run: true` (default-off in the test) short-circuits to a
   *      no-op success — callers planning a change can preview without
   *      any confirmation.
   *   2. Otherwise the write path requires BOTH `confirm: true` on the
   *      call AND `confirmWrites: true` on the backend. A missing call
   *      confirm throws "Explicit confirmation required"; a backend
   *      with writes disabled throws "Write operations are disabled"
   *      even when the caller confirmed.
   *
   * The actual rewrite is deferred — this is the gate today, same
   * pattern as sandbox(). Future wiring inherits the safety contract.
   */
  private async replaceSymbol(
    _repo: RepoHandle,
    params: { uid?: string; new_body?: string; dry_run?: boolean; confirm?: boolean },
  ): Promise<{ success: true; dry_run: boolean; uid?: string }> {
    return replaceSymbolImpl(_repo, params, this.confirmWrites);
  }

  private async getSymbolInfo(
    repo: RepoHandle,
    params: { uid: string },
  ): Promise<GetSymbolInfoResult> {
    return getSymbolInfoImpl(repo, params, (id) => this.ensureInitialized(id));
  }

  private async updateSymbolBody(
    repo: RepoHandle,
    params: { uid: string; new_body: string; dry_run?: boolean; confirm?: boolean },
  ): Promise<UpdateSymbolBodyResult> {
    return updateSymbolBodyImpl(repo, params, this.confirmWrites, (id) =>
      this.ensureInitialized(id),
    );
  }

  private async extractFunctionByUid(
    repo: RepoHandle,
    params: {
      uid: string;
      new_name: string;
      target_file?: string;
      dry_run?: boolean;
      confirm?: boolean;
    },
  ): Promise<ExtractFunctionByUidResult> {
    return extractFunctionByUidImpl(repo, params, this.confirmWrites, (id) =>
      this.ensureInitialized(id),
    );
  }

  private async moveSymbolByUid(
    repo: RepoHandle,
    params: {
      uid: string;
      target_file: string;
      dry_run?: boolean;
      confirm?: boolean;
    },
  ): Promise<MoveSymbolByUidResult> {
    return moveSymbolByUidImpl(repo, params, this.confirmWrites, (id) =>
      this.ensureInitialized(id),
    );
  }

  /**
   * Sandbox tool — stage/apply mutations inside a write transaction.
   *
   * Current surface is the confirmation gate only: `apply` requires
   * `confirm: true` (same shape as replace_symbol) so an accidental
   * `callTool('sandbox', { action: 'apply' })` can never mutate. `stage`
   * is idempotent and gate-free. The actual write path is deferred —
   * this method ships the gate now so future mutation wiring inherits
   * the safety contract instead of bolting it on later.
   */
  private async sandbox(
    _repo: RepoHandle,
    params: { action?: string; confirm?: boolean; payload?: unknown },
  ): Promise<{ success: true; action: string; payload?: unknown }> {
    return sandboxImpl(_repo, params);
  }

  // ─── Direct Graph Queries (for resources.ts) ────────────────────

  /**
   * Query clusters (communities) directly from graph.
   * Used by getClustersResource — avoids legacy overview() dispatch.
   */
  async queryClusters(repoName?: string, limit = 100): Promise<QueryClustersResult> {
    return this.withOperation(async () => {
      const repo = await this.resolveRepo(repoName);
      await this.ensureInitialized(repo.id);
      return queryClustersImpl(repo, limit);
    });
  }

  /**
   * Query processes directly from graph.
   * Used by getProcessesResource — avoids legacy overview() dispatch.
   */
  async queryProcesses(repoName?: string, limit = 50): Promise<QueryProcessesResult> {
    return this.withOperation(async () => {
      const repo = await this.resolveRepo(repoName);
      await this.ensureInitialized(repo.id);
      return queryProcessesImpl(repo, limit);
    });
  }

  /**
   * Query cluster detail (members) directly from graph.
   * Used by getClusterDetailResource.
   */
  async queryClusterDetail(
    name: string,
    repoName?: string,
  ): Promise<QueryClusterDetailWrapperResult> {
    return this.withOperation(async () => {
      const repo = await this.resolveRepo(repoName);
      await this.ensureInitialized(repo.id);
      return queryClusterDetailImpl(repo, name) as Promise<QueryClusterDetailWrapperResult>;
    });
  }

  /**
   * Query process detail (steps) directly from graph.
   * Used by getProcessDetailResource.
   */
  async queryProcessDetail(
    name: string,
    repoName?: string,
  ): Promise<QueryProcessDetailWrapperResult> {
    return this.withOperation(async () => {
      const repo = await this.resolveRepo(repoName);
      await this.ensureInitialized(repo.id);
      return queryProcessDetailImpl(repo, name) as Promise<QueryProcessDetailWrapperResult>;
    });
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    const watchReleases = await Promise.allSettled([
      ...[...this.workspaceWatches.keys()].map((id) => this.releaseWorkspaceWatch(id)),
      ...this.watchCleanup,
    ]);
    await Promise.allSettled([
      ...this.operations,
      ...this.analysisLocks.values(),
      ...this.reinitPromises.values(),
    ]);
    await closeLbug(); // close all connections
    // Note: we intentionally do NOT call disposeEmbedder() here.
    // ONNX Runtime's native cleanup segfaults on macOS and some Linux configs,
    // and importing the embedder module on Node v24+ crashes if onnxruntime
    // was never loaded during the session. Since process.exit(0) follows
    // immediately after disconnect(), the OS reclaims everything. See #38, #89.
    for (const id of this.repos.keys()) evictOverlayState(id);
    this.repos.clear();
    this.contextCache.clear();
    this.initializedRepos.clear();
    this.analysisLocks.clear();
    this.lastStalenessCheck.clear();
    this.reinitPromises.clear();
    const watchErrors = [
      ...this.watchCleanupErrors,
      ...watchReleases.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
    ];
    if (watchErrors.length)
      throw new AggregateError(watchErrors, 'Workspace watcher cleanup failed');
  }

  async disconnect(): Promise<void> {
    await this.dispose();
  }
}

type AssertAssignable<Actual extends Expected, Expected> = Actual;
type _LocalBackendConsumesBackendPortSlice = AssertAssignable<
  LocalBackend,
  Pick<BackendPort, 'init' | 'callTool' | 'dispose'>
>;
