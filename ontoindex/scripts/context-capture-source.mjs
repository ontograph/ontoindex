#!/usr/bin/env node
// Capture stdout of a previously checked source command; never use a shell.
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  constants,
  mkdirSync,
  openSync,
  writeSync,
  closeSync,
  realpathSync,
  lstatSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const [file, first, encodedGuard, separator, executable, ...args] = process.argv.slice(2);
if (!file || separator !== '--' || !executable || !/^\d+$/.test(first)) process.exit(2);
const id = randomUUID();
const directory = path.join(
  process.platform === 'win32' ? os.tmpdir() : '/tmp',
  `ontoindex-capture-${id}`,
);
let fd;
try {
  const repo = realpathSync(
    execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim(),
  );
  const guard = JSON.parse(Buffer.from(encodedGuard, 'base64url').toString('utf8'));
  if (
    guard.cwd !== realpathSync(process.cwd()) ||
    !Array.isArray(guard.expected) ||
    !guard.expected.length ||
    guard.expected.length > 8
  )
    throw new Error('source guard mismatch');
  for (const expected of guard.expected) {
    if (
      typeof expected.file !== 'string' ||
      path.isAbsolute(expected.file) ||
      expected.file.split(/[\\/]/).includes('..')
    )
      throw new Error('unsafe source path');
    const target = path.resolve(guard.cwd, expected.file);
    if (!target.startsWith(`${repo}${path.sep}`)) throw new Error('source is outside repository');
    let cursor = repo;
    for (const part of path.relative(repo, target).split(path.sep)) {
      cursor = path.join(cursor, part);
      if (lstatSync(cursor).isSymbolicLink()) throw new Error('source path contains a symlink');
    }
    const stat = lstatSync(target);
    if (
      !stat.isFile() ||
      stat.dev !== expected.dev ||
      stat.ino !== expected.ino ||
      stat.size !== expected.size ||
      stat.mtimeMs !== expected.mtimeMs ||
      stat.ctimeMs !== expected.ctimeMs
    )
      throw new Error('source changed since hook validation');
  }
  mkdirSync(directory, { mode: 0o700 });
  const meta = openSync(
    path.join(directory, 'repo'),
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    0o600,
  );
  try {
    writeSync(meta, repo);
  } finally {
    closeSync(meta);
  }
  fd = openSync(
    path.join(directory, 'output.log'),
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    0o600,
  );
} catch (error) {
  console.error(`Capture setup failed; command not started: ${error.message}`);
  process.exit(1);
}
const child = spawn(executable, args, { stdio: ['inherit', 'pipe', 'pipe'], shell: false });
const chunks = [];
let size = 0,
  logError,
  dropped = 0,
  pending = '',
  lineCount = 0,
  spawnError;
const decoder = new StringDecoder('utf8');
const head = [],
  tail = [];
function line(text) {
  lineCount++;
  const preview = text.length > 240 ? `${text.slice(0, 240)}… [line truncated]` : text;
  const item = { n: lineCount, text: preview };
  if (head.length < 20) head.push(item);
  tail.push(item);
  if (tail.length > 10) tail.shift();
}
function consume(text, flush = false) {
  pending += text;
  let at;
  while ((at = pending.indexOf('\n')) >= 0) {
    line(pending.slice(0, at));
    pending = pending.slice(at + 1);
  }
  // Avoid retaining unbounded data from a single line.
  if (pending.length > 8192) pending = `${pending.slice(0, 240)}… [line truncated]`;
  if (flush && pending) {
    line(pending);
    pending = '';
  }
}
child.stdout.on('data', (chunk) => {
  size += chunk.length;
  if (size <= 8192) chunks.push(chunk);
  else chunks.length = 0;
  consume(decoder.write(chunk));
  let offset = 0;
  try {
    for (; offset < chunk.length; ) {
      const count = writeSync(fd, chunk, offset, chunk.length - offset);
      if (!count) throw new Error('zero-byte log write');
      offset += count;
    }
  } catch (error) {
    logError ??= error.message;
  }
  dropped += chunk.length - offset;
});
child.stderr.pipe(process.stderr);
child.on('error', (error) => {
  spawnError = error.message;
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('close', (code, signal) => {
  consume(decoder.end(), true);
  try {
    closeSync(fd);
  } catch (error) {
    logError ??= error.message;
  }
  const exitCode = spawnError ? 127 : code;
  try {
    const outcome = openSync(
      path.join(directory, 'outcome.json'),
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    try {
      writeSync(
        outcome,
        JSON.stringify({
          exitCode,
          signal,
          spawnError: spawnError ?? null,
          logError: logError ?? null,
          omittedBytes: dropped,
        }),
      );
    } finally {
      closeSync(outcome);
    }
  } catch (error) {
    console.error(`Outcome metadata error: ${error.message}`);
  }
  if (size <= 8192) process.stdout.write(Buffer.concat(chunks));
  else {
    const firstLine = Number(first);
    const show = (item) =>
      `${firstLine ? `${file}:${firstLine + item.n - 1}` : `${file}:output line ${item.n}`}: ${item.text}`;
    const remaining = tail.filter((item) => item.n > head.length);
    console.log(`Source output: ${file}; ${lineCount} output lines; full output: capture:${id}`);
    console.log(`log: ${path.join(directory, 'output.log')}`);
    for (const item of head) console.log(show(item));
    if (lineCount > head.length + remaining.length)
      console.log(`... ${lineCount - head.length - remaining.length} output lines omitted ...`);
    for (const item of remaining) console.log(show(item));
  }
  if (logError || dropped)
    console.error(
      `Capture log is incomplete: ${logError ?? 'write error'}; ${dropped} bytes omitted`,
    );
  if (spawnError) console.error(`Command could not start: ${spawnError}`);
  if (spawnError) process.exitCode = 127;
  else if (signal) process.exitCode = 128 + (os.constants.signals[signal] ?? 0);
  else process.exitCode = code ?? 1;
});
