import { describe, expect, it } from 'vitest';
import { adaptiveEmbeddingBatchSize } from '../../src/core/embeddings/embedding-pipeline.js';

describe('adaptive embedding batch sizing', () => {
  it('limits padded input for long texts and low available memory', () => {
    const texts = Array(16).fill('x'.repeat(1200));
    expect(adaptiveEmbeddingBatchSize(texts, 16, 8 * 1024 ** 3)).toBe(8);
    expect(adaptiveEmbeddingBatchSize(texts, 16, 1024 ** 3)).toBe(2);
  });

  it('always advances for oversized inputs and respects the maximum', () => {
    expect(adaptiveEmbeddingBatchSize(['x'.repeat(20000)], 16, 1024 ** 3)).toBe(1);
    expect(adaptiveEmbeddingBatchSize(Array(20).fill('short'), 3, 8 * 1024 ** 3)).toBe(3);
    expect(adaptiveEmbeddingBatchSize([], 16, 0)).toBe(0);
  });
});
