import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  computeSourceManifest,
  manifestsMatch,
  sourceInputsMatch,
  workspaceIgnorePolicyDigest,
} from '../../src/core/indexing/source-manifest.js';

const roots: string[] = [];

async function makeRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-manifest-'));
  roots.push(root);
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('source manifest', () => {
  it('excludes the active global registry while tracking its location in the policy', async () => {
    const repo = await makeRepo();
    const previousHome = process.env.ONTOINDEX_HOME;
    try {
      process.env.ONTOINDEX_HOME = path.join(repo, 'state');
      await fs.mkdir(process.env.ONTOINDEX_HOME);
      await fs.writeFile(path.join(repo, 'src', 'main.ts'), 'export const x = 1;');
      const registry = path.join(process.env.ONTOINDEX_HOME, 'registry.json');
      await fs.writeFile(registry, '[1]');
      const first = await computeSourceManifest(repo);
      await fs.writeFile(registry, '[2]');
      const second = await computeSourceManifest(repo);
      expect(second.sourceDigest).toBe(first.sourceDigest);
      expect(second.sourceEntryCount).toBe(1);
      process.env.ONTOINDEX_HOME = repo;
      const moved = await computeSourceManifest(repo);
      expect(moved.ignorePolicyDigest).not.toBe(first.ignorePolicyDigest);
      expect(moved.sourceEntryCount).toBe(2);
      await fs.writeFile(path.join(repo, 'registry.json'), '[]');
      expect((await computeSourceManifest(repo)).sourceEntryCount).toBe(2);
    } finally {
      if (previousHome === undefined) delete process.env.ONTOINDEX_HOME;
      else process.env.ONTOINDEX_HOME = previousHome;
    }
  });
  it('uses capture ignore bytes for both filtering and the canonical digest', async () => {
    const repo = await makeRepo();
    await fs.writeFile(path.join(repo, 'src', 'main.ts'), 'disk bytes');
    // Pathname opens would reject these directories; secure bytes are authoritative.
    await fs.mkdir(path.join(repo, '.gitignore'));
    await fs.mkdir(path.join(repo, '.ontoindexignore'));
    const readFile = vi.fn(async (filename: string) => {
      if (filename === '.gitignore') return Buffer.from('ignored.ts\n');
      if (filename === '.ontoindexignore') return Buffer.alloc(0);
      throw new Error(`Unexpected ancillary read: ${filename}`);
    });
    const manifest = await computeSourceManifest(repo, {
      capture: {
        parserIdentity: 'secure-reader-test',
        configurationPaths: [],
        check: () => {},
        readFile,
        read: async () => ({ content: Buffer.from('captured bytes'), executable: false }),
      },
    });
    expect(manifest.sourceEntryCount).toBe(1);
    expect(readFile.mock.calls).toEqual([
      ['.gitignore'],
      ['.ontoindexignore'],
      ['.gitignore'],
      ['.ontoindexignore'],
    ]);
    const policy = await workspaceIgnorePolicyDigest(repo, readFile);
    expect(manifest.ignorePolicyDigest).toBe(policy);
    await fs.rm(path.join(repo, '.gitignore'), { recursive: true });
    await fs.rm(path.join(repo, '.ontoindexignore'), { recursive: true });
    await fs.writeFile(path.join(repo, '.gitignore'), 'ignored.ts\n');
    await fs.writeFile(path.join(repo, '.ontoindexignore'), '');
    expect(await workspaceIgnorePolicyDigest(repo)).toBe(policy);
  });

  it('only treats ENOENT as an absent secure ignore policy', async () => {
    const repo = await makeRepo();
    const absent = async () => {
      throw Object.assign(new Error('absent'), { code: 'ENOENT' });
    };
    expect(await workspaceIgnorePolicyDigest(repo, absent)).toBe(
      await workspaceIgnorePolicyDigest(repo),
    );
    const error = Object.assign(new Error('unsafe policy'), { code: 'ELOOP' });
    await expect(
      workspaceIgnorePolicyDigest(repo, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });

  it('uses locale-independent code-unit ordering', async () => {
    const repo = await makeRepo();
    await fs.writeFile(path.join(repo, 'src', 'z.ts'), 'z\n');
    await fs.writeFile(path.join(repo, 'src', 'A.ts'), 'A\n');
    const expected = createHash('sha256');
    for (const [relativePath, content] of [
      ['src/A.ts', 'A\n'],
      ['src/z.ts', 'z\n'],
    ]) {
      expected.update(String(Buffer.byteLength(relativePath, 'utf8')));
      expected.update(':');
      expected.update(relativePath);
      expected.update('\0regular\0');
      expected.update(createHash('sha256').update(content).digest('hex'));
      expected.update('\n');
    }

    await expect(computeSourceManifest(repo)).resolves.toMatchObject({
      sourceDigest: expected.digest('hex'),
      sourceEntryCount: 2,
    });
  });

  it('changes identity for content, deletion, untracked input, and executable mode changes', async () => {
    const repo = await makeRepo();
    const sourcePath = path.join(repo, 'src', 'tool.ts');
    await fs.writeFile(sourcePath, 'export const value = 1;\n');
    const initial = await computeSourceManifest(repo);

    await fs.writeFile(sourcePath, 'export const value = 2;\n');
    const contentChanged = await computeSourceManifest(repo);
    expect(contentChanged.sourceDigest).not.toBe(initial.sourceDigest);

    await fs.chmod(sourcePath, 0o755);
    const executableChanged = await computeSourceManifest(repo);
    if (process.platform === 'win32') {
      expect(executableChanged.sourceDigest).toBe(contentChanged.sourceDigest);
    } else {
      expect(executableChanged.sourceDigest).not.toBe(contentChanged.sourceDigest);
    }

    await fs.writeFile(path.join(repo, 'src', 'new.ts'), 'export const added = true;\n');
    const untrackedAdded = await computeSourceManifest(repo);
    expect(untrackedAdded.sourceEntryCount).toBe(executableChanged.sourceEntryCount + 1);
    expect(untrackedAdded.sourceDigest).not.toBe(executableChanged.sourceDigest);

    await fs.rm(sourcePath);
    const deleted = await computeSourceManifest(repo);
    expect(deleted.sourceDigest).not.toBe(untrackedAdded.sourceDigest);
  });

  it('ignores excluded inputs and binds include paths, profile, and ignore policy', async () => {
    const repo = await makeRepo();
    await fs.writeFile(path.join(repo, '.gitignore'), 'ignored.ts\n');
    await fs.writeFile(path.join(repo, 'ignored.ts'), 'ignored one\n');
    await fs.writeFile(path.join(repo, 'src', 'main.ts'), 'included\n');

    const full = await computeSourceManifest(repo);
    await fs.writeFile(path.join(repo, 'ignored.ts'), 'ignored two\n');
    expect(await computeSourceManifest(repo)).toMatchObject({ sourceDigest: full.sourceDigest });

    const scoped = await computeSourceManifest(repo, { includePaths: ['src'] });
    const symbols = await computeSourceManifest(repo, {
      includePaths: ['src'],
      pipelineProfile: 'symbols',
    });
    expect(scoped.scopeDigest).not.toBe(full.scopeDigest);
    expect(symbols.scopeDigest).not.toBe(scoped.scopeDigest);

    await fs.writeFile(path.join(repo, '.gitignore'), 'ignored.ts\nother.ts\n');
    const changedPolicy = await computeSourceManifest(repo);
    expect(changedPolicy.ignorePolicyDigest).not.toBe(full.ignorePolicyDigest);
    expect(changedPolicy.scopeDigest).not.toBe(full.scopeDigest);
  });

  it('indexes only explicit bin source files and binds the opt-in to freshness identity', async () => {
    const repo = await makeRepo();
    await fs.mkdir(path.join(repo, 'bin', 'private'), { recursive: true });
    await fs.writeFile(path.join(repo, 'bin', 'my-script.py'), 'print(1)\n');
    await fs.writeFile(path.join(repo, 'bin', 'other.py'), 'print(2)\n');
    await fs.writeFile(path.join(repo, 'bin', 'private', 'credentials.py'), 'secret = 1\n');
    await fs.writeFile(path.join(repo, 'bin', '.env'), 'TOKEN=secret\n');
    await fs.writeFile(path.join(repo, '.gitignore'), 'bin/\n');
    await fs.writeFile(path.join(repo, '.ontoindexignore'), '!bin/\n!bin/my-script.py\n');

    const oneFile = await computeSourceManifest(repo);
    expect(oneFile.sourceEntryCount).toBe(1);

    await fs.writeFile(
      path.join(repo, '.ontoindexignore'),
      '!bin/\n!bin/my-script.py\n!bin/other.py\n',
    );
    const twoFiles = await computeSourceManifest(repo);
    expect(twoFiles.sourceEntryCount).toBe(2);
    expect(twoFiles.sourceDigest).not.toBe(oneFile.sourceDigest);
    expect(twoFiles.ignorePolicyDigest).not.toBe(oneFile.ignorePolicyDigest);
    expect(twoFiles.scopeDigest).not.toBe(oneFile.scopeDigest);
  });

  it('is deterministic across checkout paths and distinguishes coverage from source identity', async () => {
    const left = await makeRepo();
    const right = await makeRepo();
    for (const root of [left, right]) {
      await fs.writeFile(path.join(root, 'src', 'b.ts'), 'b\n');
      await fs.writeFile(path.join(root, 'src', 'a.ts'), 'a\n');
    }

    const leftManifest = await computeSourceManifest(left);
    const rightManifest = await computeSourceManifest(right);
    expect(leftManifest.sourceDigest).toBe(rightManifest.sourceDigest);
    expect(leftManifest.scopeDigest).toBe(rightManifest.scopeDigest);

    const degraded = await computeSourceManifest(left, { degradedPaths: ['src/a.ts'] });
    expect(sourceInputsMatch(leftManifest, degraded)).toBe(true);
    expect(manifestsMatch(leftManifest, degraded)).toBe(false);
    expect(degraded.coverage).toBe('degraded');
    expect(degraded.degradedInputsDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('includes oversized inputs despite legacy scanner size overrides', async () => {
    const repo = await makeRepo();
    const previous = process.env.ONTOINDEX_SCAN_MAX_FILE_KB;
    process.env.ONTOINDEX_SCAN_MAX_FILE_KB = '1';
    try {
      await fs.writeFile(path.join(repo, 'src', 'large.ts'), 'x'.repeat(512 * 1024 + 1));
      const manifest = await computeSourceManifest(repo);
      expect(manifest.coverage).toBe('complete');
      expect(manifest.sourceEntryCount).toBe(1);
      process.env.ONTOINDEX_SCAN_MAX_FILE_KB = '2';
      expect(await computeSourceManifest(repo)).toEqual(manifest);
      await fs.appendFile(path.join(repo, 'src', 'large.ts'), 'changed');
      expect((await computeSourceManifest(repo)).sourceDigest).not.toBe(manifest.sourceDigest);
    } finally {
      if (previous === undefined) delete process.env.ONTOINDEX_SCAN_MAX_FILE_KB;
      else process.env.ONTOINDEX_SCAN_MAX_FILE_KB = previous;
    }
  });
});
