import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  collectChecks,
  collectSourceReads,
  type CheckOutcome,
  type SourceRead,
} from '../../../scripts/context-check-inbox.mjs';

/** Verify the exact bytes delivered by a hook against a bounded current source file. */
export async function verifySourceRead(
  repo: string,
  source: SourceRead,
): Promise<Array<{ line: number; text: string }> | undefined> {
  try {
    if (
      !source.path ||
      path.isAbsolute(source.path) ||
      source.path.split('/').some((part) => !part || part === '.' || part === '..') ||
      source.path.includes('\\')
    )
      return;
    const root = await realpath(repo);
    let target = root;
    for (const part of source.path.split('/')) {
      target = path.join(target, part);
      if ((await lstat(target)).isSymbolicLink()) return;
    }
    if ((await realpath(target)) !== target) return;
    const handle = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > 1024 * 1024) return;
      const buffer = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (
        offset !== before.size ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      )
        return;
      let checked = root;
      for (const part of source.path.split('/')) {
        checked = path.join(checked, part);
        if ((await lstat(checked)).isSymbolicLink()) return;
      }
      const current = await lstat(target);
      if (
        !current.isFile() ||
        current.ino !== after.ino ||
        current.dev !== after.dev ||
        current.size !== after.size ||
        current.mtimeMs !== after.mtimeMs ||
        current.ctimeMs !== after.ctimeMs ||
        (await realpath(target)) !== target
      )
        return;
      const content = buffer.subarray(0, offset);
      const lineBytes: Buffer[] = [];
      let start = 0;
      for (let i = 0; i < content.length; i++)
        if (content[i] === 10) {
          lineBytes.push(content.subarray(start, i + 1));
          start = i + 1;
        }
      if (start < content.length) lineBytes.push(content.subarray(start));
      const first = source.startLine ?? 1;
      const last = source.endLine ?? lineBytes.length;
      if (source.startLine !== undefined && (first < 1 || last < first || last > lineBytes.length))
        return;
      const bytes = Buffer.concat(lineBytes.slice(first - 1, last));
      if (createHash('sha256').update(bytes).digest('hex') !== source.sha256) return;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      return lineBytes.slice(first - 1, last).map((line, i) => ({
        line: first + i,
        text: decoder.decode(line.subarray(0, line.at(-1) === 10 ? line.length - 1 : line.length)),
      }));
    } finally {
      await handle.close();
    }
  } catch {
    return;
  }
}

/** Per-server in-memory capabilities; a task name alone cannot access an inbox. */
export class CheckInbox {
  private readonly keys = new Map<string, { key: string; expires: number }>();
  private readonly ttl = 30 * 60 * 1000;

  private identity(repo: string, task: string, mode: string): string {
    return JSON.stringify([repo, task, mode]);
  }

  key(repo: string, task: string, mode: string): string {
    const now = Date.now();
    for (const [id, entry] of this.keys) if (entry.expires <= now) this.keys.delete(id);
    const id = this.identity(repo, task, mode);
    let entry = this.keys.get(id);
    if (!entry)
      entry = { key: `ctx-check-v1-${randomBytes(32).toString('hex')}`, expires: now + this.ttl };
    entry.expires = now + this.ttl;
    this.keys.delete(id);
    this.keys.set(id, entry);
    while (this.keys.size > 1024) this.keys.delete(this.keys.keys().next().value!);
    return entry.key;
  }

  async collect(key: string, repo: string): Promise<CheckOutcome[]> {
    const now = Date.now();
    if (
      ![...this.keys.entries()].some(
        ([id, entry]) => entry.key === key && entry.expires > now && JSON.parse(id)[0] === repo,
      )
    )
      return [];
    return collectChecks(key, repo);
  }

  async collectSources(key: string, repo: string): Promise<SourceRead[]> {
    const now = Date.now();
    if (
      ![...this.keys.entries()].some(
        ([id, entry]) => entry.key === key && entry.expires > now && JSON.parse(id)[0] === repo,
      )
    )
      return [];
    return collectSourceReads(key, repo);
  }

  isCurrent(repo: string, task: string, mode: string, key: string): boolean {
    const entry = this.keys.get(this.identity(repo, task, mode));
    return entry?.key === key && entry.expires > Date.now();
  }

  reset(repo: string, task: string, mode: string): void {
    this.keys.delete(this.identity(repo, task, mode));
  }
}
