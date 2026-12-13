// Private hook state. Never put bearer keys or source contents into commands or diagnostics.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  closeSync,
} from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const uid = process.getuid?.();
const root = path.join(
  process.platform === 'win32' ? os.tmpdir() : '/tmp',
  `ontoindex-hook-state-${uid}`,
);
const ttl = 30 * 60 * 1000;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9-]{36}$/;
const keyPattern = /^ctx-check-v1-[0-9a-f]{64}$/;
function directory() {
  if (uid === undefined) throw Error('unavailable');
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const s = lstatSync(root);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== uid || (s.mode & 0o777) !== 0o700)
    throw Error('unsafe');
}
function read(name) {
  directory();
  const fd = openSync(path.join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    if (
      !s.isFile() ||
      s.uid !== uid ||
      s.nlink !== 1 ||
      (s.mode & 0o777) !== 0o600 ||
      s.size > 16384
    )
      throw Error('unsafe');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}
function write(name, value) {
  directory();
  const temp = path.join(root, randomUUID());
  const fd = openSync(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify(value));
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path.join(root, name));
}
function scope(event) {
  if (
    typeof event.session_id !== 'string' ||
    !event.session_id ||
    typeof event.turn_id !== 'string' ||
    !event.turn_id ||
    typeof event.cwd !== 'string' ||
    !path.isAbsolute(event.cwd)
  )
    throw Error('unknown scope');
  const cwd = realpathSync(event.cwd);
  return { cwd, name: `scope-${hash(JSON.stringify([event.session_id, event.turn_id]))}` };
}
function repoAt(cwd) {
  return realpathSync(
    execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim(),
  );
}
function valid(state) {
  return (
    state &&
    Number.isSafeInteger(state.at) &&
    state.at <= Date.now() &&
    Date.now() - state.at < ttl &&
    !state.invalid
  );
}
function get(name) {
  try {
    return read(name);
  } catch {
    return undefined;
  }
}
function locked(name, fn) {
  if (!/^scope-[a-f0-9]{64}$/.test(name)) throw Error('invalid scope');
  directory();
  try {
    lstatSync(path.join(root, `${name}.poison`));
    throw Error('ambiguous scope');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const lock = path.join(root, `${name}.lock`);
  mkdirSync(lock, { mode: 0o700 });
  try {
    return fn();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      /* A remaining lock fails closed. */
    }
  }
}
function response(event) {
  const result = event.tool_response;
  if (
    !result ||
    result.isError ||
    !Array.isArray(result.content) ||
    result.content.length !== 1 ||
    result.content[0]?.type !== 'text'
  )
    throw Error('invalid response');
  const value = JSON.parse(result.content[0].text);
  if (!value || typeof value !== 'object' || value.error || value.isError)
    throw Error('invalid response');
  return value;
}
export function recordContext(event) {
  const { cwd, name } = scope(event);
  try {
    return locked(name, () => {
      const old = get(name);
      const invalidate = () => write(name, { invalid: true, at: Date.now() });
      try {
        const input = event.tool_input;
        if (!input || input.action === 'reset') return invalidate();
        const action =
          input.action !== 'auto'
            ? input.action
            : input.query
              ? 'context'
              : input.path || input.targets
                ? 'read'
                : input.pattern || input.patterns
                  ? 'find'
                  : 'symbol';
        if (
          !['context', 'read', 'find', 'resume', 'symbol'].includes(action) ||
          typeof input.task_id !== 'string' ||
          !input.task_id.trim() ||
          input.task_id.length > 128 ||
          typeof input.repo !== 'string' ||
          !path.isAbsolute(input.repo) ||
          !['workspace', 'committed'].includes(input.read_mode ?? 'workspace')
        )
          return invalidate();
        const repo = realpathSync(input.repo);
        if (repoAt(cwd) !== repo) return invalidate();
        const value = response(event);
        if (
          value.action !== action ||
          !keyPattern.test(value.captureSession ?? '') ||
          (value.graph?.readMode && value.graph.readMode !== (input.read_mode ?? 'workspace')) ||
          (value.readMode && value.readMode !== (input.read_mode ?? 'workspace'))
        )
          return invalidate();
        const identity = hash(
          JSON.stringify([repo, input.task_id, input.read_mode ?? 'workspace']),
        );
        if (
          old &&
          (!valid(old) ||
            old.cwd !== cwd ||
            old.identity !== identity ||
            old.key !== value.captureSession)
        )
          return invalidate();
        write(name, {
          at: Date.now(),
          cwd,
          repo,
          identity,
          key: value.captureSession,
          reads: old?.reads ?? {},
        });
      } catch {
        invalidate();
      }
    });
  } catch {
    // Concurrent or interrupted writes make the scope permanently ambiguous.
    try {
      write(`${name}.poison`, { at: Date.now() });
    } catch {
      /* Fail closed. */
    }
  }
}
export function ticket(event, targetCwd) {
  try {
    const { cwd, name } = scope(event);
    return locked(name, () => {
      const state = read(name);
      if (
        !valid(state) ||
        state.cwd !== cwd ||
        realpathSync(targetCwd) !== cwd ||
        repoAt(targetCwd) !== state.repo
      )
        return;
      const id = randomUUID();
      write(`ticket-${id}`, {
        name,
        identity: state.identity,
        repo: state.repo,
        cwd,
        at: Date.now(),
      });
      return id;
    });
  } catch {
    return;
  }
}
export function consumeTicket(id, repo) {
  try {
    if (!uuid.test(id)) return;
    const name = `ticket-${id}`;
    const t = read(name);
    unlinkSync(path.join(root, name));
    return locked(t.name, () => {
      const state = read(t.name);
      if (
        !valid(state) ||
        !valid(t) ||
        Date.now() - t.at > 60_000 ||
        t.repo !== repo ||
        state.repo !== repo ||
        state.cwd !== t.cwd ||
        realpathSync(process.cwd()) !== t.cwd ||
        state.identity !== t.identity ||
        !keyPattern.test(state.key)
      )
        return;
      return state.key;
    });
  } catch {
    return;
  }
}
function catBytes(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > 1024 * 1024) throw Error('unsupported source');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function recordCat(event, file, output) {
  try {
    const { cwd, name } = scope(event);
    return locked(name, () => {
      const state = read(name);
      if (
        !valid(state) ||
        state.cwd !== cwd ||
        repoAt(cwd) !== state.repo ||
        typeof output !== 'string'
      )
        return;
      const resolved = realpathSync(path.resolve(cwd, file));
      if (!resolved.startsWith(`${state.repo}${path.sep}`)) return;
      const content = catBytes(resolved);
      if (content.length > 1024 * 1024 || !content.equals(Buffer.from(output))) return;
      const digest = hash(content);
      state.reads = { ...state.reads, [resolved]: digest };
      write(name, state);
      return {
        key: state.key,
        repo: state.repo,
        path: path.relative(state.repo, resolved).split(path.sep).join('/'),
        sha256: digest,
      };
    });
  } catch {
    /* Do not claim an unverified read. */
  }
}
export function repeatedCat(event, file) {
  try {
    const { cwd, name } = scope(event);
    return locked(name, () => {
      const state = read(name);
      if (!valid(state) || state.cwd !== cwd || repoAt(cwd) !== state.repo) return false;
      const resolved = realpathSync(path.resolve(cwd, file));
      return (
        resolved.startsWith(`${state.repo}${path.sep}`) &&
        !!state.reads?.[resolved] &&
        state.reads[resolved] === hash(catBytes(resolved))
      );
    });
  } catch {
    return false;
  }
}
