import { describe, expect, it } from 'vitest';
import { acceleratorIsSuitable } from '../../src/core/embeddings/device-selection.js';

describe('embedding device selection', () => {
  const cpu = { elapsed: 100, vectors: [1, 0, 0, 1] };
  it('accepts a faster device only when both vectors agree', () => {
    expect(acceleratorIsSuitable(cpu, { elapsed: 50, vectors: [1, 0, 0, 1] }, 2)).toBe(true);
    expect(acceleratorIsSuitable(cpu, { elapsed: 95, vectors: [1, 0, 0, 1] }, 2)).toBe(false);
    expect(acceleratorIsSuitable(cpu, { elapsed: 50, vectors: [1, 0, 1, 0] }, 2)).toBe(false);
    expect(acceleratorIsSuitable(cpu, { elapsed: 50, vectors: [1, 0, NaN, 1] }, 2)).toBe(false);
    expect(acceleratorIsSuitable(cpu, { elapsed: 50, vectors: [1, 0] }, 2)).toBe(false);
    expect(
      acceleratorIsSuitable(
        { elapsed: 100, vectors: [0, 0, 0, 0] },
        { elapsed: 50, vectors: [0, 0, 0, 0] },
        2,
      ),
    ).toBe(false);
  });
});
