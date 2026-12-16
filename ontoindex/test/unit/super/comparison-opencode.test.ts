import { afterEach, expect, it } from 'vitest';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runAgent } from '../../../scripts/comparison/opencode-agent.mjs';
import { startProxy } from '../../../scripts/comparison/opencode-proxy.mjs';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it.skipIf(process.platform !== 'darwin')(
  'runs only explicit fake commands, blocks navigation writes, strips keys, and measures events',
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'fake-opencode-'));
    dirs.push(dir);
    const keyFile = path.join(dir, 'credentials.env');
    await writeFile(keyFile, 'cloudApi=example-secret-value\nUNRELATED=should-not-be-read\n');
    const command = path.join(dir, 'fake-opencode');
    await writeFile(
      command,
      `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const config = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG));
let writeBlocked = false;
try { fs.writeFileSync('blocked.txt', 'x'); } catch { writeBlocked = true; }
let tempWritable = false;
try { fs.writeFileSync(process.env.TMPDIR + '/probe', 'x'); tempWritable = true; } catch {}
const mcp = config.mcp.ontoindex.command;
const probe = cp.spawnSync(mcp[0], mcp.slice(1), { encoding: 'utf8' });
console.log(JSON.stringify({type:'text', part:{text:JSON.stringify({writeBlocked, tempWritable, inherited:process.env.cloudApi ?? null, probe:probe.stdout.trim(), stderr:probe.stderr.trim()})}}));
console.log(JSON.stringify({type:'tool_use', part:{tool:'ontoindex_gn_context'}}));
console.log(JSON.stringify({type:'tool_use', part:{tool:'lean_ctx_read'}}));
console.log(JSON.stringify({type:'step_finish', part:{tokens:{input:7,output:4,reasoning:2,cache:{read:3,write:1}}}}));
`,
    );
    await chmod(command, 0o755);
    const server = path.join(dir, 'server.cjs');
    await writeFile(
      server,
      `process.stdout.write(JSON.stringify({key:process.env.cloudApi ?? null, config:process.env.OPENCODE_CONFIG ?? null}));`,
    );
    const result = await runAgent({
      repo: dir,
      query: 'inspect',
      taskId: 'one',
      stage: 'navigation',
      arm: {
        id: 'different-alias',
        command: process.execPath,
        args: [server],
        lean: { command: process.execPath, args: [server] },
      },
      policy: {
        opencode: {
          command,
          model: 'test/model',
          provider: 'test',
          baseURL: 'https://example.invalid/v1',
          keyEnv: 'cloudApi',
          envFile: keyFile,
        },
      },
    });
    expect(result.error).toBeNull();
    expect(result).toMatchObject({
      inputTokens: 7,
      cachedTokens: 3,
      outputTokens: 4,
      reasoningTokens: 2,
      cacheWriteTokens: 1,
      calls: 2,
      callErrors: 0,
      mcp: {
        configured: true,
        observed: true,
        lean: { configured: true, observed: true },
      },
    });
    expect(JSON.parse(result.answer)).toMatchObject({
      writeBlocked: true,
      tempWritable: true,
      inherited: null,
      probe: '{"key":null,"config":null}',
    });
    await expect(readFile(path.join(dir, 'blocked.txt'))).rejects.toThrow();
    expect(JSON.stringify(result)).not.toContain('example-secret-value');
    const solve = await runAgent({
      repo: dir,
      query: 'change',
      taskId: 'two',
      stage: 'solve',
      arm: { id: 'graph', command: process.execPath, args: [server] },
      policy: {
        opencode: {
          command,
          model: 'test/model',
          provider: 'test',
          baseURL: 'https://example.invalid/v1',
          keyEnv: 'cloudApi',
          envFile: keyFile,
        },
      },
    });
    expect(solve.error).toBeNull();
    expect(JSON.parse(solve.answer)).toMatchObject({
      writeBlocked: false,
      tempWritable: true,
    });
    expect(await readFile(path.join(dir, 'blocked.txt'), 'utf8')).toBe('x');
  },
);

it.skipIf(process.platform !== 'darwin')(
  'reports absent measurements and failure without exposing the key',
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'fake-opencode-'));
    dirs.push(dir);
    const result = await runAgent({
      repo: dir,
      query: 'inspect',
      taskId: 'one',
      stage: 'navigation',
      arm: { id: 'graph', command: 'node', args: [] },
      policy: {
        opencode: { command: '/missing/fake-opencode', model: 'test/model' },
      },
    });
    expect(result.error).toBeTruthy();
    expect(result.inputTokens).toBeNull();
    expect(result.calls).toBeNull();
    expect(result.mcp.observed).toBe(false);
  },
);

it('rejects unauthorized paths and models before opening an upstream connection', async () => {
  const proxy = await startProxy({
    baseURL: 'https://example.invalid/v1',
    key: 'secret',
    model: 'model',
  });
  try {
    expect(
      (
        await fetch(`${proxy.baseURL}/other`, {
          method: 'POST',
          headers: { authorization: `Bearer ${proxy.token}` },
          body: '{}',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${proxy.baseURL}/chat/completions`, {
          method: 'POST',
          body: '{}',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${proxy.baseURL}/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${proxy.token}` },
          body: JSON.stringify({ model: 'other' }),
        })
      ).status,
    ).toBe(403);
  } finally {
    await proxy.close();
  }
});

it('closes an active upstream request and allows the process to exit', () => {
  const moduleUrl = new URL('../../../scripts/comparison/opencode-proxy.mjs', import.meta.url).href;
  const script = `
    import net from 'node:net';
    import http from 'node:http';
    import { startProxy } from ${JSON.stringify(moduleUrl)};
    let peer;
    const upstream = net.createServer(socket => { peer = socket; socket.on('error', () => {}); });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const proxy = await startProxy({baseURL: 'https://127.0.0.1:' + upstream.address().port, key: 'dummy', model: 'test'});
    const request = http.request(proxy.baseURL + '/chat/completions', { method: 'POST', headers: {authorization: 'Bearer ' + proxy.token} });
    request.on('error', () => {});
    request.end(JSON.stringify({model:'test'}));
    await new Promise(resolve => { const timer = setInterval(() => { if (peer) { clearInterval(timer); resolve(); } }, 5); });
    await proxy.close();
    peer.destroy();
    await new Promise(resolve => upstream.close(resolve));
  `;
  expect(() =>
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      timeout: 4000,
      stdio: 'pipe',
    }),
  ).not.toThrow();
});

it.skipIf(process.platform !== 'darwin')(
  'passes a native model unchanged and isolates committed navigation',
  async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'compare-snapshot-')));
    dirs.push(root);
    const index = path.join(root, '.ontoindex'),
      gen = path.join(index, 'generations', 'v1');
    await mkdir(gen, { recursive: true });
    await symlink('generations/v1', path.join(index, 'current'));
    const meta = {
      generationId: 'v1',
      lastCommit: 'committed',
      sourceProvenance: { kind: 'commit', head: 'committed' },
      sourceManifest: { sourceDigest: 'digest' },
    };
    await writeFile(path.join(gen, 'meta.json'), JSON.stringify(meta));
    await writeFile(path.join(gen, 'lbug'), 'original');
    await writeFile(path.join(gen, 'snapshot.json'), '{}');
    const server = path.join(root, 'echo.cjs');
    await writeFile(
      server,
      `require('node:readline').createInterface({input:process.stdin}).on('line',line=>console.log(JSON.stringify(JSON.parse(line).params.arguments)));`,
    );
    const command = path.join(root, 'fake-opencode');
    await writeFile(
      command,
      `#!/usr/bin/env node
const fs=require('node:fs'), cp=require('node:child_process');
const cfg=JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG));
const [entry]=JSON.parse(fs.readFileSync(process.env.HOME+'/.ontoindex/registry.json'));
fs.writeFileSync(entry.storagePath+'/current/lbug','scratch');
const [cmd,...args]=cfg.mcp.ontoindex.command;
const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'gn_context',arguments:{action:'read',repo:'/other',task_id:'other'}}};
const argsSent=JSON.parse(cp.execFileSync(cmd,args,{input:JSON.stringify(request)+'\\n',encoding:'utf8'}));
const model=process.argv[process.argv.indexOf('--model')+1];
console.log(JSON.stringify({type:'text',part:{text:JSON.stringify({model,provider:'provider' in cfg,argsSent,storage:entry.storagePath})}}));`,
    );
    await chmod(command, 0o700);
    const req = {
      repo: root,
      taskId: 'fixed',
      stage: 'navigation',
      query: 'inspect',
      arm: { id: 'graph', command: process.execPath, args: [server] },
      policy: {
        digest: 'digest',
        snapshotHead: 'committed',
        opencode: { model: 'catalog/example', command, committedSnapshot: true },
      },
    };
    const result = await runAgent(req);
    expect(result.error).toBeNull();
    const data = JSON.parse(result.answer);
    expect(data).toMatchObject({
      model: 'catalog/example',
      provider: false,
      argsSent: { repo: root, read_mode: 'committed', task_id: 'fixed', action: 'read' },
    });
    expect(await readFile(path.join(gen, 'lbug'), 'utf8')).toBe('original');
    await expect(realpath(data.storage)).rejects.toThrow();
    for (const wrong of [{ snapshotHead: 'changed' }, { digest: 'changed' }]) {
      expect((await runAgent({ ...req, policy: { ...req.policy, ...wrong } })).error).toMatch(
        /pinned/,
      );
    }
    for (const backend of ['auto', 'ZVEC']) {
      const arm = { ...req.arm, env: { ONTOINDEX_VECTOR_BACKEND: backend } };
      expect((await runAgent({ ...req, arm })).error).toMatch(/only the lbug/);
    }
    await rm(path.join(gen, 'lbug'));
    await symlink('snapshot.json', path.join(gen, 'lbug'));
    expect((await runAgent(req)).error).toMatch(/regular index file/);
  },
);
it.skipIf(process.platform !== 'darwin')(
  'keeps the timeout reason without reporting missing usage as zero',
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'compare-timeout-'));
    dirs.push(root);
    const command = path.join(root, 'stall');
    await writeFile(command, '#!/bin/sh\nexec /bin/sleep 15\n', { mode: 0o700 });
    const result = await runAgent({
      repo: root,
      taskId: 'timeout',
      stage: 'navigation',
      query: 'inspect',
      arm: { id: 'graph', command: process.execPath, args: [] },
      policy: { opencode: { model: 'catalog/example', command, timeoutMs: 150 } },
    });
    expect(result.error).toEqual('OpenCode timeout');
    expect(result.inputTokens).toBeNull();
  },
);
it('filters navigation MCP tools and refuses writing or executing actions', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fake-mcp-'));
  dirs.push(dir);
  const server = path.join(dir, 'server.cjs');
  await writeFile(
    server,
    `require('node:readline').createInterface({input:process.stdin}).on('line', line => { const m=JSON.parse(line); const tools=['gn_context','manage','ctx_read','ctx_patch','ctx_shell']; const result=m.method==='tools/list'?{tools:tools.map(name=>({name,inputSchema:{properties:{action:{enum:['context','read','find','symbol','batch']}}}}))}:{accepted:true,args:m.params.arguments}; console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result})); });`,
  );
  const wrapper = new URL('../../../scripts/comparison/opencode-mcp.mjs', import.meta.url).pathname;
  for (const [serverName, safe, unsafe] of [
    ['ontoindex', 'gn_context', 'manage'],
    ['lean', 'ctx_read', 'ctx_shell'],
  ]) {
    const spec = path.join(dir, `${serverName}.json`);
    await writeFile(
      spec,
      JSON.stringify({
        command: process.execPath,
        args: [server],
        server: serverName,
        ...(serverName === 'ontoindex' && { committedRepo: '/snapshot', taskId: 'fixed' }),
        stage: 'navigation',
      }),
    );
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: safe, arguments: { action: 'read' } },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: unsafe, arguments: {} },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'gn_context', arguments: { action: 'handoff' } },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: safe,
          arguments: { action: 'read', cursor: 'page-2', read_mode: 'committed' },
        },
      },
    ];
    const output = execFileSync(process.execPath, [wrapper, spec], {
      input: messages.map((m) => JSON.stringify(m)).join('\n') + '\n',
      encoding: 'utf8',
      timeout: 4000,
    });
    const responses = output
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const response = (id: number) => responses.find((item) => item.id === id);
    expect(response(1).result.tools.map((item: any) => item.name)).toEqual([safe]);
    if (serverName === 'ontoindex')
      expect(response(1).result.tools[0].inputSchema.properties.action.enum).toEqual([
        'context',
        'read',
        'find',
        'symbol',
      ]);
    if (serverName === 'ontoindex') {
      expect(response(1).result.tools[0].description).not.toContain('batch');
      expect(response(1).result.tools[0].inputSchema.properties.action.description).not.toContain(
        'batch',
      );
    }
    expect(response(2).result.accepted).toBe(true);
    expect(response(3).error.code).toBe(-32601);
    expect(response(4).error.code).toBe(-32601);
    if (serverName === 'ontoindex') {
      expect(response(2).result.args.read_mode).toBe('committed');
      expect(response(5).result.args).toEqual({
        repo: '/snapshot',
        task_id: 'fixed',
        action: 'read',
        cursor: 'page-2',
      });
    }
  }
});
