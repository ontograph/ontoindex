import { AsyncLocalStorage } from 'node:async_hooks';

export interface ContextProfile {
  action: string;
  elapsedMs: number;
  failed: boolean;
  counts: Record<string, number>;
  stagesMs: Record<string, number>;
}

const current = new AsyncLocalStorage<ContextProfile>();

/** Aggregate numeric measurements only. Never record arguments, paths or source. */
export function countContext(name: string, value = 1): void {
  const profile = current.getStore();
  if (profile) profile.counts[name] = (profile.counts[name] ?? 0) + value;
}

/** Stage totals include overlapping work. They must not be added to wall time. */
export async function timeContext<T>(stage: string, run: () => Promise<T>): Promise<T> {
  const profile = current.getStore();
  if (!profile) return run();
  const start = performance.now();
  try {
    return await run();
  } finally {
    profile.stagesMs[stage] = (profile.stagesMs[stage] ?? 0) + performance.now() - start;
  }
}

export function profileContext<T>(
  action: string,
  run: () => Promise<T>,
  collect?: (result: ContextProfile) => void,
): Promise<T> {
  if ((!collect && process.env.ONTOINDEX_CONTEXT_PROFILE !== '1') || current.getStore())
    return run();
  const profile: ContextProfile = {
    action:
      /^(auto|read|context|changes|symbol|find|batch|resume|reset|handoff|output|artifact)$/.test(
        action,
      )
        ? action
        : 'other',
    elapsedMs: 0,
    failed: true,
    counts: Object.create(null),
    stagesMs: Object.create(null),
  };
  return current.run(profile, async () => {
    const start = performance.now();
    try {
      const result = await run();
      profile.failed = false;
      return result;
    } finally {
      profile.elapsedMs = performance.now() - start;
      if (collect) collect(profile);
      else console.error('OntoIndex [context:profile] ' + JSON.stringify(profile));
    }
  });
}
