import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../../src/mcp/server.js';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { publishSourceRead } from '../../../scripts/context-check-inbox.mjs';

let dir = '';
afterEach(async () => {
  vi.restoreAllMocks();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

it('connects discovered test scenarios to a client report through gn_context', async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'task-behavior-')));
  execFileSync('git', ['init', '-q', dir]);
  const file = 'widget.test.ts';
  await fs.writeFile(
    path.join(dir, file),
    "test('widget empty input', () => {\n  expect(widget('')).toBe(0);\n});\n",
  );
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  createMCPServer({
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
    ensureRepoInitialized: async () => {},
    callTool: async () => ({}),
  } as never);
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as any;
  const call = async (args: Record<string, unknown>) => {
    const response = await handler({
      params: { name: 'gn_context', arguments: { repo: 'fixture', task_id: 'behavior', ...args } },
    });
    expect(response.isError, response.content[0].text).toBeFalsy();
    return JSON.parse(response.content[0].text);
  };
  const context = await call({
    action: 'context',
    query: 'widget empty input',
    token_budget: 8000,
  });
  expect(context.navigation.checks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'scenario', path: file, verification: 'unverified' }),
    ]),
  );
  await fs.writeFile(
    path.join(dir, 'report.json'),
    JSON.stringify({
      testResults: [
        {
          name: path.join(dir, file),
          assertionResults: [{ title: 'widget empty input', status: 'passed' }],
        },
      ],
    }),
  );
  await call({ action: 'output', path: 'report.json', exit_code: 0 });
  const resumed = await call({ action: 'resume' });
  expect(resumed.behaviorChecks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: file,
        verification: 'passed',
        resultSource: 'client-provided-report',
      }),
    ]),
  );
  await fs.writeFile(path.join(dir, file), "test('widget changed input', () => {});\n");
  const changed = await call({ action: 'resume' });
  expect(changed.behaviorChecks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: file,
        sourceStatus: 'changed_or_missing',
        verification: 'unverified',
      }),
    ]),
  );
});

it('keeps task memory isolated between HTTP server instances and resets it', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-dispatch-'));
  await fs.writeFile(path.join(dir, 'sample.ts'), 'export const value = 1;\n');
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  const backend = {
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
    ensureRepoInitialized: async () => {},
    callTool: async () => ({}),
  };
  const createCall = () => {
    registrations.mockClear();
    createMCPServer(backend as never, { transport: 'http' });
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )?.[1] as unknown as (
      request: unknown,
    ) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
    return async (args: Record<string, unknown>) => {
      const response = await handler({
        params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
      });
      expect(response.isError, response.content[0].text).toBeUndefined();
      return JSON.parse(response.content[0].text);
    };
  };
  const first = createCall();
  const second = createCall();
  await first({ action: 'read', format: 'full', path: 'sample.ts' });
  expect(await first({ action: 'resume' })).toMatchObject({ reads: ['sample.ts'] });
  await first({ action: 'read', format: 'full', path: 'sample.ts', task_id: 'same' });
  expect(
    (await first({ action: 'read', format: 'full', path: 'sample.ts', task_id: 'same' })).status,
  ).toBe('unchanged');
  expect(await second({ action: 'resume', task_id: 'same' })).toMatchObject({ reads: [] });
  expect(
    (await second({ action: 'read', format: 'full', path: 'sample.ts', task_id: 'same' })).status,
  ).not.toBe('unchanged');
  expect(await first({ action: 'resume', task_id: 'same' })).toMatchObject({
    reads: ['sample.ts'],
  });
  await first({ action: 'reset', task_id: 'same' });
  expect(await first({ action: 'resume', task_id: 'same' })).toMatchObject({ reads: [] });
});

it('tracks auto reads by task, respects reset and force_read, and deduplicates resume paths', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-auto-'));
  await fs.writeFile(path.join(dir, 'sample.ts'), 'export const value = 1;\n');
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  createMCPServer({
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
    ensureRepoInitialized: async () => {},
    callTool: async () => ({}),
  } as never);
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as any;
  const call = async (args: Record<string, unknown>) => {
    const response = await handler({
      params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
    });
    expect(response.isError, response.content[0].text).toBeFalsy();
    return JSON.parse(response.content[0].text);
  };
  const read = { action: 'read', path: 'sample.ts', task_id: 'a' };
  expect((await call(read)).format).toBe('full');
  expect((await call(read)).status).toBe('unchanged');
  expect((await call({ ...read, task_id: 'b' })).status).not.toBe('unchanged');
  expect((await call({ ...read, force_read: true })).linesText).toContain('value');
  expect((await call({ action: 'resume', task_id: 'a' })).reads).toEqual(['sample.ts']);
  const reset = await call({ action: 'reset', task_id: 'a' });
  expect(reset.budget.returnedBytes).toBeGreaterThan(0);
  expect((await call(read)).status).not.toBe('unchanged');
  expect((await call({ ...read, task_id: 'b' })).status).toBe('unchanged');
});

it('counts delivered response text against the task budget and resets accounting', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-usage-'));
  await fs.writeFile(path.join(dir, 'sample.ts'), 'export const value = 1;\n');
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  createMCPServer({
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
    ensureRepoInitialized: async () => {},
    callTool: async () => ({}),
  } as never);
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as any;
  const call = (args: Record<string, unknown>) =>
    handler({
      params: { name: 'gn_context', arguments: { repo: 'fixture', task_id: 'usage', ...args } },
    });
  const read = await call({
    action: 'read',
    path: 'sample.ts',
    format: 'full',
    task_budget_tokens: 1000,
  });
  expect(read.isError, read.content[0].text).toBeFalsy();
  const resume = await call({ action: 'resume' });
  expect(JSON.parse(resume.content[0].text).statistics).toMatchObject({
    deliveredBytes: Buffer.byteLength(read.content[0].text),
    taskBudgetTokens: 1000,
    calls: 1,
    tools: { gn_context: 1 },
    uniqueSourceLines: 1,
  });
  await call({ action: 'reset' });
  expect(JSON.parse((await call({ action: 'resume' })).content[0].text).statistics).toMatchObject({
    calls: 0,
    deliveredBytes: 0,
  });
});

it('reuses a capability-bound cat receipt only for the same unchanged workspace file', async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'task-source-receipt-')));
  const content = 'export const value = 1;\n';
  await fs.writeFile(path.join(dir, 'sample.ts'), content);
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  createMCPServer({
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
    ensureRepoInitialized: async () => {},
    callTool: async () => ({}),
  } as never);
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as any;
  const call = async (args: Record<string, unknown>) => {
    const response = await handler({
      params: { name: 'gn_context', arguments: { repo: 'fixture', task_id: 'usage', ...args } },
    });
    expect(response.isError, response.content[0].text).toBeFalsy();
    return JSON.parse(response.content[0].text);
  };
  const resume = await call({ action: 'resume' });
  expect(resume.captureSession).toBeTruthy();
  await publishSourceRead(resume.captureSession, {
    repo: dir,
    path: 'sample.ts',
    sha256: createHash('sha256').update(content).digest('hex'),
  });
  expect((await call({ action: 'read', path: 'sample.ts', format: 'full' })).status).toBe(
    'unchanged',
  );
  expect(
    (await call({ action: 'read', path: 'sample.ts', format: 'full', force_read: true })).linesText,
  ).toContain('value');
  await fs.writeFile(path.join(dir, 'sample.ts'), 'changed\n');
  expect((await call({ action: 'read', path: 'sample.ts', format: 'full' })).linesText).toContain(
    'changed',
  );
});

it('does not change task budget when request validation fails', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-invalid-budget-'));
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  createMCPServer({
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
    callTool: async () => ({}),
  } as never);
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as any;
  const call = (args: Record<string, unknown>) =>
    handler({
      params: { name: 'gn_context', arguments: { repo: 'fixture', task_id: 'usage', ...args } },
    });
  expect((await call({ action: 'read', task_budget_tokens: 1000 })).isError).toBe(true);
  const resume = JSON.parse((await call({ action: 'resume' })).content[0].text);
  expect(resume.statistics).toMatchObject({ taskBudgetTokens: 20000, budgetSource: 'default' });
});

it('returns changes after a complete automatic read in one HTTP session', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-auto-http-'));
  await fs.writeFile(path.join(dir, 'sample.ts'), 'first\n');
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  createMCPServer(
    {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
      callTool: async () => ({}),
    } as never,
    { transport: 'http' },
  );
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as any;
  const call = async (args: Record<string, unknown>) => {
    const response = await handler({
      params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
    });
    expect(response.isError, response.content[0].text).toBeFalsy();
    return JSON.parse(response.content[0].text);
  };
  const read = { action: 'read', path: 'sample.ts', task_id: 'a' };
  expect((await call(read)).linesText).toContain('first');
  expect((await call(read)).status).toBe('unchanged');
  await fs.writeFile(path.join(dir, 'sample.ts'), 'changed\n');
  const diff = await call(read);
  expect(diff).toMatchObject({ action: 'changes', automaticDiff: true });
  expect(JSON.stringify(diff)).toContain('changed');
  expect((await call({ action: 'resume', task_id: 'a' })).changes).toContain('sample.ts');
  expect((await call({ ...read, force_read: true })).linesText).toContain('changed');
});

it('does not insert long prior decisions into small context replies', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-summary-budget-'));
  await fs.writeFile(path.join(dir, 'sample.ts'), 'export const route = 1;\n');
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  createMCPServer({
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
    ensureRepoInitialized: async () => {},
    callTool: async () => ({}),
  } as never);
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as any;
  const call = (args: Record<string, unknown>) =>
    handler({
      params: { name: 'gn_context', arguments: { repo: 'fixture', task_id: 'a', ...args } },
    });
  const initial = await call({ action: 'context', query: 'route lookup' });
  expect(initial.isError, initial.content[0].text).toBeFalsy();
  expect(
    (await call({ action: 'resume', decisions: Array(10).fill('decision '.repeat(24)) })).isError,
  ).toBeFalsy();
  for (const budget of [1024, 2048]) {
    const baseline = await call({
      action: 'context',
      query: 'route lookup',
      budget_bytes: budget,
      task_id: 'fresh',
    });
    const response = await call({ action: 'context', query: 'route lookup', budget_bytes: budget });
    expect(response.isError).toBe(baseline.isError);
    if (!response.isError)
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(budget);
    expect(response.content[0].text).not.toContain('decision decision');
  }
});

it('offers task-scoped next reads in live context responses without changing explicit v1 or force reads', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-guidance-dispatch-'));
  await fs.writeFile(path.join(dir, 'router.ts'), 'export function routeHandler() { return 1; }\n');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', 'router.ts'], { cwd: dir });
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  createMCPServer({
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
    ensureRepoInitialized: async () => {},
    callTool: async () => ({}),
  } as never);
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as any;
  const call = async (args: Record<string, unknown>) => {
    const response = await handler({
      params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } },
    });
    expect(response.isError, response.content[0].text).toBeFalsy();
    return JSON.parse(response.content[0].text);
  };
  const context = { action: 'context', query: 'routeHandler', task_id: 'a', budget_bytes: 8000 };
  const first = await call(context);
  expect(
    first.files.some((file: any) => file.path === 'router.ts'),
    JSON.stringify(first),
  ).toBe(true);
  const second = await call(context);
  expect(second.guidance.targets).toContainEqual({ path: 'router.ts' });
  expect(second.budget.returnedBytes).toBeLessThanOrEqual(8000);
  expect((await call({ ...context, task_id: 'other' })).guidance).toBeUndefined();
  expect((await call({ ...context, force_read: true })).guidance).toBeUndefined();
  expect((await call({ ...context, api_version: 1 })).guidance).toBeUndefined();
  expect((await call({ action: 'resume', task_id: 'a', api_version: 1 })).guidance).toBeUndefined();
  const batch = await call({
    action: 'read',
    targets: [{ path: 'router.ts' }],
    format: 'auto',
    task_id: 'a',
  });
  expect((await call(context)).guidance?.targets, JSON.stringify(batch)).toBeUndefined();
});

it('imports a captured check on the next task resume without an output call', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-check-inbox-'));
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  const backend = {
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
    callTool: async () => ({}),
  };
  const make = () => {
    registrations.mockClear();
    createMCPServer(backend as never, { transport: 'http' });
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )?.[1] as any;
    return async () => {
      const response = await handler({
        params: {
          name: 'gn_context',
          arguments: { repo: 'fixture', task_id: 'a', action: 'resume' },
        },
      });
      expect(response.isError, response.content[0].text).toBeFalsy();
      return JSON.parse(response.content[0].text);
    };
  };
  const first = make();
  const second = make();
  const session = (await first()).captureSession;
  expect(session).toMatch(/^ctx-check-v1-/);
  const { publishCheck } = await import('../../../scripts/context-check-inbox.mjs');
  const handle = 'capture:00000000-0000-4000-8000-000000000001';
  await publishCheck(session, { repo: dir, handle, exitCode: 1, signal: null });
  expect((await second()).checks).toEqual([]);
  expect((await first()).checks).toEqual([
    { path: handle, exitCode: 1, source: 'client-reported' },
  ]);
});

it('never commits undelivered page chains or notes that exceed the wire budget', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-pages-'));
  await fs.writeFile(
    path.join(dir, 'sample.ts'),
    Array.from({ length: 120 }, (_, i) => `const value${i} = '${'x'.repeat(60)}';`).join('\n'),
  );
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  createMCPServer({
    resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: dir }),
    callTool: async () => ({}),
  } as never);
  const handler = registrations.mock.calls.find(
    ([schema]) => schema === CallToolRequestSchema,
  )?.[1] as any;
  const call = async (args: Record<string, unknown>) =>
    handler({ params: { name: 'gn_context', arguments: { repo: 'fixture', ...args } } });
  const read = {
    action: 'read',
    path: 'sample.ts',
    format: 'full',
    task_id: 'a',
    budget_bytes: 2048,
  };
  let page = JSON.parse((await call(read)).content[0].text);
  expect(page.continuationCursor).toBeTruthy();
  const abandoned = page.continuationCursor;
  expect(JSON.parse((await call(read)).content[0].text).status).not.toBe('unchanged');
  // Another task cannot complete this task's delivered chain.
  await call({ action: 'read', cursor: abandoned, task_id: 'b', budget_bytes: 2048 });
  expect(JSON.parse((await call(read)).content[0].text).status).not.toBe('unchanged');
  while (page.continuationCursor) {
    const response = await call({
      action: 'read',
      cursor: page.continuationCursor,
      task_id: 'a',
      budget_bytes: 2048,
    });
    expect(response.isError, response.content[0].text).toBeFalsy();
    page = JSON.parse(response.content[0].text);
  }
  expect(JSON.parse((await call(read)).content[0].text).status).toBe('unchanged');
  page = JSON.parse((await call({ ...read, force_read: true })).content[0].text);
  expect(page.continuationCursor).toBeTruthy();
  while (page.continuationCursor) {
    page = JSON.parse(
      (
        await call({
          action: 'read',
          cursor: page.continuationCursor,
          task_id: 'a',
          budget_bytes: 2048,
        })
      ).content[0].text,
    );
    expect(page.status).not.toBe('unchanged');
  }
  expect(
    (await call({ action: 'resume', task_id: 'a', decisions: ['existing'] })).isError,
  ).toBeFalsy();
  const failure = await call({
    action: 'resume',
    task_id: 'a',
    decisions: Array(10).fill('x'.repeat(256)),
    budget_bytes: 1024,
  });
  expect(failure.isError).toBe(true);
  const resume = JSON.parse((await call({ action: 'resume', task_id: 'a' })).content[0].text);
  expect(resume.decisions).toEqual(['existing']);
  expect(resume.budget.returnedBytes).toBeGreaterThan(0);
});
