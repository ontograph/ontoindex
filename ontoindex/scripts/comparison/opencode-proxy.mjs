import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';

const contextName = 'ontoindex_gn_context';
const knownTools = new Set([
  'read',
  'grep',
  'glob',
  'list',
  'write',
  'edit',
  'skill',
  'bash',
  contextName,
  'ontoindex_gn_find',
  'ontoindex_gn_symbol',
  'ontoindex_gn_read',
  'lean_ctx_search',
  'lean_ctx_read',
  'lean_ctx_tree',
  'lean_ctx_glob',
]);

// Only retain safe names. Never retain prompts, schemas, tool arguments or completions.
export function firstToolCheck(required, firstContext) {
  const report = {
    tools: [],
    toolCount: 0,
    missing: [],
    firstContext,
    firstContextVerified: null,
    error: null,
  };
  function accept(payload) {
    // OpenCode can also request a session title without any tools. Do not bill this
    // request or count it as evidence of what the agent was offered.
    if (!Array.isArray(payload.tools) || report.error) return false;
    const reject = (error) => {
      report.error = error;
      return false;
    };
    const followup =
      Array.isArray(payload.messages) && payload.messages.some((m) => m?.role === 'tool');
    if (report.toolCount && followup) return true;
    const names = payload.tools.map((t) => (t?.type === 'function' ? t.function?.name : null));
    if (!report.toolCount) {
      report.tools = names.map((name) => (knownTools.has(name) ? name : 'other'));
      report.toolCount = names.length;
      report.missing = required.filter((name) => !names.includes(name));
      if (followup) return reject('Unexpected tool history on first OpenCode request');
    }
    if (!required.every((name) => names.includes(name)))
      return reject('Missing MCP tools on initial OpenCode request');
    if (payload.tool_choice === 'none') return reject('OpenCode tools disabled on first request');
    if (payload.tool_choice != null && !['auto', 'required'].includes(payload.tool_choice))
      return reject('Forced tool selection on initial OpenCode request');
    if (firstContext) {
      const only = payload.tools[names.indexOf(contextName)];
      const schema = only?.function?.parameters;
      if (
        !schema?.properties?.action ||
        !schema.properties.query ||
        (schema.required !== undefined && !Array.isArray(schema.required)) ||
        (Array.isArray(schema.properties.action.enum) &&
          !schema.properties.action.enum.includes('context'))
      )
        return reject('Invalid gn_context schema on first OpenCode request');
      schema.properties.action = { type: 'string', enum: ['context'] };
      schema.properties.query = { ...schema.properties.query, type: 'string', minLength: 1 };
      schema.required = [...new Set([...(schema.required ?? []), 'action', 'query'])];
      payload.tools = [only];
    }
    return true;
  }
  return { report, accept };
}

export async function startProxy({
  baseURL,
  key,
  model,
  apiPath = '/chat/completions',
  firstCheck,
}) {
  const upstream = new URL(baseURL);
  if (
    upstream.protocol !== 'https:' ||
    upstream.username ||
    upstream.password ||
    upstream.search ||
    upstream.hash
  )
    throw Error('Provider baseURL must be a fixed HTTPS URL');
  if (!['/chat/completions', '/responses', '/messages'].includes(apiPath))
    throw Error('Unsupported provider API path');
  const token = randomBytes(32).toString('hex');
  const pending = new Set();
  const server = http.createServer((req, res) => {
    if (
      req.method !== 'POST' ||
      req.url !== apiPath ||
      req.headers.authorization !== `Bearer ${token}`
    ) {
      res.writeHead(403).end();
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 10_000_000) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (payload?.model !== model) {
        res.writeHead(403).end();
        return;
      }
      if (firstCheck) {
        if (!firstCheck.accept(payload)) return res.writeHead(400).end();
        if (firstCheck.report.firstContext) body = Buffer.from(JSON.stringify(payload));
      }
      const destination = new URL(upstream.href.replace(/\/$/, '') + req.url);
      const next = https.request(
        destination,
        {
          method: 'POST',
          agent: false,
          headers: {
            'content-type': 'application/json',
            'content-length': body.length,
            connection: 'close',
            authorization: `Bearer ${key}`,
          },
        },
        (response) => {
          if (response.statusCode >= 300 && response.statusCode < 400) {
            response.resume();
            res.writeHead(502).end();
            return;
          }
          res.writeHead(response.statusCode ?? 502, {
            'content-type': response.headers['content-type'] ?? 'application/json',
          });
          response.pipe(res);
        },
      );
      pending.add(next);
      next.on('close', () => pending.delete(next));
      res.on('close', () => next.destroy());
      next.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      next.setTimeout(120_000, () => next.destroy());
      next.end(body);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseURL: `http://127.0.0.1:${server.address().port}`,
    token,
    close: () =>
      new Promise((resolve) => {
        for (const request of pending) request.destroy();
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}
