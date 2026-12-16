import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';

const execFileAsync = promisify(execFile);
const hash = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex');
const CACHE_BYTES = 256 * 1024 * 1024;

/** Shared only by linked worktrees of one Git repository and one OS user. */
export async function openEmbeddingCache(
  repo: string,
  model: string,
  revision: string | undefined,
  dimensions: number,
) {
  if (
    !model ||
    !revision ||
    !/^[a-f0-9]{40}$/i.test(revision) ||
    !Number.isInteger(dimensions) ||
    dimensions < 1
  )
    return undefined;
  let db: DatabaseSync | undefined;
  try {
    const sqlite = process.getBuiltinModule?.('node:sqlite') as
      | typeof import('node:sqlite')
      | undefined;
    if (!sqlite) return undefined;
    const { stdout } = await execFileAsync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repo,
      timeout: 10_000,
    });
    const common = await fs.realpath(path.resolve(repo, stdout.trim()));
    const stat = await fs.stat(common);
    if (
      !stat.isDirectory() ||
      (stat.mode & 0o022) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      return undefined;
    const dir = path.join(common, 'ontoindex-embedding-cache-v1');
    await fs.mkdir(dir, { mode: 0o700, recursive: true });
    const cacheStat = await fs.lstat(dir);
    if (
      !cacheStat.isDirectory() ||
      (cacheStat.mode & 0o077) !== 0 ||
      (process.getuid && cacheStat.uid !== process.getuid())
    )
      return undefined;
    const file = path.join(dir, 'vectors.sqlite');
    try {
      const info = await fs.lstat(file);
      if (
        !info.isFile() ||
        (info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid())
      )
        return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      const handle = await fs.open(file, 'wx', 0o600);
      await handle.close();
    }
    db = new sqlite.DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA auto_vacuum=INCREMENTAL;
      CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, bytes BLOB NOT NULL, checksum TEXT NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cache_size (id INTEGER PRIMARY KEY CHECK(id = 1), total INTEGER NOT NULL);
      INSERT OR IGNORE INTO cache_size VALUES (1, (SELECT COALESCE(SUM(size), 0) FROM vectors));
      CREATE TRIGGER IF NOT EXISTS vectors_insert AFTER INSERT ON vectors BEGIN UPDATE cache_size SET total = total + NEW.size WHERE id = 1; END;
      CREATE TRIGGER IF NOT EXISTS vectors_delete AFTER DELETE ON vectors BEGIN UPDATE cache_size SET total = total - OLD.size WHERE id = 1; END;
      CREATE TRIGGER IF NOT EXISTS vectors_update AFTER UPDATE ON vectors BEGIN UPDATE cache_size SET total = total + NEW.size - OLD.size WHERE id = 1; END;`);
    const database = db;
    const identity = JSON.stringify([model, revision, dimensions, 'fp32-mean-normalized-v1']);
    const key = (text: string) => hash(JSON.stringify([identity, text]));
    const select = database.prepare('SELECT bytes, checksum FROM vectors WHERE key = ?');
    const insert = database.prepare(
      'INSERT INTO vectors (key, bytes, checksum, size) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET bytes=excluded.bytes, checksum=excluded.checksum, size=excluded.size',
    );
    let batchesUntilLimitCheck = 0;
    return {
      async read(text: string): Promise<Float32Array | undefined> {
        try {
          const row = select.get(key(text)) as { bytes: Uint8Array; checksum: string } | undefined;
          if (!row || row.bytes.byteLength !== dimensions * 4 || hash(row.bytes) !== row.checksum)
            return undefined;
          const copy = Uint8Array.from(row.bytes);
          const result = new Float32Array(copy.buffer);
          return Array.from(result).every(Number.isFinite) ? result : undefined;
        } catch {
          return undefined;
        }
      },
      async writeBatch(entries: Array<{ text: string; vector: Float32Array }>): Promise<void> {
        try {
          database.exec('BEGIN IMMEDIATE');
          for (const { text, vector } of entries) {
            if (vector.length !== dimensions || !Array.from(vector).every(Number.isFinite))
              throw new Error('Invalid embedding vector');
            const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
            insert.run(key(text), bytes, hash(bytes), bytes.byteLength + 128);
          }
          if (--batchesUntilLimitCheck <= 0) {
            batchesUntilLimitCheck = 128;
            const size = database
              .prepare('SELECT total AS size FROM cache_size WHERE id = 1')
              .get() as { size: number };
            if (size.size > CACHE_BYTES) {
              // Every record occupies at least 128 bytes; this bounds logical
              // payload even when the cache contains different dimensions.
              const remove = Math.ceil((size.size - CACHE_BYTES) / 128);
              database
                .prepare(
                  'DELETE FROM vectors WHERE rowid IN (SELECT rowid FROM vectors ORDER BY rowid LIMIT ?)',
                )
                .run(remove);
            }
          }
          database.exec('COMMIT');
        } catch (error) {
          try {
            database.exec('ROLLBACK');
          } catch {
            /* transaction may not have started */
          }
          throw error;
        }
      },
      close(): void {
        try {
          database.close();
        } catch {
          /* cache is optional */
        }
      },
    };
  } catch {
    try {
      db?.close();
    } catch {
      /* cache is optional */
    }
    return undefined;
  }
}
