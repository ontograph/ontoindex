import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { findOversizedArgument } from '../shared/arg-limits.js';
import { compactReadLines } from '../shared/context-wire.js';
import { serializedMcpToolResultBytes } from '../shared/response-pages.js';
import type { TaskMemory } from './task-memory.js';
import { normalizeContextAuto } from './context-auto.js';
import { validateContextParams, type ContextParams } from './context.js';

type Row = Record<string, unknown>;
const artifactsV2 = process.env.ONTOINDEX_ARTIFACTS_V2 === '1';
const object = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);
const cost = (v: unknown) => serializedMcpToolResultBytes(JSON.stringify(v));
const readActions = new Set(['context', 'read', 'find', 'symbol', 'changes', 'output']);
const readOps = new Set(['list', 'discover', 'search', 'analyze', 'common', 'read']);

/** Search pages are observations, never authoritative copies of the workspace.
 * Exclude private association tokens and continuation capabilities. */
export async function archiveNavigation(root: string, scope: string, data: unknown): Promise<void> {
  const omit = new Set([
    'captureSession',
    'continuationCursor',
    'cursor',
    'snapshotId',
    'readReceipt',
    'capability',
  ]);
  const text = JSON.stringify(data, (key, value) => (omit.has(key) ? undefined : value), 2);
  if (!text || Buffer.byteLength(text) < 8192) return;
  const id = 'page-' + createHash('sha256').update(text).digest('hex').slice(0, 32);
  const { contextStore } = await import('./context-store.js');
  await contextStore(root, scope, { op: 'put', text, id }, 4096);
}

/** One non-recursive, read-only batch. The caller supplies the pinned repository and task. */
export async function collectBatch(
  items: unknown[],
  budget: number,
  run: (args: Row) => Promise<unknown>,
  artifact: (request: Row, bytes: number) => Promise<Row>,
): Promise<Row> {
  const steps = items.map((item) => {
    if (
      !object(item) ||
      Object.keys(item).some((k) =>
        [
          'repo',
          'task_id',
          'read_mode',
          'cursor',
          'task_budget_tokens',
          'api_version',
          'budget_bytes',
          'token_budget',
          'response_budget_bytes',
          'operations',
          'anchored',
          'track_reads',
          'known_read_receipt',
        ].includes(k),
      )
    )
      throw new Error(
        'Batch members inherit scope and budget. Use standalone requests for edit checks and cursors.',
      );
    const args = normalizeContextAuto(item as unknown as ContextParams);
    if (args.action === 'artifact' && object(item.request) && readOps.has(String(item.request.op)))
      return item;
    if (!readActions.has(args.action))
      throw new Error('Batch accepts only navigation and artifact reads.');
    const oversized = findOversizedArgument(item);
    if (oversized) throw new Error(oversized);
    validateContextParams(args);
    return args as unknown as Row;
  });
  const results: Row[] = [];
  const seen = new Map<string, number>();
  const envelope = { action: 'batch', complete: true, results };
  for (const [index, args] of steps.entries()) {
    const key = JSON.stringify(Object.entries(args).sort(([a], [b]) => a.localeCompare(b)));
    if (seen.has(key)) {
      results.push({ sameAs: seen.get(key) });
      continue;
    }
    const remaining = steps.length - index;
    const available = budget - cost(envelope) - 128 * (remaining - 1);
    const share = Math.max(1024, Math.floor((budget - cost(envelope)) / remaining));
    if (available < 1024) {
      results.push({ omitted: 'Increase budget or request this operation separately.' });
      envelope.complete = false;
      continue;
    }
    try {
      const data =
        args.action === 'artifact'
          ? await artifact(args.request as Row, share)
          : await run({
              ...args,
              budget_bytes: share,
              token_budget: Math.max(256, Math.floor(share / 4)),
            });
      if (!object(data)) throw new Error('Expected an object result.');
      const retry = (data as Record<symbol, { release?: () => Promise<void> }>)[
        Symbol.for('ontoindex.context.pageRetry')
      ];
      await retry?.release?.();
      const entry = compactReadLines(data) as Row;
      if (cost(entry) > available) {
        // Never drop a diagnostic just to fit another result.
        if (entry.error || (Array.isArray(entry.warnings) && entry.warnings.length))
          throw new Error('Diagnostics exceed this share. Request the operation separately.');
        results.push({ omitted: 'Result exceeds budget. Request this operation separately.' });
        envelope.complete = false;
        continue;
      }
      if (
        entry.error ||
        entry.complete === false ||
        entry.continuationCursor ||
        entry.isError === true
      )
        envelope.complete = false;
      results.push(entry);
      seen.set(key, index);
    } catch (error) {
      envelope.complete = false;
      const message = error instanceof Error ? error.message : 'Operation failed';
      results.push({ error: message });
    }
  }
  if (cost(envelope) > budget)
    throw new Error(
      'Batch including diagnostics exceeds budget. Request fewer operations or increase budget.',
    );
  return envelope;
}

export async function taskOperation(
  root: string,
  args: Row,
  memory: TaskMemory,
  budget: number,
  run: (args: Row) => Promise<unknown>,
  artifactPrefix = '',
): Promise<Row> {
  const readMode = args.read_mode === 'committed' ? 'committed' : 'workspace';
  const id = String(args.task_id) + '\0' + readMode;
  const request = args.request as Row;
  const artifact = async (item: Row, size: number) => {
    const { contextStore } = await import('./context-store.js');
    const query =
      artifactsV2 && item.op === 'search' && item.task_query === undefined
        ? memory.taskQuery(root, id)
        : undefined;
    const scoped = query ? { ...item, task_query: query } : item;
    return { action: 'artifact', ...(await contextStore(root, artifactPrefix + id, scoped, size)) };
  };
  if (args.action === 'artifact') return artifact(request, budget);
  if (args.action === 'batch')
    return collectBatch(args.operations as unknown[], budget, run, artifact);
  const { saveHandoff, loadHandoff } = await import('./context-handoff.js');
  const { stdout } = await promisify(execFile)('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: root,
    timeout: 5000,
  });
  const head = stdout.trim();
  if (!/^[a-f0-9]{40,64}$/.test(head)) throw new Error('Cannot verify current Git HEAD.');
  const scope = { root, readMode, head } as const;
  if (request.op === 'save' && (request.checkpoint === undefined || object(request.checkpoint))) {
    const saved = await saveHandoff({
      ...scope,
      memory,
      taskId: id,
      checkpoint: request.checkpoint ?? {},
      ttlMs: request.ttlMs as number | undefined,
      artifactScope: artifactPrefix + id,
      artifactIds: request.artifactIds,
    });
    return { action: 'handoff', op: 'save', ...saved };
  }
  if (request.op === 'load' && typeof request.capability === 'string') {
    const loaded = await loadHandoff({ ...scope, capability: request.capability });
    const full = { action: 'handoff', op: 'load', ...loaded };
    if (request.offset === undefined && cost(full) <= budget) return full;
    // Page immutable evidence separately from per-load stale flags and expiry.
    const text = JSON.stringify({
      checkpoint: loaded.checkpoint,
      resume: loaded.resume,
      stalePaths: loaded.stalePaths,
      ...(artifactsV2 ? { artifacts: loaded.artifacts } : {}),
    });
    const digest = createHash('sha256').update(text).digest('hex');
    if (request.digest !== undefined && request.digest !== digest)
      throw new Error('Handoff evidence changed. Restart at offset 0.');
    const offset = request.offset ?? 0;
    if (
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= text.length
    )
      throw new Error('Invalid handoff offset.');
    const page = (end: number) => ({
      action: 'handoff',
      op: 'load',
      stale: loaded.stale,
      headChanged: loaded.headChanged,
      limitation: loaded.limitation,
      expiresAt: loaded.expiresAt,
      offset,
      digest,
      text: text.slice(offset, end),
      complete: end === text.length,
      ...(end < text.length ? { nextOffset: end } : {}),
    });
    let low = offset,
      high = Math.min(text.length, offset + budget);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (cost(page(mid)) <= budget) low = mid;
      else high = mid - 1;
    }
    if (low === offset) throw new Error('Increase the handoff page budget.');
    return page(low);
  }
  throw new Error('Handoff requires save with checkpoint or load with capability.');
}
