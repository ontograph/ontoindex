import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capturePath, compactOutput } from '../../../src/mcp/super/context-output.js';
import { contextStore } from '../../../src/mcp/super/context-store.js';

const hook = fileURLToPath(new URL('../../../scripts/context-capture-hook.mjs', import.meta.url));
const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((p) => fs.rm(p, { recursive: true, force: true })));
});
const enabled = {
  ONTOINDEX_CAPTURE_SOURCES: '1',
  ONTOINDEX_SHARED_READS: '1',
  ONTOINDEX_CAPTURE_DIAGNOSTICS: '1',
};
function invoke(event: object, flags: NodeJS.ProcessEnv = enabled) {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(event),
    encoding: 'utf8',
    env: { ...process.env, ...flags },
  });
  expect(result.status).toBe(0);
  return result.stdout ? JSON.parse(result.stdout) : null;
}
function rewrite(command: string, tool = 'Bash', env = process.env) {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ tool_name: tool, tool_input: { command, timeout: 123 } }),
    encoding: 'utf8',
    env,
  });
  expect(result.status).toBe(0);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
}

describe('capture PreToolUse hook', () => {
  it('leaves source capture off unless its flag is exactly 1', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-flags-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(path.join(root, 'sample.txt'), 'source line\n'.repeat(1000));
    const event = { cwd: root, tool_name: 'Bash', tool_input: { command: 'head sample.txt' } };
    for (const value of ['', '0', 'true']) {
      expect(invoke(event, { ...enabled, ONTOINDEX_CAPTURE_SOURCES: value })).toBeNull();
    }
    expect(
      invoke(event, {
        ONTOINDEX_CAPTURE_SOURCES: '1',
        ONTOINDEX_SHARED_READS: '0',
        ONTOINDEX_CAPTURE_DIAGNOSTICS: '0',
      })?.hookSpecificOutput.updatedInput.command,
    ).toContain('context-capture-source.mjs');
  });
  it('keeps the previous cat behavior when shared reads are disabled', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-default-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(path.join(root, 'sample.txt'), 'hello\n');
    const scope = { session_id: randomUUID(), turn_id: randomUUID(), cwd: root };
    const flags = {
      ONTOINDEX_CAPTURE_SOURCES: '0',
      ONTOINDEX_SHARED_READS: '0',
      ONTOINDEX_CAPTURE_DIAGNOSTICS: '0',
    };
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    invoke(
      {
        ...scope,
        tool_name: 'mcp__gitnexus__gn_context',
        tool_input: { repo: root, task_id: 'a', action: 'read' },
        tool_response: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action: 'read',
                captureSession: key,
                path: 'sample.txt',
                lines: [{ line: 1, text: 'hello' }],
              }),
            },
          ],
        },
      },
      flags,
    );
    const sed = {
      ...scope,
      tool_name: 'Bash',
      tool_input: { command: "sed -n '1,1p' sample.txt" },
    };
    expect(invoke(sed, flags)).toBeNull();
    invoke({ ...sed, hook_event_name: 'PostToolUse', tool_response: 'hello\n' }, flags);
    const cat = { ...scope, tool_name: 'Bash', tool_input: { command: 'cat sample.txt' } };
    invoke({ ...cat, hook_event_name: 'PostToolUse', tool_response: 'hello\n' }, flags);
    expect(invoke(cat, flags)).toBeNull();
    invoke({ ...cat, tool_response: { stdout: 'hello\n', exitCode: 0 } }, flags);
    expect(invoke(cat, flags).hookSpecificOutput.additionalContext).toContain(
      'This file was already delivered',
    );
    const helper = new URL('../../../scripts/context-check-inbox.mjs', import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {publishSourceRead,collectSourceReads} from ${JSON.stringify(helper)}; const [key,repo]=process.argv.slice(1); await publishSourceRead(key,{repo,path:'sample.txt',sha256:'a'.repeat(64),startLine:1,endLine:1}); console.log(JSON.stringify(await collectSourceReads(key,repo)))`,
        key,
        root,
      ],
      { encoding: 'utf8', env: { ...process.env, ...flags } },
    );
    expect(result.status).toBe(0);
    const records = JSON.parse(result.stdout);
    expect(records).toContainEqual({ path: 'sample.txt', sha256: 'a'.repeat(64) });
  });
  it('associates only an unambiguous scoped task and revokes it on task change or reset', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-scope-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    const scope = { session_id: randomUUID(), turn_id: randomUUID(), cwd: root };
    const post = (
      task = 'a',
      action = 'context',
      mode = 'workspace',
      value: unknown = { action, captureSession: key, graph: { readMode: mode } },
    ) =>
      invoke({
        ...scope,
        tool_name: 'mcp__gitnexus__gn_context',
        tool_input: { repo: root, task_id: task, action, read_mode: mode },
        tool_response: { content: [{ type: 'text', text: JSON.stringify(value) }] },
      });
    const pre = (extra = {}) =>
      invoke({ ...scope, ...extra, tool_name: 'Bash', tool_input: { command: 'npm test' } });
    post();
    const command = pre().hookSpecificOutput.updatedInput.command;
    expect(command).toContain('--association');
    expect(command).not.toContain(key);
    expect(pre({ turn_id: randomUUID() }).hookSpecificOutput.updatedInput.command).not.toContain(
      '--association',
    );
    expect(pre({ session_id: randomUUID() }).hookSpecificOutput.updatedInput.command).not.toContain(
      '--association',
    );
    post('b');
    expect(pre().hookSpecificOutput.updatedInput.command).not.toContain('--association');
    const scoped2 = { ...scope, turn_id: randomUUID() };
    invoke({
      ...scoped2,
      tool_name: 'mcp__ontoindex__gn_context',
      tool_input: { repo: root, task_id: 'a', action: 'read' },
      tool_response: {
        content: [{ type: 'text', text: JSON.stringify({ action: 'read', captureSession: key }) }],
      },
    });
    expect(pre({ turn_id: scoped2.turn_id }).hookSpecificOutput.updatedInput.command).toContain(
      '--association',
    );
    invoke({
      ...scoped2,
      tool_name: 'mcp__ontoindex__gn_context',
      tool_input: { repo: root, task_id: 'a', action: 'reset' },
      tool_response: { content: [] },
    });
    expect(pre({ turn_id: scoped2.turn_id }).hookSpecificOutput.updatedInput.command).not.toContain(
      '--association',
    );
  });

  it('advises on a repeated cat only after exact delivered output and unchanged file', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-cat-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(path.join(root, 'sample.txt'), 'hello\n');
    const event = { session_id: randomUUID(), turn_id: randomUUID(), cwd: root };
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    invoke({
      ...event,
      tool_name: 'mcp__gitnexus__gn_context',
      tool_input: { repo: root, task_id: 'a', action: 'context' },
      tool_response: {
        content: [
          { type: 'text', text: JSON.stringify({ action: 'context', captureSession: key }) },
        ],
      },
    });
    const bash = { ...event, tool_name: 'Bash', tool_input: { command: 'cat sample.txt' } };
    invoke({ ...bash, hook_event_name: 'PostToolUse', tool_response: 'partial' });
    expect(invoke(bash)).toBeNull();
    invoke({ ...bash, hook_event_name: 'PostToolUse', tool_response: 'hello\n' });
    expect(invoke(bash).hookSpecificOutput.additionalContext).toContain('already delivered');
    const helper = new URL('../../../scripts/context-check-inbox.mjs', import.meta.url).href;
    const collected = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {collectSourceReads} from ${JSON.stringify(helper)}; console.log(JSON.stringify(await collectSourceReads(process.argv[1], process.argv[2])))`,
        key,
        root,
      ],
      { encoding: 'utf8', env: { ...process.env, ...enabled } },
    );
    expect(JSON.parse(collected.stdout)).toEqual([
      { path: 'sample.txt', sha256: createHash('sha256').update('hello\n').digest('hex') },
    ]);
    await fs.writeFile(path.join(root, 'sample.txt'), 'changed\n');
    expect(invoke(bash)).toBeNull();
  });
  it('records only the exact delivered sed range, preserving original line endings', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-range-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(path.join(root, 'sample.txt'), 'first\r\nsecond\r\nlast');
    const event = { session_id: randomUUID(), turn_id: randomUUID(), cwd: root };
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    invoke({
      ...event,
      tool_name: 'mcp__gitnexus__gn_context',
      tool_input: { repo: root, task_id: 'a', action: 'context' },
      tool_response: {
        content: [
          { type: 'text', text: JSON.stringify({ action: 'context', captureSession: key }) },
        ],
      },
    });
    const bash = {
      ...event,
      tool_name: 'Bash',
      tool_input: { command: "sed -n '2,9p' sample.txt" },
    };
    invoke({ ...bash, hook_event_name: 'PostToolUse', tool_response: 'second\r\n' });
    invoke({ ...bash, tool_response: { stdout: 'second\r\nlast', exitCode: 0, truncated: true } });
    invoke({ ...bash, hook_event_name: 'PostToolUse', tool_response: 'second\r\nlast' });
    const helper = new URL('../../../scripts/context-check-inbox.mjs', import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {collectSourceReads} from ${JSON.stringify(helper)}; console.log(JSON.stringify(await collectSourceReads(process.argv[1], process.argv[2])))`,
        key,
        root,
      ],
      { encoding: 'utf8', env: { ...process.env, ...enabled } },
    );
    expect(JSON.parse(result.stdout)).toEqual([
      {
        path: 'sample.txt',
        startLine: 2,
        endLine: 3,
        sha256: createHash('sha256').update('second\r\nlast').digest('hex'),
      },
    ]);
    const checks = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {collectChecks} from ${JSON.stringify(helper)}; console.log(JSON.stringify(await collectChecks(process.argv[1], process.argv[2])))`,
        key,
        root,
      ],
      { encoding: 'utf8', env: { ...process.env, ...enabled } },
    );
    expect(JSON.parse(checks.stdout)).toEqual([]);
  });
  it('records a short sed result when PostToolUse receives the rewritten command', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-rewritten-sed-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    const content = 'first\nsecond\n' + 'more source lines\n'.repeat(1000);
    await fs.writeFile(path.join(root, 'sample.txt'), content);
    const event = { session_id: randomUUID(), turn_id: randomUUID(), cwd: root };
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    invoke({
      ...event,
      tool_name: 'mcp__gitnexus__gn_context',
      tool_input: { repo: root, task_id: 'a', action: 'context' },
      tool_response: {
        content: [
          { type: 'text', text: JSON.stringify({ action: 'context', captureSession: key }) },
        ],
      },
    });
    const pre = invoke({
      ...event,
      tool_name: 'Bash',
      tool_input: { command: "sed -n '1,2p' sample.txt" },
    });
    const command = pre.hookSpecificOutput.updatedInput.command;
    expect(pre.hookSpecificOutput.permissionDecision).toBe('allow');
    const result = spawnSync('/bin/sh', ['-c', command], { cwd: root, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('first\nsecond\n');
    const post = { ...event, tool_name: 'Bash', tool_input: { command } };
    invoke({ ...post, tool_response: { stdout: result.stdout, exitCode: 0, truncated: true } });
    invoke({ ...post, hook_event_name: 'PostToolUse', tool_response: 'first\n' });
    invoke({ ...post, hook_event_name: 'PostToolUse', tool_response: result.stdout });
    const helper = new URL('../../../scripts/context-check-inbox.mjs', import.meta.url).href;
    const collected = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {collectSourceReads} from ${JSON.stringify(helper)}; console.log(JSON.stringify(await collectSourceReads(process.argv[1], process.argv[2])))`,
        key,
        root,
      ],
      { encoding: 'utf8', env: { ...process.env, ...enabled } },
    );
    expect(JSON.parse(collected.stdout)).toEqual([
      {
        path: 'sample.txt',
        startLine: 1,
        endLine: 2,
        sha256: createHash('sha256').update(result.stdout).digest('hex'),
      },
    ]);
  });
  it('advises only when every requested line was delivered by MCP and remains unchanged', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-mcp-lines-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(path.join(root, 'sample.txt'), 'one\ntwo\nthree\n');
    const event = { session_id: randomUUID(), turn_id: randomUUID(), cwd: root };
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    invoke({
      ...event,
      tool_name: 'mcp__gitnexus__gn_context',
      tool_input: { repo: root, task_id: 'a', action: 'read' },
      tool_response: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              action: 'read',
              captureSession: key,
              path: 'sample.txt',
              lines: [
                { line: 1, text: 'one' },
                { line: 2, text: 'two' },
                { line: 3, text: 'thr', part: { index: 0 } },
              ],
            }),
          },
        ],
      },
    });
    const pre = (range: string) =>
      invoke({
        ...event,
        tool_name: 'Bash',
        tool_input: { command: `sed -n '${range}p' sample.txt` },
      });
    expect(pre('1,2').hookSpecificOutput.additionalContext).toContain('already delivered');
    expect(pre('1,3')).toBeNull();
    await fs.writeFile(path.join(root, 'sample.txt'), 'one\nchanged\nthree\n');
    expect(pre('1,2')).toBeNull();
  });
  it('doctor distinguishes inventory trust and locally observed simulated events', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-doctor-'));
    cleanup.push(root);
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    const command = `${process.execPath} ${hook}`;
    const fake = `#!/usr/bin/env node\nlet p='';process.stdin.on('data',d=>{p+=d;let i;while((i=p.indexOf('\\n'))>=0){const s=p.slice(0,i);p=p.slice(i+1);const q=JSON.parse(s);if(q.id===1)console.log(JSON.stringify({id:1,result:{}}));if(q.id===2)console.log(JSON.stringify({id:2,result:{data:[{cwd:process.cwd(),hooks:[{eventName:'preToolUse',command:${JSON.stringify(command)},matcher:'^Bash$',enabled:true,trustStatus:process.env.TEST_HOOK_TRUST},{eventName:'postToolUse',command:${JSON.stringify(command)},matcher:'^(Bash|mcp__gitnexus__gn_context|mcp__ontoindex__gn_context)$',enabled:true,trustStatus:process.env.TEST_HOOK_TRUST}]}]}}));}});`;
    await fs.writeFile(path.join(bin, 'codex'), fake, { mode: 0o755 });
    const doctor = fileURLToPath(
      new URL('../../../scripts/context-capture-doctor.mjs', import.meta.url),
    );
    const runDoctor = (trust: string) =>
      spawnSync(process.execPath, [doctor], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          TEST_HOOK_TRUST: trust,
        },
      });
    expect(runDoctor('untrusted').stdout).toContain('trust=untrusted');
    const before = runDoctor('trusted');
    expect(before.status).toBe(1);
    expect(before.stdout).toContain('no local event observed');
    const event = {
      cwd: root,
      session_id: randomUUID(),
      turn_id: randomUUID(),
      tool_name: 'Bash',
      tool_input: { command: 'echo safe' },
    };
    invoke(event, { ...enabled, ONTOINDEX_CAPTURE_DIAGNOSTICS: 'true' });
    invoke(
      { ...event, hook_event_name: 'PostToolUse', tool_response: 'safe\n' },
      { ...enabled, ONTOINDEX_CAPTURE_DIAGNOSTICS: '0' },
    );
    expect(runDoctor('trusted').stdout).toContain('no local event observed');
    invoke(event);
    invoke({ ...event, hook_event_name: 'PostToolUse', tool_response: 'safe\n' });
    const after = runDoctor('trusted');
    expect(after.status).toBe(0);
    expect(after.stdout).toContain('local event observed');
    expect(after.stdout).toContain('not proof');
  });
  it('rejects expired state and malformed or mode-mismatched responses', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-expiry-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    const event = { session_id: randomUUID(), turn_id: randomUUID(), cwd: root };
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    const post = (body: object) =>
      invoke({
        ...event,
        tool_name: 'mcp__gitnexus__gn_context',
        tool_input: { action: 'context', repo: root, task_id: 'a', read_mode: 'workspace' },
        tool_response: { content: [{ type: 'text', text: JSON.stringify(body) }] },
      });
    const pre = () =>
      invoke({ ...event, tool_name: 'Bash', tool_input: { command: 'npm test' } })
        .hookSpecificOutput.updatedInput.command;
    post({ action: 'context', captureSession: key });
    const scope = createHash('sha256')
      .update(JSON.stringify([event.session_id, event.turn_id]))
      .digest('hex');
    const file = path.join('/tmp', `ontoindex-hook-state-${process.getuid!()}`, `scope-${scope}`);
    const state = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({ ...state, at: Date.now() - 31 * 60_000 }));
    expect(pre()).not.toContain('--association');
    event.turn_id = randomUUID();
    post({ action: 'context', captureSession: key, graph: { readMode: 'committed' } });
    expect(pre()).not.toContain('--association');
    event.turn_id = randomUUID();
    post({ action: 'context', captureSession: 'bad' });
    expect(pre()).not.toContain('--association');
  });
  it('publishes the wrapped outcome using a one-use ticket scoped to the real repository', async () => {
    if (process.platform === 'win32') return;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-run-'));
    cleanup.push(root);
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-other-'));
    cleanup.push(other);
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['init', '-q'], { cwd: other });
    const executable = path.join(root, 'pytest');
    await fs.writeFile(executable, '#!/bin/sh\nexit 7\n', { mode: 0o755 });
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    const event = { session_id: randomUUID(), turn_id: randomUUID(), cwd: root };
    invoke({
      ...event,
      tool_name: 'mcp__ontoindex__gn_context',
      tool_input: { repo: root, task_id: 'a', action: 'context' },
      tool_response: {
        content: [
          { type: 'text', text: JSON.stringify({ action: 'context', captureSession: key }) },
        ],
      },
    });
    const command = invoke({
      ...event,
      tool_name: 'Bash',
      tool_input: { command: `'${executable}'` },
    }).hookSpecificOutput.updatedInput.command;
    const wrong = spawnSync('/bin/sh', ['-c', command], { cwd: other, encoding: 'utf8' });
    const firstHandle = /capture: (capture:[a-f0-9-]+)/.exec(wrong.stdout)![1];
    cleanup.push(path.join('/tmp', `ontoindex-capture-${firstHandle.slice(8)}`));
    expect(wrong.status).toBe(7);
    const replay = spawnSync('/bin/sh', ['-c', command], { cwd: root, encoding: 'utf8' });
    const secondHandle = /capture: (capture:[a-f0-9-]+)/.exec(replay.stdout)![1];
    cleanup.push(path.join('/tmp', `ontoindex-capture-${secondHandle.slice(8)}`));
    const helper = new URL('../../../scripts/context-check-inbox.mjs', import.meta.url).href;
    const collect = () =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import {collectChecks} from ${JSON.stringify(helper)}; console.log(JSON.stringify(await collectChecks(process.argv[1], process.argv[2])))`,
          key,
          root,
        ],
        { encoding: 'utf8' },
      );
    expect(JSON.parse(collect().stdout)).toEqual([]);
    const fresh = invoke({
      ...event,
      tool_name: 'Bash',
      tool_input: { command: `'${executable}'` },
    }).hookSpecificOutput.updatedInput.command;
    const run = spawnSync('/bin/sh', ['-c', fresh], { cwd: root, encoding: 'utf8' });
    const handle = /capture: (capture:[a-f0-9-]+)/.exec(run.stdout)![1];
    cleanup.push(path.join('/tmp', `ontoindex-capture-${handle.slice(8)}`));
    expect(run.status).toBe(7);
    expect(run.stdout + run.stderr).not.toContain(key);
    expect(JSON.parse(collect().stdout)).toEqual([{ exitCode: 7, signal: null, handle }]);
  });
  it.each([
    'npm test',
    'npm run test -- --run',
    './node_modules/.bin/vitest run src/example.test.ts',
    '/usr/bin/pytest -q tests',
    'go test ./...',
    'cargo test --release',
    './vendor/bin/phpunit tests',
    'php vendor/bin/phpunit tests',
    'python -m pytest -q',
    '/usr/bin/python3 -m pytest',
    'node --test test/example.test.js',
  ])('rewrites %s', (command) => {
    expect(rewrite(command)).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: { timeout: 123, command: expect.stringContaining('context-capture.mjs') },
    });
  });
  it.each([
    'echo hello',
    'ONTOINDEX_CAPTURE=0 npm test',
    'npm test | cat',
    'npm test > out',
    'npm test; echo done',
    'npm test\necho done',
    'npm\ttest',
    'npm\u00a0test',
    'npm test $(whoami)',
    'npm test $HOME',
    'npm test --watch',
    'vitest',
    'vitest run --reporter=json',
    'pytest --junitxml=result.xml',
    'python -m pytest --json-report',
    'node --test --test-reporter=spec',
    'node --test --test-reporter-destination out',
    'pytest --collect-only',
    'npm test && echo done',
    'ontoindex-capture -- npm test',
    "cd foo '&&' npm test",
    'cd foo "&&" npm test',
    'cd -P && npm test',
    'cd -- && pytest',
    'cd foo; npm test',
    'cd foo && cd bar && pytest',
    'pytest *.py',
  ])('leaves %s untouched', (command) => {
    expect(rewrite(command)).toBeNull();
  });
  it('ignores other tools', () => {
    expect(rewrite('npm test', 'Other')).toBeNull();
  });
  it.each([
    'npm run build',
    'npm run lint',
    'go build',
    'go build ./...',
    'cargo build',
    'cargo build --release',
    'cargo check',
    'go vet ./...',
    'git log --oneline -5',
    'git diff --stat',
  ])('rewrites %s without granting permission', (command) => {
    expect(rewrite(command)).toMatchObject({
      updatedInput: { command: expect.stringContaining('context-capture.mjs') },
    });
    expect(rewrite(command).permissionDecision).toBeUndefined();
  });
  it.each([
    'npm run build -- --watch',
    'npm run lint -- --format=json',
    'go build -json',
    'git diff --output=x',
    'git log --format=json',
    'git diff | cat',
    'cd foo && git diff',
    'cd foo && npm test',
    'pytest .env',
    'pytest secrets/data.txt',
    'pytest --token=abc',
    'cargo check --message-format=json',
    'go vet -json ./...',
  ])('leaves new unsafe or compound command %s unchanged', (command) => {
    expect(rewrite(command)).toBeNull();
  });
  it('only captures large files inside the checkout without symlinks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-doc-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(path.join(root, 'large.txt'), 'x'.repeat(9000));
    const sources = [
      'sample.test.ts',
      'sample.js',
      'sample.py',
      'sample.php',
      'sample.go',
      'sample.rs',
    ];
    for (const file of sources) {
      await fs.writeFile(path.join(root, file), 'x'.repeat(9000));
    }
    await fs.writeFile(path.join(root, 'large.json'), 'x'.repeat(9000));
    await fs.writeFile(path.join(root, 'large.csv'), 'x'.repeat(9000));
    await fs.writeFile(path.join(root, 'large.xml'), 'x'.repeat(9000));
    await fs.writeFile(path.join(root, 'small.md'), 'small');
    await fs.writeFile(path.join(root, '.env.json'), 'x'.repeat(9000));
    await fs.writeFile(path.join(root, 'credentials.json'), 'x'.repeat(9000));
    await fs.writeFile(path.join(root, '.git', 'credentials.json'), 'x'.repeat(9000));
    await fs.writeFile(
      path.join(root, 'disguised.txt'),
      'x'.repeat(9000) + '-----BEGIN PRIVATE KEY-----',
    );
    await fs.writeFile(path.join(root, 'binary.txt'), Buffer.alloc(9000, 0xff));
    await fs.writeFile(path.join(root, 'control.txt'), Buffer.alloc(9000, 0x01));
    await fs.symlink('large.txt', path.join(root, 'link.txt'));
    const pre = (command: string) =>
      invoke({ cwd: root, tool_name: 'Bash', tool_input: { command } });
    expect(pre('cat large.txt').hookSpecificOutput).toMatchObject({
      updatedInput: { command: expect.stringContaining('context-capture.mjs') },
    });
    for (const executable of ['cat', '/bin/cat', '/usr/bin/cat']) {
      expect(pre(`${executable} -- sample.test.ts`).hookSpecificOutput).toMatchObject({
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { command: expect.stringContaining('context-capture.mjs') },
      });
    }
    for (const executable of ['./cat', '/tmp/cat', 'bin/cat']) {
      expect(pre(`${executable} sample.test.ts`)).toBeNull();
    }
    for (const file of sources) {
      expect(pre(`cat -- ${file}`).hookSpecificOutput.updatedInput.command).toContain(
        'context-capture.mjs',
      );
    }
    expect(pre('cat -- sample.test.ts other.ts')).toBeNull();
    expect(pre('cat sample.test.ts | cat')).toBeNull();
    expect(pre('cat sample.test.ts > output')).toBeNull();
    expect(pre('cat large.json')).toBeNull();
    expect(pre('cat large.csv')).toBeNull();
    expect(pre('cat large.xml')).toBeNull();
    expect(pre('cat small.md')).toBeNull();
    expect(pre('cat link.txt')).toBeNull();
    expect(pre('cat ../large.txt')).toBeNull();
    expect(pre('cat .env.json')).toBeNull();
    expect(pre('cat credentials.json')).toBeNull();
    expect(pre('cat .git/credentials.json')).toBeNull();
    expect(pre('cat disguised.txt')).toBeNull();
    expect(pre('cat binary.txt')).toBeNull();
    expect(pre('cat control.txt')).toBeNull();
  });
  it('captures checked source commands with exact short output and recoverable large output', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-source-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    const content = Array.from({ length: 2000 }, (_, i) => `line ${i + 1} common\n`).join('');
    await fs.writeFile(path.join(root, 'sample.txt'), content);
    const run = (command: string) => {
      const event = invoke({ cwd: root, tool_name: 'Bash', tool_input: { command } });
      expect(event.hookSpecificOutput.permissionDecision).toBe('allow');
      return spawnSync('/bin/sh', ['-c', event.hookSpecificOutput.updatedInput.command], {
        cwd: root,
        encoding: 'utf8',
      });
    };
    const small = run("sed -n '2,3p' sample.txt");
    expect(small.status).toBe(0);
    expect(small.stdout).toBe('line 2 common\nline 3 common\n');
    expect(small.stderr).toBe('');
    expect(run('tail -n 2 sample.txt').stdout).toBe('line 1999 common\nline 2000 common\n');
    expect(run('grep absent sample.txt').status).toBe(1);
    const large = run('grep common sample.txt');
    expect(large.status).toBe(0);
    expect(large.stdout).toContain('output lines omitted');
    const id = /full output: capture:([a-f0-9-]+)/.exec(large.stdout)?.[1];
    expect(id).toBeTruthy();
    const captured = path.join('/tmp', `ontoindex-capture-${id}`);
    cleanup.push(captured);
    expect(await fs.readFile(path.join(captured, 'output.log'), 'utf8')).toBe(content);
    const handle = `capture:${id}`;
    expect((await capturePath(root, handle)).file).toBe(path.join(captured, 'output.log'));
    const output = await compactOutput(root, { path: handle }, 4000, 16000, 4000);
    expect(output).toBeTruthy();
    const previousHome = process.env.HOME;
    process.env.HOME = root;
    try {
      const artifact = await contextStore(
        root,
        'test',
        { op: 'put', path: handle, id: 'source' },
        4000,
      );
      expect(artifact.complete).toBe(true);
      const expanded = await contextStore(
        root,
        'test',
        { op: 'read', id: 'source', line: 100 },
        4000,
      );
      expect(JSON.stringify(expanded)).toContain('line 100 common');
    } finally {
      process.env.HOME = previousHome;
    }
    if (spawnSync('rg', ['--version']).status === 0 && !process.env.RIPGREP_CONFIG_PATH) {
      await fs.writeFile(path.join(root, 'second.txt'), content);
      const eligible = invoke({
        cwd: root,
        tool_name: 'Bash',
        tool_input: { command: 'rg -n common sample.txt second.txt' },
      });
      if (eligible) {
        const multiple = run('rg -n common sample.txt second.txt');
        expect(multiple.status).toBe(0);
        const groupId = /full output: capture:([a-f0-9-]+)/.exec(multiple.stdout)?.[1];
        expect(groupId).toBeTruthy();
        cleanup.push(path.join('/tmp', `ontoindex-capture-${groupId}`));
        expect(multiple.stdout).toMatch(/sample\.txt:\d+:/);
        expect(multiple.stdout).toMatch(/second\.txt:\d+:/);
        const invalid = run('rg + sample.txt');
        expect(invalid.status).toBe(2);
        expect(invalid.stderr).not.toBe('');
      }
    }
    const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex-path/rg';
    if (
      !process.env.RIPGREP_CONFIG_PATH &&
      (await fs.access(bundled).then(
        () => true,
        () => false,
      ))
    ) {
      const oldPath = process.env.PATH;
      try {
        process.env.PATH = `${path.dirname(bundled)}${path.delimiter}${oldPath ?? ''}`;
        expect(run('rg absent sample.txt').status).toBe(1);
      } finally {
        process.env.PATH = oldPath;
      }
    }
    const customBin = path.join(root, 'custom-bin');
    await fs.mkdir(customBin);
    await fs.writeFile(path.join(customBin, 'rg'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const oldPath = process.env.PATH;
    try {
      process.env.PATH = `${customBin}${path.delimiter}${oldPath ?? ''}`;
      expect(
        invoke({ cwd: root, tool_name: 'Bash', tool_input: { command: 'rg common sample.txt' } }),
      ).toBeNull();
    } finally {
      process.env.PATH = oldPath;
    }
    for (const command of [
      'sed -i x sample.txt',
      'grep common ../sample.txt',
      'rg --pre cat common sample.txt',
      'head sample.txt > out',
      './grep common sample.txt',
    ]) {
      expect(invoke({ cwd: root, tool_name: 'Bash', tool_input: { command } })).toBeNull();
    }
    const guarded = invoke({
      cwd: root,
      tool_name: 'Bash',
      tool_input: { command: 'head sample.txt' },
    });
    await fs.rm(path.join(root, 'sample.txt'));
    await fs.symlink('/etc/passwd', path.join(root, 'sample.txt'));
    const blocked = spawnSync('/bin/sh', ['-c', guarded.hookSpecificOutput.updatedInput.command], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(blocked.status).toBe(1);
    expect(blocked.stdout).toBe('');
    expect(blocked.stderr).toContain('command not started');
  });
  it('keeps capture when a large delivered source file is read again', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-repeat-'));
    cleanup.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    const content = 'source text\n'.repeat(1000);
    await fs.writeFile(path.join(root, 'sample.test.ts'), content);
    const event = { session_id: randomUUID(), turn_id: randomUUID(), cwd: root };
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    invoke({
      ...event,
      tool_name: 'mcp__gitnexus__gn_context',
      tool_input: { repo: root, task_id: 'a', action: 'context' },
      tool_response: {
        content: [
          { type: 'text', text: JSON.stringify({ action: 'context', captureSession: key }) },
        ],
      },
    });
    const bash = { ...event, tool_name: 'Bash', tool_input: { command: 'cat -- sample.test.ts' } };
    invoke({ ...bash, tool_response: { stdout: content, exitCode: 0 } });
    const output = invoke(bash).hookSpecificOutput;
    expect(output.additionalContext).toContain('already delivered');
    expect(output.updatedInput.command).toContain('context-capture.mjs');
    expect(output.permissionDecision).toBe('allow');
  });
  it('can be disabled in the hook environment', () => {
    expect(rewrite('npm test', 'Bash', { ...process.env, ONTOINDEX_CAPTURE: '0' })).toBeNull();
  });
  it.each([
    'pytest --pdb',
    'pytest --trace',
    'pytest --pdbcls=module:Debugger',
    'python -m pytest --pdb',
    'node --test --inspect',
    'node --test --inspect-brk=127.0.0.1:9229',
    'node --test --inspect-wait',
    'node --test --debug-brk',
  ])('leaves debugging command %s untouched', (command) => {
    expect(rewrite(command)).toBeNull();
  });
  it('runs the command once in the requested directory and preserves output and status', async () => {
    if (process.platform === 'win32') return;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-hook-'));
    cleanup.push(root);
    const executable = path.join(root, 'pytest');
    await fs.writeFile(
      executable,
      '#!/bin/sh\nprintf "useful short output\\n"\nprintf "warning: detail\\n" >&2\nprintf x >> calls\nexit 7\n',
      { mode: 0o755 },
    );
    const result = rewrite(`'${executable}' -q`);
    const run = spawnSync('/bin/sh', ['-c', result.updatedInput.command], {
      cwd: root,
      encoding: 'utf8',
    });
    const id = /capture: capture:([a-f0-9-]+)/.exec(run.stdout)?.[1];
    expect(id).toBeTruthy();
    cleanup.push(path.join('/tmp', `ontoindex-capture-${id}`));
    expect(run.status).toBe(7);
    expect(run.stdout).toContain('useful short output');
    expect(run.stderr).toContain('warning: detail');
    expect(await fs.readFile(path.join(root, 'calls'), 'utf8')).toBe('x');
  });
});
