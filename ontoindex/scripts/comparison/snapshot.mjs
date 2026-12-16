import { execFile, spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);
Object.assign(cleanEnv, {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
});
const git = async (repo, args, encoding = 'utf8') =>
  (
    await exec(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.attributesFile=/dev/null',
        '-C',
        repo,
        ...args,
      ],
      { encoding, env: cleanEnv, maxBuffer: 128 * 1024 * 1024 },
    )
  ).stdout;

// Recreate exactly one tree without copying refs, object history, or git configuration.
export async function exportSnapshot(source, revision, destination) {
  if (!/^[0-9a-f]{40,64}$/i.test(revision)) throw Error('Expected a pinned Git object ID');
  const tree = (await git(source, ['rev-parse', '--verify', `${revision}^{tree}`])).trim();
  const objectFormat = (await git(source, ['rev-parse', '--show-object-format'])).trim();
  if (!['sha1', 'sha256'].includes(objectFormat)) throw Error('Unsupported Git object format');
  const entries = (await git(source, ['ls-tree', '-rz', '--full-tree', tree]))
    .split('\0')
    .filter(Boolean);
  entries.forEach((entry) => {
    const match = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (!match) throw Error('Snapshot contains a symlink, submodule, or unsupported entry');
    const name = match[3];
    if (
      path.isAbsolute(name) ||
      name
        .split('/')
        .some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
    )
      throw Error('Invalid snapshot path');
  });
  await mkdir(destination, { recursive: false, mode: 0o700 });
  await git(destination, ['init', '-q', '--template=/dev/null', `--object-format=${objectFormat}`]);
  const command = (repo, args) =>
    spawn(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.attributesFile=/dev/null',
        '-C',
        repo,
        ...args,
      ],
      { env: cleanEnv, stdio: ['pipe', 'pipe', 'ignore'] },
    );
  const pack = command(source, ['pack-objects', '--revs', '--stdout']);
  const index = command(destination, ['index-pack', '--stdin']);
  const done = (child) =>
    new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) =>
        code === 0 ? resolve() : reject(Error('Git snapshot transfer failed')),
      );
    });
  index.stdout.resume();
  pack.stdin.on('error', () => {});
  pack.stdin.end(`${tree}\n`);
  try {
    await Promise.all([pipeline(pack.stdout, index.stdin), done(pack), done(index)]);
  } catch (error) {
    pack.kill();
    index.kill();
    throw error;
  }
  await git(destination, ['read-tree', '--reset', '-u', tree]);
  const actual = (await git(destination, ['write-tree'])).trim();
  if (actual !== tree) throw Error('Snapshot tree mismatch');
  const { stdout } = await exec(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-C',
      destination,
      'commit-tree',
      tree,
      '-m',
      'Benchmark snapshot',
    ],
    {
      env: {
        ...cleanEnv,
        GIT_AUTHOR_NAME: 'Benchmark',
        GIT_AUTHOR_EMAIL: 'benchmark@invalid',
        GIT_COMMITTER_NAME: 'Benchmark',
        GIT_COMMITTER_EMAIL: 'benchmark@invalid',
      },
    },
  );
  const head = stdout.trim();
  await git(destination, ['update-ref', 'HEAD', head]);
  return { tree, head };
}
