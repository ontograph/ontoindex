import { describe, expect, it } from 'vitest';
import {
  analysisMemoryLimit,
  descendantPids,
  macProcessTreeFootprint,
} from '../../src/core/analysis/analysis-memory.js';
import { loadOntoIndexNativeModule } from '../../src/native/module.js';

describe('analysis memory budget', () => {
  it('uses a bounded default and validates an explicit limit', () => {
    expect(analysisMemoryLimit(undefined, 16 * 1024 ** 3)).toBe(4096 * 1024 ** 2);
    expect(analysisMemoryLimit('2048', 16 * 1024 ** 3)).toBe(2048 * 1024 ** 2);
    expect(() => analysisMemoryLimit('0', 16 * 1024 ** 3)).toThrow();
  });
  it('includes children and grandchildren but excludes unrelated processes', () => {
    expect(descendantPids(' 12 1\n 13 12\n 14 13\n 15 1\n', 12)).toEqual([12, 13, 14]);
    expect(descendantPids(' 12 1\n 13 12\n 14 13\n 15 1\n', [12, 13])).toEqual([12, 13, 14]);
  });
  it.skipIf(process.platform !== 'darwin')(
    'reads the real process tree footprint on macOS',
    async () => {
      expect(await macProcessTreeFootprint(process.pid)).toBeGreaterThan(0);
      const native = await loadOntoIndexNativeModule();
      expect(native.processStartIdentity?.(process.pid)).toMatch(/^macos:\d+:\d+$/);
    },
  );
});
