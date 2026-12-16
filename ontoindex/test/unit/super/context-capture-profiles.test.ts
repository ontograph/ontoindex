import { afterEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../../../scripts/', import.meta.url));
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it('keeps profiles scoped to projects across replacement of the installed scripts', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-profiles-'));
  roots.push(tmp);
  const project = path.join(tmp, 'project');
  const other = path.join(tmp, 'other');
  const install = path.join(tmp, 'installed');
  await Promise.all([
    fs.mkdir(project),
    fs.mkdir(other),
    fs.cp(scripts, install, { recursive: true }),
  ]);
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(tmp, 'config'),
    ONTOINDEX_CAPTURE_SOURCES: '0',
  };
  const cli = (args: string[]) =>
    spawnSync(process.execPath, [path.join(install, 'context-capture-profile.mjs'), ...args], {
      cwd: project,
      env,
      encoding: 'utf8',
    });
  const rewrite = (cwd: string, command: string) => {
    const result = spawnSync(process.execPath, [path.join(install, 'context-capture-hook.mjs')], {
      cwd,
      env,
      encoding: 'utf8',
      input: JSON.stringify({ cwd, tool_name: 'Bash', tool_input: { command } }),
    });
    expect(result.status).toBe(0);
    return result.stdout
      ? JSON.parse(result.stdout).hookSpecificOutput.updatedInput?.command
      : undefined;
  };
  expect(rewrite(project, 'git log --oneline -1')).toContain('context-capture.mjs');
  expect(cli(['set', 'lean-ctx', project]).status).toBe(0);
  expect(JSON.parse(cli(['show']).stdout).profile).toBe('lean-ctx');
  expect(rewrite(project, 'git log --oneline -1')).toBeUndefined();
  expect(rewrite(project, 'git diff --stat')).toBeUndefined();
  expect(rewrite(project, 'npm test')).toContain('context-capture.mjs');
  expect(rewrite(other, 'git diff --stat')).toContain('context-capture.mjs');
  const nested = path.join(project, 'nested');
  await fs.mkdir(nested);
  await fs.mkdir(path.join(nested, '.git'));
  expect(rewrite(nested, 'git log --oneline -1')).toContain('context-capture.mjs');
  await fs.rm(install, { recursive: true });
  await fs.cp(scripts, install, { recursive: true });
  expect(JSON.parse(cli(['show']).stdout).profile).toBe('lean-ctx');
  expect(rewrite(project, 'git log --oneline -1')).toBeUndefined();
  expect(cli(['set', 'standalone', project]).status).toBe(0);
  expect(rewrite(project, 'git log --oneline -1')).toContain('context-capture.mjs');
});

it('does not overwrite invalid profile data', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-profiles-invalid-'));
  roots.push(tmp);
  const dir = path.join(tmp, 'ontoindex');
  await fs.mkdir(dir);
  const file = path.join(dir, 'capture-profiles.json');
  await fs.writeFile(file, '{invalid');
  const result = spawnSync(
    process.execPath,
    [path.join(scripts, 'context-capture-profile.mjs'), 'set', 'lean-ctx', tmp],
    { env: { ...process.env, XDG_CONFIG_HOME: tmp }, encoding: 'utf8' },
  );
  expect(result.status).toBe(1);
  expect(await fs.readFile(file, 'utf8')).toBe('{invalid');
});

it('inherits the main checkout profile in a linked worktree, unless locally opted out', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-profile-worktree-'));
  roots.push(tmp);
  const main = path.join(tmp, 'main');
  const linked = path.join(tmp, 'linked');
  const gitdir = path.join(main, '.git', 'worktrees', 'linked');
  await fs.mkdir(gitdir, { recursive: true });
  await fs.mkdir(linked);
  await fs.writeFile(path.join(linked, '.git'), `gitdir: ${gitdir}\n`);
  await fs.writeFile(path.join(gitdir, 'commondir'), '../..\n');
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(tmp, 'config') };
  const cli = (args: string[], cwd: string) =>
    spawnSync(process.execPath, [path.join(scripts, 'context-capture-profile.mjs'), ...args], {
      cwd,
      env,
      encoding: 'utf8',
    });
  expect(cli(['set', 'lean-ctx', main], main).status).toBe(0);
  expect(JSON.parse(cli(['show'], linked).stdout)).toMatchObject({
    profile: 'lean-ctx',
    reason: 'worktree-inherited',
  });
  await fs.writeFile(path.join(main, '.lean-ctx.toml'), 'shell_hook_disabled = true\n');
  expect(JSON.parse(cli(['show'], linked).stdout).profile).toBe('standalone');
  await fs.rm(path.join(main, '.lean-ctx.toml'));
  await fs.writeFile(path.join(linked, '.lean-ctx.toml'), 'shell_hook_disabled = true\n');
  expect(JSON.parse(cli(['show'], linked).stdout)).toMatchObject({
    profile: 'standalone',
    reason: 'lean-ctx-opt-out',
  });
  expect(cli(['set', 'lean-ctx', linked], linked).status).toBe(0);
  expect(JSON.parse(cli(['show'], linked).stdout).profile).toBe('standalone');
  await fs.rm(path.join(linked, '.lean-ctx.toml'));
  expect(cli(['set', 'standalone', linked], linked).status).toBe(0);
  expect(JSON.parse(cli(['show'], linked).stdout).profile).toBe('standalone');
});

it('doctor reports overlapping or missing Lean-ctx hooks', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'onto-profiles-doctor-'));
  roots.push(tmp);
  const bin = path.join(tmp, 'bin');
  await fs.mkdir(bin);
  const fake = `#!/usr/bin/env node\nlet p='';process.stdin.on('data',d=>{p+=d;let i;while((i=p.indexOf('\\n'))>=0){const s=p.slice(0,i);p=p.slice(i+1);const q=JSON.parse(s);if(q.id===1)console.log(JSON.stringify({id:1,result:{}}));if(q.id===2)console.log(JSON.stringify({id:2,result:{data:[{cwd:process.cwd(),hooks:process.env.LEAN_PRESENT==='1'?[{eventName:'preToolUse',command:'/usr/bin/lean-ctx hook codex-pretooluse',matcher:'Bash|Read',enabled:true,trustStatus:'trusted'}]:[]}]}}));}});`;
  await fs.writeFile(path.join(bin, 'codex'), fake, { mode: 0o755 });
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(tmp, 'config'),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  };
  const doctor = (lean: string) =>
    spawnSync(process.execPath, [path.join(scripts, 'context-capture-doctor.mjs')], {
      cwd: tmp,
      env: { ...env, LEAN_PRESENT: lean },
      encoding: 'utf8',
    });
  expect(doctor('1').stdout).toContain('both rewrite git log');
  expect(
    spawnSync(
      process.execPath,
      [path.join(scripts, 'context-capture-profile.mjs'), 'set', 'lean-ctx', tmp],
      { env },
    ).status,
  ).toBe(0);
  expect(doctor('0').stdout).toContain('not confirmed enabled and trusted');
  expect(doctor('1').stdout).not.toContain('not confirmed enabled and trusted');
});
