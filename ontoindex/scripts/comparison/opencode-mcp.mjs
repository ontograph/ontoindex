import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { classifyError, createTrace, shortcuts } from './comparison-trace.mjs';

const spec = JSON.parse(await readFile(process.argv[2], 'utf8'));
const trace = createTrace({
  file: spec.traceFile,
  session: spec.traceSession,
  key: spec.traceKey,
  server: spec.server,
});
const env = { ...process.env, ...spec.env };
delete env.OPENCODE_CONFIG;
const child = spawn(spec.command, spec.args, {
  env,
  stdio: ['pipe', 'pipe', 'inherit'],
});
const allowed =
  spec.server === 'ontoindex'
    ? new Set(['gn_context', ...shortcuts.keys()])
    : new Set(['ctx_read', 'ctx_search', 'ctx_tree', 'ctx_glob']);
const safeActions = new Set(['context', 'find', 'read', 'symbol', 'search', 'inspect']);
const listRequests = new Set();
const write = (stream, message) => stream.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin })
  .on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      child.stdin.destroy();
      return;
    }
    if ((spec.stage === 'navigation' || spec.neutralTools) && message.method === 'tools/list')
      listRequests.add(message.id);
    if (spec.stage === 'navigation' && message.method === 'tools/call') {
      const name = message.params?.name;
      const action = shortcuts.get(name) ?? message.params?.arguments?.action;
      const pinned = spec.server === 'ontoindex' && spec.committedRepo;
      const permitted = pinned
        ? ['context', 'read', 'find', 'symbol'].includes(action)
        : safeActions.has(action);
      if (
        !allowed.has(name) ||
        (spec.server === 'ontoindex' &&
          (!permitted ||
            (shortcuts.has(name) && message.params?.arguments?.action !== undefined) ||
            !message.params?.arguments ||
            typeof message.params.arguments !== 'object' ||
            Array.isArray(message.params.arguments)))
      ) {
        const state = trace.start(message, Buffer.byteLength(line));
        if (message.id !== undefined) {
          const response = {
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: 'Tool or action is disabled for navigation' },
          };
          trace.finish(state, 'denied', Buffer.byteLength(JSON.stringify(response)), 'denied');
          write(process.stdout, response);
        } else trace.finish(state, 'denied', 0, 'denied');
        return;
      }
      if (pinned) {
        const args = message.params.arguments;
        args.repo = spec.committedRepo;
        args.task_id = spec.taskId;
        // A continuation carries its original read mode. A second mode is invalid.
        if (args.cursor) delete args.read_mode;
        else args.read_mode = 'committed';
      }
    }
    const state = trace.start(message, Buffer.byteLength(line));
    write(child.stdin, message);
    if (state && message.id === undefined) trace.finish(state, 'notification', 0, null);
  })
  .on('close', () => child.stdin.end());

createInterface({ input: child.stdout }).on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id !== undefined && !message.method) {
    const failed = message.error != null || message.result?.isError === true;
    trace.finish(
      message.id,
      failed ? 'error' : 'ok',
      Buffer.byteLength(line),
      message.error != null ? 'rpc_error' : message.result?.isError === true ? 'tool_error' : null,
      message.result,
      failed ? classifyError(message) : null,
    );
  }
  if (listRequests.delete(message.id) && Array.isArray(message.result?.tools)) {
    if (spec.neutralTools) trace.listed(message.result.tools);
    if (spec.stage !== 'navigation') return write(process.stdout, message);
    message.result.tools = message.result.tools.filter((tool) => allowed.has(tool.name));
    if (spec.server === 'ontoindex') {
      const actions = spec.committedRepo ? ['context', 'read', 'find', 'symbol'] : [...safeActions];
      for (const tool of message.result.tools) {
        const action = tool.inputSchema?.properties?.action;
        if (tool.name === 'gn_context') {
          const advertised = Array.isArray(action?.enum)
            ? action.enum.filter((value) => actions.includes(value))
            : actions;
          tool.description = `Read-only navigation. Available actions: ${advertised.join(', ')}.`;
          if (spec.neutralTools) {
            const hints = {
              context: 'context + query for a task',
              find: 'find + pattern for exact text',
              read: 'read + path or targets for source',
              symbol: 'symbol + symbol for an exact name',
            };
            tool.description +=
              ' ' +
              advertised
                .filter((a) => Object.hasOwn(hints, a))
                .map((a) => hints[a])
                .join('. ');
          }
          if (action) {
            action.description = `Available actions: ${advertised.join(', ')}.`;
            if (Array.isArray(action.enum)) action.enum = advertised;
          }
        }
      }
    }
  }
  write(process.stdout, message);
});
child.on('error', () => {
  trace.interrupt();
  process.exitCode = 1;
});
child.on('close', () => trace.interrupt());
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
