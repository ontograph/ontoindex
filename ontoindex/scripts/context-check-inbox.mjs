// Private, bounded bearer-capability inbox shared only by the local capture CLI and MCP.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const KEY = /^ctx-check-v1-[0-9a-f]{64}$/;
const HANDLE = /^capture:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TTL = 30 * 60 * 1000;
const MAX = 64;
const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
const root = path.join(
  process.platform === 'win32' ? os.tmpdir() : '/tmp',
  `ontoindex-check-inbox-${uid}`,
);

async function privateDir(dir, create) {
  if (uid === undefined) throw new Error('Private check inbox is unavailable on this platform.');
  if (create)
    try {
      await fs.mkdir(dir, { mode: 0o700 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  const stat = await fs.lstat(dir);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== uid ||
    (stat.mode & 0o777) !== 0o700
  )
    throw new Error('Unsafe check inbox directory.');
}

function digest(repo) {
  return createHash('sha256').update(repo).digest('hex');
}
function validOutcome(value) {
  return (
    value &&
    HANDLE.test(value.handle) &&
    (value.exitCode === null ||
      (Number.isSafeInteger(value.exitCode) && value.exitCode >= 0 && value.exitCode <= 255)) &&
    (value.signal === null ||
      (typeof value.signal === 'string' && /^[A-Z0-9_]{1,32}$/.test(value.signal)))
  );
}
const sharedReads = process.env.ONTOINDEX_SHARED_READS === '1';
function validSource(value) {
  return (
    value &&
    typeof value.path === 'string' &&
    value.path.length <= 512 &&
    value.path.length > 0 &&
    !value.path.includes('\\') &&
    !value.path.includes('\0') &&
    !path.posix.isAbsolute(value.path) &&
    value.path.split('/').every((part) => part && part !== '.' && part !== '..') &&
    /^[0-9a-f]{64}$/.test(value.sha256) &&
    (!sharedReads ||
      (value.startLine === undefined && value.endLine === undefined) ||
      (Number.isSafeInteger(value.startLine) &&
        Number.isSafeInteger(value.endLine) &&
        value.startLine >= 1 &&
        value.endLine >= value.startLine))
  );
}

async function publish(key, value, kind) {
  if (!KEY.test(key) || !(kind === 'source' ? validSource(value) : validOutcome(value)))
    throw new Error('Invalid inbox association.');
  const repo = await fs.realpath(value.repo);
  await privateDir(root, true);
  const directory = path.join(root, key);
  await privateDir(directory, true);
  for (let i = 0; i < MAX; i++) {
    const slot = path.join(directory, String(i));
    try {
      await fs.mkdir(slot, { mode: 0o700 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        await privateDir(slot, false);
        const stat = await fs.lstat(slot);
        if (Date.now() - stat.mtimeMs > TTL) await fs.rm(slot, { recursive: true, force: true });
      } catch {
        /* Leave unsafe or concurrently removed entries alone. */
      }
      continue;
    }
    try {
      const data = JSON.stringify({
        repo: digest(repo),
        at: Date.now(),
        ...(kind === 'source'
          ? {
              path: value.path,
              sha256: value.sha256,
              ...(!sharedReads || value.startLine === undefined
                ? {}
                : { startLine: value.startLine, endLine: value.endLine }),
            }
          : { exitCode: value.exitCode, signal: value.signal, handle: value.handle }),
      });
      const temp = path.join(slot, `pending-${randomUUID()}`);
      const file = await fs.open(
        temp,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.writeFile(data);
      } finally {
        await file.close();
      }
      await fs.rename(temp, path.join(slot, `${kind}.json`));
      return;
    } catch (error) {
      await fs.rm(slot, { recursive: true, force: true });
      throw error;
    }
  }
  throw new Error('Check inbox is full.');
}
export async function publishCheck(key, outcome) {
  return publish(key, outcome, 'outcome');
}
export async function publishSourceRead(key, source) {
  return publish(key, source, 'source');
}

async function collect(key, repo, kind) {
  if (!KEY.test(key)) return [];
  const directory = path.join(root, key);
  try {
    await privateDir(root, false);
    await privateDir(directory, false);
  } catch {
    return [];
  }
  const realRepo = await fs.realpath(repo);
  const results = [];
  for (let i = 0; i < MAX; i++) {
    const slot = path.join(directory, String(i));
    try {
      await privateDir(slot, false);
      const claimed = path.join(slot, `claimed-${randomUUID()}`);
      await fs.rename(path.join(slot, `${kind}.json`), claimed);
      const handle = await fs.open(claimed, constants.O_RDONLY | constants.O_NOFOLLOW);
      let data;
      try {
        const stat = await handle.stat();
        if (
          !stat.isFile() ||
          stat.uid !== uid ||
          stat.nlink !== 1 ||
          (stat.mode & 0o777) !== 0o600 ||
          stat.size > 1024
        )
          throw new Error('Invalid check record.');
        const buffer = Buffer.alloc(1025);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > 1024) throw new Error('Invalid check record.');
        data = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
      } finally {
        await handle.close();
      }
      if (
        (kind === 'source' ? validSource(data) : validOutcome(data)) &&
        data.repo === digest(realRepo) &&
        Number.isSafeInteger(data.at) &&
        data.at <= Date.now() &&
        Date.now() - data.at < TTL
      )
        results.push(
          kind === 'source'
            ? {
                path: data.path,
                sha256: data.sha256,
                ...(!sharedReads || data.startLine === undefined
                  ? {}
                  : { startLine: data.startLine, endLine: data.endLine }),
              }
            : { exitCode: data.exitCode, signal: data.signal, handle: data.handle },
        );
      await fs.rm(slot, { recursive: true, force: true });
    } catch (e) {
      // An unfinished writer owns its slot; never consume it before publication.
      if (e.code !== 'ENOENT') continue;
    }
  }
  return results;
}
export async function collectChecks(key, repo) {
  return collect(key, repo, 'outcome');
}
export async function collectSourceReads(key, repo) {
  return collect(key, repo, 'source');
}
