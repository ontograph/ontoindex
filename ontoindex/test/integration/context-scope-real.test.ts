import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import lbug from '@ladybugdb/core';
import { expect, it } from 'vitest';
import { closeLbug, initLbug } from '../../src/core/lbug/pool-adapter.js';
import { resolveSymbolCandidates } from '../../src/mcp/local/backend-symbol-resolution.js';
import { runRepomap } from '../../src/mcp/local/backend-repomap.js';

it('resolves scope before the candidate limit in a real graph', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-scope-'));
  const dbPath = path.join(root, 'graph');
  const repoId = `scope-${root}`;
  const db = new lbug.Database(dbPath, 64 * 1024 * 1024);
  const connection = new lbug.Connection(db);
  try {
    const statements = [
      'CREATE NODE TABLE Function(id STRING, name STRING, filePath STRING, startLine INT64, endLine INT64, description STRING, PRIMARY KEY(id))',
      ...Array.from(
        { length: 25 },
        (_, i) =>
          `CREATE (:Function {id: 'outside${i}', name: 'same', filePath: 'src/ab/f${i}.ts', startLine: 0, endLine: 1})`,
      ),
      "CREATE (:Function {id: 'inside', name: 'same', filePath: 'src/a/f.ts', startLine: 0, endLine: 1})",
      'CHECKPOINT',
    ];
    for (const statement of statements) {
      const response = await connection.query(statement);
      for (const result of Array.isArray(response) ? response : [response]) result.close();
    }
  } finally {
    await connection.close();
    await db.close();
  }
  try {
    await initLbug(repoId, dbPath);
    const found = await resolveSymbolCandidates(
      { id: repoId },
      { name: 'same' },
      { scope: 'src/a' },
    );
    expect(found).toMatchObject({ kind: 'ok', symbol: { id: 'inside', filePath: 'src/a/f.ts' } });
    expect(
      await resolveSymbolCandidates({ id: repoId }, { uid: 'outside0' }, { scope: 'src/a' }),
    ).toMatchObject({ kind: 'not_found' });
    const outline = await runRepomap({ id: repoId } as never, {
      focus: ['src/a/f.ts'],
      focus_only: true,
      format: 'outline',
    });
    expect(outline).toMatchObject({
      symbols: [expect.objectContaining({ uid: 'inside', filePath: 'src/a/f.ts' })],
    });
  } finally {
    await closeLbug(repoId);
    await fs.rm(root, { recursive: true, force: true });
  }
}, 120_000);
