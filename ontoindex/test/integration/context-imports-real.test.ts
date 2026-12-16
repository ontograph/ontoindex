import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import lbug from '@ladybugdb/core';
import { expect, it } from 'vitest';
import { closeLbug, initLbug } from '../../src/core/lbug/pool-adapter.js';
import { loadImportEdges } from '../../src/mcp/super/context-imports.js';

it('queries and sorts actual file import edges through the pool adapter', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-import-graph-'));
  const dbPath = path.join(root, 'graph');
  const repoId = `context-import-${root}`;
  const db = new lbug.Database(dbPath, 64 * 1024 * 1024);
  const connection = new lbug.Connection(db);
  try {
    for (const statement of [
      'CREATE NODE TABLE File(id STRING, filePath STRING, PRIMARY KEY(id))',
      'CREATE REL TABLE CodeRelation(FROM File TO File, type STRING)',
      "CREATE (:File {id: 'main', filePath: 'main.ts'}), (:File {id: 'z', filePath: 'z.ts'}), (:File {id: 'a', filePath: 'a.ts'})",
      "MATCH (s:File {id: 'main'}), (t:File {id: 'z'}) CREATE (s)-[:CodeRelation {type: 'IMPORTS'}]->(t)",
      "MATCH (s:File {id: 'main'}), (t:File {id: 'a'}) CREATE (s)-[:CodeRelation {type: 'IMPORTS'}]->(t)",
      'CHECKPOINT',
    ]) {
      const response = await connection.query(statement);
      for (const result of Array.isArray(response) ? response : [response]) result.close();
    }
  } finally {
    await connection.close();
    await db.close();
  }
  try {
    await initLbug(repoId, dbPath);
    expect(await loadImportEdges(repoId, ['main.ts'])).toEqual([
      { from: 'main.ts', to: 'a.ts' },
      { from: 'main.ts', to: 'z.ts' },
    ]);
  } finally {
    await closeLbug(repoId);
    await fs.rm(root, { recursive: true, force: true });
  }
}, 120_000);
