#!/usr/bin/env node
// User-owned settings are independent of installed package versions.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function configPath() {
  return path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
    'ontoindex',
    'capture-profiles.json',
  );
}

export function readProfiles() {
  try {
    const data = JSON.parse(readFileSync(configPath(), 'utf8'));
    if (
      data.version !== 1 ||
      !data.projects ||
      Array.isArray(data.projects) ||
      typeof data.projects !== 'object'
    )
      throw new Error('invalid schema');
    for (const [root, profile] of Object.entries(data.projects)) {
      if (!path.isAbsolute(root) || !['standalone', 'lean-ctx'].includes(profile))
        throw new Error('invalid project profile');
    }
    return { projects: data.projects };
  } catch (error) {
    if (error.code === 'ENOENT') return { projects: {} };
    return { projects: {}, error: String(error.message) };
  }
}

// Linked worktrees point through .git to a gitdir containing a commondir file.
// Only inherit from the main checkout, never from an unrelated nested repository.
function mainCheckout(boundary) {
  try {
    const descriptor = readFileSync(path.join(boundary, '.git'), 'utf8').trim();
    const match = /^gitdir: (.+)$/.exec(descriptor);
    if (!match) return;
    const gitdir = realpathSync(path.resolve(boundary, match[1]));
    const common = realpathSync(
      path.resolve(gitdir, readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim()),
    );
    if (path.basename(common) === '.git') return realpathSync(path.dirname(common));
  } catch {
    /* Missing or nonstandard Git metadata does not imply a profile. */
  }
}

function leanOptOut(boundary) {
  try {
    const config = readFileSync(path.join(boundary, '.lean-ctx.toml'), 'utf8').split(
      /^\s*\[/m,
      1,
    )[0];
    return /^\s*shell_hook_disabled\s*=\s*true\s*(?:#.*)?$/m.test(config);
  } catch {
    return false;
  }
}

export function profileFor(cwd) {
  const config = readProfiles();
  if (!cwd || !path.isAbsolute(cwd)) return { profile: 'standalone', ...config };
  let actual;
  try {
    actual = realpathSync(cwd);
  } catch {
    return { profile: 'standalone', ...config };
  }
  let boundary = actual;
  while (!existsSync(path.join(boundary, '.git')) && path.dirname(boundary) !== boundary)
    boundary = path.dirname(boundary);
  const foundGit = existsSync(path.join(boundary, '.git'));
  if (leanOptOut(foundGit ? boundary : actual))
    return {
      profile: 'standalone',
      root: foundGit ? boundary : actual,
      reason: 'lean-ctx-opt-out',
      ...config,
    };
  const root = Object.keys(config.projects)
    .filter(
      (entry) =>
        (actual === entry || actual.startsWith(entry + path.sep)) &&
        (!foundGit || entry === boundary || entry.startsWith(boundary + path.sep)),
    )
    .sort((a, b) => b.length - a.length)[0];
  if (root) return { profile: config.projects[root], root, ...config };
  const inherited = foundGit ? mainCheckout(boundary) : undefined;
  if (inherited && config.projects[inherited])
    return {
      profile: leanOptOut(inherited) ? 'standalone' : config.projects[inherited],
      root: inherited,
      reason: 'worktree-inherited',
      ...config,
    };
  return { profile: 'standalone', ...config };
}

function main() {
  const [action = 'show', profile, requestedRoot = process.cwd()] = process.argv.slice(2);
  if (action === 'show' && !profile) {
    const result = profileFor(process.cwd());
    console.log(
      JSON.stringify(
        {
          profile: result.profile,
          root: result.root ?? null,
          ...(result.reason ? { reason: result.reason } : {}),
          config: configPath(),
          ...(result.error ? { error: result.error } : {}),
        },
        null,
        2,
      ),
    );
    if (result.error) process.exitCode = 1;
    return;
  }
  if (action !== 'set' || !['standalone', 'lean-ctx'].includes(profile) || process.argv.length > 5)
    throw new Error(
      'Usage: node context-capture-profile.mjs show | set <standalone|lean-ctx> [absolute-project-root]',
    );
  if (!path.isAbsolute(requestedRoot)) throw new Error('Project root must be absolute');
  const root = realpathSync(requestedRoot);
  const current = readProfiles();
  if (current.error)
    throw new Error(`Cannot update invalid profile configuration: ${current.error}`);
  current.projects[root] = profile;
  const file = configPath();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(temp, JSON.stringify({ version: 1, projects: current.projects }, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  renameSync(temp, file);
  console.log(`Capture profile ${profile} set for ${root}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
