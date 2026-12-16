import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hasOnlyEmptyIndexScaffolding } from '../../../src/mcp/super/empty-index-storage.js';

describe('empty index scaffolding', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('accepts empty coordinator artifacts and rejects generation data', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ontoindex-empty-'));
    dirs.push(dir);
    await mkdir(join(dir, 'generations'));
    await mkdir(join(dir, 'analysis-jobs'));
    await writeFile(join(dir, 'analyze.lock.kernel'), '');
    await writeFile(join(dir, 'analysis-jobs', 'active.mutation.lock.kernel'), '');
    expect(await hasOnlyEmptyIndexScaffolding(dir)).toBe(true);
    await mkdir(join(dir, 'generations', 'old'));
    expect(await hasOnlyEmptyIndexScaffolding(dir)).toBe(false);
  });

  it('rejects unknown artifacts and symbolic links', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ontoindex-empty-'));
    dirs.push(dir);
    await writeFile(join(dir, 'meta.json'), '{}');
    expect(await hasOnlyEmptyIndexScaffolding(dir)).toBe(false);
    await rm(join(dir, 'meta.json'));
    await symlink(tmpdir(), join(dir, 'generations'));
    expect(await hasOnlyEmptyIndexScaffolding(dir)).toBe(false);
  });
});
