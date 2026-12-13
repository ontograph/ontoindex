import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { compactOutput } from '../../../src/mcp/super/context-output.js';

const script = fileURLToPath(new URL('../../../scripts/context-capture.mjs', import.meta.url));
const roots: string[] = [];
const captures: string[] = [];
afterEach(async () => {
  await Promise.all(
    [...roots.splice(0), ...captures.splice(0)].map((p) =>
      fs.rm(p, { recursive: true, force: true }),
    ),
  );
});
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-capture-test-'));
  roots.push(root);
  return root;
}
function run(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [script, '--', ...args], {
    cwd: root,
    encoding: 'utf8',
  });
  const handle = /capture: (capture:[a-f0-9-]+)/.exec(result.stdout)?.[1];
  if (handle)
    captures.push(
      path.join(
        process.platform === 'win32' ? os.tmpdir() : '/tmp',
        `ontoindex-capture-${handle.slice(8)}`,
      ),
    );
  return { ...result, handle };
}

describe('command capture', () => {
  it('bounds cat previews, preserves source and errors, and does not publish a check', async () => {
    if (process.platform === 'win32') return;
    const root = await setup();
    const source =
      Array.from({ length: 30 }, (_, i) => `const warning${i} = "error ${'Ж'.repeat(200)}";`).join(
        '\n',
      ) + `\nconst longLine = "${'x'.repeat(20000)}";\n`;
    const sourcePath = path.join(root, 'source.ts');
    await fs.writeFile(sourcePath, source);
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    const result = spawnSync(
      process.execPath,
      [script, '--session', key, '--', '/bin/cat', '--', sourcePath],
      { cwd: root, encoding: 'utf8' },
    );
    const handle = /capture: (capture:[a-f0-9-]+)/.exec(result.stdout)?.[1];
    if (!handle) throw new Error('Missing capture handle');
    const directory = path.join('/tmp', `ontoindex-capture-${handle.slice(8)}`);
    captures.push(directory);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`log: ${path.join(directory, 'output.log')}`);
    expect(result.stdout).not.toContain('diagnostic lines (heuristic)');
    expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThan(4096);
    expect(await fs.readFile(path.join(directory, 'output.log'), 'utf8')).toBe(source);
    const output = await compactOutput(root, { path: handle }, 4000, 4000, 1000);
    expect(output.exitCode).toBe(0);
    const helper = new URL('../../../scripts/context-check-inbox.mjs', import.meta.url).href;
    const collected = spawnSync(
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
    expect(collected.status).toBe(0);
    expect(JSON.parse(collected.stdout)).toEqual([]);

    const failed = run(root, 'cat', sourcePath, path.join(root, 'missing.ts'));
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain('missing.ts');
    expect(failed.stdout).toContain(`exit: ${failed.status}; signal: none`);
    const failedCapture = captures.at(-1);
    if (!failedCapture) throw new Error('Missing failed capture');
    expect(await fs.readFile(path.join(failedCapture, 'output.log'), 'utf8')).toContain(source);
  });

  it('counts exact raw and delivered bytes before the stats footer', async () => {
    const root = await setup();
    for (const program of [
      'process.stdout.write("é"); process.stderr.write("warning: x\\n")',
      'console.log("x".repeat(9000))',
    ]) {
      const result = run(root, process.execPath, '-e', program);
      const match = /capture stats: (\{[^\n]+\})\n$/.exec(result.stdout)!;
      const stats = JSON.parse(match[1]);
      const raw = await fs.readFile(path.join(captures.at(-1)!, 'output.log'));
      expect(stats.rawBytes).toBe(raw.length);
      expect(stats.returnedBytes).toBe(
        Buffer.byteLength(result.stdout.slice(0, match.index)) + Buffer.byteLength(result.stderr),
      );
    }
  });
  it('captures argv directly, preserves failures, and makes logs available only to the same repo', async () => {
    const root = await setup();
    const result = run(
      root,
      process.execPath,
      '-e',
      'console.log(process.argv[1]); console.error("warning: detail"); process.exit(7)',
      'literal; echo unsafe',
    );
    expect(result.status).toBe(7);
    expect(result.stdout).toContain('exit: 7; signal: none');
    expect(result.stderr).toContain('warning: detail');
    expect(result.stdout).not.toContain('warning: detail');
    const log = await fs.readFile(path.join(captures[0], 'output.log'), 'utf8');
    expect(log).toContain('literal; echo unsafe');
    const output = await compactOutput(root, { path: result.handle }, 4000, 4000, 1000);
    expect(output).toMatchObject({
      exitCode: 7,
      outcomeSource: 'capture-metadata',
      diagnostics: [expect.objectContaining({ kind: 'warning' })],
    });
    await expect(
      compactOutput(await setup(), { path: result.handle }, 4000, 4000, 1000),
    ).rejects.toThrow('another repository');
    await fs.chmod(captures[0], 0o755);
    await expect(compactOutput(root, { path: result.handle }, 4000, 4000, 1000)).rejects.toThrow(
      'not private',
    );
  });

  it('reports spawn errors and signal exits', async () => {
    const root = await setup();
    const missing = run(root, 'ontoindex-nonexistent-executable-12345');
    expect(missing.status).toBe(127);
    expect(missing.stdout).toContain('spawn error:');
    if (process.platform !== 'win32') {
      const signal = run(root, process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")');
      expect(signal.status).toBe(143);
      expect(signal.stdout).toContain('signal: SIGTERM');
    }
  });

  it('keeps later warnings, skips and summaries and reports zero failures accurately', async () => {
    const root = await setup();
    const result = run(
      root,
      process.execPath,
      '-e',
      'for(let i=0;i<30;i++) console.log("test passed " + i); console.log("warning: late"); console.log("skipped: late"); console.log("tests: 0 failed")',
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('warning: late');
    expect(result.stdout).toContain('skipped: late');
    expect(result.stdout).toContain('tests: 0 failed');
    const output = await compactOutput(root, { path: result.handle }, 4000, 4000, 1000);
    expect(output.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'summary', text: 'tests: 0 failed' }),
      ]),
    );
  });

  it('keeps the end of long output even when failure text has no recognized keywords', async () => {
    const root = await setup();
    const result = run(
      root,
      process.execPath,
      '-e',
      'console.log("x".repeat(9000)); console.log("Assertion: expected 1 to equal 2"); process.exit(1)',
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Assertion: expected 1 to equal 2');
    expect(result.stdout).toContain('last output lines');
  });

  it('retains the beginning of large structured output and late check diagnostics', async () => {
    const root = await setup();
    const result = run(
      root,
      process.execPath,
      '-e',
      'console.log(JSON.stringify({kind:"report",items:Array.from({length:2000},(_,i)=>({id:i}))})); console.log("not run: dependency unavailable"); console.error("warning: configuration"); process.exit(3)',
    );
    expect(result.status).toBe(3);
    expect(result.stdout).toContain('first output lines');
    expect(result.stdout).toContain('"kind":"report"');
    expect(result.stdout).toContain('not run: dependency unavailable');
    expect(result.stdout).toContain('warning: configuration');
    const log = await fs.readFile(path.join(captures.at(-1)!, 'output.log'), 'utf8');
    expect(log).toContain('"id":1999');
  });

  it('finds captures across different temporary directory settings and reports incomplete logs', async () => {
    if (process.platform === 'win32') return;
    const root = await setup();
    const result = spawnSync(
      process.execPath,
      [script, '--', process.execPath, '-e', 'console.log("ok")'],
      { cwd: root, encoding: 'utf8', env: { ...process.env, TMPDIR: root } },
    );
    const handle = /capture: (capture:[a-f0-9-]+)/.exec(result.stdout)![1];
    const directory = path.join('/tmp', `ontoindex-capture-${handle.slice(8)}`);
    captures.push(directory);
    await fs.writeFile(
      path.join(directory, 'outcome.json'),
      JSON.stringify({ exitCode: 0, signal: null, logError: 'disk full', omittedBytes: 123 }),
    );
    const output = await compactOutput(root, { path: handle }, 4000, 4000, 1000);
    expect(output.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('omitted bytes: 123')]),
    );
  });

  it('classifies mixed summaries and retains diagnostics late in long lines', async () => {
    const root = await setup();
    const program = `console.log('Tests: 50 passed, 0 failed, 5 skipped, 2 warnings');
      console.log('PHPUnit Deprecations: old API');
      console.log('0 failed, error: actual failure');
      console.log('x'.repeat(1000) + ' warning: late detail');
      console.log('x'.repeat(1000) + ' error: late failure');`;
    const result = run(root, process.execPath, '-e', program);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('diagnostic lines (heuristic)');
    expect(result.stdout).toContain('PHPUnit Deprecations');
    expect(result.stdout).toContain('warning: late detail');
    expect(result.stdout).toContain('error: late failure');
    expect(result.stdout).toContain('error: actual failure');
  });

  it('associates an optional session while retaining the command exit and handle', async () => {
    if (process.platform === 'win32') return;
    const root = await setup();
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    const result = spawnSync(
      process.execPath,
      [script, '--session', key, '--', process.execPath, '-e', 'process.exit(7)'],
      { cwd: root, encoding: 'utf8' },
    );
    const handle = /capture: (capture:[a-f0-9-]+)/.exec(result.stdout)![1];
    captures.push(path.join('/tmp', `ontoindex-capture-${handle.slice(8)}`));
    expect(result.status).toBe(7);
    expect(result.stdout + result.stderr).not.toContain(key);
    expect(result.stderr).not.toContain('association failed');
    const helper = new URL('../../../scripts/context-check-inbox.mjs', import.meta.url).href;
    const collected = spawnSync(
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
    expect(collected.status).toBe(0);
    expect(JSON.parse(collected.stdout)).toEqual([{ exitCode: 7, signal: null, handle }]);
  });

  it('associates and recovers a failed spawn with exit 127 and its error', async () => {
    if (process.platform === 'win32') return;
    const root = await setup();
    const key = `ctx-check-v1-${randomBytes(32).toString('hex')}`;
    const result = spawnSync(
      process.execPath,
      [script, '--session', key, '--', 'ontoindex-nonexistent-executable-12345'],
      { cwd: root, encoding: 'utf8' },
    );
    const handle = /capture: (capture:[a-f0-9-]+)/.exec(result.stdout)![1];
    captures.push(path.join('/tmp', `ontoindex-capture-${handle.slice(8)}`));
    expect(result.status).toBe(127);
    expect(result.stdout).toContain('exit: 127; signal: none; spawn error:');
    expect(result.stderr).not.toContain('association failed');
    const helper = new URL('../../../scripts/context-check-inbox.mjs', import.meta.url).href;
    const collected = spawnSync(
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
    expect(collected.status).toBe(0);
    expect(JSON.parse(collected.stdout)).toEqual([{ exitCode: 127, signal: null, handle }]);
    const output = await compactOutput(root, { path: handle }, 4000, 4000, 1000);
    expect(output).toMatchObject({
      exitCode: 127,
      signal: null,
      outcomeSource: 'capture-metadata',
    });
    expect(output.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('Command spawn error:')]),
    );
    expect(output.warnings).toEqual(expect.arrayContaining([expect.stringContaining('ENOENT')]));
  });
});
