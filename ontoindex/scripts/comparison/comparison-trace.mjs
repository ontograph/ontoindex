import { appendFileSync } from 'node:fs';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';

export const shortcuts = new Map([
  ['gn_read', 'read'],
  ['gn_find', 'find'],
  ['gn_symbol', 'symbol'],
]);
const tools = new Set([
  'gn_context',
  ...shortcuts.keys(),
  'ctx_read',
  'ctx_search',
  'ctx_tree',
  'ctx_glob',
]);
const actions = new Set([
  'context',
  'find',
  'read',
  'symbol',
  'search',
  'inspect',
  'auto',
  'batch',
  'changes',
  'resume',
  'handoff',
  'output',
  'artifact',
  'regex',
  'semantic',
  'find_related',
]);
const fields = new Set([
  'path',
  'paths',
  'file',
  'files',
  'file_path',
  'filePath',
  'target',
  'targets',
  'symbol',
  'query',
  'ref',
  'symbol_uid',
  'format',
  'pattern',
  'patterns',
  'scope',
  'within_symbol',
  'file_glob',
  'depth',
  'start_line',
  'end_line',
  'lines',
  'line',
  'cursor',
  'action',
  'mode',
  'read_mode',
  'direction',
  'regex',
  'literal',
  'anchored',
  'force_read',
  'limit',
  'offset',
  'extensions',
  'filenames',
]);
const pathFields = new Set(['path', 'paths', 'file', 'files', 'file_path', 'filePath']);
const numericFields = new Set(['depth', 'start_line', 'end_line', 'line', 'limit', 'offset']);
const categoryFields = {
  action: actions,
  direction: new Set(['upstream', 'downstream', 'both']),
  read_mode: new Set(['committed', 'workspace']),
  mode: new Set(['auto', 'full', 'map', 'signatures', 'diff', 'anchored']),
};

export function classifyError(message) {
  if (message?.error?.code === -32601) return 'unsupported';
  const known = new Set([
    'missing_query',
    'missing_symbol_selector',
    'wrong_action',
    'expired_ref',
    'missing_path',
    'invalid_arguments',
    'selector_conflict',
    'search_failure',
    'provider_failure',
    'cursor',
    'unsupported',
    'budget',
    'missing_file',
    'missing_symbol',
    'missing_index',
    'timeout',
    'permission',
    'internal',
  ]);
  const structured = [message?.error?.data, message?.result?.structuredContent];
  for (const block of Array.isArray(message?.result?.content) ? message.result.content : []) {
    if (typeof block?.text !== 'string' || block.text.length > 100000) continue;
    try {
      structured.push(JSON.parse(block.text));
    } catch {
      /* prose */
    }
  }
  for (const item of structured) {
    const code = item?.code ?? item?.error?.code;
    const mapped = {
      INVALID_ARGUMENT: 'invalid_arguments',
      FILE_NOT_FOUND: 'missing_file',
      SYMBOL_NOT_FOUND: 'missing_symbol',
      PERMISSION_DENIED: 'permission',
      INTERNAL_ERROR: 'internal',
    };
    if (typeof code === 'string' && Object.hasOwn(mapped, code)) return mapped[code];
    if (typeof code === 'string' && known.has(code.toLowerCase())) return code.toLowerCase();
  }
  const parts = [];
  if (typeof message?.error?.message === 'string') parts.push(message.error.message);
  if (Array.isArray(message?.result?.content))
    for (const block of message.result.content)
      if (typeof block?.text === 'string') parts.push(block.text);
  const text = parts.join('\n').slice(0, 100000);
  if (
    /use one search selector|put selectors in the target only|search pattern cannot be combined/i.test(
      text,
    )
  )
    return 'selector_conflict';
  if (/search (?:failed|failure)|failed to search/i.test(text)) return 'search_failure';
  if (
    /provider (?:failed|failure|error|rejected)|(?:failed|failure|error) (?:from|in) (?:the )?provider/i.test(
      text,
    )
  )
    return 'provider_failure';
  if (/action "context" requires query|missing_query/i.test(text)) return 'missing_query';
  if (/symbol lookup requires|missing_symbol_selector/i.test(text))
    return 'missing_symbol_selector';
  if (/Search selectors require action=find|wrong_action/i.test(text)) return 'wrong_action';
  if (/expired_ref/i.test(text)) return 'expired_ref';
  if (/requires path/i.test(text)) return 'missing_path';
  if (message?.error?.code === -32602) return 'invalid_arguments';
  if (/permission|access denied|forbidden|unauthorized|not authorized|eacces|eperm/i.test(text))
    return 'permission';
  if (/timed?\s*out|timeout|deadline exceeded/i.test(text)) return 'timeout';
  if (/cursor|continuation/i.test(text)) return 'cursor';
  if (/invalid.{0,30}(?:argument|parameter|input)|validation|missing required|schema/i.test(text))
    return 'invalid_arguments';
  if (
    /(?:missing|not found|unknown|no such|does not exist).{0,30}(?:index|repository|repo)|(?:index).{0,30}(?:missing|not found|unavailable)/i.test(
      text,
    )
  )
    return 'missing_index';
  if (
    /(?:missing|not found|unknown|no such|does not exist).{0,30}symbol|symbol.{0,30}(?:missing|not found|unknown)/i.test(
      text,
    )
  )
    return 'missing_symbol';
  if (
    /(?:missing|not found|no such|does not exist).{0,30}(?:file|path)|(?:file|path).{0,30}(?:missing|not found|does not exist)|enoent/i.test(
      text,
    )
  )
    return 'missing_file';
  if (/budget|token limit|context limit|quota/i.test(text)) return 'budget';
  if (/unsupported|not supported|not implemented|unknown (?:tool|action|method)/i.test(text))
    return 'unsupported';
  if (/internal (?:error|failure)|unexpected (?:error|failure)/i.test(text)) return 'internal';
  return 'unknown';
}

export function createTrace({ file, session, key, server } = {}) {
  if (!file) return { start() {}, finish() {}, interrupt() {}, listed() {} };
  const secret =
    typeof key === 'string' && /^[a-f0-9]{64}$/i.test(key)
      ? Buffer.from(key, 'hex')
      : randomBytes(32);
  const safeSession =
    typeof session === 'string' && /^[a-f0-9-]{36}$/i.test(session) ? session : randomUUID();
  const safeServer = server === 'ontoindex' || server === 'lean' ? server : 'other';
  const pending = new Map();
  let sequence = 0;
  const alias = (kind, value) =>
    createHmac('sha256', secret).update(kind).update('\0').update(value).digest('hex').slice(0, 24);
  const pathAlias = (value, base = process.cwd()) => alias('path', path.resolve(base, value));
  function shape(value, field, depth = 0, budget = { remaining: 1000 }) {
    if (--budget.remaining < 0 || depth > 5) return { type: 'truncated' };
    if (value === null) return { type: 'null' };
    if (typeof value === 'string') {
      const category = categoryFields[field];
      if (category) return { type: 'string', category: category.has(value) ? value : 'other' };
      return {
        type: 'string',
        length: value.length,
        alias: pathFields.has(field) ? pathAlias(value) : alias('text', value),
      };
    }
    if (typeof value === 'number')
      return depth === 1 && numericFields.has(field) && Number.isSafeInteger(value) && value >= 0
        ? { type: 'number', value }
        : { type: 'number' };
    if (typeof value === 'boolean') return { type: 'boolean', value };
    if (Array.isArray(value))
      return {
        type: 'array',
        length: value.length,
        items: value.slice(0, 100).map((item) => shape(item, field, depth + 1, budget)),
      };
    if (typeof value === 'object') {
      const properties = {};
      for (const [name, item] of Object.entries(value))
        if (fields.has(name)) properties[name] = shape(item, name, depth + 1, budget);
      return { type: 'object', properties };
    }
    return { type: 'other' };
  }
  function emit(event) {
    try {
      appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    } catch {
      /* telemetry must not affect the MCP stream */
    }
  }
  function responsePaths(result, state, status) {
    const found = new Set();
    const locations = [];
    const args = state.rawArgs;
    const base =
      typeof args?.path === 'string' && state.event.tool === 'ctx_search'
        ? path.resolve(args.path)
        : process.cwd();
    if (status === 'ok' && state.event.tool === 'ctx_read' && typeof args?.path === 'string')
      found.add(pathAlias(args.path));
    let remaining = 10000;
    function visit(value, field, depth) {
      if (--remaining < 0 || depth > 12 || found.size >= 1000) return;
      if (typeof value === 'string') {
        if (pathFields.has(field) && value.length <= 1048576) found.add(pathAlias(value));
        else if (field === 'text' && value.length <= 1048576) {
          try {
            visit(JSON.parse(value.split('\n---\n', 1)[0]), '', depth + 1);
          } catch {
            /* not structured JSON */
          }
          if (status === 'ok' && state.event.tool === 'ctx_search') {
            for (const line of value.split('\n')) {
              const match = /^([^\n:]{1,1048576}):(\d{1,9})(?::|\s)/.exec(line);
              if (!match || locations.length >= 1000) continue;
              const file = pathAlias(match[1], base);
              found.add(file);
              locations.push({ path: file, line: Number(match[2]) });
            }
          }
        }
      } else if (Array.isArray(value)) {
        for (const item of value) visit(item, field, depth + 1);
      } else if (value && typeof value === 'object') {
        // Reconstruct numbered lines only, never expand repeated source text.
        const table = value.compactResults;
        if (
          safeServer === 'ontoindex' &&
          status === 'ok' &&
          table?.version === 1 &&
          Array.isArray(table.tables?.path)
        ) {
          const entries = value.action === 'find' ? value.matches : value.results;
          if (Array.isArray(entries))
            for (const entry of entries.slice(0, 1000)) {
              const index = entry?.refs?.path;
              if (!Number.isSafeInteger(index) || locations.length >= 1000 || remaining <= 0) break;
              const file = table.tables.path[index];
              if (typeof file !== 'string' || file.length > 1048576) continue;
              const lines = [];
              if (Array.isArray(entry.objectRefs))
                for (const i of entry.objectRefs.slice(0, 1000)) {
                  if (Number.isSafeInteger(i)) lines.push(table.lineObjects?.[i]);
                }
              if (Array.isArray(entry.lineRefs))
                for (const i of entry.lineRefs.slice(0, 1000)) {
                  const s = Number.isSafeInteger(i) && table.lines?.[i];
                  const m = typeof s === 'string' && /^(\d+)\|/.exec(s);
                  if (m) lines.push({ line: Number(m[1]), text: '' });
                }
              const { line, text, context, repeatedSource } = entry.value ?? {};
              visit({ path: file, lines, line, text, context, repeatedSource }, '', depth + 1);
            }
        }
        // Only numbered source actually present on this page is evidence.
        // Metadata such as a symbol's endLine does not imply the body was delivered.
        if (
          status === 'ok' &&
          safeServer === 'ontoindex' &&
          typeof value.path === 'string' &&
          value.path.length <= 1048576 &&
          locations.length < 1000
        ) {
          const file = pathAlias(value.path);
          const add = (line) => {
            if (Number.isSafeInteger(line) && line > 0 && locations.length < 1000)
              locations.push({ path: file, line });
          };
          if (
            typeof value.content === 'string' &&
            Number.isSafeInteger(value.startLine) &&
            Number.isSafeInteger(value.endLine)
          ) {
            for (const match of value.content.matchAll(/^(\d+): /gm)) {
              const n = Number(match[1]);
              if (value.startLine <= n && n <= value.endLine) add(n);
              if (locations.length >= 1000) break;
            }
          }
          if (typeof value.linesText === 'string')
            for (const match of value.linesText.matchAll(/^(\d+)\|/gm)) add(Number(match[1]));
          for (const group of [value.lines, value.context]) {
            if (!Array.isArray(group)) continue;
            for (const item of group.slice(0, 1000))
              if (typeof item?.text === 'string' && !item.repeatedSource?.reused) add(item.line);
          }
          if (typeof value.text === 'string' && !value.repeatedSource?.reused) add(value.line);
        }
        for (const [name, item] of Object.entries(value)) visit(item, name, depth + 1);
      }
    }
    visit(result, '', 0);
    return { paths: [...found], locations };
  }
  function start(message, requestBytes) {
    if (message.method !== 'tools/call') return;
    const rawTool = message.params?.name;
    const rawAction = shortcuts.get(rawTool) ?? message.params?.arguments?.action;
    const event = {
      version: 1,
      session: safeSession,
      server: safeServer,
      request: ++sequence,
      tool: tools.has(rawTool) ? rawTool : 'other',
      action: actions.has(rawAction) ? rawAction : 'other',
      args: shape(message.params?.arguments ?? {}, ''),
      started_at: Date.now(),
      request_bytes: requestBytes,
    };
    const state = { event, rawArgs: message.params?.arguments, started: process.hrtime.bigint() };
    emit({ ...event, phase: 'start' });
    if (message.id !== undefined) {
      if (pending.has(message.id)) finish(message.id, 'interrupted', 0, 'interrupted');
      pending.set(message.id, state);
    }
    return state;
  }
  function finish(
    stateOrId,
    status,
    responseBytes = 0,
    errorCategory = null,
    result,
    errorReason = null,
  ) {
    const state =
      typeof stateOrId === 'object' && stateOrId !== null ? stateOrId : pending.get(stateOrId);
    if (!state || state.finished) return;
    state.finished = true;
    for (const [id, entry] of pending) if (entry === state) pending.delete(id);
    const response = responsePaths(result, state, status);
    emit({
      version: 1,
      session: safeSession,
      server: safeServer,
      request: state.event.request,
      phase: 'finish',
      duration_ms: Number(process.hrtime.bigint() - state.started) / 1e6,
      response_bytes: responseBytes,
      status,
      error_category: errorCategory,
      error_reason: errorReason,
      response_paths: response.paths,
      response_locations: response.locations,
    });
  }
  function interrupt() {
    for (const state of [...pending.values()]) finish(state, 'interrupted', 0, 'interrupted');
  }
  function listed(definitions) {
    const names = definitions.map((t) => t.name).filter((n) => tools.has(n));
    emit({ version: 1, session: safeSession, server: safeServer, phase: 'listed', names });
  }
  return { start, finish, interrupt, listed };
}
