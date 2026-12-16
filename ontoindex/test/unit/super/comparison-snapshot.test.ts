import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { exportSnapshot } from '../../../scripts/comparison/snapshot.mjs';

it('exports the complete pinned tree without commit history and rejects symlinks', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'snapshot-test-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@invalid');
    git('config', 'user.name', 'Test');
    writeFileSync(path.join(dir, 'old'), 'old');
    git('add', '.');
    git('commit', '-qm', 'old');
    writeFileSync(path.join(dir, 'new'), 'new');
    writeFileSync(path.join(dir, '.gitignore'), 'ignored\n');
    writeFileSync(path.join(dir, 'ignored'), 'tracked despite ignore');
    git('add', '.');
    git('add', '-f', 'ignored');
    git('commit', '-qm', 'new');
    const revision = git('rev-parse', 'HEAD');
    const out = path.join(tmpdir(), `snapshot-out-${process.pid}-${Date.now()}`);
    try {
      const result = await exportSnapshot(dir, revision, out);
      expect(result.tree).toBe(git('rev-parse', 'HEAD^{tree}'));
      expect(
        execFileSync('git', ['-C', out, 'rev-list', '--count', 'HEAD'], {
          encoding: 'utf8',
        }).trim(),
      ).toBe('1');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
    symlinkSync('/etc/passwd', path.join(dir, 'link'));
    git('add', 'link');
    git('commit', '-qm', 'link');
    await expect(
      exportSnapshot(dir, git('rev-parse', 'HEAD'), path.join(dir, 'out')),
    ).rejects.toThrow('symlink');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not execute user Git filters or hooks', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'snapshot-security-'));
  const source = path.join(dir, 'source');
  const out = path.join(dir, 'out');
  const hooks = path.join(dir, 'hooks');
  const marker = path.join(dir, 'executed');
  const config = path.join(dir, 'global-config');
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  try {
    git('init', '-q', source);
    git('-C', source, 'config', 'user.name', 'Test');
    git('-C', source, 'config', 'user.email', 'test@invalid');
    writeFileSync(path.join(source, '.gitattributes'), '*.txt filter=trap\n');
    writeFileSync(path.join(source, 'file.txt'), 'content');
    git('-C', source, 'add', '.');
    git('-C', source, 'commit', '-qm', 'base');
    const revision = git('-C', source, 'rev-parse', 'HEAD');
    mkdirSync(hooks);
    writeFileSync(path.join(hooks, 'reference-transaction'), `#!/bin/sh\ntouch '${marker}'\n`, {
      mode: 0o755,
    });
    writeFileSync(
      config,
      `[filter "trap"]\n clean = touch '${marker}'; cat\n[core]\n hooksPath = ${hooks}\n`,
    );
    const moduleUrl = new URL('../../../scripts/comparison/snapshot.mjs', import.meta.url).href;
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {exportSnapshot} from ${JSON.stringify(moduleUrl)}; await exportSnapshot(...JSON.parse(process.argv[1]));`,
        JSON.stringify([source, revision, out]),
      ],
      { env: { ...process.env, GIT_CONFIG_GLOBAL: config } },
    );
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
