import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js';

// Keep exactly one stdio session, including its filtered tool definitions and any server state.
// The OpenCode side of the private socket reuses initialize, then speaks to the same bridge.
export function warmServer({ id, socketPath, command, args, cwd, env, timeoutMs, required }) {
  // Darwin sockaddr_un.sun_path includes the terminating NUL.
  if (Buffer.byteLength(socketPath) >= 104) throw Error('MCP socket path is too long');
  const host = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = new Promise((resolve) => host.once('close', resolve));
  const bridge = createServer();
  const write = (target, message) => target.write(JSON.stringify(message) + '\n');
  let channel,
    initialization,
    timer,
    closing = false;
  const ready = new Promise((resolve, reject) => {
    const fail = () => {
      channel?.destroy();
      reject(Error('MCP startup failed for ' + id));
    };
    timer = setTimeout(() => reject(Error('MCP startup timeout for ' + id)), timeoutMs);
    host.on('error', fail);
    host.on('exit', fail);
    host.stdin.on('error', fail);
    bridge.on('error', fail);
    createInterface({ input: host.stdout })
      .on('error', fail)
      .on('line', (line) => {
        if (closing) return;
        if (channel) {
          if (!channel.destroyed) channel.write(line + '\n');
          return;
        }
        let reply;
        try {
          reply = JSON.parse(line);
        } catch {
          return fail();
        }
        if (!reply || typeof reply !== 'object') return fail();
        if (reply.method) return;
        if (!initialization && reply.id === 'warm-init') {
          if (reply.error || !SUPPORTED_PROTOCOL_VERSIONS.includes(reply.result?.protocolVersion))
            return fail();
          initialization = reply.result;
          write(host.stdin, { jsonrpc: '2.0', method: 'notifications/initialized' });
          write(host.stdin, { jsonrpc: '2.0', id: 'warm-list', method: 'tools/list', params: {} });
        } else if (initialization && reply.id === 'warm-list') {
          const tools = reply.result?.tools;
          if (reply.error || !Array.isArray(tools) || bridge.listening) return fail();
          const missing = required.filter((name) => !tools.some((t) => t?.name === name));
          if (missing.length)
            return reject(Error('Missing MCP tools for ' + id + ' ' + missing.join(', ')));
          bridge.listen(socketPath, () => resolve());
        }
      });
    write(host.stdin, {
      jsonrpc: '2.0',
      id: 'warm-init',
      method: 'initialize',
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'ontoindex-comparison', version: '1.0.0' },
      },
    });
  }).finally(() => clearTimeout(timer));
  bridge.on('connection', (socket) => {
    if (channel || host.exitCode !== null || host.signalCode !== null) return socket.destroy();
    channel = socket;
    createInterface({ input: socket })
      .on('error', () => socket.destroy())
      .on('line', (line) => {
        let request;
        try {
          request = JSON.parse(line);
        } catch {
          return socket.destroy();
        }
        if (request?.method === 'initialize')
          write(socket, { jsonrpc: '2.0', id: request.id, result: initialization });
        else if (request?.method !== 'notifications/initialized') host.stdin.write(line + '\n');
      });
  });
  return {
    ready,
    async close() {
      closing = true;
      channel?.destroy();
      bridge.close();
      if (host.pid && host.exitCode === null && host.signalCode === null) {
        try {
          process.kill(-host.pid, 'SIGKILL');
        } catch {}
      }
      await closed;
    },
  };
}
