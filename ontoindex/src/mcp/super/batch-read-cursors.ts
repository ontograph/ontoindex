import { randomUUID } from 'node:crypto';

export interface BatchTarget {
  path: string;
  symbol?: string;
  symbol_uid?: string;
  start_line?: number;
  end_line?: number;
  relation?: { direction: string; type: string };
}
export interface BatchReadState {
  repoPath: string;
  targets: BatchTarget[];
  index: number;
  readMode?: 'workspace' | 'committed';
  forceRead?: boolean;
  childCursor?: string;
  localSymbols?: boolean;
  seedDetail?: Record<string, unknown>;
  format?: 'auto' | 'symbol' | 'related';
  warnings?: string[];
  partial?: boolean;
  memo: Map<number, Promise<{ startCursor?: string; result?: Record<string, unknown> }>>;
  cursors: Map<string, string>;
}
const states = new Map<string, { state: BatchReadState; expires: number }>();
const ttl = 30 * 60 * 1000;

export function saveBatchRead(state: BatchReadState): string {
  const now = Date.now();
  for (const [key, value] of states) if (value.expires <= now) states.delete(key);
  if (states.size >= 10000)
    throw new Error(
      'Batch continuation capacity is exhausted; retry after existing cursors expire.',
    );
  if (
    !Array.from(states.values()).some((value) => value.state.memo === state.memo) &&
    new Set(Array.from(states.values(), (value) => value.state.memo)).size >= 128
  )
    throw new Error('Batch plan capacity is exhausted; retry after existing cursors expire.');
  const key = `${state.index}:${state.childCursor ?? ''}`;
  const prior = state.cursors.get(key);
  if (prior && states.has(prior)) return prior;
  const cursor = `ctx-batch-v1-${randomUUID()}`;
  states.set(cursor, { state, expires: now + ttl });
  state.cursors.set(key, cursor);
  return cursor;
}

export function getBatchRead(cursor: string, repoPath: string): BatchReadState {
  const value = states.get(cursor);
  if (!value || value.expires <= Date.now()) {
    states.delete(cursor);
    throw new Error('Batch continuation is unknown or expired.');
  }
  if (value.state.repoPath !== repoPath)
    throw new Error('Batch continuation belongs to a different repository.');
  value.expires = Date.now() + ttl;
  return value.state;
}
