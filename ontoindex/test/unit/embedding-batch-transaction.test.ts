import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';
import {
  batchInsertEmbeddings,
  verifyPersistedEmbeddingRows,
} from '../../src/core/embeddings/embedding-pipeline.js';
import { executeQuery, executeWithReusedStatement } from '../../src/core/lbug/lbug-adapter.js';
import { EMBEDDING_DIMS } from '../../src/core/lbug/schema.js';

withTestLbugDB('embedding-batch-transaction', () => {
  describe('embedding batch transaction', () => {
    it('rolls back earlier rows when a later row fails', async () => {
      const row = {
        nodeId: 'transaction-test',
        chunkIndex: 0,
        startLine: 1,
        endLine: 1,
        embedding: Array(EMBEDDING_DIMS).fill(0),
      };
      await expect(batchInsertEmbeddings(executeWithReusedStatement, [row, row])).rejects.toThrow();
      const rows = await executeQuery(
        "MATCH (e:CodeEmbedding) WHERE e.nodeId = 'transaction-test' RETURN count(e) AS count",
      );
      expect(Number(rows[0].count)).toBe(0);
      await batchInsertEmbeddings(executeWithReusedStatement, [row]);
      const inserted = await executeQuery(
        "MATCH (e:CodeEmbedding) WHERE e.nodeId = 'transaction-test' RETURN count(e) AS count",
      );
      expect(Number(inserted[0].count)).toBe(1);
      const [stored] = await executeQuery(
        "MATCH (e:CodeEmbedding) WHERE e.nodeId = 'transaction-test' RETURN e.contentHash AS contentHash, e.chunkContentHash AS chunkContentHash",
      );
      const canonical = JSON.stringify({
        chunkIndex: 0,
        contentHash: stored.contentHash,
        id: 'transaction-test:0',
        nodeId: 'transaction-test',
        ...(stored.chunkContentHash ? { chunkContentHash: stored.chunkContentHash } : {}),
      });
      const digest = `sha256:${createHash('sha256').update(`1\u0000${canonical}`).digest('hex')}`;
      await expect(verifyPersistedEmbeddingRows(executeQuery, 1, digest)).resolves.toBeUndefined();
      await expect(verifyPersistedEmbeddingRows(executeQuery, 2, digest)).rejects.toThrow(
        'completeness check failed',
      );
    });
  });
});
