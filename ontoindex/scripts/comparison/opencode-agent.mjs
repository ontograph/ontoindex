import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { validateOpenCode } from './plan.mjs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { firstToolCheck, startProxy } from './opencode-proxy.mjs';
import { warmServer } from './opencode-ready.mjs';
import { scoreAgentFollowups } from './metrics.mjs';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  classifyEvents,
  safeCalls,
  navigationUsage,
  sessionTimings,
  stepTimings,
  summarizeTrace,
  toolEvents,
} from './comparison-events.mjs';

const helper = fileURLToPath(new URL('./opencode-mcp.mjs', import.meta.url));
const finite = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const quote = (s) => JSON.stringify(s);
const metric = (events, select) => {
  const steps = events.filter((e) => e.type === 'step_finish');
  if (!steps.length) return null;
  const values = steps.map(select);
  return values.every(finite) ? values.reduce((a, b) => a + b, 0) : null;
};

// Reader leases require writes. Keep the published generation and its registry private to this run.
async function isolateSnapshot(root, temp, { digest, snapshotHead }) {
  const index = path.join(root, '.ontoindex');
  const current = await realpath(path.join(index, 'current'));
  const generationId = path.basename(current);
  if (current !== path.join(index, 'generations', generationId))
    throw Error('Expected a local managed index generation');
  const storagePath = path.join(temp, 'snapshot');
  const destination = path.join(storagePath, 'generations', generationId);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const file of ['meta.json', 'lbug', 'snapshot.json']) {
    const source = path.join(current, file);
    if (!(await lstat(source)).isFile()) throw Error('Expected a regular index file');
    await copyFile(source, path.join(destination, file), constants.COPYFILE_FICLONE);
    await symlink(path.join('current', file), path.join(storagePath, file));
  }
  const meta = JSON.parse(await readFile(path.join(destination, 'meta.json'), 'utf8'));
  const { lastCommit, indexedAt, stats, sourceProvenance } = meta;
  if (
    !digest ||
    meta.sourceManifest?.sourceDigest !== digest ||
    meta.generationId !== generationId ||
    !lastCommit ||
    lastCommit !== snapshotHead ||
    sourceProvenance?.kind !== 'commit' ||
    sourceProvenance.head !== lastCommit
  )
    throw Error('Expected a pinned committed index snapshot');
  await symlink(path.join('generations', generationId), path.join(storagePath, 'current'));
  const dir = path.join(temp, 'home', '.ontoindex');
  await mkdir(dir, { mode: 0o700 });
  const entry = { name: 'snapshot', path: root, storagePath, lastCommit, indexedAt, stats };
  await writeFile(path.join(dir, 'registry.json'), JSON.stringify([entry]), { mode: 0o600 });
}

// Read one literal dotenv assignment only. Never evaluate shell syntax or expand variables.
async function readKey(file, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw Error('Invalid keyEnv');
  const contents = await readFile(file, 'utf8');
  const matches = contents
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/))
    .filter((m) => m?.[1] === name);
  if (matches.length !== 1) throw Error('Expected exactly one key assignment');
  let value = matches[0][2];
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  )
    value = value.slice(1, -1);
  if (!value || /[\r\n]/.test(value)) throw Error('Empty or invalid key');
  return value;
}

function launch(command, args, options, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        ...options,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch {
      resolve({ error: 'spawn failed', stdout: '', stderr: '', code: null });
      return;
    }
    let stdout = '',
      stderr = '',
      timedOut = false,
      overflow = false;
    const append = (current, data) => {
      const next = current + data;
      if (next.length > 10_000_000) {
        overflow = true;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }
      return next.slice(0, 10_000_000);
    };
    child.stdout.on('data', (data) => {
      stdout = append(stdout, data);
    });
    child.stderr.on('data', (data) => {
      stderr = append(stderr, data);
    });
    let error = null;
    child.on('error', () => {
      error = 'spawn failed';
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr,
        code,
        error: timedOut ? 'OpenCode timeout' : overflow ? 'OpenCode output limit exceeded' : error,
      });
    });
  });
}

export function verifyFirstContext(tools, calls, key) {
  const part = tools[0]?.part ?? tools[0];
  const state = part?.state;
  const input = state?.input ?? part?.input;
  const first = calls[0];
  if (
    part?.tool !== 'ontoindex_gn_context' ||
    state?.status !== 'completed' ||
    input?.action !== 'context' ||
    typeof input.query !== 'string' ||
    !input.query.trim() ||
    first?.server !== 'ontoindex' ||
    first.tool !== 'gn_context' ||
    first.action !== 'context' ||
    first.status !== 'ok'
  )
    return false;
  const alias = createHmac('sha256', Buffer.from(key, 'hex'))
    .update('text')
    .update('\0')
    .update(input.query)
    .digest('hex')
    .slice(0, 24);
  if (first.args?.properties?.query?.alias !== alias) return false;
  const end = state.time?.end;
  return tools.slice(1).every((event) => {
    const start = (event.part ?? event).state?.time?.start;
    return finite(start) && finite(end) && start >= end;
  });
}

export async function runAgent({ repo, query, taskId, arm, policy, stage }) {
  const start = performance.now();
  const empty = {
    inputTokens: null,
    cachedTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    cacheWriteTokens: null,
    calls: null,
    callErrors: null,
    answer: null,
    mcp: { configured: false, observed: false, lean: null },
    error: null,
  };
  let temp, secret, proxy;
  const servers = [];
  const secrets = [];
  const redact = (text) =>
    typeof text === 'string'
      ? secrets.reduce((s, key) => s.split(key).join('[REDACTED]'), text)
      : text;
  try {
    if (
      !['navigation', 'solve'].includes(stage) ||
      typeof query !== 'string' ||
      !query ||
      typeof taskId !== 'string' ||
      !taskId
    )
      throw Error('Invalid task');
    if (
      !arm ||
      typeof arm.id !== 'string' ||
      !arm.id ||
      typeof arm.command !== 'string' ||
      !Array.isArray(arm.args)
    )
      throw Error('Invalid MCP arm');
    const opt = policy?.opencode;
    validateOpenCode(opt, stage, arm);
    if (process.platform !== 'darwin') throw Error('macOS sandbox is required');
    const root = await realpath(repo);
    temp = await realpath(await mkdtemp(path.join(tmpdir(), 'ontoindex-opencode-')));
    const traceFile = path.join(temp, 'mcp-trace.jsonl');
    const traceSession = randomUUID();
    const traceKey = randomBytes(32).toString('hex');
    await writeFile(traceFile, '', { mode: 0o600, flag: 'wx' });
    for (const dir of ['config', 'cache', 'data', 'state', 'home'])
      await mkdir(path.join(temp, dir), { mode: 0o700 });
    if (opt.committedSnapshot) {
      const backend = arm.env?.ONTOINDEX_VECTOR_BACKEND ?? 'lbug';
      if (backend.trim().toLowerCase() !== 'lbug')
        throw Error('OpenCode committed snapshots support only the lbug vector backend');
      await isolateSnapshot(root, temp, policy);
    }
    if (opt.envFile) {
      secret = await readKey(opt.envFile, opt.keyEnv);
      secrets.push(secret);
    }
    if (opt.authFile) {
      const auth = JSON.parse(await readFile(opt.authFile, 'utf8'));
      secret = auth?.[opt.provider]?.key;
      if (typeof secret !== 'string' || !secret)
        throw Error('Profile must contain a provider API key');
      secrets.push(secret);
    }
    const required = {
      ontoindex:
        arm.env?.ONTOINDEX_GUIDED_TOOLS === '1'
          ? ['gn_context', 'gn_find', 'gn_read', 'gn_symbol']
          : ['gn_context'],
      ...(arm.lean && { lean: ['ctx_read'] }),
    };
    const firstCheck = opt.verifyFirstTools
      ? firstToolCheck(
          Object.entries(required).flatMap(([id, names]) => names.map((name) => id + '_' + name)),
          arm.firstContext === true,
        )
      : null;
    if (secret) {
      const model = opt.model.slice(opt.model.indexOf('/') + 1);

      proxy = await startProxy({
        baseURL: opt.baseURL,
        key: secret,
        model,
        apiPath: opt.apiPath,
        firstCheck,
      });
      secrets.push(proxy.token);
    }
    const configPath = path.join(temp, 'config', 'opencode.json');
    const mcp = {};
    for (const [id, server] of [['ontoindex', arm], ...(arm.lean ? [['lean', arm.lean]] : [])]) {
      if (!server || typeof server.command !== 'string' || !Array.isArray(server.args))
        throw Error('Invalid MCP server');
      if (
        Object.keys(server.env ?? {}).some(
          (key) =>
            /^(HOME|TMPDIR|XDG_.+|OPENCODE_CONFIG.*)$/.test(key) ||
            (opt.committedSnapshot && key === 'ONTOINDEX_HOME'),
        )
      )
        throw Error('MCP environment cannot override isolation paths');
      if (
        Object.values(server.env ?? {}).some(
          (value) => typeof value === 'string' && secrets.some((key) => value.includes(key)),
        )
      )
        throw Error('MCP environment contains provider credentials');
      const spec = path.join(temp, `${id}.json`);
      const args = server.args.map((arg) => {
        if (typeof arg !== 'string') throw Error('Invalid MCP argument');
        return arg.replaceAll('{repo}', root);
      });
      await writeFile(
        spec,
        JSON.stringify({
          command: server.command,
          args,
          env: server.env ?? {},
          stage,
          neutralTools: opt.neutralTools === true,
          server: id,
          traceFile,
          traceSession,
          traceKey,
          ...(id === 'ontoindex' && opt.committedSnapshot && { committedRepo: root, taskId }),
        }),
        { mode: 0o600 },
      );
      mcp[id] = {
        type: 'local',
        enabled: true,
        command: firstCheck
          ? ['/usr/bin/nc', '-U', path.join(temp, id + '.sock')]
          : [process.execPath, helper, spec],
      };
    }
    const modelId = opt.model.slice(opt.model.indexOf('/') + 1);
    const provider = opt.baseURL
      ? {
          [opt.provider]: {
            ...(proxy
              ? {
                  npm: '@ai-sdk/openai-compatible',
                  name: opt.provider,
                  models: { [modelId]: { name: modelId } },
                }
              : {}),
            options: proxy
              ? { baseURL: proxy.baseURL, apiKey: proxy.token }
              : { baseURL: opt.baseURL },
          },
        }
      : undefined;
    const config = {
      $schema: 'https://opencode.ai/config.json',
      mcp,
      ...(provider ? { provider } : {}),
      permission: {
        '*': 'deny',
        read: { '*': 'allow', [`${temp}/*`]: 'deny' },
        glob: 'allow',
        grep: 'allow',
        list: 'allow',
        ...(stage === 'solve' ? { edit: 'allow', write: 'allow' } : {}),
        ...Object.fromEntries(Object.keys(mcp).map((id) => [`${id}_*`, 'allow'])),
      },
    };
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      TMPDIR: temp,
      HOME: path.join(temp, 'home'),
      XDG_CONFIG_HOME: path.join(temp, 'config'),
      XDG_CACHE_HOME: path.join(temp, 'cache'),
      XDG_DATA_HOME: path.join(temp, 'data'),
      XDG_STATE_HOME: path.join(temp, 'state'),
      OPENCODE_CONFIG: configPath,
      OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
      OPENCODE_DISABLE_AUTOUPDATE: 'true',
      OPENCODE_DISABLE_CLAUDE_CODE: 'true',
    };
    for (const key of Object.keys(env))
      if (
        key === opt.keyEnv ||
        secrets.some((value) => env[key]?.includes(value)) ||
        /^OPENCODE_CONFIG_(CONTENT|DIR)$/.test(key)
      )
        delete env[key];
    const privateSources = await Promise.all(
      [opt.envFile, opt.authFile].filter(Boolean).map((file) => realpath(file)),
    );
    const writeFilter = `(require-all (require-not (subpath ${quote(temp)})) ${stage === 'solve' ? `(require-not (subpath ${quote(root)}))` : ''} (require-not (literal "/dev/null")) (require-not (literal "/dev/tty")))`;
    // A late MCP flush must not recreate its private home after the parent removes it.
    const profile = `(version 1)(allow default)(deny file-write* ${writeFilter})(deny file-write-create (literal ${quote(temp)}))(deny file-read* (literal ${quote(traceFile)}))${privateSources.map((file) => `(deny file-read* (literal ${quote(file)}))`).join('')}`;
    const command = opt.command ?? 'opencode';
    const args = [
      '-p',
      profile,
      command,
      'run',
      '--standalone',
      '--format',
      'json',
      '--model',
      opt.model,
      '--',
      `Task ID: ${taskId}\n` +
        (arm.firstContext
          ? 'First call only ontoindex_gn_context with action="context" and a nonempty query describing the task. Wait for its result, then choose freely among all available tools. This step counts toward the same tool budget.\n'
          : '') +
        query,
    ];
    const timeoutMs = finite(opt.timeoutMs) && opt.timeoutMs > 0 ? opt.timeoutMs : 300_000;
    const sessionStart = Date.now();
    if (firstCheck) {
      for (const id of Object.keys(mcp)) {
        servers.push(
          warmServer({
            id,
            socketPath: mcp[id].command[2],
            command: '/usr/bin/sandbox-exec',
            args: ['-p', profile, process.execPath, helper, path.join(temp, id + '.json')],
            cwd: root,
            env,
            timeoutMs,
            required: required[id],
          }),
        );
      }
      await Promise.all(servers.map((server) => server.ready));
    }
    const remaining = firstCheck ? Math.ceil(timeoutMs - (Date.now() - sessionStart)) : timeoutMs;
    if (remaining <= 0) throw Error('OpenCode startup timeout');
    const result = await launch('/usr/bin/sandbox-exec', args, { cwd: root, env }, remaining);
    const sessionEnd = Date.now();
    const trace = [];
    const listed = { ontoindex: [], lean: [] };
    let traceMalformed = 0,
      traceReadable = true;
    try {
      for (const line of (await readFile(traceFile, 'utf8')).split(/\r?\n/).filter(Boolean)) {
        try {
          const value = JSON.parse(line);
          if (
            opt.neutralTools &&
            value?.phase === 'listed' &&
            value.session === traceSession &&
            Object.hasOwn(listed, value.server) &&
            Array.isArray(value.names)
          ) {
            listed[value.server] = value.names.filter((n) =>
              [
                'gn_context',
                'gn_read',
                'gn_symbol',
                'gn_find',
                'ctx_search',
                'ctx_read',
                'ctx_tree',
                'ctx_glob',
              ].includes(n),
            );
          } else if (value && typeof value === 'object') trace.push(value);
          else traceMalformed++;
        } catch {
          traceMalformed++;
        }
      }
    } catch {
      traceReadable = false;
    }
    const events = [];
    for (const line of result.stdout.split(/\r?\n/)) {
      try {
        const event = JSON.parse(line);
        if (event && typeof event === 'object') events.push(event);
      } catch {}
    }
    const tools = events.filter((e) => e.type === 'tool_use');
    const names = tools
      .map((e) => e.part?.tool ?? e.tool ?? '')
      .filter((x) => typeof x === 'string');
    const texts = events
      .filter((e) => e.type === 'text')
      .map((e) => e.part?.text ?? e.text ?? '')
      .filter((x) => typeof x === 'string');
    const tokens = (e) => e.part?.tokens ?? e.tokens ?? {};
    const observed =
      names.some((n) => n.startsWith('ontoindex_')) &&
      (!arm.lean || names.some((n) => n.startsWith('lean_')));
    const calls = safeCalls(trace, traceSession);
    const firstRequest = firstCheck?.report;
    if (firstRequest) {
      if (!firstRequest.toolCount) firstRequest.error ??= 'Missing first OpenCode tool request';
      if (firstRequest.firstContext) {
        firstRequest.firstContextVerified = verifyFirstContext(tools, calls, traceKey);
        if (!firstRequest.firstContextVerified)
          firstRequest.error ??= 'OpenCode first context call not verified';
      }
    }
    const available =
      !firstRequest?.error &&
      Object.entries(required).every(([id, names]) =>
        names.every((name) => listed[id].includes(name)),
      );
    const status = classifyEvents(events, {
      error: result.error ?? firstRequest?.error,
      code: result.code,
      observed: opt.neutralTools ? available : observed,
      trace,
      session: traceSession,
    });
    const traceSummary = summarizeTrace(trace, traceSession, sessionEnd);
    const observedMcpCalls = names.filter(
      (name) => name.startsWith('ontoindex_') || name.startsWith('lean_'),
    ).length;
    const traceComplete =
      traceReadable &&
      !traceMalformed &&
      !traceSummary.invalid &&
      !traceSummary.incomplete &&
      traceSummary.calls >= observedMcpCalls;
    const timing = sessionTimings(events, trace, traceSession, sessionStart, sessionEnd);
    return {
      ...empty,
      ms: performance.now() - start,
      inputTokens: metric(events, (e) => tokens(e).input),
      cachedTokens: metric(events, (e) => tokens(e).cache?.read),
      outputTokens: metric(events, (e) => tokens(e).output),
      reasoningTokens: metric(events, (e) => tokens(e).reasoning),
      cacheWriteTokens: metric(events, (e) => tokens(e).cache?.write),
      calls: events.length ? tools.length : null,
      callErrors: events.length
        ? tools.filter((e) => e.part?.state?.status === 'error').length
        : null,
      ...status,
      toolEvents: toolEvents(events),
      navigationUsage: navigationUsage(events),
      ...(opt.neutralTools && { available, listed }),
      ...(firstRequest && { firstRequest }),
      mcpCalls: calls,
      ...scoreAgentFollowups(calls, traceComplete),
      mcpTrace: {
        ...traceSummary,
        busyObservedMs: trace.length || traceComplete ? traceSummary.busyMs : null,
        busyMs: traceComplete ? traceSummary.busyMs : null,
        readable: traceReadable,
        malformed: traceMalformed,
        complete: traceComplete,
      },
      timing,
      stepTiming: stepTimings(events),
      answer: texts.length ? redact(texts.join('\n')) : null,
      mcp: {
        configured: true,
        observed: names.some((n) => n.startsWith('ontoindex_')),
        lean: arm.lean
          ? {
              configured: true,
              observed: names.some((n) => n.startsWith('lean_')),
            }
          : null,
      },
      error:
        result.error ??
        firstRequest?.error ??
        (result.code !== 0
          ? `OpenCode exited with code ${result.code}`
          : events.some((e) => e.type === 'error')
            ? 'OpenCode reported an error'
            : events.length
              ? null
              : 'No JSON events'),
    };
  } catch (error) {
    return {
      ...empty,
      ms: performance.now() - start,
      error: redact(error instanceof Error ? error.message : 'OpenCode adapter failed'),
    };
  } finally {
    await Promise.all(servers.map((server) => server.close()));
    if (proxy) await proxy.close();
    // A terminating MCP can flush telemetry during cleanup.
    if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
