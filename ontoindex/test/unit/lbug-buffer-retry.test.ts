import { describe, expect, it, vi } from 'vitest';
import { retryLbugBufferPoolRead, settleLbugReads } from '../../src/core/lbug/open-error.js';

const bufferError = () =>
  new Error(
    'Buffer manager exception: Unable to allocate memory! The buffer pool is full and no memory could be freed!',
  );

describe('Ladybug buffer-pool read retry', () => {
  it('waits for the sibling to release its buffers and preserves both results', async () => {
    let release!: () => void;
    const sibling = new Promise<string>((resolve) => {
      release = () => resolve('sibling');
    });
    const first = vi.fn().mockRejectedValueOnce(bufferError()).mockResolvedValueOnce('retried');
    const pending = settleLbugReads([first, () => sibling]);
    await Promise.resolve();
    expect(first).toHaveBeenCalledTimes(1);
    release();
    await expect(pending).resolves.toEqual([
      { status: 'fulfilled', value: 'retried' },
      { status: 'fulfilled', value: 'sibling' },
    ]);
    expect(first).toHaveBeenCalledTimes(2);
  });

  it('propagates persistent pool exhaustion and never retries other resource errors', async () => {
    const exhausted = bufferError();
    const other = Object.assign(new Error('out of memory'), { code: 'ENOMEM' });
    const fail = vi.fn().mockRejectedValue(exhausted);
    const noRetry = vi.fn().mockRejectedValue(other);
    const results = await settleLbugReads([fail, noRetry]);
    expect(results).toEqual([
      { status: 'rejected', reason: exhausted },
      { status: 'rejected', reason: other },
    ]);
    expect(fail).toHaveBeenCalledTimes(2);
    expect(noRetry).toHaveBeenCalledTimes(1);
    await expect(retryLbugBufferPoolRead(fail)).rejects.toBe(exhausted);
    await expect(retryLbugBufferPoolRead(noRetry)).rejects.toBe(other);
    expect(noRetry).toHaveBeenCalledTimes(2);
  });

  it('preserves the original resource failure if cancellation prevents the retry', async () => {
    const exhausted = bufferError();
    const controller = new AbortController();
    const operation = vi.fn().mockImplementation(async () => {
      controller.abort();
      throw exhausted;
    });
    await expect(retryLbugBufferPoolRead(operation, controller.signal)).rejects.toBe(exhausted);
    expect(operation).toHaveBeenCalledTimes(1);
    const seed = vi.fn().mockRejectedValue(exhausted);
    await expect(settleLbugReads([seed], controller.signal)).resolves.toEqual([
      { status: 'rejected', reason: exhausted },
    ]);
    expect(seed).toHaveBeenCalledTimes(1);
  });

  it('propagates an unrelated aborted transaction from the retry', async () => {
    const unrelated = new Error('transaction aborted');
    const operation = vi.fn().mockRejectedValueOnce(bufferError()).mockRejectedValueOnce(unrelated);
    await expect(retryLbugBufferPoolRead(operation)).rejects.toBe(unrelated);
    const seed = vi.fn().mockRejectedValueOnce(bufferError()).mockRejectedValueOnce(unrelated);
    await expect(settleLbugReads([seed])).resolves.toEqual([
      { status: 'rejected', reason: unrelated },
    ]);
  });
});
