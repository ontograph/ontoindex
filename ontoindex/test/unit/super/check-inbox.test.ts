import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CheckInbox } from '../../../src/mcp/super/check-inbox.js';
import { publishCheck, publishSourceRead } from '../../../scripts/context-check-inbox.mjs';

const cleanup: string[] = [];
afterEach(async () => {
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
