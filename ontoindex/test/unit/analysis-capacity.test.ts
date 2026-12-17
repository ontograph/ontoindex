import { describe, expect, it, vi } from 'vitest';
import {
  analysisCapacity,
  tryAnalysisSlot,
  waitForAnalysisSlot,
} from '../../src/core/analysis/analysis-capacity.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('analysis resource admission', () => {
  it('combines the configured ceiling with memory and allows one job under pressure', () => {
    expect(analysisCapacity(0, '8')).toBe(1);
    expect(analysisCapacity(NaN, '8')).toBe(1);
    expect(analysisCapacity(7 * 1024 ** 3, '8')).toBe(3);
    expect(analysisCapacity(32 * 1024 ** 3, '1')).toBe(1);
    expect(analysisCapacity(32 * 1024 ** 3, '999')).toBe(2);
  });

  it('counts earlier grants after the cap drops and releases temporary locks', async () => {
    const taken = new Set<string>();
    const acquire = async (slot: string) => {
      if (taken.has(slot)) throw Object.assign(new Error('busy'), { code: 'LOCK_CONFLICT' });
      taken.add(slot);
      return {
        release: () => {
          taken.delete(slot);
        },
      };
    };
    const first = await tryAnalysisSlot('home', 2, acquire);
    const second = await tryAnalysisSlot('home', 2, acquire);
    expect(taken.size).toBe(2);
    first!.release();
    expect(await tryAnalysisSlot('home', 1, acquire)).toBeUndefined();
    expect(taken.size).toBe(1);
    second!.release();
    (await tryAnalysisSlot('home', 1, acquire))!.release();
    expect(taken.size).toBe(0);
  });

  it('propagates filesystem failures and releases intermediate slots', async () => {
    const release = vi.fn();
    const acquire = vi.fn().mockResolvedValueOnce({ release }).mockRejectedValue(new Error('I/O'));
    await expect(tryAnalysisSlot('home', 2, acquire)).rejects.toThrow('I/O');
    expect(release).toHaveBeenCalledOnce();
  });
  it.skipIf(process.platform !== 'darwin')(
    'serializes managed jobs sharing the same memory budget',
    async () => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-shared-slot-'));
      const first = await waitForAnalysisSlot(home, 5000, () => false);
      let granted = false;
      const pending = waitForAnalysisSlot(home, 5000, () => false).then((slot) => {
        granted = true;
        return slot;
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(granted).toBe(false);
        first!.release();
        const second = await pending;
        expect(second).toBeDefined();
        second!.release();
      } finally {
        first?.release();
        await fs.rm(home, { recursive: true, force: true });
      }
    },
  );
});
