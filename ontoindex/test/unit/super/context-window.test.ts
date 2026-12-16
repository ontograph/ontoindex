import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it, expect, vi } from 'vitest';
import { implementationWindow, verifiedWindow } from '../../../src/mcp/super/context-window.js';
import { searchTaskFiles } from '../../../src/mcp/super/task-context-search.js';
import { gnContext } from '../../../src/mcp/super/context.js';

vi.mock('../../../src/mcp/super/explore.js', () => ({
  gnExplore: async () => ({ topSymbols: [], topProcesses: [], warnings: ['Keep diagnostics.'] }),
}));

const terms = ['ticket', 'barcode', 'reject', 'expired'];
const candidates = ['docs.md', 'overview.ts', 'service.ts'].map((path) => ({
  path,
  contentTerms: terms,
}));
const query = 'reject expired barcode ticket';

it('requires local evidence and ignores solitary comments, imports and repeated common terms', () => {
  const choice = implementationWindow(candidates, terms, query, (p) =>
    p === 'service.ts'
      ? [
          { line: 1010, text: '// reject expired ticket' },
          { line: 1011, text: 'if (!barcode) return false;' },
        ]
      : [
          { line: 1, text: '// ' + query },
          { line: 20, text: 'import {barcode, ticket, expired} from "./x"' },
          { line: 30, text: 'ticket(ticket, ticket)' },
        ],
  );
  expect(choice).toMatchObject({ path: 'service.ts', anchor: 1011 });
  expect(
    implementationWindow(candidates, terms, query, () => [{ line: 1, text: '// ' + query }]),
  ).toBeUndefined();
  expect(
    implementationWindow(candidates, terms, query, () => [
      { line: 1, text: 'if(ticket)' },
      { line: 101, text: 'barcode()' },
      { line: 221, text: 'reject()' },
    ]),
  ).toBeUndefined();
});

it('reassembles verified source across multibyte parts and drops stale or partial anchors', () => {
  const half = 'абв'.repeat(20);
  const hint = { path: 'a.ts', anchor: 10, start: 2, end: 18, text: half + half };
  const pieces = [
    { line: 8, text: 'never jump over a missing line' },
    { line: 9, text: half, part: { index: 0, continues: true } },
    { line: 10, text: half, part: { index: 0, continues: true } },
    { line: 10, text: half, part: { index: 1, continues: false } },
    { line: 11, text: 'end' },
  ];
  expect(verifiedWindow(hint, pieces)).toEqual({
    startLine: 10,
    endLine: 11,
    content: '10: ' + hint.text + '\n11: end',
  });
  expect(verifiedWindow({ ...hint, text: 'stale' }, pieces)).toBeUndefined();
  expect(verifiedWindow(hint, pieces.slice(0, 3))).toBeUndefined();
});
it('does not rescan candidates for broad one-term searches', () => {
  const reader = vi.fn();
  expect(implementationWindow(candidates, ['ticket'], 'ticket', reader)).toBeUndefined();
  expect(reader).not.toHaveBeenCalled();
});

it('finds a late branch outside graph leaders, rechecks source and keeps warnings and budgets', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-window-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    for (let i = 0; i < 6; i++)
      await fs.writeFile(
        path.join(root, 'ticket-barcode-expired-' + i + '.ts'),
        '// expired barcode ticket\n',
      );
    const file = path.join(root, 'core.ts');
    const branch = 'if (expired(ticket)) return reject(barcode);';
    await fs.writeFile(file, '\n'.repeat(350) + branch + '\n');
    git('add', '.');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'base',
    );
    const commit = git('rev-parse', 'HEAD');
    await fs.writeFile(file, '\n'.repeat(380) + branch + '\n');
    expect((await searchTaskFiles(root, query, commit)).window).toMatchObject({
      path: 'core.ts',
      anchor: 351,
    });
    expect((await searchTaskFiles(root, query)).window).toMatchObject({
      path: 'core.ts',
      anchor: 381,
    });
    expect(
      (await searchTaskFiles(root, query, undefined, (p) => p !== 'core.ts')).window,
    ).toBeUndefined();
    const runtime = {
      resolveRepo: async (id: string) => ({ id, repoPath: root }),
      callTool: async () => ({}),
    };
    const page = await gnContext(
      'fixture',
      { action: 'context', query, budget_bytes: 5500 },
      runtime,
      { repackContext: true },
    );
    expect(page.warnings).toContain('Keep diagnostics.');
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(5500);
    expect(page.excerpts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'core.ts',
          content: expect.stringContaining('381: ' + branch),
        }),
      ]),
    );
    const legacy = await gnContext(
      'fixture',
      { action: 'context', query, api_version: 1 },
      runtime,
    );
    expect(legacy.excerpts).not.toContainEqual(
      expect.objectContaining({ reason: 'Nearby query terms in source.' }),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
