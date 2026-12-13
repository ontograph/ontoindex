import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskMemory } from '../../../src/mcp/super/task-memory.js';
import { loadHandoff, saveHandoff } from '../../../src/mcp/super/context-handoff.js';

const roots: string[] = [];
async function setup() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'handoff-test-')));
  roots.push(root);
  await fs.writeFile(path.join(root, 'a.ts'), 'first');
  const memory = new TaskMemory();
  await memory.delivered(
    root,
    'task',
    { action: 'context', query: 'route' },
    { files: [{ path: 'a.ts' }] },
  );
  const scope = { root, readMode: 'workspace' as const, head: 'head1' };
  return { memory, scope };
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('explicit handoff', () => {
  it('survives a new memory instance and detects changed files and HEAD', async () => {
    const { memory, scope } = await setup();
    const checkpoint = {
      objective: 'finish task',
      constraints: ['no deployment'],
      evidencePaths: ['a.ts'],
      resultHandles: ['capture:abc'],
    };
    const { capability } = await saveHandoff({ ...scope, memory, taskId: 'task', checkpoint });
    expect(await loadHandoff({ ...scope, capability })).toMatchObject({
      checkpoint,
      stale: false,
      resume: { files: ['a.ts'] },
    });
    expect((await new TaskMemory().resume(scope.root, 'task')).files).toEqual([]);
    await fs.writeFile(path.join(scope.root, 'a.ts'), 'second');
    expect(await loadHandoff({ ...scope, capability })).toMatchObject({
      stale: true,
      headChanged: false,
      stalePaths: ['a.ts'],
    });
    expect(await loadHandoff({ ...scope, head: 'head2', capability })).toMatchObject({
      stale: true,
      headChanged: true,
    });
  });
  it('rejects invalid scope, capability, and expiry', async () => {
    const { memory, scope } = await setup();
    vi.useFakeTimers();
    const { capability } = await saveHandoff({
      ...scope,
      memory,
      taskId: 'task',
      checkpoint: {},
      ttlMs: 100,
    });
    await expect(loadHandoff({ ...scope, capability: 'not-a-token' })).rejects.toThrow(
      'Invalid or expired',
    );
    await expect(loadHandoff({ ...scope, readMode: 'committed', capability })).rejects.toThrow(
      'Invalid or expired',
    );
    const other = await setup();
    await expect(loadHandoff({ ...other.scope, capability })).rejects.toThrow('Invalid or expired');
    vi.advanceTimersByTime(101);
    await expect(loadHandoff({ ...scope, capability })).rejects.toThrow('Invalid or expired');
  });
  it('marks unavailable or unsafe evidence stale and rejects oversized TTL', async () => {
    const { memory, scope } = await setup();
    const { capability } = await saveHandoff({
      ...scope,
      memory,
      taskId: 'task',
      checkpoint: { evidencePaths: ['missing', '../outside'] },
    });
    expect(await loadHandoff({ ...scope, capability })).toMatchObject({
      stale: true,
      stalePaths: ['missing', '../outside'],
    });
    await expect(
      saveHandoff({ ...scope, memory, taskId: 'task', checkpoint: {}, ttlMs: 86_400_001 }),
    ).rejects.toThrow('TTL');
  });
  it('renews idle expiry on use and validates checkpoint structure', async () => {
    const { memory, scope } = await setup();
    vi.useFakeTimers();
    const { capability } = await saveHandoff({
      ...scope,
      memory,
      taskId: 'task',
      checkpoint: {},
      ttlMs: 100,
    });
    vi.advanceTimersByTime(75);
    await loadHandoff({ ...scope, capability });
    vi.advanceTimersByTime(75);
    expect(await loadHandoff({ ...scope, capability })).toMatchObject({ stale: false });
    vi.advanceTimersByTime(101);
    await expect(loadHandoff({ ...scope, capability })).rejects.toThrow('Invalid or expired');
    await expect(
      saveHandoff({
        ...scope,
        memory,
        taskId: 'task',
        checkpoint: { constraints: 'wrong' } as never,
      }),
    ).rejects.toThrow('checkpoint');
    await expect(
      saveHandoff({
        ...scope,
        memory,
        taskId: 'task',
        checkpoint: { extra: 'unexpected' } as never,
      }),
    ).rejects.toThrow('checkpoint');
  });
});
