import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import {
  normalizeRepositoryIncludePaths,
  walkRepositoryPaths,
  readFileContents,
} from '../../src/core/ingestion/filesystem-walker.js';
import { SupportedLanguages } from 'ontoindex-shared';

describe('filesystem-walker', () => {
  it('includes only exact opt-in source files under repository-root bin', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-bin-'));
    try {
      await fs.mkdir(path.join(repo, 'bin', 'private'), { recursive: true });
      await fs.mkdir(path.join(repo, 'src'), { recursive: true });
      await fs.mkdir(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
      await fs.writeFile(path.join(repo, 'bin', 'my-script.py'), 'print(1)\n');
      await fs.writeFile(path.join(repo, 'bin', 'private', 'credentials.py'), 'secret = 1\n');
      await fs.writeFile(path.join(repo, 'bin', 'private', '.env'), 'TOKEN=secret\n');
      await fs.writeFile(path.join(repo, 'bin', '.env'), 'TOKEN=secret\n');
      await fs.writeFile(path.join(repo, 'bin', 'secret.key'), 'secret\n');
      await fs.writeFile(path.join(repo, 'bin', 'report.json'), '{}\n');
      await fs.writeFile(path.join(repo, 'src', 'main.py'), 'print(2)\n');
      await fs.writeFile(path.join(repo, 'node_modules', 'pkg', 'index.py'), 'print(3)\n');
      await fs.writeFile(path.join(repo, '.gitignore'), 'bin/\n');
      await fs.writeFile(
        path.join(repo, '.ontoindexignore'),
        '!bin/\n' +
          '!bin/my-script.py\n' +
          '!bin/private/*.py\n' +
          '!bin/.env\n' +
          '!bin/secret.key\n',
      );

      const files = await walkRepositoryPaths(repo);
      const paths = new Set(files.map((file) => file.path.replace(/\\/g, '/')));
      expect(paths).toContain('bin/my-script.py');
      expect(paths).toContain('src/main.py');
      expect(paths).not.toContain('bin/private/credentials.py');
      expect(paths).not.toContain('bin/private/.env');
      expect(paths).not.toContain('bin/.env');
      expect(paths).not.toContain('bin/secret.key');
      expect(paths).not.toContain('bin/report.json');
      expect(paths).not.toContain('node_modules/pkg/index.py');
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it('uses the secure reader for bounded shebang probes and ignore rules', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-secure-'));
    try {
      await fs.writeFile(path.join(repo, 'tool'), '#!/bin/bash\n');
      await fs.writeFile(path.join(repo, 'skip.ts'), 'skip');
      const readFile = vi.fn(async (relativePath: string, maxBytes?: number) => {
        if (relativePath === '.gitignore') return Buffer.from('skip.ts\n');
        if (relativePath === '.ontoindexignore') return Buffer.alloc(0);
        expect(relativePath).toBe('tool');
        expect(maxBytes).toBe(256);
        return Buffer.from('#!/usr/bin/env python3\n');
      });
      const files = await walkRepositoryPaths(repo, undefined, { readFile });
      expect(files).toEqual([
        expect.objectContaining({ path: 'tool', shebangLanguage: SupportedLanguages.Python }),
      ]);
      expect(readFile).toHaveBeenCalledWith('.ontoindexignore');
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it('reports failed secure shebang reads without falling back to pathname reads', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-secure-'));
    const error = new Error('unsafe script');
    try {
      await fs.writeFile(path.join(repo, 'tool'), '#!/usr/bin/env python3\n');
      const onUnreadableFile = vi.fn();
      const files = await walkRepositoryPaths(repo, undefined, {
        readFile: async (relativePath) => {
          if (relativePath === 'tool') throw error;
          return Buffer.alloc(0);
        },
        onUnreadableFile,
      });
      expect(files).toEqual([]);
      expect(onUnreadableFile).toHaveBeenCalledWith(
        { path: 'tool', size: 0, degraded: true },
        error,
      );
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-test-'));

    // Create test directory structure
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'src', 'components'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'node_modules', 'lodash'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, '.git'), { recursive: true });

    await fs.writeFile(path.join(tmpDir, 'src', 'index.ts'), 'export const main = () => {}');
    await fs.writeFile(path.join(tmpDir, 'src', 'utils.ts'), 'export const helper = () => {}');
    await fs.writeFile(
      path.join(tmpDir, 'src', 'components', 'Button.tsx'),
      'export const Button = () => <div/>',
    );
    await fs.writeFile(
      path.join(tmpDir, 'node_modules', 'lodash', 'index.js'),
      'module.exports = {}',
    );
    await fs.writeFile(path.join(tmpDir, '.git', 'HEAD'), 'ref: refs/heads/main');
    await fs.writeFile(path.join(tmpDir, 'package.json'), '{}');
    await fs.writeFile(
      path.join(tmpDir, 'src', 'image.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
  });

  afterAll(async () => {
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  });

  describe('walkRepositoryPaths', () => {
    it('discovers source files', async () => {
      const files = await walkRepositoryPaths(tmpDir);
      const paths = files.map((f) => f.path.replace(/\\/g, '/'));
      expect(paths.some((p) => p.includes('src/index.ts'))).toBe(true);
      expect(paths.some((p) => p.includes('src/utils.ts'))).toBe(true);
    });

    it('discovers nested files', async () => {
      const files = await walkRepositoryPaths(tmpDir);
      const paths = files.map((f) => f.path.replace(/\\/g, '/'));
      expect(paths.some((p) => p.includes('components/Button.tsx'))).toBe(true);
    });

    it('skips file, dangling, and directory symlinks without reporting unreadable files', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-symlinks-'));
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-outside-'));
      const unreadable = vi.fn();
      try {
        await fs.writeFile(path.join(outside, 'secret.ts'), 'export const secret = true;');
        await fs.mkdir(path.join(outside, 'nested'));
        await fs.writeFile(path.join(outside, 'nested', 'child.ts'), 'export const child = true;');
        await fs.symlink(path.join(outside, 'secret.ts'), path.join(root, 'outside.ts'));
        await fs.symlink('missing-target', path.join(root, 'dangling.ts'));
        await fs.symlink(path.join(outside, 'nested'), path.join(root, 'linked-dir'));
        const files = await walkRepositoryPaths(root, undefined, { onUnreadableFile: unreadable });
        expect(files.map((file) => file.path)).toEqual([]);
        expect(unreadable).not.toHaveBeenCalled();
      } finally {
        await fs.rm(root, { recursive: true, force: true });
        await fs.rm(outside, { recursive: true, force: true });
      }
    });

    it('skips node_modules', async () => {
      const files = await walkRepositoryPaths(tmpDir);
      const paths = files.map((f) => f.path.replace(/\\/g, '/'));
      expect(paths.every((p) => !p.includes('node_modules'))).toBe(true);
    });

    describe('extensionless shebang detection', () => {
      let shebangDir: string;

      beforeAll(async () => {
        shebangDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-shebang-'));
        await fs.writeFile(path.join(shebangDir, 'manage'), '#!/usr/bin/env python3\nprint(1)\n');
        await fs.writeFile(path.join(shebangDir, 'rake-task'), '#!/usr/bin/ruby\nputs 1\n');
        await fs.writeFile(path.join(shebangDir, 'cli'), '#!/usr/bin/env node\nconsole.log(1)\n');
        await fs.writeFile(path.join(shebangDir, 'artisan'), '#!/usr/bin/env php\n<?php echo 1;\n');
        await fs.writeFile(path.join(shebangDir, 'deploy'), '#!/bin/bash\necho hi\n');
        await fs.writeFile(path.join(shebangDir, 'plain'), 'just some text\n');
        // Extension always wins over content — this .ts is TypeScript regardless of shebang.
        await fs.writeFile(
          path.join(shebangDir, 'typed.ts'),
          '#!/usr/bin/env node\nexport const x = 1;\n',
        );
      });

      afterAll(async () => {
        await fs.rm(shebangDir, { recursive: true, force: true }).catch(() => {});
      });

      const findFile = (files: { path: string; shebangLanguage?: unknown }[], name: string) =>
        files.find((f) => f.path.replace(/\\/g, '/') === name);

      it('attaches supported shebang languages to extensionless scripts', async () => {
        const files = await walkRepositoryPaths(shebangDir);
        expect(findFile(files, 'manage')?.shebangLanguage).toBe(SupportedLanguages.Python);
        expect(findFile(files, 'rake-task')?.shebangLanguage).toBe(SupportedLanguages.Ruby);
        expect(findFile(files, 'cli')?.shebangLanguage).toBe(SupportedLanguages.JavaScript);
        expect(findFile(files, 'artisan')?.shebangLanguage).toBe(SupportedLanguages.PHP);
      });

      it('never attaches a language for shell shebangs or non-shebang files', async () => {
        const files = await walkRepositoryPaths(shebangDir);
        expect(findFile(files, 'deploy')?.shebangLanguage).toBeUndefined();
        expect(findFile(files, 'plain')?.shebangLanguage).toBeUndefined();
      });

      it('does not attach a shebang language when the extension already resolves', async () => {
        const files = await walkRepositoryPaths(shebangDir);
        expect(findFile(files, 'typed.ts')?.shebangLanguage).toBeUndefined();
      });
    });

    it('skips .git directory', async () => {
      const files = await walkRepositoryPaths(tmpDir);
      const paths = files.map((f) => f.path.replace(/\\/g, '/'));
      expect(paths.every((p) => !p.includes('.git/'))).toBe(true);
    });

    it('skips nested Git worktrees marked by a .git file', async () => {
      const nestedRoot = path.join(tmpDir, 'release-worktree');
      await fs.mkdir(path.join(nestedRoot, 'src'), { recursive: true });
      await fs.writeFile(path.join(nestedRoot, '.git'), 'gitdir: /tmp/worktrees/release\n');
      await fs.writeFile(
        path.join(nestedRoot, 'src', 'nested.ts'),
        'export const nested = true;\n',
      );

      try {
        const files = await walkRepositoryPaths(tmpDir);
        expect(files.every((file) => !file.path.startsWith('release-worktree/'))).toBe(true);
      } finally {
        await fs.rm(nestedRoot, { recursive: true, force: true });
      }
    });

    it('skips nested repositories marked by a .git directory', async () => {
      const nestedRoot = path.join(tmpDir, 'embedded-repo');
      await fs.mkdir(path.join(nestedRoot, '.git'), { recursive: true });
      await fs.mkdir(path.join(nestedRoot, 'src'), { recursive: true });
      await fs.writeFile(path.join(nestedRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      await fs.writeFile(
        path.join(nestedRoot, 'src', 'nested.ts'),
        'export const nested = true;\n',
      );

      try {
        const files = await walkRepositoryPaths(tmpDir);
        expect(files.every((file) => !file.path.startsWith('embedded-repo/'))).toBe(true);
      } finally {
        await fs.rm(nestedRoot, { recursive: true, force: true });
      }
    });

    it('skips an included path inside a nested repository without a repo-wide marker search', async () => {
      const nestedRoot = path.join(tmpDir, 'scoped-embedded');
      await fs.mkdir(path.join(nestedRoot, '.git'), { recursive: true });
      await fs.mkdir(path.join(nestedRoot, 'src'), { recursive: true });
      await fs.writeFile(path.join(nestedRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      await fs.writeFile(path.join(nestedRoot, 'src', 'nested.ts'), 'export const n = 1;\n');
      try {
        const files = await walkRepositoryPaths(tmpDir, undefined, {
          includePaths: ['scoped-embedded/src/nested.ts', 'src/index.ts'],
        });
        expect(files.map((file) => file.path)).toEqual(['src/index.ts']);
      } finally {
        await fs.rm(nestedRoot, { recursive: true, force: true });
      }
    });

    it('still excludes descendant repositories under a directory or root include scope', async () => {
      const nestedRoot = path.join(tmpDir, 'src', 'dir-embedded');
      await fs.mkdir(path.join(nestedRoot, '.git'), { recursive: true });
      await fs.writeFile(path.join(nestedRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      await fs.writeFile(path.join(nestedRoot, 'foreign.ts'), 'export const f = 1;\n');
      try {
        for (const includePaths of [['src'], ['.']]) {
          const files = await walkRepositoryPaths(tmpDir, undefined, { includePaths });
          expect(files.some((file) => file.path.startsWith('src/dir-embedded/'))).toBe(false);
        }
      } finally {
        await fs.rm(nestedRoot, { recursive: true, force: true });
      }
    });

    it('still scans a crate whose .git directory is a stray empty leftover', async () => {
      const crateRoot = path.join(tmpDir, 'core-crate');
      await fs.mkdir(path.join(crateRoot, '.git'), { recursive: true });
      await fs.mkdir(path.join(crateRoot, 'src'), { recursive: true });
      await fs.writeFile(
        path.join(crateRoot, 'src', 'lib.ts'),
        'export const stillIndexed = true;\n',
      );

      try {
        const files = await walkRepositoryPaths(tmpDir);
        const paths = files.map((file) => file.path.replace(/\\/g, '/'));
        expect(paths).toContain('core-crate/src/lib.ts');
        expect(paths.every((p) => !p.includes('/.git/'))).toBe(true);
      } finally {
        await fs.rm(crateRoot, { recursive: true, force: true });
      }
    });

    it('discovers docs in dot-directories while skipping operational dot-directories', async () => {
      const dotDocsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-dotdocs-'));
      await fs.mkdir(path.join(dotDocsDir, '.memory-bank'), { recursive: true });
      await fs.mkdir(path.join(dotDocsDir, '.git'), { recursive: true });
      await fs.mkdir(path.join(dotDocsDir, '.ontoindex'), { recursive: true });
      await fs.writeFile(path.join(dotDocsDir, '.memory-bank', 'adr.md'), '# ADR\n');
      await fs.writeFile(path.join(dotDocsDir, '.git', 'HEAD'), 'ref: refs/heads/main');
      await fs.writeFile(path.join(dotDocsDir, '.ontoindex', 'snapshot.json'), '{}');

      try {
        const files = await walkRepositoryPaths(dotDocsDir);
        const paths = files.map((f) => f.path.replace(/\\/g, '/'));

        expect(paths).toContain('.memory-bank/adr.md');
        expect(paths.every((p) => !p.startsWith('.git/'))).toBe(true);
        expect(paths.every((p) => !p.startsWith('.ontoindex/'))).toBe(true);
      } finally {
        await fs.rm(dotDocsDir, { recursive: true, force: true });
      }
    });

    it('returns file sizes', async () => {
      const files = await walkRepositoryPaths(tmpDir);
      for (const file of files) {
        expect(typeof file.size).toBe('number');
        expect(file.size).toBeGreaterThan(0);
      }
    });

    it('calls progress callback', async () => {
      const onProgress = vi.fn();
      await walkRepositoryPaths(tmpDir, onProgress);
      expect(onProgress).toHaveBeenCalled();
    });

    it('limits discovery to included directories before ignore filtering', async () => {
      const includeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-include-'));
      await fs.mkdir(path.join(includeDir, 'src', 'kept'), { recursive: true });
      await fs.mkdir(path.join(includeDir, 'src', 'ignored'), { recursive: true });
      await fs.mkdir(path.join(includeDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(includeDir, 'src', 'kept', 'index.ts'), 'export const x = 1;');
      await fs.writeFile(path.join(includeDir, 'src', 'ignored', 'skip.ts'), 'export const y = 1;');
      await fs.writeFile(path.join(includeDir, 'docs', 'guide.md'), '# Guide\n');
      await fs.writeFile(path.join(includeDir, '.gitignore'), 'src/ignored/\n');

      try {
        const files = await walkRepositoryPaths(includeDir, undefined, {
          includePaths: ['src'],
        });
        const paths = files.map((f) => f.path).sort();

        expect(paths).toEqual(['src/kept/index.ts']);
      } finally {
        await fs.rm(includeDir, { recursive: true, force: true });
      }
    });

    it('accepts absolute include paths that resolve inside the repository', async () => {
      const includeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-include-'));
      await fs.mkdir(path.join(includeDir, 'src'), { recursive: true });
      await fs.writeFile(path.join(includeDir, 'src', 'index.ts'), 'export const x = 1;');
      await fs.writeFile(path.join(includeDir, 'outside.ts'), 'export const y = 1;');

      try {
        const files = await walkRepositoryPaths(includeDir, undefined, {
          includePaths: [path.join(includeDir, 'src')],
        });

        expect(files.map((f) => f.path)).toEqual(['src/index.ts']);
      } finally {
        await fs.rm(includeDir, { recursive: true, force: true });
      }
    });

    it('rejects include paths that escape the repository', async () => {
      const includeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-include-'));
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-outside-'));

      try {
        await expect(normalizeRepositoryIncludePaths(includeDir, [outsideDir])).rejects.toThrow(
          '--include-path must stay inside the repository',
        );
        await expect(
          walkRepositoryPaths(includeDir, undefined, { includePaths: ['..'] }),
        ).rejects.toThrow('--include-path must stay inside the repository');
      } finally {
        await fs.rm(includeDir, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    });

    // ─── Unhappy paths ────────────────────────────────────────────────

    it('throws or returns empty for non-existent directory', async () => {
      try {
        const files = await walkRepositoryPaths('/nonexistent/path/xyz123');
        // If it doesn't throw, it should return empty
        expect(files).toEqual([]);
      } catch (err: any) {
        expect(err).toBeDefined();
      }
    });

    it('returns empty for directory with only ignored files', async () => {
      const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-empty-'));
      await fs.mkdir(path.join(emptyDir, '.git'), { recursive: true });
      await fs.writeFile(path.join(emptyDir, '.git', 'HEAD'), 'ref: refs/heads/main');

      try {
        const files = await walkRepositoryPaths(emptyDir);
        expect(files).toEqual([]);
      } finally {
        await fs.rm(emptyDir, { recursive: true, force: true });
      }
    });

    it('returns empty for truly empty directory', async () => {
      const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-truly-empty-'));
      try {
        const files = await walkRepositoryPaths(emptyDir);
        expect(files).toEqual([]);
      } finally {
        await fs.rm(emptyDir, { recursive: true, force: true });
      }
    });
  });

  describe('.gitignore support', () => {
    let gitignoreDir: string;

    beforeAll(async () => {
      gitignoreDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-gitignore-'));

      // Create directory structure
      await fs.mkdir(path.join(gitignoreDir, 'src'), { recursive: true });
      await fs.mkdir(path.join(gitignoreDir, 'data', 'cache'), { recursive: true });
      await fs.mkdir(path.join(gitignoreDir, 'logs'), { recursive: true });

      // Source files (should be indexed)
      await fs.writeFile(
        path.join(gitignoreDir, 'src', 'index.ts'),
        'export const main = () => {}',
      );
      await fs.writeFile(
        path.join(gitignoreDir, 'src', 'utils.ts'),
        'export const helper = () => {}',
      );

      // Data files (should be ignored via .gitignore)
      await fs.writeFile(path.join(gitignoreDir, 'data', 'cache', 'file.json'), '{}');
      await fs.writeFile(path.join(gitignoreDir, 'logs', 'app.log'), 'log entry');

      // .gitignore
      await fs.writeFile(path.join(gitignoreDir, '.gitignore'), 'data/\nlogs/\n');
    });

    afterAll(async () => {
      await fs.rm(gitignoreDir, { recursive: true, force: true });
    });

    it('excludes directories listed in .gitignore', async () => {
      const files = await walkRepositoryPaths(gitignoreDir);
      const paths = files.map((f) => f.path.replace(/\\/g, '/'));

      // Source files should be present
      expect(paths.some((p) => p.includes('src/index.ts'))).toBe(true);
      expect(paths.some((p) => p.includes('src/utils.ts'))).toBe(true);

      // Ignored directories should not be present
      expect(paths.every((p) => !p.includes('data/'))).toBe(true);
      expect(paths.every((p) => !p.includes('logs/'))).toBe(true);
    });

    it('still applies hardcoded ignore list alongside .gitignore', async () => {
      // Add node_modules (hardcoded ignore) to verify both work
      await fs.mkdir(path.join(gitignoreDir, 'node_modules', 'pkg'), { recursive: true });
      await fs.writeFile(
        path.join(gitignoreDir, 'node_modules', 'pkg', 'index.js'),
        'module.exports = {}',
      );

      const files = await walkRepositoryPaths(gitignoreDir);
      const paths = files.map((f) => f.path.replace(/\\/g, '/'));

      expect(paths.every((p) => !p.includes('node_modules'))).toBe(true);
      expect(paths.every((p) => !p.includes('data/'))).toBe(true);

      await fs.rm(path.join(gitignoreDir, 'node_modules'), { recursive: true, force: true });
    });
  });

  describe('.ontoindexignore support', () => {
    let nexusignoreDir: string;

    beforeAll(async () => {
      nexusignoreDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-nexusignore-'));

      await fs.mkdir(path.join(nexusignoreDir, 'src'), { recursive: true });
      await fs.mkdir(path.join(nexusignoreDir, 'local', 'grafana'), { recursive: true });

      await fs.writeFile(
        path.join(nexusignoreDir, 'src', 'index.ts'),
        'export const main = () => {}',
      );
      await fs.writeFile(path.join(nexusignoreDir, 'local', 'grafana', 'module.js'), 'var x = 1;');

      // Only .ontoindexignore, no .gitignore
      await fs.writeFile(path.join(nexusignoreDir, '.ontoindexignore'), 'local/\n');
    });

    afterAll(async () => {
      await fs.rm(nexusignoreDir, { recursive: true, force: true });
    });

    it('excludes directories listed in .ontoindexignore', async () => {
      const files = await walkRepositoryPaths(nexusignoreDir);
      const paths = files.map((f) => f.path.replace(/\\/g, '/'));

      expect(paths.some((p) => p.includes('src/index.ts'))).toBe(true);
      expect(paths.every((p) => !p.includes('local/'))).toBe(true);
    });
  });

  describe('combined .gitignore + .ontoindexignore', () => {
    let combinedDir: string;

    beforeAll(async () => {
      combinedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-combined-'));

      await fs.mkdir(path.join(combinedDir, 'src'), { recursive: true });
      await fs.mkdir(path.join(combinedDir, 'data'), { recursive: true });
      await fs.mkdir(path.join(combinedDir, 'local', 'plugins'), { recursive: true });

      await fs.writeFile(path.join(combinedDir, 'src', 'index.ts'), 'export const main = () => {}');
      await fs.writeFile(path.join(combinedDir, 'data', 'dump.json'), '{}');
      await fs.writeFile(path.join(combinedDir, 'local', 'plugins', 'module.js'), 'var x = 1;');

      await fs.writeFile(path.join(combinedDir, '.gitignore'), 'data/\n');
      await fs.writeFile(path.join(combinedDir, '.ontoindexignore'), 'local/\n');
    });

    afterAll(async () => {
      await fs.rm(combinedDir, { recursive: true, force: true });
    });

    it('excludes directories from both files', async () => {
      const files = await walkRepositoryPaths(combinedDir);
      const paths = files.map((f) => f.path.replace(/\\/g, '/'));

      expect(paths.sort()).toEqual(['src/index.ts']);
    });
  });

  describe('ONTOINDEX_NO_GITIGNORE env var', () => {
    let envDir: string;

    beforeAll(async () => {
      envDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-noignore-'));

      await fs.mkdir(path.join(envDir, 'src'), { recursive: true });
      await fs.mkdir(path.join(envDir, 'data'), { recursive: true });

      await fs.writeFile(path.join(envDir, 'src', 'index.ts'), 'export const main = () => {}');
      await fs.writeFile(path.join(envDir, 'data', 'dump.json'), '{}');

      await fs.writeFile(path.join(envDir, '.gitignore'), 'data/\n');
    });

    afterAll(async () => {
      await fs.rm(envDir, { recursive: true, force: true });
    });

    it('excludes gitignored directory by default', async () => {
      const files = await walkRepositoryPaths(envDir);
      const paths = files.map((f) => f.path.replace(/\\/g, '/'));
      expect(paths.every((p) => !p.includes('data/'))).toBe(true);
    });

    it('includes gitignored directory when ONTOINDEX_NO_GITIGNORE is set', async () => {
      const original = process.env.ONTOINDEX_NO_GITIGNORE;
      process.env.ONTOINDEX_NO_GITIGNORE = '1';
      try {
        const files = await walkRepositoryPaths(envDir);
        const paths = files.map((f) => f.path.replace(/\\/g, '/'));
        expect(paths.some((p) => p.includes('data/dump.json'))).toBe(true);
      } finally {
        if (original === undefined) {
          delete process.env.ONTOINDEX_NO_GITIGNORE;
        } else {
          process.env.ONTOINDEX_NO_GITIGNORE = original;
        }
      }
    });
  });

  describe('readFileContents', () => {
    it('reads file contents by relative paths', async () => {
      const contents = await readFileContents(tmpDir, ['src/index.ts', 'src/utils.ts']);
      expect(contents.get('src/index.ts')).toContain('main');
      expect(contents.get('src/utils.ts')).toContain('helper');
    });

    it('handles empty path list', async () => {
      const contents = await readFileContents(tmpDir, []);
      expect(contents.size).toBe(0);
    });

    it('skips non-existent files gracefully', async () => {
      const contents = await readFileContents(tmpDir, ['nonexistent.ts']);
      expect(contents.size).toBe(0);
    });

    // ─── Unhappy paths ────────────────────────────────────────────────

    it('skips multiple non-existent files gracefully', async () => {
      const contents = await readFileContents(tmpDir, ['a.ts', 'b.ts', 'c.ts']);
      expect(contents.size).toBe(0);
    });

    it('handles binary file content without crashing', async () => {
      const contents = await readFileContents(tmpDir, ['src/image.png']);
      // May return content or skip — should not throw
      expect(contents.size).toBeLessThanOrEqual(1);
    });
  });
});

describe('filesystem-walker root-file allowlist', () => {
  const rootFiles = [
    'SECURITY.md',
    'CONTRIBUTING.md',
    'CHANGELOG.md',
    'CODE_OF_CONDUCT.md',
    'LICENSE.md',
  ];
  let repoPath: string;

  beforeEach(async () => {
    repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-walker-root-files-'));
    await Promise.all(
      rootFiles.map((fileName) => fs.writeFile(path.join(repoPath, fileName), fileName)),
    );
  });

  afterEach(async () => {
    await fs.rm(repoPath, { recursive: true, force: true });
  });

  it('returns all allowlisted root files when includeFiles is provided', async () => {
    const files = await walkRepositoryPaths(repoPath, undefined, { includeFiles: rootFiles });

    expect(files.map((file) => file.path).sort()).toEqual([...rootFiles].sort());
  });

  it('continues to omit the root files when includeFiles is absent', async () => {
    const files = await walkRepositoryPaths(repoPath);

    expect(files.map((file) => file.path)).toEqual([]);
  });

  it('includes a large allowlisted root file', async () => {
    await fs.writeFile(path.join(repoPath, 'CONTRIBUTING.md'), 'x'.repeat(512 * 1024 + 1));

    const files = await walkRepositoryPaths(repoPath, undefined, { includeFiles: rootFiles });

    expect(files.map((file) => file.path)).toContain('CONTRIBUTING.md');
  });
});
