import { expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gnContext } from '../../../src/mcp/super/context.js';
import { profileContext, type ContextProfile } from '../../../src/mcp/super/context-perf.js';

it('reuses live batch snapshots, invalidates changed files, and retains independent recovery', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-recent-snapshot-'));
  try {
    const original = Array.from(
      { length: 200 },
      (_, i) => `old-${String(i).padStart(3, '0')}`,
    ).join('\n');
    await fs.writeFile(path.join(root, 'a.txt'), original);
    await fs.writeFile(path.join(root, 'b.txt'), 'second');
    const canReuse = async (name: string) => {
      const stat = await fs.stat(path.join(root, name), { bigint: true });
      return (
        stat.dev !== 0n &&
        stat.ino !== 0n &&
        stat.mtimeNs % 1_000_000n !== 0n &&
        stat.ctimeNs % 1_000_000n !== 0n
      );
    };
    const reusableA = await canReuse('a.txt');
    const reusableB = await canReuse('b.txt');
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({}),
    };
    const reports: ContextProfile[] = [];
    const read = (force_read = false) =>
      profileContext(
        'read',
        () =>
          gnContext(
            'fixture',
            {
              action: 'read',
              force_read,
              targets: [{ path: 'a.txt' }, { path: 'b.txt' }],
              budget_bytes: 16000,
            },
            runtime,
          ),
        (report) => reports.push(report),
      );
    const first = await read();
    const second = await read();
    expect(reports[0].counts.snapshots).toBe(2);
    expect(reports[1].counts.snapshots ?? 0).toBe(Number(!reusableA) + Number(!reusableB));
    expect(reports[1].counts.readBytes ?? 0).toBe(
      (reusableA ? 0 : Buffer.byteLength(original)) + (reusableB ? 0 : 6),
    );
    expect(reports[1].counts.snapshotReuses ?? 0).toBe(Number(reusableA) + Number(reusableB));
    const firstResults = first.results as Array<Record<string, unknown>>;
    const secondResults = second.results as Array<Record<string, unknown>>;
    expect(firstResults[0].snapshotId).not.toBe(secondResults[0].snapshotId);

    await fs.writeFile(path.join(root, 'a.txt'), original.replaceAll('old-', 'new-'));
    const edited = await read();
    expect(JSON.stringify(edited)).toContain('new-000');
    expect(reports[2].counts.snapshots).toBe(1 + Number(!reusableB));
    await fs.writeFile(path.join(root, 'replacement'), original.replaceAll('old-', 'rep-'));
    await fs.rename(path.join(root, 'replacement'), path.join(root, 'a.txt'));
    const replaced = await read();
    expect(JSON.stringify(replaced)).toContain('rep-000');
    expect(reports[3].counts.snapshots).toBe(1 + Number(!reusableB));
    await read(true);
    expect(reports[4].counts.snapshots).toBe(2);
    const forcedPages: ContextProfile[] = [];
    let forcedPage = await profileContext(
      'read',
      () =>
        gnContext(
          'fixture',
          {
            action: 'read',
            force_read: true,
            budget_bytes: 1400,
            targets: [{ path: 'a.txt' }, { path: 'b.txt' }],
          },
          runtime,
        ),
      (report) => forcedPages.push(report),
    );
    expect(forcedPage.continuationCursor).toBeTruthy();
    while (forcedPage.continuationCursor) {
      const cursor = forcedPage.continuationCursor as string;
      forcedPage = await profileContext(
        'read',
        () =>
          gnContext(
            'fixture',
            {
              action: 'read',
              cursor,
              budget_bytes: 1400,
            },
            runtime,
          ),
        (report) => forcedPages.push(report),
      );
    }
    expect(forcedPages.reduce((count, report) => count + (report.counts.snapshots ?? 0), 0)).toBe(
      2,
    );
    const anchored = await gnContext(
      'fixture',
      {
        action: 'read',
        path: 'a.txt',
        start_line: 1,
        end_line: 1,
        anchored: true,
      },
      runtime,
    );
    expect(JSON.stringify(anchored)).toContain('rep-000');

    // A prior issued snapshot remains readable even after the source was replaced.
    const diff = await gnContext(
      'fixture',
      {
        action: 'changes',
        snapshot_id: firstResults[0].snapshotId as string,
      },
      runtime,
    );
    expect(JSON.stringify(diff)).toContain('old-000');
    expect(JSON.stringify(diff)).toContain('rep-000');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('keeps the newly linked snapshot available within a batch when its predecessor disappears', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-recent-link-'));
  const originalLink = fs.link.bind(fs);
  let removed = false;
  try {
    await fs.writeFile(path.join(root, 'a.txt'), 'first\nsecond\nthird\n');
    const stat = await fs.stat(path.join(root, 'a.txt'), { bigint: true });
    if (
      !stat.dev ||
      !stat.ino ||
      stat.mtimeNs % 1_000_000n === 0n ||
      stat.ctimeNs % 1_000_000n === 0n
    )
      return;
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({}),
    };
    await gnContext('fixture', { action: 'read', targets: [{ path: 'a.txt' }] }, runtime);
    const link = vi.spyOn(fs, 'link').mockImplementation(async (source, destination) => {
      await originalLink(source, destination);
      if (!removed) {
        removed = true;
        await fs.unlink(source);
      }
    });
    const page = await gnContext(
      'fixture',
      {
        action: 'read',
        targets: [
          { path: 'a.txt', start_line: 1, end_line: 1 },
          { path: 'a.txt', start_line: 2, end_line: 2 },
        ],
      },
      runtime,
    );
    expect(removed).toBe(true);
    expect(link).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(page)).toContain('first');
    expect(JSON.stringify(page)).toContain('second');
  } finally {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});
