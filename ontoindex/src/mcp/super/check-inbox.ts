import { randomBytes } from 'node:crypto';
import {
  collectChecks,
  collectSourceReads,
  type CheckOutcome,
  type SourceRead,
} from '../../../scripts/context-check-inbox.mjs';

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
