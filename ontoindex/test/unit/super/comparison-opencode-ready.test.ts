import { expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { createHmac } from 'node:crypto';
import { runAgent, verifyFirstContext } from '../../../scripts/comparison/opencode-agent.mjs';
import { firstToolCheck, startProxy } from '../../../scripts/comparison/opencode-proxy.mjs';
import { warmServer } from '../../../scripts/comparison/opencode-ready.mjs';
import { validateOpenCode } from '../../../scripts/comparison/plan.mjs';

const context = 'ontoindex_gn_context';
const tool = (name: string) => ({
  type: 'function',
  function: {
    name,
    parameters: {
      type: 'object',
      properties: { action: { type: 'string' }, query: { type: 'string' } },
      required: ['repo'],
    },
  },
});

it('requires a proxy for verified trials and an explicit verification policy for firstContext', () => {
  const options = { model: 'p/model', neutralTools: true, verifyFirstTools: true };
  const full = { ...options, provider: 'p', authFile: 'fake', baseURL: 'https://example.invalid' };
  const arm = { firstContext: true };
  expect(() => validateOpenCode(options, 'navigation', arm)).toThrow(/proxy/);
  expect(() => validateOpenCode({ ...full, apiPath: '/messages' }, 'navigation', arm)).toThrow(
    /proxy/,
  );
  expect(() => validateOpenCode({ ...full, verifyFirstTools: false }, 'navigation', arm)).toThrow(
    /firstContext/,
  );
  expect(() => validateOpenCode(full, 'navigation', arm)).not.toThrow();
});

it('blocks missing tools before forwarding, even after a title request and on retry', async () => {
  const firstCheck = firstToolCheck([context, 'lean_ctx_read'], false);
  const proxy = await startProxy({
    baseURL: 'https://example.invalid',
    key: 'secret',
    model: 'fake',
    firstCheck,
  });
  const spy = vi.spyOn(https, 'request').mockImplementation(() => {
    throw Error('unexpected upstream');
  });
  const send = async (names?: string[]) =>
    (
      await fetch(proxy.baseURL + '/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + proxy.token },
        body: JSON.stringify({ model: 'fake', tools: names?.map(tool) }),
      })
    ).status;
  try {
    expect(await send()).toBe(400);
    expect(await send([context, 'private-name'])).toBe(400);
    expect(await send([context, 'lean_ctx_read'])).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    expect(firstCheck.report).toMatchObject({
      tools: [context, 'other'],
      missing: ['lean_ctx_read'],
      toolCount: 2,
    });
    expect(JSON.stringify(firstCheck.report)).not.toContain('private-name');
  } finally {
    spy.mockRestore();
    await proxy.close();
  }
});

it('rejects a forced tool even when the first request lists every expected tool', () => {
  for (const mandatory of [true, false]) {
    const check = firstToolCheck([context], mandatory);
    expect(
      check.accept({
        tools: [tool('read'), tool(context)],
        tool_choice: { type: 'function', function: { name: 'read' } },
      }),
    ).toBe(false);
    expect(check.report.error).toMatch(/Forced tool/);
  }
});

it('restricts only the first step, preserving the original free-choice request and followup', () => {
  const payload = { tools: [tool('read'), tool(context)], messages: [{ role: 'user' }] };
  const original = structuredClone(payload);
  expect(firstToolCheck([context], false).accept(payload)).toBe(true);
  expect(payload).toEqual(original);
  const check = firstToolCheck([context], true);
  expect(check.accept(payload)).toBe(true);
  expect(payload.tools).toHaveLength(1);
  expect(payload.tools[0].function).toMatchObject({
    name: context,
    parameters: {
      properties: { action: { enum: ['context'] }, query: { minLength: 1 } },
      required: ['repo', 'action', 'query'],
    },
  });
  const followup = { ...original, messages: [{ role: 'tool' }] };
  expect(check.accept(followup)).toBe(true);
  expect(followup.tools).toEqual([tool('read'), tool(context)]);
  expect(check.report.tools).toEqual(['read', context]);
  expect(
    firstToolCheck([context], true).accept({
      tools: [{ type: 'function', function: { name: context } }],
    }),
  ).toBe(false);
});

it('requires a matching successful MCP call, nonempty OpenCode query and sequential tool use', () => {
  const key = 'aa'.repeat(32);
  const alias = createHmac('sha256', Buffer.from(key, 'hex'))
    .update('text\0goal')
    .digest('hex')
    .slice(0, 24);
  const call = {
    server: 'ontoindex',
    tool: 'gn_context',
    action: 'context',
    status: 'ok',
    args: { properties: { query: { alias } } },
  };
  const event = (query: string) => ({
    part: {
      tool: context,
      state: {
        status: 'completed',
        input: { action: 'context', query },
        time: { start: 5, end: 15 },
      },
    },
  });
  const next = (start: number) => ({ part: { tool: 'read', state: { time: { start } } } });
  expect(verifyFirstContext([event('goal'), next(15)], [call], key)).toBe(true);
  expect(verifyFirstContext([event('goal'), next(9)], [call], key)).toBe(false);
  expect(verifyFirstContext([next(4), event('goal')], [call], key)).toBe(false);
  expect(verifyFirstContext([event('other')], [call], key)).toBe(false);
  expect(verifyFirstContext([event('  ')], [call], key)).toBe(false);
  expect(verifyFirstContext([event('goal')], [], key)).toBe(false);
  expect(verifyFirstContext([event('goal')], [{ ...call, status: 'error' }], key)).toBe(false);
});

it.skipIf(process.platform === 'win32')(
  'terminates an unresponsive stdio session on timeout',
  async () => {
    const server = warmServer({
      id: 'ontoindex',
      socketPath: path.join(tmpdir(), 'no-list.sock'),
      command: process.execPath,
      args: ['-e', 'process.stdin.resume()'],
      cwd: process.cwd(),
      env: {},
      timeoutMs: 200,
      required: ['gn_context'],
    });
    try {
      await expect(server.ready).rejects.toThrow('MCP startup timeout for ontoindex');
    } finally {
      await server.close();
    }
  },
);

it.skipIf(process.platform !== 'darwin')(
  'warms both sandboxed sessions, reuses initialize and rejects a late-only list before billing',
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ready-fixture-'));
    const envFile = path.join(dir, 'key.env');
    const command = path.join(dir, 'fake-opencode');
    const server = path.join(dir, 'fake-server.cjs');
    try {
      await writeFile(envFile, 'FAKE_KEY=secret-value\n');
      await writeFile(
        server,
        `
        const fs = require('node:fs');
        if (process.env.OPENCODE_CONFIG || process.env.FAKE_KEY) process.exit(1);
        try { fs.readFileSync(process.argv[3]); process.exit(1); } catch {}
        try { fs.writeFileSync('blocked', 'x'); process.exit(1); } catch {}
        let started = false, listed = 0;
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
          const { id, method, params } = JSON.parse(line);
          const reply = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
          if (method === 'initialize') {
            if (started) process.exit(2);
            started = true;
            reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} } });
          }
          if (method === 'tools/list') {
            if (!started) process.exit(3);
            ++listed;
            reply({ tools: [{ name: process.argv[2] }], calls: listed });
          }
        });`,
      );
      await writeFile(
        command,
        `#!/usr/bin/env node
        const cp = require('node:child_process');
        const config = JSON.parse(require('node:fs').readFileSync(process.env.OPENCODE_CONFIG));
        const { baseURL, apiKey } = config.provider.fake.options;
        async function run() {
          for (const { command } of Object.values(config.mcp)) {
            const child = cp.spawn(command[0], command.slice(1));
            const output = require('node:readline').createInterface({ input: child.stdout })[Symbol.asyncIterator]();
            const send = async (id, method) => {
              child.stdin.write(JSON.stringify({ jsonrpc:'2.0', id, method }) + '\\n');
              return JSON.parse((await output.next()).value).result;
            };
            await send(1, 'initialize');
            if ((await send(2, 'tools/list')).calls !== 2) process.exit(4);
            child.kill();
          }
          const response = await fetch(baseURL + '/chat/completions', {
            method: 'POST', headers: { authorization: 'Bearer ' + apiKey },
            body: JSON.stringify({ model:'model', tools:[{type:'function',function:{name:'read'}}] }),
          });
          console.log(JSON.stringify({ type: 'text', part: { text: String(response.status) } }));
        }
        run().catch(() => process.exit(5));`,
        { mode: 0o700 },
      );
      const spec = (name: string) => ({ command: process.execPath, args: [server, name, envFile] });
      const args = {
        repo: dir,
        taskId: 'one',
        stage: 'navigation',
        query: 'example',
        arm: { id: 'guided', ...spec('gn_context'), lean: spec('ctx_read') },
        policy: {
          opencode: {
            model: 'fake/model',
            provider: 'fake',
            baseURL: 'https://example.invalid',
            command,
            envFile,
            keyEnv: 'FAKE_KEY',
            neutralTools: true,
            verifyFirstTools: true,
            timeoutMs: 5000,
          },
        },
      };
      const result = await runAgent(args);
      expect(result).toMatchObject({
        available: false,
        answer: '400',
        error: 'Missing MCP tools on initial OpenCode request',
        listed: { ontoindex: ['gn_context'], lean: ['ctx_read'] },
        firstRequest: { tools: ['read'], missing: [context, 'lean_ctx_read'] },
      });
      expect(JSON.stringify(result)).not.toContain('secret-value');
      args.arm.lean = spec('ctx_search');
      const missing = await runAgent(args);
      expect(missing.error).toMatch(/Missing MCP tools for lean/);
      expect(missing.calls).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  15000,
);
