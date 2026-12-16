const finite = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;

import { shortcuts } from './comparison-trace.mjs';

export function providerFailure(events) {
  for (const event of events) {
    if (event?.type !== 'error' || !event.error || typeof event.error !== 'object') continue;
    const error = event.error;
    const data = error.data && typeof error.data === 'object' ? error.data : {};
    const code = [error.type, error.name, error.code, data.type, data.code]
      .filter((value) => typeof value === 'string')
      .join(' ')
      .toLowerCase();
    const rawStatus = error.status ?? error.statusCode ?? data.status ?? data.statusCode;
    const statusValue =
      typeof rawStatus === 'string' && /^[45]\d\d$/.test(rawStatus) ? Number(rawStatus) : rawStatus;
    const status =
      Number.isInteger(statusValue) && statusValue >= 400 && statusValue <= 599
        ? statusValue
        : null;
    const delay = error.retryAfterMs ?? data.retryAfterMs;
    const retryAfterMs =
      Number.isSafeInteger(delay) && delay >= 0 && delay <= 604800000 ? delay : null;
    let category = null;
    if (/quota|insufficient[_ .-]?credits|billing[_ .-]?limit/.test(code)) category = 'quota';
    else if (status === 429 || /rate[_ .-]?limit|free[_ .-]?limit/.test(code))
      category = 'rate_limit';
    else if (
      status === 401 ||
      status === 403 ||
      /auth|credential|invalid[_ .-]?api[_ .-]?key/.test(code)
    )
      category = 'credentials';
    else if (status >= 500 && status <= 599) category = 'server_error';
    if (category) return { category, status, retryAfterMs };
  }
  return null;
}
const argFields = new Set([
  'ref',
  'format',
  'symbol_uid',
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
const categories = new Set([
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
  'upstream',
  'downstream',
  'both',
  'workspace',
  'committed',
  'full',
  'map',
  'signatures',
  'diff',
  'anchored',
  'other',
]);
function safeArgs(root) {
  let count = 0;
  const numericFields = new Set(['depth', 'start_line', 'end_line', 'line', 'limit', 'offset']);
  function visit(value, depth, field) {
    if (++count > 1000 || depth > 5 || !value || typeof value !== 'object')
      return { type: 'truncated' };
    if (value.type === 'null' || value.type === 'other' || value.type === 'truncated')
      return { type: value.type };
    if (value.type === 'boolean' && typeof value.value === 'boolean')
      return { type: 'boolean', value: value.value };
    if (value.type === 'number')
      return depth === 1 &&
        numericFields.has(field) &&
        Number.isSafeInteger(value.value) &&
        value.value >= 0
        ? { type: 'number', value: value.value }
        : { type: 'number' };
    if (value.type === 'string') {
      if (categories.has(value.category)) return { type: 'string', category: value.category };
      if (
        Number.isSafeInteger(value.length) &&
        value.length >= 0 &&
        /^[a-f0-9]{24}$/.test(value.alias ?? '')
      )
        return { type: 'string', length: value.length, alias: value.alias };
    }
    if (
      value.type === 'array' &&
      Number.isSafeInteger(value.length) &&
      value.length >= 0 &&
      Array.isArray(value.items)
    )
      return {
        type: 'array',
        length: value.length,
        items: value.items.slice(0, 1000).map((x) => visit(x, depth + 1, field)),
      };
    if (
      value.type === 'object' &&
      value.properties &&
      typeof value.properties === 'object' &&
      !Array.isArray(value.properties)
    )
      return {
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(value.properties)
            .filter(([k]) => argFields.has(k))
            .map(([k, v]) => [k, visit(v, depth + 1, k)]),
        ),
      };
    return { type: 'other' };
  }
  return visit(root, 0);
}

// Union measures elapsed time even when MCP requests overlap. Incomplete requests
// are bounded by the process end and explicitly marked as incomplete.
export function summarizeTrace(events, session, end) {
  const pending = new Map(),
    intervals = [],
    counts = { ok: 0, error: 0, denied: 0, interrupted: 0, notification: 0 };
  let invalid = 0;
  for (const e of events) {
    if (
      e?.version !== 1 ||
      e.session !== session ||
      !['ontoindex', 'lean'].includes(e.server) ||
      !['start', 'finish'].includes(e.phase) ||
      !['string', 'number'].includes(typeof e.request)
    ) {
      invalid++;
      continue;
    }
    const key = `${e.server}:${e.request}`;
    if (e.phase === 'start') {
      if (!finite(e.started_at) || pending.has(key)) {
        invalid++;
        continue;
      }
      pending.set(key, e);
    } else {
      const start = pending.get(key);
      if (start === undefined || !finite(e.duration_ms) || !Object.hasOwn(counts, e.status)) {
        invalid++;
        continue;
      }
      pending.delete(key);
      counts[e.status]++;
      intervals.push([start.started_at, Math.min(end, start.started_at + e.duration_ms)]);
    }
  }
  for (const start of pending.values()) {
    counts.interrupted++;
    intervals.push([start.started_at, end]);
  }
  intervals.sort((a, b) => a[0] - b[0]);
  let busy = 0,
    left = null,
    right = null;
  for (const [a, b] of intervals) {
    if (b < a) {
      invalid++;
      continue;
    }
    if (left === null) {
      left = a;
      right = b;
    } else if (a <= right) right = Math.max(right, b);
    else {
      busy += right - left;
      left = a;
      right = b;
    }
  }
  if (left !== null) busy += right - left;
  return {
    calls: intervals.length,
    ...counts,
    busyMs: intervals.length ? busy : 0,
    incomplete: pending.size,
    invalid,
  };
}

export function safeCalls(events, session) {
  const calls = new Map(),
    result = [];
  const tools = new Set([
    'gn_context',
    ...shortcuts.keys(),
    'ctx_read',
    'ctx_search',
    'ctx_tree',
    'ctx_glob',
    'other',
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
    'other',
  ]);
  for (const e of events) {
    if (
      e?.version !== 1 ||
      e.session !== session ||
      !['ontoindex', 'lean'].includes(e.server) ||
      !['start', 'finish'].includes(e.phase) ||
      !['string', 'number'].includes(typeof e.request)
    )
      continue;
    const key = `${e.server}:${e.request}`;
    if (e.phase === 'start' && finite(e.started_at) && !calls.has(key)) {
      const glob = e.args?.properties?.file_glob,
        depth = e.args?.properties?.depth;
      const call = {
        server: e.server,
        tool: tools.has(e.tool) ? e.tool : 'other',
        action: actions.has(e.action) ? e.action : 'other',
        startedAt: e.started_at,
        args: safeArgs(e.args),
        status: 'interrupted',
        durationMs: null,
        requestBytes: finite(e.request_bytes) ? e.request_bytes : null,
        responseBytes: null,
        fileGlob: glob?.type === 'string',
        depth:
          depth?.type === 'number' && Number.isSafeInteger(depth.value) && depth.value >= 0
            ? depth.value
            : null,
        responsePaths: [],
      };
      calls.set(key, call);
      result.push(call);
    } else if (e.phase === 'finish' && calls.has(key)) {
      const call = calls.get(key);
      calls.delete(key);
      call.status = ['ok', 'error', 'denied', 'interrupted', 'notification'].includes(e.status)
        ? e.status
        : 'unknown';
      call.durationMs = finite(e.duration_ms) ? e.duration_ms : null;
      call.responseBytes = finite(e.response_bytes) ? e.response_bytes : null;
      call.errorCategory = ['rpc_error', 'tool_error', 'denied', 'interrupted'].includes(
        e.error_category,
      )
        ? e.error_category
        : null;
      call.errorReason = [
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
        'unknown',
      ].includes(e.error_reason)
        ? e.error_reason
        : null;
      call.responsePaths = Array.isArray(e.response_paths)
        ? e.response_paths
            .filter((s) => typeof s === 'string' && /^[a-f0-9]{16,64}$/i.test(s))
            .slice(0, 1000)
        : [];
      call.responseLocations = Array.isArray(e.response_locations)
        ? e.response_locations
            .filter(
              (p) =>
                typeof p?.path === 'string' &&
                /^[a-f0-9]{16,64}$/i.test(p.path) &&
                Number.isSafeInteger(p.line) &&
                p.line > 0,
            )
            .slice(0, 1000)
            .map(({ path, line }) => ({ path, line }))
        : [];
    }
  }
  return result;
}

function retryIdentity(start) {
  const leanTools = ['ctx_read', 'ctx_search', 'ctx_tree', 'ctx_glob'];
  if (
    (start.server === 'ontoindex' &&
      ((start.tool !== 'gn_context' && !shortcuts.has(start.tool)) || start.action === 'other')) ||
    (start.server === 'lean' && !leanTools.includes(start.tool))
  )
    return null;
  const args = safeArgs(start.args);
  if (args.type !== 'object') return null;
  const selectors = [
    'ref',
    'symbol_uid',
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
    'pattern',
    'patterns',
    'scope',
    'within_symbol',
    'file_glob',
    'cursor',
    'extensions',
    'filenames',
  ];
  if (!selectors.some((key) => Object.hasOwn(args.properties, key))) return null;
  const canonical = (value) => {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  };
  const identity = JSON.stringify(canonical(args));
  if (/"type":"(?:other|truncated)"/.test(identity) || /"type":"number"}/.test(identity))
    return null;
  return JSON.stringify([start.server, start.tool, start.action, identity]);
}

// Match each success to at most one earlier failed call with the same selector.
export function classifyEvents(events, { error, code, observed, trace = [], session }) {
  const outstanding = [],
    starts = new Map(),
    traceFailures = [],
    reportedFailures = [];
  let failures = 0,
    recovered = 0,
    terminal = false,
    lastFailure = -Infinity;
  for (const e of trace) {
    if (e?.version !== 1 || e.session !== session || !['ontoindex', 'lean'].includes(e.server))
      continue;
    const key = `${e.server}:${e.request}`;
    if (e.phase === 'start') starts.set(key, e);
    if (e.phase !== 'finish' || !starts.has(key)) continue;
    const start = starts.get(key);
    starts.delete(key);
    const operation = retryIdentity(start);
    if (['error', 'denied', 'interrupted'].includes(e.status)) {
      failures++;
      const end =
        finite(start.started_at) && finite(e.duration_ms) ? start.started_at + e.duration_ms : null;
      if (end !== null) lastFailure = Math.max(lastFailure, end);
      outstanding.push({ operation, end });
      traceFailures.push({ server: start.server, tool: start.tool, start: start.started_at, end });
    } else if (e.status === 'ok' && operation && finite(start.started_at)) {
      const index = outstanding.findLastIndex(
        (item) => item.operation === operation && item.end !== null && start.started_at > item.end,
      );
      if (index >= 0) {
        recovered++;
        outstanding.splice(index, 1);
      }
    }
  }
  let reportedToolFailures = 0;
  for (const e of events) {
    if (e.type === 'error') terminal = true;
    if (e.type !== 'tool_use') continue;
    if (e.part?.state?.status === 'error') {
      reportedToolFailures++;
      const name = e.part?.tool ?? e.tool ?? '';
      reportedFailures.push({
        name,
        start: e.part?.state?.time?.start,
        end: e.part?.state?.time?.end,
      });
      const time = e.part?.state?.time?.end ?? e.timestamp;
      if (finite(time)) lastFailure = Math.max(lastFailure, time);
    }
  }
  // OpenCode includes the MCP interval plus client overhead. Only unambiguous
  // one-to-one name and interval matches establish that the errors are the same.
  const candidates = reportedFailures.map((item) =>
    traceFailures.flatMap((trace, index) =>
      typeof item.name === 'string' &&
      ['ontoindex', 'lean'].includes(trace.server) &&
      (trace.server === 'ontoindex'
        ? trace.tool === 'gn_context' || shortcuts.has(trace.tool)
        : ['ctx_read', 'ctx_search', 'ctx_tree', 'ctx_glob'].includes(trace.tool)) &&
      item.name === `${trace.server}_${trace.tool}` &&
      finite(item.start) &&
      finite(item.end) &&
      finite(trace.start) &&
      finite(trace.end) &&
      item.start <= trace.start + 1 &&
      item.end >= trace.end - 1
        ? [index]
        : [],
    ),
  );
  const unique = candidates.filter(
    (matches) =>
      matches.length === 1 && candidates.filter((other) => other.includes(matches[0])).length === 1,
  ).length;
  const unmatched = reportedToolFailures - unique;
  const unresolved = failures - recovered + unmatched + starts.size;
  const answer = events.some(
    (e) =>
      e.type === 'text' &&
      typeof (e.part?.text ?? e.text) === 'string' &&
      Boolean((e.part?.text ?? e.text).trim()),
  );
  const steps = events.filter((e) => e.type === 'step_finish');
  const last = steps.at(-1);
  const finishReason = last?.part?.reason ?? last?.reason;
  const finished = ['stop', 'end_turn'].includes(finishReason);
  const providerError = providerFailure(events);
  let outcome;
  if (error === 'OpenCode timeout') outcome = 'timeout';
  else if (providerError) outcome = `provider_${providerError.category}`;
  else if (error || code !== 0 || terminal)
    outcome = toolEvents(events).some((item) => item.errorCategory === 'transport')
      ? 'transport_failure'
      : 'technical_failure';
  else if (!observed) outcome = 'missing_mcp';
  else if (!answer || !finished) outcome = 'partial';
  else if (unresolved) outcome = 'unresolved_tool_error';
  else if (failures) outcome = 'recovered_tool_error';
  else outcome = 'completed';
  const answerAfterError =
    Number.isFinite(lastFailure) &&
    events.some(
      (e) =>
        e.type === 'text' &&
        finite(e.timestamp) &&
        e.timestamp >= lastFailure &&
        typeof (e.part?.text ?? e.text) === 'string' &&
        (e.part?.text ?? e.text).trim(),
    );
  return {
    outcome,
    partialReason:
      outcome !== 'partial'
        ? null
        : !answer
          ? 'missing_answer'
          : ['length', 'max_tokens', 'content_filter', 'tool_calls'].includes(finishReason)
            ? finishReason
            : 'missing_finish',
    providerError,
    toolErrors: failures + unmatched + starts.size,
    recoveredToolErrors: recovered,
    unresolvedToolErrors: unresolved,
    answerAfterError: Boolean(answerAfterError),
    strictOk:
      !providerError &&
      !error &&
      code === 0 &&
      !terminal &&
      reportedToolFailures === 0 &&
      answer &&
      finished &&
      observed,
  };
}

export function stepTimings(events) {
  const starts = new Map();
  let stepMs = 0,
    steps = 0,
    gapsMs = 0,
    gaps = 0,
    previousFinish = null;
  for (const e of events) {
    if (!finite(e.timestamp)) continue;
    const id = e.part?.messageID ?? e.messageID;
    if (e.type === 'step_start') {
      if (typeof id === 'string') starts.set(id, e.timestamp);
      if (previousFinish !== null && e.timestamp >= previousFinish) {
        gapsMs += e.timestamp - previousFinish;
        gaps++;
      }
    } else if (e.type === 'step_finish') {
      const start = starts.get(id);
      if (start !== undefined && e.timestamp >= start) {
        stepMs += e.timestamp - start;
        steps++;
        starts.delete(id);
      }
      previousFinish = e.timestamp;
    }
  }
  return { stepMs: steps ? stepMs : null, steps, betweenStepsMs: gaps ? gapsMs : null, gaps };
}

const knownTools = new Set([
  'read',
  'glob',
  'grep',
  'list',
  'edit',
  'write',
  'bash',
  'ontoindex_gn_context',
  ...Array.from(shortcuts.keys(), (name) => 'ontoindex_' + name),
  'lean_ctx_read',
  'lean_ctx_search',
  'lean_ctx_tree',
  'lean_ctx_glob',
]);
export function toolEvents(events) {
  return events
    .filter((e) => e.type === 'tool_use')
    .map((e) => {
      const name = e.part?.tool ?? e.tool;
      const state = e.part?.state ?? {};
      const status = ['completed', 'error', 'pending', 'running'].includes(state.status)
        ? state.status
        : 'unknown';
      const raw = typeof state.error === 'string' ? state.error : '';
      const errorCategory =
        status !== 'error'
          ? null
          : /validation|invalid (?:argument|input)|schema|zod/i.test(raw)
            ? 'validation'
            : /timeout|timed out/i.test(raw)
              ? 'timeout'
              : /transport|connection|econn|socket/i.test(raw)
                ? 'transport'
                : /permission|denied/i.test(raw)
                  ? 'denied'
                  : 'tool_error';
      return {
        tool: knownTools.has(name) ? name : 'other',
        status,
        start: finite(state.time?.start) ? state.time.start : null,
        end: finite(state.time?.end) ? state.time.end : null,
        errorCategory,
      };
    });
}

export function navigationUsage(events) {
  const usage = { nativeReads: 0, ontoReads: 0, leanReads: 0, ontoToNative: 0, edits: 0 };
  let last;
  for (const { tool } of toolEvents(events)) {
    if (tool === 'edit' || tool === 'write') {
      usage.edits++;
      last = undefined;
      continue;
    }
    const next = ['read', 'grep', 'glob', 'list'].includes(tool)
      ? 'native'
      : tool.startsWith('ontoindex_')
        ? 'onto'
        : tool.startsWith('lean_')
          ? 'lean'
          : undefined;
    if (!next) continue;
    if (next === 'native' && last === 'onto') usage.ontoToNative++;
    usage[next + 'Reads']++;
    last = next;
  }
  return usage;
}

// Times are observed wall-clock intervals, not model compute. Model waiting is
// an estimate, because OpenCode does not emit provider request boundaries.
export function sessionTimings(events, trace, session, start, end) {
  const ranges = [];
  for (const e of toolEvents(events))
    if (finite(e.start) && finite(e.end) && e.end >= e.start) ranges.push([e.start, e.end]);
  const pending = new Map();
  for (const e of trace) {
    if (e?.session !== session || e.version !== 1 || !['ontoindex', 'lean'].includes(e.server))
      continue;
    const key = `${e.server}:${e.request}`;
    if (e.phase === 'start' && finite(e.started_at)) pending.set(key, e.started_at);
    if (e.phase === 'finish' && pending.has(key) && finite(e.duration_ms)) {
      const t = pending.get(key);
      pending.delete(key);
      ranges.push([t, t + e.duration_ms]);
    }
  }
  for (const t of pending.values()) ranges.push([t, end]);
  const intervals = [];
  for (const [a, b] of ranges
    .map(([a, b]) => [Math.max(a, start), Math.min(b, end)])
    .filter(([a, b]) => b >= a)
    .sort((a, b) => a[0] - b[0])) {
    const prev = intervals.at(-1);
    if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
    else intervals.push([a, b]);
  }
  const toolReports = toolEvents(events);
  const hasToolTelemetry = toolReports.every((e) => finite(e.start) && finite(e.end));
  const hasEvents = events.length > 0 || trace.length > 0;
  const toolsMs =
    hasEvents && hasToolTelemetry ? intervals.reduce((sum, [a, b]) => sum + b - a, 0) : null;
  const reactions = events
    .filter((e) => ['step_start', 'text'].includes(e.type) && finite(e.timestamp))
    .map((e) => e.timestamp)
    .filter((t) => t >= start && t <= end)
    .sort((a, b) => a - b);
  reactions.push(
    ...toolReports.map((e) => e.start).filter((t) => finite(t) && t >= start && t <= end),
  );
  reactions.sort((a, b) => a - b);
  let estimatedWaitMs = 0;
  let observedWaits = 0;
  const checkpoints = [...new Set([start, ...intervals.map(([, b]) => b)])];
  for (const checkpoint of checkpoints) {
    // A tool-use line reports a completed call. The same step_finish also
    // reports the preceding step, so neither is a subsequent model response.
    let boundary = checkpoint;
    const afterTool = intervals.some(([, b]) => b === checkpoint);
    if (afterTool) {
      const currentTools = events.filter(
        (e) =>
          e.type === 'tool_use' &&
          finite(e.part?.state?.time?.end) &&
          e.part.state.time.end <= checkpoint,
      );
      const ids = new Set(
        currentTools.map((e) => e.part?.messageID).filter((id) => typeof id === 'string'),
      );
      const finishes = events.filter(
        (e) =>
          e.type === 'step_finish' &&
          ids.has(e.part?.messageID) &&
          finite(e.timestamp) &&
          e.timestamp >= checkpoint,
      );
      if (finishes.length)
        boundary = Math.max(boundary, Math.min(...finishes.map((e) => e.timestamp)));
    }
    const nextTool = intervals.find(([a, b]) => b > checkpoint && a >= checkpoint)?.[0] ?? end;
    const reaction = reactions.find(
      (t) => (afterTool && boundary === checkpoint ? t > boundary : t >= boundary) && t <= nextTool,
    );
    if (reaction !== undefined) {
      estimatedWaitMs += reaction - boundary;
      observedWaits++;
    }
  }
  const totalMs = Math.max(0, end - start);
  const waiting = hasToolTelemetry && observedWaits ? estimatedWaitMs : null;
  return {
    toolWallMs: toolsMs,
    estimatedModelWaitMs: waiting,
    unclassifiedMs:
      toolsMs === null || waiting === null ? null : Math.max(0, totalMs - toolsMs - waiting),
    observationMs: totalMs,
  };
}

export function summarizeOutcomes(rows) {
  const outcomes = {},
    strict = { passed: 0, failed: 0, unknown: 0 };
  const sums = {
    recoveredToolErrors: 0,
    unresolvedToolErrors: 0,
    toolWallMs: 0,
    estimatedModelWaitMs: 0,
  };
  const measured = Object.fromEntries(Object.keys(sums).map((key) => [key, 0]));
  for (const row of rows) {
    const outcome = typeof row.outcome === 'string' ? row.outcome : 'unknown';
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    strict[row.strictOk === true ? 'passed' : row.strictOk === false ? 'failed' : 'unknown']++;
    for (const key of Object.keys(sums)) {
      const value = row[key] ?? row.timing?.[key];
      if (finite(value)) {
        sums[key] += value;
        measured[key]++;
      }
    }
  }
  return { attempts: rows.length, outcomes, strict, sums, measured };
}
