#!/usr/bin/env node
// Capture command output without a shell. The capture is private and disposable.
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, mkdirSync, openSync, writeSync, closeSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { consumeTicket } from './context-capture-state.mjs';

let returnedBytes = 0;
let countReturned = true;
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = function (chunk, encoding, callback) {
    if (countReturned)
      returnedBytes += Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8');
    return write(chunk, encoding, callback);
  };
}

const args = process.argv.slice(2);
let sessionKey;
if (args[0] === '--session') {
  sessionKey = args[1];
  args.splice(0, 2);
}
let association;
if (args[0] === '--association') {
  association = args[1];
  args.splice(0, 2);
}
if ((sessionKey !== undefined && !sessionKey) || args[0] !== '--' || !args[1]) {
  console.error('Usage: ontoindex-capture [--session key] -- executable [arguments...]');
  process.exit(2);
}
const isCat = path.basename(args[1]) === 'cat';
let repo;
try {
  repo = realpathSync(
    execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim(),
  );
} catch {
  repo = realpathSync(process.cwd());
}
if (association && !sessionKey) sessionKey = consumeTicket(association, repo);
const id = randomUUID();
const directory = path.join(
  process.platform === 'win32' ? os.tmpdir() : '/tmp',
  `ontoindex-capture-${id}`,
);
let fd;
try {
  mkdirSync(directory, { mode: 0o700 });
  const metadata = openSync(
    path.join(directory, 'repo'),
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    0o600,
  );
  try {
    writeSync(metadata, repo);
  } finally {
    closeSync(metadata);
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
const counts = { error: 0, warning: 0, skipped: 0, summary: 0 };
const samples = { error: [], warning: [], skipped: [], summary: [] };
const last = {};
let lastSummary,
  bytes = 0,
  dropped = 0,
  logError;
const shortOutput = [];
let shortBytes = 0;
const tail = [];
const head = [];
let catHead = Buffer.alloc(0);
let catStderrTail = Buffer.alloc(0);
function classify(line) {
  if (head.length < 5) head.push(line.length > 240 ? `${line.slice(0, 240)}…` : line);
  tail.push(line.length > 240 ? `${line.slice(0, 240)}…` : line);
  if (tail.length > 20) tail.shift();
  for (const [kind, pattern] of [
    ['error', /\b(error|errors|exception|fatal|fail(?:ed|ure|ures)?|not ok|assertion)\b/gi],
    ['warning', /\b(warn(?:ing|ings)?|deprecated|deprecations?)\b/gi],
    ['skipped', /\b(skip(?:ped)?|pending|todo|not run|xfailed)\b/gi],
    [
      'summary',
      /\b(tests?|suites?|passed|exit(?:ed)?|signal|timed?\s*out|0\s+(?:tests?\s+)?(?:failed|failures?|errors?))\b/gi,
    ],
  ]) {
    const match = [...line.matchAll(pattern)].find(
      (item) => kind !== 'error' || !/\b0\s+(?:tests?\s+)?$/i.test(line.slice(0, item.index)),
    );
    if (!match) continue;
    counts[kind]++;
    const start = Math.max(0, match.index - 32);
    const text = `${start ? '…' : ''}${line.slice(start, start + 240)}${line.length > start + 240 ? '…' : ''}`;
    const preview = `${kind}: ${text}`;
    if (samples[kind].length < 3) samples[kind].push(preview);
    last[kind] = preview;
    if (kind === 'summary') lastSummary = text;
  }
}
function collector(stream) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  function consume(text, flush = false) {
    pending += text;
    let index;
    while ((index = pending.indexOf('\n')) !== -1) {
      classify(pending.slice(0, index));
      pending = pending.slice(index + 1);
    }
    // Bound memory even for a command that emits a single enormous line.
    while (pending.length > 8192) {
      classify(pending.slice(0, 8192));
      pending = pending.slice(8192);
    }
    if (flush && pending) classify(pending);
  }
  stream.on('data', (chunk) => {
    if (isCat) {
      if (stream === child.stdout && catHead.length < 1024)
        catHead = Buffer.concat([catHead, chunk.subarray(0, 1024 - catHead.length)]);
      if (stream === child.stderr)
        catStderrTail = Buffer.concat([catStderrTail, chunk]).subarray(-2048);
    } else consume(decoder.write(chunk));
    const n = chunk.length;
    shortBytes += n;
    if (shortBytes <= 8192)
      shortOutput.push([stream === child.stdout ? 'stdout' : 'stderr', chunk]);
    else shortOutput.length = 0;
    let written = 0;
    if (n && !logError) {
      try {
        while (written < n) {
          const count = writeSync(fd, chunk, written, n - written);
          if (!count) throw new Error('zero-byte log write');
          written += count;
          bytes += count;
        }
      } catch (error) {
        logError = error.message;
      }
    }
    dropped += chunk.length - written;
  });
  if (!isCat) stream.on('end', () => consume(decoder.end(), true));
}
let child;
let spawnError;
try {
  child = spawn(args[1], args.slice(2), { stdio: ['inherit', 'pipe', 'pipe'], shell: false });
} catch (error) {
  spawnError = error.message;
}
if (child) {
  collector(child.stdout);
  collector(child.stderr);
  child.on('error', (error) => {
    spawnError = error.message;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
}
async function finish(code, signal) {
  const exitCode = spawnError ? 127 : code;
  try {
    closeSync(fd);
  } catch (error) {
    logError ??= error.message;
  }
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
  if (sessionKey && !isCat) {
    try {
      const { publishCheck } = await import('./context-check-inbox.mjs');
      await publishCheck(sessionKey, { repo, exitCode, signal, handle: `capture:${id}` });
    } catch {
      console.error('Session check association failed; the capture remains available by handle.');
    }
  }
  if (shortBytes <= 8192) {
    for (const [stream, chunk] of shortOutput) process[stream].write(chunk);
    if (shortBytes && shortOutput.at(-1)?.[1].at(-1) !== 10) console.log();
  }
  console.log(`capture: capture:${id}`);
  console.log(`log: ${path.join(directory, 'output.log')}`);
  console.log(
    `exit: ${exitCode ?? 'none'}; signal: ${signal ?? 'none'}${spawnError ? `; spawn error: ${spawnError}` : ''}`,
  );
  if (shortBytes > 8192 && isCat) {
    if (catHead.length)
      console.log(`source preview (first 1024 bytes):\n${catHead.toString('utf8')}`);
    if (catStderrTail.length)
      console.error(`stderr preview (last 2048 bytes):\n${catStderrTail.toString('utf8')}`);
    console.log(
      'Other output omitted from preview; use the capture handle or log for full output.',
    );
  } else if (shortBytes > 8192) {
    console.log(
      `diagnostic lines (heuristic): ${JSON.stringify(counts)}; samples are limited; other output omitted from summary`,
    );
    console.log(`first output lines (up to 5):\n${head.join('\n')}`);
    for (const group of Object.values(samples)) for (const sample of group) console.log(sample);
    for (const [kind, sample] of Object.entries(last))
      if (counts[kind] > 3 && kind !== 'summary') console.log(`last ${sample}`);
    if (lastSummary) console.log(`last summary: ${lastSummary}`);
    console.log(`last output lines (up to 20):\n${tail.join('\n')}`);
  }
  if (dropped) console.log(`log omitted bytes: ${dropped}`);
  if (logError) console.error(`log write error: ${logError}; capture is incomplete`);
  countReturned = false;
  console.log(`capture stats: ${JSON.stringify({ rawBytes: shortBytes, returnedBytes })}`);
  if (spawnError) process.exitCode = 127;
  else if (signal) process.exitCode = 128 + (os.constants.signals[signal] ?? 0);
  else process.exitCode = code ?? 1;
}
if (child) child.on('close', finish);
else finish(null, null);
