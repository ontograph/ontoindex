import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('node:child_process', () => ({
  execFile: Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: mocks.run }),
}));
import { selectEmbeddingDevice } from '../../src/core/embeddings/device-selection.js';

describe('isolated device probes', () => {
  beforeEach(() => mocks.run.mockReset());

  it('falls back to CPU if a probe returns invalid output', async () => {
    mocks.run.mockResolvedValue({ stdout: 'invalid' });
    await expect(selectEmbeddingDevice('cuda', 'test', '', 2, '/tmp')).resolves.toBe('cpu');
  });

  it('selects an accelerator only after matching a faster probe to CPU', async () => {
    mocks.run.mockResolvedValueOnce({
      stdout: JSON.stringify({ elapsed: 100, vectors: [1, 0, 0, 1] }),
    });
    mocks.run.mockResolvedValueOnce({
      stdout: JSON.stringify({ elapsed: 50, vectors: [1, 0, 0, 1] }),
    });
    await expect(selectEmbeddingDevice('cuda', 'test', '', 2, '/tmp')).resolves.toBe('cuda');
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });
});
