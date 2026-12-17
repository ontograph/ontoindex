import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ pipeline: vi.fn(), env: {} }));
vi.mock('@huggingface/transformers', () => mocks);
vi.mock('../../src/core/embeddings/cuda-probe.js', () => ({ isCudaAvailable: () => false }));
import { disposeEmbedder, embedBatch, initEmbedder } from '../../src/core/embeddings/embedder.js';

describe('embedding provider fallback', () => {
  afterEach(async () => {
    await disposeEmbedder();
    delete process.env.ONTOINDEX_EMBEDDING_DEVICE;
    mocks.pipeline.mockReset();
  });

  it('uses the configured device and allows an explicit device to take precedence', async () => {
    process.env.ONTOINDEX_EMBEDDING_DEVICE = 'cpu';
    mocks.pipeline.mockResolvedValue(vi.fn().mockResolvedValue({ data: [1, 0, 0] }));
    await initEmbedder(undefined, { modelId: 'test-model', dimensions: 3 }, 'coreml');
    expect(mocks.pipeline.mock.calls[0][2].device).toBe('coreml');
    await disposeEmbedder();
    await initEmbedder(undefined, { modelId: 'test-model', dimensions: 3 });
    expect(mocks.pipeline.mock.calls[1][2].device).toBe('cpu');
  });

  it('rejects invalid configured devices before initialization', async () => {
    process.env.ONTOINDEX_EMBEDDING_DEVICE = 'invalid';
    await expect(initEmbedder()).rejects.toThrow('Invalid ONTOINDEX_EMBEDDING_DEVICE');
    expect(mocks.pipeline).not.toHaveBeenCalled();
  });

  it('retries on CPU when GPU inference fails after a successful probe', async () => {
    const gpu = vi
      .fn()
      .mockResolvedValueOnce({ data: [1, 0, 0] })
      .mockRejectedValueOnce(new Error('device lost'));
    const cpu = vi.fn().mockResolvedValue({ data: [0, 1, 0] });
    mocks.pipeline.mockResolvedValueOnce(gpu).mockResolvedValueOnce(cpu);
    await initEmbedder(undefined, { modelId: 'test-model', dimensions: 3 }, 'coreml');
    expect(Array.from((await embedBatch(['input']))[0])).toEqual([0, 1, 0]);
    expect(mocks.pipeline.mock.calls.map((call) => call[2].device)).toEqual(['coreml', 'cpu']);
    expect(mocks.pipeline.mock.calls.map((call) => call[1])).toEqual(['test-model', 'test-model']);
  });

  it('rejects a different identity while the model is loaded', async () => {
    mocks.pipeline.mockResolvedValue(vi.fn());
    await initEmbedder(undefined, { modelId: 'first', dimensions: 3 }, 'cpu');
    await expect(
      initEmbedder(undefined, { modelId: 'second', dimensions: 3 }, 'cpu'),
    ).rejects.toThrow('identity differs');
  });
});
