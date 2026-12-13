import { describe, expect, it, vi } from 'vitest';
import {
  countContext,
  profileContext,
  timeContext,
  type ContextProfile,
} from '../../../src/mcp/super/context-perf.js';
import { mapLimited } from '../../../src/mcp/super/map-limited.js';

describe('context performance measurements', () => {
  it('limits concurrent work and preserves input order when requests finish out of order', async () => {
    const started: number[] = [];
    const releases: Array<() => void> = [];
    let active = 0;
    let peak = 0;
    const result = mapLimited([0, 1, 2, 3], 2, async (value) => {
      started.push(value);
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => {
        releases[value] = resolve;
      });
      active--;
      return `result ${value}`;
    });

    expect(started).toEqual([0, 1]);
    releases[1]();
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2]);
    releases[2]();
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2, 3]);
    releases[3]();
    releases[0]();

    expect(await result).toEqual(['result 0', 'result 1', 'result 2', 'result 3']);
    expect(peak).toBe(2);
  });

  it('isolates overlapping calls and records failed stages without leaking inputs', async () => {
    const reports: ContextProfile[] = [];
    const collect = (report: ContextProfile) => reports.push(report);
    const outcome = await Promise.allSettled(
      [1, 2].map((n) =>
        profileContext(
          n === 1 ? 'read' : 'private query',
          async () => {
            countContext('git', n);
            await timeContext('resolve', async () => {
              await Promise.resolve();
              countContext('snapshots');
              if (n === 2) throw new Error('private error');
            });
            return n;
          },
          collect,
        ),
      ),
    );
    expect(outcome.map((x) => x.status)).toEqual(['fulfilled', 'rejected']);
    expect(reports).toHaveLength(2);
    expect(reports.find((r) => r.action === 'read')).toMatchObject({
      failed: false,
      counts: { git: 1, snapshots: 1 },
    });
    expect(reports.find((r) => r.action === 'other')).toMatchObject({
      failed: true,
      counts: { git: 2, snapshots: 1 },
    });
    for (const r of reports) expect(r.stagesMs.resolve).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(reports)).not.toContain('private');
  });

  it('emits one stderr record only when explicitly enabled and never changes the result', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.stubEnv('ONTOINDEX_CONTEXT_PROFILE', '0');
      await profileContext('context', async () => 42);
      expect(log).not.toHaveBeenCalled();
      vi.stubEnv('ONTOINDEX_CONTEXT_PROFILE', '1');
      expect(await profileContext('read', () => profileContext('read', async () => 42))).toBe(42);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toContain('[context:profile]');
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
