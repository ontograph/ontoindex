import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { CheckInbox, verifySourceRead } from '../../../src/mcp/super/check-inbox.js';
import { publishCheck, publishSourceRead } from '../../../scripts/context-check-inbox.mjs';

const cleanup: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(cleanup.splice(0).map((p) => fs.rm(p, { recursive: true, force: true })));
});

it('collects a bounded outcome once only for the issuing server, task, repo and mode', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'check-repo-')));
  const other = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'check-other-')));
  cleanup.push(repo, other);
  const inbox = new CheckInbox();
  const key = inbox.key(repo, 'task', 'workspace');
  cleanup.push(path.join('/tmp', `ontoindex-check-inbox-${process.getuid!()}`, key));
  const result = { repo, exitCode: 0, signal: null, handle: `capture:${randomUUID()}` };
  await publishCheck(key, result);
  expect(await new CheckInbox().collect(key, repo)).toEqual([]);
  expect(await inbox.collect(key, other)).toEqual([]);
  expect(inbox.key(repo, 'other', 'workspace')).not.toBe(key);
  expect(inbox.key(repo, 'task', 'committed')).not.toBe(key);
  const [a, b] = await Promise.all([inbox.collect(key, repo), inbox.collect(key, repo)]);
  expect([...a, ...b]).toEqual([{ exitCode: 0, signal: null, handle: result.handle }]);
  await publishCheck(key, { ...result, repo: other });
  expect(await inbox.collect(key, repo)).toEqual([]);
  await publishCheck(key, result);
  inbox.reset(repo, 'task', 'workspace');
  expect(await inbox.collect(key, repo)).toEqual([]);
  expect(inbox.key(repo, 'task', 'workspace')).not.toBe(key);
});

it('rejects malformed capabilities and ignores symlinked record slots', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'check-repo-')));
  cleanup.push(repo);
  const inbox = new CheckInbox();
  const key = inbox.key(repo, 'task', 'workspace');
  const result = { repo, exitCode: 1, signal: null, handle: `capture:${randomUUID()}` };
  await expect(publishCheck('../unsafe', result)).rejects.toThrow();
  await publishCheck(key, result);
  const directory = path.join('/tmp', `ontoindex-check-inbox-${process.getuid!()}`, key);
  cleanup.push(directory);
  await fs.symlink(repo, path.join(directory, '1'));
  expect(await inbox.collect(key, repo)).toEqual([
    { exitCode: 1, signal: null, handle: result.handle },
  ]);
});

it('isolates source receipts, accepts no traversal and stores no file contents', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'source-repo-')));
  cleanup.push(repo);
  const inbox = new CheckInbox();
  const key = inbox.key(repo, 'task', 'workspace');
  const directory = path.join('/tmp', `ontoindex-check-inbox-${process.getuid!()}`, key);
  cleanup.push(directory);
  const source = { repo, path: 'src/a.ts', sha256: 'a'.repeat(64) };
  await expect(publishSourceRead(key, { ...source, path: '../private' })).rejects.toThrow();
  await publishSourceRead(key, source);
  expect(await inbox.collect(key, repo)).toEqual([]);
  expect(await new CheckInbox().collectSources(key, repo)).toEqual([]);
  expect(
    JSON.parse(await fs.readFile(path.join(directory, '0', 'source.json'), 'utf8')),
  ).toMatchObject({ path: source.path, sha256: source.sha256 });
  expect(await inbox.collectSources(key, repo)).toEqual([
    { path: source.path, sha256: source.sha256 },
  ]);
  expect(await inbox.collectSources(key, repo)).toEqual([]);
});

it('verifies exact range bytes, and rejects changed, oversized and symlinked files', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'source-range-')));
  cleanup.push(repo);
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\r\ntwo\r\nthree');
  const sha256 = createHash('sha256').update('two\r\nthree').digest('hex');
  const source = { path: 'a.txt', sha256, startLine: 2, endLine: 3 };
  expect(await verifySourceRead(repo, source)).toEqual([
    { line: 2, text: 'two\r' },
    { line: 3, text: 'three' },
  ]);
  expect(await verifySourceRead(repo, { ...source, endLine: 4 })).toBeUndefined();
  await fs.symlink('a.txt', path.join(repo, 'link.txt'));
  expect(await verifySourceRead(repo, { ...source, path: 'link.txt' })).toBeUndefined();
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\r\nchanged\r\nthree');
  expect(await verifySourceRead(repo, source)).toBeUndefined();
  await fs.writeFile(path.join(repo, 'a.txt'), Buffer.alloc(1024 * 1024 + 1));
  expect(await verifySourceRead(repo, source)).toBeUndefined();
});

it('rejects source receipts with only one bound or an invalid range', async () => {
  vi.stubEnv('ONTOINDEX_SHARED_READS', '1');
  vi.resetModules();
  const { publishSourceRead } = await import('../../../scripts/context-check-inbox.mjs');
  const { CheckInbox } = await import('../../../src/mcp/super/check-inbox.js');
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'source-bounds-')));
  cleanup.push(repo);
  const inbox = new CheckInbox();
  const key = inbox.key(repo, 'task', 'workspace');
  cleanup.push(path.join('/tmp', `ontoindex-check-inbox-${process.getuid!()}`, key));
  const base = { repo, path: 'a.txt', sha256: 'a'.repeat(64) };
  await expect(publishSourceRead(key, { ...base, startLine: 2 } as never)).rejects.toThrow();
  await expect(publishSourceRead(key, { ...base, startLine: 2, endLine: 1 })).rejects.toThrow();
  if (process.env.ONTOINDEX_SHARED_READS !== '1') {
    await expect(publishSourceRead(key, { ...base, startLine: 2, endLine: 3 })).rejects.toThrow();
    return;
  }
  await publishSourceRead(key, { ...base, startLine: 2, endLine: 3 });
  expect(await inbox.collectSources(key, repo)).toEqual([
    { path: 'a.txt', sha256: base.sha256, startLine: 2, endLine: 3 },
  ]);
});
