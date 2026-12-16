import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  gnContext,
  validateContextParams,
  type ContextParams,
} from '../../../src/mcp/super/context.js';
import { findContext } from '../../../src/mcp/super/context-find.js';
import { GuidedNavigation } from '../../../src/mcp/super/guided-navigation.js';

describe('find file glob', () => {
  it('filters workspace text and keeps the filtered regex snapshot across gn_find pages', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'onto-find-glob-')));
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({}),
    };
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      await mkdir(path.join(root, 'src'));
      await mkdir(path.join(root, 'src/secrets'));
      const file = path.join(root, 'src/a.ts');
      const lines = Array.from({ length: 10 }, (_, i) => `needle ${i}`);
      await writeFile(file, ['before', ...lines, 'last'].join('\n'));
      await writeFile(path.join(root, 'src/a.js'), 'needle 0');
      await writeFile(path.join(root, 'src/secrets/key.ts'), 'needle 0');
      await writeFile(path.join(root, 'outside.ts'), 'needle 0');
      await symlink(file, path.join(root, 'src/link.ts'));
      const result = await gnContext(
        root,
        { action: 'find', pattern: 'needle 0', scope: 'src', file_glob: '**/*.ts' },
        runtime,
      );
      expect(result.source).toBe('working-tree');
      expect(result.matches).toMatchObject([
        { path: 'src/a.ts', line: 2, context: [{ text: 'before' }, { text: 'needle 1' }] },
      ]);
      expect(result.skippedPaths).toEqual(['src/link.ts']);

      const guide = new GuidedNavigation();
      const find = (args: Record<string, unknown>) =>
        gnContext(root, guide.route('gn_find', args) as unknown as ContextParams, runtime);
      const limits = { budget_bytes: 1024, token_budget: 256 };
      let page = await find({
        ...limits,
        file_glob: 'src/a.*s',
        paths: ['src/a.ts', 'outside.ts'],
        patterns: ['^needle [0-9]$', '^last$'],
        regex: true,
        context_lines: 0,
      });
      expect(page.continuationCursor).toBeTruthy();
      await writeFile(file, 'changed');
      const matches: unknown[] = [];
      for (;;) {
        matches.push(...(page.matches as unknown[]));
        if (!page.continuationCursor) break;
        page = await find({ ...limits, cursor: page.continuationCursor });
      }
      expect(matches).toMatchObject(
        [...lines, 'last'].map((text) => ({ path: 'src/a.ts', text, context: [] })),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lists safe Git-visible files, trees and budgeted continuations', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'onto-files-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({}),
    };
    try {
      git('init', '-q');
      await mkdir(path.join(root, 'src', 'sub'), { recursive: true });
      await mkdir(path.join(root, 'secrets'));
      await writeFile(path.join(root, '.gitignore'), 'ignored.ts\n');
      await writeFile(path.join(root, '.env'), 'private');
      await writeFile(path.join(root, 'secrets', 'private.ts'), 'private');
      await writeFile(path.join(root, 'ignored.ts'), 'ignored');
      await writeFile(path.join(root, 'src', 'sub', 'committed.ts'), 'old');
      await writeFile(path.join(root, 'src', 'deleted.ts'), 'old');
      git('add', 'src/sub/committed.ts', 'src/deleted.ts');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture');
      const commit = git('rev-parse', 'HEAD').toString().trim();
      await rm(path.join(root, 'src', 'deleted.ts'));
      await symlink(
        path.join(root, 'src', 'sub', 'committed.ts'),
        path.join(root, 'src', 'link.ts'),
      );
      await writeFile(path.join(root, 'src', 'sub', 'later.ts'), 'new');
      await writeFile(path.join(root, 'src', 'name@tag+value.ts'), 'new');
      for (let i = 0; i < 80; i++) await writeFile(path.join(root, 'src', `item${i}.ts`), 'x');
      const committed = await findContext(
        root,
        { action: 'find', file_glob: '**/*.ts' },
        runtime,
        4000,
        { commit, generationId: 'generation' },
      );
      expect(committed.source).toBe('committed-index');
      expect(committed.matches).toEqual([
        { path: 'src/deleted.ts', type: 'file' },
        { path: 'src/sub/committed.ts', type: 'file' },
      ]);
      const tree = await gnContext(
        root,
        { action: 'auto', file_glob: '**/*.ts', path: 'src', depth: 1 },
        runtime,
      );
      expect(tree.matches).toContainEqual({ path: 'src/sub', type: 'directory' });
      expect(tree.matches).toContainEqual({ path: 'src/name@tag+value.ts', type: 'file' });
      expect(tree.matches).not.toContainEqual({ path: 'src/sub/later.ts', type: 'file' });
      const exact = await gnContext(
        root,
        { action: 'find', file_glob: 'src/name@tag+value.ts' },
        runtime,
      );
      expect(exact.matches).toEqual([{ path: 'src/name@tag+value.ts', type: 'file' }]);
      let page = await gnContext(
        root,
        { action: 'find', file_glob: '**/*.ts', budget_bytes: 1024, token_budget: 256 },
        runtime,
      );
      const all: Array<{ path: string }> = [];
      let pages = 0;
      for (;;) {
        pages++;
        all.push(...(page.matches as Array<{ path: string }>));
        if (!page.continuationCursor) break;
        page = await gnContext(
          root,
          {
            action: 'find',
            cursor: page.continuationCursor as string,
            budget_bytes: 1024,
            token_budget: 256,
          },
          runtime,
        );
      }
      expect(pages).toBeGreaterThan(1);
      expect(all).toHaveLength(83);
      expect(new Set(all.map((m) => m.path)).size).toBe(83);
      expect(all.map((m) => m.path)).not.toContain('secrets/private.ts');
      expect(all.map((m) => m.path)).not.toContain('ignored.ts');
      expect(all.map((m) => m.path)).not.toContain('src/deleted.ts');
      expect(all.map((m) => m.path)).not.toContain('src/link.ts');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('filters a large committed tree before enforcing the match limit', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'onto-files-large-')));
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({}),
    };
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: root,
        input: 'content',
      })
        .toString()
        .trim();
      const input =
        Array.from(
          { length: 10001 },
          (_, i) => `100644 blob ${blob}\tfile${String(i).padStart(5, '0')}.ts\n`,
        ).join('') + `100644 blob ${blob}\ttarget.ts\n`;
      const commit = execFileSync('git', ['mktree'], { cwd: root, input }).toString().trim();
      const source = { commit, generationId: 'generation' };
      const result = await findContext(
        root,
        { action: 'find', file_glob: 'target.ts' },
        runtime,
        4000,
        source,
      );
      expect(result.matches).toEqual([{ path: 'target.ts', type: 'file' }]);
      const filtered = await findContext(
        root,
        { action: 'find', file_glob: 'target*.ts', pattern: 'content' },
        runtime,
        4000,
        source,
      );
      expect(filtered.source).toBe('committed-index');
      expect(filtered.matches).toMatchObject([
        { path: 'target.ts', line: 1, text: 'content', read: { read_mode: 'committed' } },
      ]);
      await expect(
        findContext(root, { action: 'find', file_glob: '*.ts' }, runtime, 4000, source),
      ).rejects.toThrow('File listing exceeds 10000 files');
      await expect(
        findContext(root, { action: 'find', pattern: 'content' }, runtime, 4000, source),
      ).rejects.toThrow('Search exceeds 10000 files');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects unsafe or conflicting selectors', () => {
    for (const extra of [
      { file_glob: '../*' },
      { file_glob: '/**/*' },
      { file_glob: '{a,b}' },
      { file_glob: '@(a|b)' },
      { file_glob: '*'.repeat(17) },
      { file_glob: '../*', pattern: 'x' },
      { file_glob: '**/*', pattern: 'x', patterns: ['y'] },
      { file_glob: '**/*', patterns: [] },
      { file_glob: '**/*', pattern: 'x', depth: 1 },
      { file_glob: '**/*', cursor: 'old' },
      { file_glob: '**/*', context_lines: 0 },
      { file_glob: '**/*', within_symbol: 'x' },
      { file_glob: '**/*', regex: true },
      { file_glob: '**/*', depth: 0 },
      { file_glob: '**/*', depth: 1, paths: ['src'] },
    ])
      expect(() => validateContextParams({ action: 'find', ...extra })).toThrow();
  });
});
