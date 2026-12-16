#!/usr/bin/env node
// Codex PreToolUse hook: rewrite only unambiguous, non-interactive commands.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  constants,
  lstatSync,
  realpathSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
  accessSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { profileFor } from './context-capture-profile.mjs';
import {
  recordContext,
  recordCat,
  recordRange,
  repeatedRange,
  observeHook,
  repeatedCat,
  ticket,
} from './context-capture-state.mjs';

const capture = fileURLToPath(new URL('./context-capture.mjs', import.meta.url));
const sourceCapture = fileURLToPath(new URL('./context-capture-source.mjs', import.meta.url));
const captureSources = process.env.ONTOINDEX_CAPTURE_SOURCES === '1';
const sharedReads = process.env.ONTOINDEX_SHARED_READS === '1';
const captureDiagnostics = process.env.ONTOINDEX_CAPTURE_DIAGNOSTICS === '1';
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const sensitivePart =
  /^(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|tokens?(?:\..*)?|passwords?(?:\..*)?|private[-_.]?key(?:\..*)?|service[-_.]?account(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i;

// Deliberately do not implement shell expansion, escaping, substitution or operators.
function words(command) {
  if (typeof command !== 'string' || /[^\S ]|[\\`$;|<>*?{}()\[\]#~]/u.test(command)) return null;
  const tokens = [];
  const operator = Symbol.for('capture.and');
  let word = '',
    quoted = false,
    started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quoted) {
      if (c === quoted) quoted = false;
      else word += c;
    } else if (c === "'" || c === '"') {
      quoted = c;
      started = true;
    } else if (c === '&') {
      if (started || command[i + 1] !== '&' || command[i - 1] !== ' ' || command[i + 2] !== ' ')
        return null;
      tokens.push(operator);
      i++;
    } else if (c === ' ') {
      if (started) {
        tokens.push(word);
        word = '';
        started = false;
      }
    } else {
      word += c;
      started = true;
    }
  }
  if (quoted) return null;
  if (started) tokens.push(word);
  return tokens;
}

function catFile(tokens) {
  if (!tokens || !['cat', '/bin/cat', '/usr/bin/cat'].includes(tokens[0])) return;
  const file =
    tokens.length === 2
      ? tokens[1]
      : tokens.length === 3 && tokens[1] === '--'
        ? tokens[2]
        : undefined;
  if (typeof file === 'string' && !file.startsWith('-')) return file;
}

function sedRange(tokens) {
  if (
    !tokens ||
    tokens.length !== 4 ||
    !['sed', '/bin/sed', '/usr/bin/sed'].includes(tokens[0]) ||
    tokens[1] !== '-n'
  )
    return;
  const match = /^(\d+),(\d+)p$/.exec(tokens[2]);
  const file = tokens[3];
  if (
    !match ||
    file.startsWith('-') ||
    path.isAbsolute(file) ||
    file.split(/[\\/]/).some((part) => part === '..' || sensitivePart.test(part))
  )
    return;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start)
    return { file, start, end };
}

// Recognize only the exact replacement emitted by this hook. The wrapper's
// small stdout is byte-for-byte command output; larger previews are not reads.
function rewrittenSedRange(tokens, cwd) {
  try {
    if (!tokens || tokens.length !== 10 || tokens[5] !== '--' || typeof cwd !== 'string') return;
    if (
      realpathSync(tokens[0]) !== realpathSync(process.execPath) ||
      realpathSync(tokens[1]) !== realpathSync(sourceCapture)
    )
      return;
    const range = sedRange(tokens.slice(6));
    if (!range || tokens[2] !== range.file || tokens[3] !== String(range.start)) return;
    const guard = JSON.parse(Buffer.from(tokens[4], 'base64url').toString('utf8'));
    if (
      guard.cwd !== realpathSync(cwd) ||
      !Array.isArray(guard.expected) ||
      guard.expected.length !== 1 ||
      guard.expected[0].file !== range.file
    )
      return;
    const expected = guard.expected[0];
    const stat = lstatSync(path.resolve(cwd, range.file));
    if (
      !stat.isFile() ||
      stat.dev !== expected.dev ||
      stat.ino !== expected.ino ||
      stat.size !== expected.size ||
      stat.mtimeMs !== expected.mtimeMs ||
      stat.ctimeMs !== expected.ctimeMs
    )
      return;
    return range;
  } catch {
    return;
  }
}

// Only direct, non-interactive reads of one checked source file are eligible.
function sourceCommand(tokens, cwd) {
  const name = path.basename(tokens[0]);
  if (!['sed', 'head', 'tail', 'grep', 'rg'].includes(name)) return;
  const allowed =
    name === 'rg'
      ? [
          '/opt/homebrew/bin/rg',
          '/usr/local/bin/rg',
          '/usr/bin/rg',
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex-path/rg',
          '/Applications/Codex.app/Contents/Resources/codex-cli/codex-path/rg',
        ]
      : [`/usr/bin/${name}`, `/bin/${name}`];
  if (tokens[0] !== name && !allowed.includes(tokens[0])) return;
  if (
    (name === 'rg' && process.env.RIPGREP_CONFIG_PATH) ||
    (name === 'grep' && process.env.GREP_OPTIONS)
  )
    return;
  let executable;
  try {
    const candidates =
      tokens[0] === name
        ? (process.env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir || '.', name))
        : [tokens[0]];
    for (const candidate of candidates) {
      try {
        accessSync(candidate, constants.X_OK);
        executable = realpathSync(candidate);
        break;
      } catch {
        /* Continue PATH lookup. */
      }
    }
    if (
      !executable ||
      !allowed.some((candidate) => {
        try {
          return realpathSync(candidate) === executable;
        } catch {
          return false;
        }
      })
    )
      return;
  } catch {
    return;
  }
  let file, firstLine, files;
  if (name === 'sed') {
    const range = sedRange(tokens);
    if (!range) return;
    file = range.file;
    firstLine = range.start;
  } else if (name === 'head' || name === 'tail') {
    if (tokens.length === 2) file = tokens[1];
    else if (tokens.length === 4 && tokens[1] === '-n' && /^[1-9]\d{0,6}$/.test(tokens[2]))
      file = tokens[3];
    else return;
    if (name === 'head') firstLine = 1;
  } else {
    const rest = tokens.slice(1);
    while (rest[0] && ['-n', '-i', '-F', '-w'].includes(rest[0])) rest.shift();
    if (rest.length < 2 || rest.length > 9 || rest[0].startsWith('-')) return;
    files = rest.slice(1);
    file = files.join(', ');
  }
  if (!(files ?? [file]).every((item) => largeCheckoutFile(cwd, item))) return;
  try {
    const expected = (files ?? [file]).map((item) => {
      const stat = lstatSync(path.resolve(cwd, item));
      return {
        file: item,
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      };
    });
    return {
      executable,
      file,
      firstLine,
      guard: Buffer.from(JSON.stringify({ cwd: realpathSync(cwd), expected })).toString(
        'base64url',
      ),
    };
  } catch {
    return;
  }
}

function rewrite(command, event) {
  const tokens = words(command);
  if (!tokens?.length) return;
  const operator = Symbol.for('capture.and');
  if (tokens.includes(operator)) return;
  if (
    tokens.some(
      (token) =>
        typeof token === 'string' &&
        token.split(/[=\\/]/).some((part) => sensitivePart.test(part.replace(/^--/, ''))),
    )
  )
    return;
  const source = captureSources && sourceCommand(tokens, event?.cwd);
  if (source)
    return {
      command: [
        quote(process.execPath),
        quote(sourceCapture),
        quote(source.file),
        quote(source.firstLine ? String(source.firstLine) : '0'),
        quote(source.guard),
        '--',
        quote(source.executable),
        ...tokens.slice(1).map(quote),
      ].join(' '),
      newKind: true,
      source: true,
    };
  const prefix = [];
  const name = path.posix.basename(tokens[0]);
  let offset;
  let newKind = false;
  if (['pytest', 'py.test', 'vitest', 'jest', 'phpunit', 'pest', 'rspec'].includes(name))
    offset = 1;
  else if (
    ['go', 'cargo', 'dotnet', 'gradle', 'gradlew', 'mvn', 'mvnw'].includes(name) &&
    tokens[1] === 'test'
  )
    offset = 2;
  else if (['npm', 'pnpm', 'yarn', 'bun'].includes(name) && tokens[1] === 'test') offset = 2;
  else if (
    ['npm', 'pnpm', 'yarn', 'bun'].includes(name) &&
    tokens[1] === 'run' &&
    tokens[2] === 'test'
  )
    offset = 3;
  else if (
    ['npx', 'pnpm', 'bunx'].includes(name) &&
    ['vitest', 'jest', 'phpunit'].includes(tokens[1])
  )
    offset = 2;
  else if (name === 'php' && tokens[1] && path.posix.basename(tokens[1]) === 'phpunit') offset = 2;
  else if (/^python(?:3(?:\.\d+)?)?$/.test(name) && tokens[1] === '-m' && tokens[2] === 'pytest')
    offset = 3;
  else if (name === 'node' && tokens[1] === '--test') offset = 2;
  else if (
    !prefix.length &&
    ['npm', 'pnpm', 'yarn', 'bun'].includes(name) &&
    tokens[1] === 'run' &&
    ['build', 'lint'].includes(tokens[2])
  ) {
    offset = 3;
    newKind = true;
  } else if (!prefix.length && ['go', 'cargo'].includes(name) && tokens[1] === 'build') {
    offset = 2;
    newKind = true;
  } else if (
    !prefix.length &&
    ((name === 'cargo' && tokens[1] === 'check' && tokens.length === 2) ||
      (name === 'go' && tokens[1] === 'vet' && tokens.length === 3 && tokens[2] === './...'))
  ) {
    offset = 2;
    newKind = true;
  } else if (
    !prefix.length &&
    name === 'git' &&
    profileFor(event?.cwd).profile !== 'lean-ctx' &&
    ['log', 'diff'].includes(tokens[1]) &&
    tokens.slice(2).every((arg) => /^(?:--stat|--oneline|--no-color|--no-pager|-\d+)$/.test(arg))
  ) {
    offset = 2;
    newKind = true;
  } else if (
    !prefix.length &&
    name === 'cat' &&
    catFile(tokens) &&
    largeCheckoutFile(event?.cwd, catFile(tokens))
  ) {
    offset = 1;
    newKind = true;
  } else return;
  const args = tokens.slice(offset);
  if (
    newKind &&
    name !== 'git' &&
    name !== 'cat' &&
    args.length &&
    !(
      name === 'go' &&
      args.every((arg) => /^(?:\.\/\.\.\.|[A-Za-z0-9_./-]+)$/.test(arg) && !arg.startsWith('-'))
    ) &&
    !(name === 'cargo' && args.length === 1 && args[0] === '--release')
  )
    return;
  if (
    (name === 'vitest' || (offset === 2 && tokens[1] === 'vitest')) &&
    !args.includes('run') &&
    !args.includes('--run')
  )
    return;
  // Machine-readable outputs and interactive/continuous runs must remain untouched.
  if (
    args.some((arg) =>
      /^(?:--?(?:watch(?:All)?|interactive|ui|help|version|list(?:-tests)?|collect-only|pdb|pdbcls|trace|inspect(?:-brk|-wait|-port)?|debug(?:-brk)?|json(?:-report(?:-file)?)?|junit(?:-?xml)?|xml|tap|silent|output(?:-?file)?|report-file|html|coverage-report|(?:test-)?reporters?(?:-destination)?|format)(?:=|$)|-[whV]$)/i.test(
        arg,
      ),
    )
  )
    return;
  const targetCwd =
    prefix.length && typeof event?.cwd === 'string'
      ? path.resolve(event.cwd, prefix[1])
      : event?.cwd;
  const id = typeof targetCwd === 'string' ? ticket(event, targetCwd) : undefined;
  return {
    command: [
      ...(prefix.length ? ['cd', quote(prefix[1]), '&&'] : []),
      quote(process.execPath),
      quote(capture),
      ...(id ? ['--association', quote(id)] : []),
      '--',
      ...tokens.map(quote),
    ].join(' '),
    newKind,
    cat: name === 'cat',
  };
}

function largeCheckoutFile(cwd, file) {
  if (
    typeof cwd !== 'string' ||
    typeof file !== 'string' ||
    path.isAbsolute(file) ||
    file.startsWith('-') ||
    file.split(/[\\/]/).includes('..') ||
    !/\.(?:md|txt|js|jsx|mjs|cjs|ts|tsx|mts|cts|py|pyi|php|go|rs|java|kt|kts|c|h|cc|cpp|cxx|hpp|hxx|cs|rb|swift|scala|sh|bash|zsh|vue|svelte|css|scss|sass|less|html)$/i.test(
      file,
    )
  )
    return false;
  if (file.split(/[\\/]/).some((part) => sensitivePart.test(part))) return false;
  try {
    const root = realpathSync(
      execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(),
    );
    const resolvedCwd = realpathSync(cwd);
    const target = path.resolve(resolvedCwd, file);
    if (!target.startsWith(root + path.sep)) return false;
    if (
      path
        .relative(root, target)
        .split(path.sep)
        .some((part) => sensitivePart.test(part))
    )
      return false;
    let cursor = root;
    for (const component of path.relative(root, target).split(path.sep)) {
      cursor = path.join(cursor, component);
      if (lstatSync(cursor).isSymbolicLink()) return false;
    }
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.size <= 8192 || stat.size > 32 * 1024 * 1024) return false;
    const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = fstatSync(fd);
      if (!current.isFile() || current.ino !== stat.ino || current.size !== stat.size) return false;
      const buffer = Buffer.alloc(65536);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let carry = '';
      let n;
      while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        const chunk = buffer.subarray(0, n);
        if (chunk.includes(0)) return false;
        const text = carry + decoder.decode(chunk, { stream: true });
        if (/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) return false;
        if (/-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----/.test(text)) return false;
        carry = text.slice(-128);
      }
      decoder.decode();
      const after = fstatSync(fd);
      return (
        after.size === current.size &&
        after.mtimeMs === current.mtimeMs &&
        after.ctimeMs === current.ctimeMs
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 1024 * 1024) process.exit(0);
}
try {
  const event = JSON.parse(input);
  if (
    process.env.ONTOINDEX_CAPTURE !== '0' &&
    ['mcp__gitnexus__gn_context', 'mcp__ontoindex__gn_context'].includes(event.tool_name) &&
    event.tool_response !== undefined
  ) {
    recordContext(event);
  } else if (
    process.env.ONTOINDEX_CAPTURE !== '0' &&
    event.tool_name === 'Bash' &&
    event.tool_response !== undefined
  ) {
    const tokens = words(event.tool_input?.command);
    const file = catFile(tokens);
    const directRange = sharedReads && sedRange(tokens);
    const rewrittenRange =
      sharedReads && !directRange ? rewrittenSedRange(tokens, event.cwd) : undefined;
    const range = directRange ?? rewrittenRange;
    if (file || range) {
      const response = event.tool_response;
      const stringResponse =
        sharedReads && typeof response === 'string' && event.hook_event_name === 'PostToolUse';
      const output = stringResponse ? response : (response?.stdout ?? response?.output);
      if (
        stringResponse
          ? response.length > 0
          : (response?.exitCode ?? response?.exit_code) === 0 &&
            !response?.truncated &&
            !response?.signal
      ) {
        const delivered =
          range &&
          (!rewrittenRange || (typeof output === 'string' && Buffer.byteLength(output) <= 8192))
            ? recordRange(event, range.file, range.start, range.end, output)
            : file
              ? recordCat(event, file, output)
              : undefined;
        if (delivered) {
          try {
            const { publishSourceRead } = await import('./context-check-inbox.mjs');
            await publishSourceRead(delivered.key, {
              repo: delivered.repo,
              path: delivered.path,
              sha256: delivered.sha256,
              ...(range ? { startLine: delivered.startLine, endLine: delivered.endLine } : {}),
            });
          } catch {
            /* Advice remains local if task memory cannot be updated. */
          }
        }
      }
    }
  } else if (process.env.ONTOINDEX_CAPTURE !== '0' && event.tool_name === 'Bash') {
    const tokens = words(event.tool_input?.command);
    const file = catFile(tokens);
    const range = sharedReads && sedRange(tokens);
    const repeated =
      (file && repeatedCat(event, file)) ||
      (range && repeatedRange(event, range.file, range.start, range.end));
    const rewritten = rewrite(event.tool_input?.command, event);
    if (rewritten || repeated)
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            ...(repeated
              ? {
                  additionalContext: `This ${sharedReads ? 'source' : 'file'} was already delivered and is unchanged. For a specific detail, use gn_context read with a symbol, literal, or line range.`,
                }
              : {}),
            ...(rewritten && (!rewritten.newKind || rewritten.cat || rewritten.source)
              ? { permissionDecision: 'allow' }
              : {}),
            ...(rewritten
              ? { updatedInput: { ...event.tool_input, command: rewritten.command } }
              : {}),
          },
        }),
      );
  }
  if (captureDiagnostics && process.env.ONTOINDEX_CAPTURE !== '0')
    observeHook(event, fileURLToPath(import.meta.url));
} catch {
  /* Invalid events leave the original invocation alone. */
}
