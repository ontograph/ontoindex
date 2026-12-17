import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { construct } = vi.hoisted(() => ({ construct: vi.fn() }));
vi.mock('@ladybugdb/core', () => ({
  default: {
    Database: vi.fn(function (...args: unknown[]) {
      construct(...args);
      return { close: vi.fn() };
    }),
    Connection: vi.fn(function () {
      return { query: vi.fn().mockResolvedValue({ getAll: async () => [] }), close: vi.fn() };
    }),
  },
}));

import { closeLbug, initLbug } from '../../src/core/lbug/lbug-adapter.js';

describe('writer buffer budget', () => {
  afterEach(async () => {
    await closeLbug();
    vi.unstubAllEnvs();
    construct.mockClear();
  });

  it.each([
    [undefined, 1024],
    ['128', 128],
    ['invalid', 1024],
  ])('opens the writer with a bounded buffer for configuration %s', async (value, expectedMb) => {
    vi.stubEnv('ONTOINDEX_LBUG_BUFFER_MB', value);
    const dbPath = path.join(os.tmpdir(), 'ontoindex-writer-buffer-test', 'db');
    await initLbug(dbPath);
    expect(construct).toHaveBeenCalledWith(
      dbPath,
      expectedMb * 1024 * 1024,
      undefined,
      undefined,
      undefined,
    );
  });
});
