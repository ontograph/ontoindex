#!/usr/bin/env node
// Read-only Codex hook diagnosis. This command never grants or changes trust.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readHookObservation } from './context-capture-state.mjs';
import { profileFor } from './context-capture-profile.mjs';

const script = fileURLToPath(new URL('./context-capture-hook.mjs', import.meta.url));
const cwd = realpathSync(process.cwd());

function commandWords(command) {
  if (typeof command !== 'string' || /[\n\r`$;|<>]/.test(command)) return [];
  const result = [];
  let token = '',
    quote = '',
    started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && i + 1 < command.length) token += command[++i];
      else token += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === '\\' && i + 1 < command.length) {
      token += command[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (started) result.push(token);
      token = '';
      started = false;
    } else {
      token += c;
      started = true;
    }
  }
  if (quote) return [];
  if (started) result.push(token);
  return result;
}
function isSelectedHook(item) {
  const parts = commandWords(item.command);
  if (parts.length !== 2 || !path.isAbsolute(parts[0]) || !path.isAbsolute(parts[1])) return false;
  try {
    return (
      realpathSync(parts[0]) === realpathSync(process.execPath) &&
      realpathSync(parts[1]) === realpathSync(script)
    );
  } catch {
    return false;
  }
}
function inventory() {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server', '--stdio'], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let pending = '',
      done = false;
    const timer = setTimeout(
      () => finish(new Error('Codex app-server did not answer within 15 seconds.')),
      15000,
    );
    function finish(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.kill();
      if (error) reject(error);
      else resolve(result);
    }
    const send = (value) => child.stdin.write(`${JSON.stringify(value)}\n`);
    child.on('error', (error) => finish(error));
    child.on('close', () =>
      finish(new Error('Codex app-server closed before returning hook status.')),
    );
    child.stdin.on('error', () => {});
    child.stdout.on('data', (data) => {
      pending += data.toString('utf8');
      if (pending.length > 1024 * 1024)
        return finish(new Error('Codex app-server response is too large.'));
      let end;
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        let value;
        try {
          value = JSON.parse(line);
        } catch {
          continue;
        }
        if (value.id === 1) {
          if (value.error || !value.result)
            return finish(new Error('Codex app-server initialization failed.'));
          send({ method: 'initialized', params: {} });
          send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } });
        } else if (value.id === 2) {
          if (value.error || !value.result)
            return finish(new Error('Codex app-server did not provide hook status.'));
          return finish(null, value.result);
        }
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'ontoindex-capture-doctor', version: '1.0' },
        capabilities: {},
      },
    });
  });
}

try {
  const result = await inventory();
  const groups = result?.data?.filter((group) => group.cwd === cwd);
  if (groups?.length !== 1 || !Array.isArray(groups[0].hooks) || groups[0].errors?.length)
    throw new Error('Hook inventory is unavailable or ambiguous for this directory.');
  let ok = true;
  const selected = profileFor(cwd);
  console.log(
    `profile: ${selected.profile}${selected.root ? ` (${selected.root})` : ' (default)'}`,
  );
  if (selected.error) {
    console.log(`warning: profile configuration is invalid: ${selected.error}; using standalone`);
    ok = false;
  }
  const lean = groups[0].hooks.filter((item) => {
    const parts = commandWords(item.command);
    let matchesBash = false;
    try {
      matchesBash = new RegExp(item.matcher).test('Bash');
    } catch {
      /* Unknown matcher. */
    }
    return (
      item.eventName === 'preToolUse' &&
      parts.length === 3 &&
      path.basename(parts[0]) === 'lean-ctx' &&
      parts[1] === 'hook' &&
      parts[2] === 'codex-pretooluse' &&
      matchesBash &&
      item.enabled === true &&
      item.trustStatus === 'trusted' &&
      !item.errors?.length
    );
  });
  if (selected.profile === 'lean-ctx' && lean.length === 0) {
    console.log(
      'warning: Lean-ctx Bash hook is not confirmed enabled and trusted; Git output will not be captured by OntoIndex.',
    );
    ok = false;
  } else if (selected.profile === 'standalone' && lean.length) {
    console.log(
      'warning: Lean-ctx and Capture can both rewrite git log and git diff; select the lean-ctx profile for this project to avoid overlap.',
    );
    ok = false;
  }
  if (selected.profile === 'lean-ctx' && process.env.ONTOINDEX_CAPTURE_SOURCES === '1') {
    console.log('warning: optional source capture can overlap with Lean-ctx source commands.');
  }
  for (const [phase, eventName] of [
    ['pre', 'preToolUse'],
    ['post', 'postToolUse'],
  ]) {
    const matches = groups[0].hooks.filter(
      (item) => item.eventName === eventName && isSelectedHook(item),
    );
    if (matches.length !== 1) {
      console.log(
        `${phase}: ${matches.length ? 'ambiguous registration' : 'selected hook is not registered'}`,
      );
      ok = false;
      continue;
    }
    const item = matches[0];
    const matcher =
      phase === 'pre'
        ? ['^Bash$', 'Bash']
        : ['^(Bash|mcp__gitnexus__gn_context|mcp__ontoindex__gn_context)$', 'Bash'];
    if (
      item.enabled !== true ||
      item.trustStatus !== 'trusted' ||
      item.errors?.length ||
      !matcher.includes(item.matcher)
    ) {
      console.log(
        `${phase}: registered; enabled=${String(item.enabled)}; trust=${item.trustStatus ?? 'unknown'}; matcher=${matcher.includes(item.matcher) ? 'supported' : 'unknown'}`,
      );
      ok = false;
      continue;
    }
    const observed = readHookObservation(cwd, script, phase);
    console.log(
      `${phase}: registered and trusted; ${observed ? `local event observed ${new Date(observed).toISOString()}` : 'no local event observed'}`,
    );
    if (!observed) ok = false;
  }
  console.log(
    'Event markers indicate local hook invocations, not proof that Codex accepted a rewritten command.',
  );
  if (!ok)
    console.log(
      'Review the selected hook in Codex /hooks. After trust is established, run a harmless Bash command in Codex and rerun this doctor.',
    );
  process.exitCode = ok ? 0 : 1;
} catch (error) {
  console.error(`Hook status unknown: ${error.message}`);
  process.exitCode = 2;
}
