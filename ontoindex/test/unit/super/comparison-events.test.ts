import { expect, it } from 'vitest';
import {
  classifyEvents,
  providerFailure,
  safeCalls,
  sessionTimings,
  summarizeOutcomes,
  summarizeTrace,
  toolEvents,
} from '../../../scripts/comparison/comparison-events.mjs';

it('records safe partial finish codes and rejects incomplete strict success', () => {
  const options = { error: null, code: 0, observed: true };
  const classify = (reason: string) =>
    classifyEvents(
      [
        { type: 'text', text: 'private answer' },
        { type: 'step_finish', reason },
      ],
      options,
    );
  expect(classify('length')).toMatchObject({
    outcome: 'partial',
    partialReason: 'length',
    strictOk: false,
  });
  expect(classify('private secret')).toMatchObject({
    outcome: 'partial',
    partialReason: 'missing_finish',
  });
  expect(JSON.stringify(classify('private secret'))).not.toContain('private');
});

it('classifies provider failures without retaining error text or credentials', () => {
  for (const [error, category, status] of [
    [
      { type: 'provider.free-limit', status: 429, message: 'secret-key', retryAfterMs: 3821000 },
      'rate_limit',
      429,
    ],
    [
      { data: { code: 'invalid_api_key', statusCode: '401', message: 'secret-key' } },
      'credentials',
      401,
    ],
    [{ code: 'insufficient_quota', status: 429, message: 'secret-key' }, 'quota', 429],
  ] as const) {
    const events = [{ type: 'error', error }];
    const failure = providerFailure(events);
    expect(failure).toMatchObject({ category, status });
    const classified = classifyEvents(events, { error: null, code: 0, observed: true });
    expect(classified.outcome).toBe(`provider_${category}`);
    expect(classified.strictOk).toBe(false);
    expect(JSON.stringify(classified)).not.toContain('secret-key');
  }
});

const start = (request: number, time: number, action = 'find') => ({
  version: 1,
  session: 's',
  server: 'ontoindex',
  phase: 'start',
  request,
  started_at: time,
  tool: 'gn_context',
  action,
  args: {
    type: 'object',
    properties: { path: { type: 'string', length: 1, alias: '0123456789abcdef01234567' } },
  },
});

it('matches only a later retry of the same selector, including Lean and cursor', () => {
  const leanStart = (request: number, time: number, alias: string, cursor = false) => ({
    ...start(request, time, 'other'),
    server: 'lean',
    tool: 'ctx_read',
    args: {
      type: 'object',
      properties: {
        path: { type: 'string', length: 1, alias },
        ...(cursor
          ? { cursor: { type: 'string', length: 1, alias: 'abcdef0123456789abcdef01' } }
          : {}),
      },
    },
  });
  const leanFinish = (request: number, duration: number, status: string) => ({
    ...finish(request, duration, status),
    server: 'lean',
  });
  const a = '0123456789abcdef01234567',
    b = '1123456789abcdef01234567';
  const trace = [
    leanStart(1, 100, a),
    leanStart(2, 105, a),
    leanFinish(1, 10, 'error'),
    leanFinish(2, 20, 'ok'),
    leanStart(3, 120, b),
    leanFinish(3, 1, 'ok'),
    leanStart(4, 125, a, true),
    leanFinish(4, 1, 'ok'),
  ];
  const options = { trace, session: 's', error: null, code: 0, observed: true };
  expect(classifyEvents(final, options).unresolvedToolErrors).toBe(1);
  expect(
    classifyEvents(final, {
      ...options,
      trace: [...trace, leanStart(5, 130, a), leanFinish(5, 1, 'ok')],
    }).recoveredToolErrors,
  ).toBe(1);
  const twoErrors = [
    leanStart(1, 100, a),
    leanFinish(1, 1, 'error'),
    leanStart(2, 105, a),
    leanFinish(2, 1, 'error'),
    leanStart(3, 110, a),
    leanFinish(3, 1, 'ok'),
  ];
  expect(classifyEvents(final, { ...options, trace: twoErrors })).toMatchObject({
    recoveredToolErrors: 1,
    unresolvedToolErrors: 1,
  });
  const withGlob = {
    ...start(2, 120),
    args: {
      type: 'object',
      properties: {
        ...start(2, 120).args.properties,
        file_glob: { type: 'string', length: 4, alias: b },
      },
    },
  };
  const findTrace = [start(1, 100), finish(1, 1, 'error'), withGlob, finish(2, 1, 'ok')];
  expect(classifyEvents(final, { ...options, trace: findTrace }).unresolvedToolErrors).toBe(1);
});
const finish = (request: number, duration: number, status: string) => ({
  version: 1,
  session: 's',
  server: 'ontoindex',
  phase: 'finish',
  request,
  duration_ms: duration,
  status,
});
const final = [
  { type: 'text', timestamp: 140, part: { text: 'answer' } },
  { type: 'step_finish', timestamp: 141, part: { reason: 'stop' } },
];

it('counts MCP elapsed time once when calls overlap and bounds interrupted requests', () => {
  const trace = [
    start(1, 100),
    start(2, 110),
    finish(1, 30, 'ok'),
    start(3, 125),
    finish(2, 30, 'ok'),
  ];
  const result = summarizeTrace(trace, 's', 150);
  expect(result.busyMs).toBe(50);
  expect(result.incomplete).toBe(1);
  expect(result.interrupted).toBe(1);
});

it('requires a successful repeat of the same operation before claiming recovery', () => {
  const trace = [start(1, 100), finish(1, 10, 'error'), start(2, 120, 'read'), finish(2, 5, 'ok')];
  const opts = { trace, session: 's', error: null, code: 0, observed: true };
  expect(classifyEvents(final, opts)).toMatchObject({
    outcome: 'unresolved_tool_error',
    answerAfterError: true,
    strictOk: true,
  });
  expect(
    classifyEvents(final, { ...opts, trace: [...trace, start(3, 130), finish(3, 5, 'ok')] }),
  ).toMatchObject({ outcome: 'recovered_tool_error', recoveredToolErrors: 1 });
  expect(classifyEvents(final, { ...opts, error: 'OpenCode timeout' }).outcome).toBe('timeout');
  expect(classifyEvents(final, { ...opts, observed: false }).outcome).toBe('missing_mcp');
  expect(classifyEvents([], { ...opts, trace: [] }).outcome).toBe('partial');
});

it('matches reported failures to traced failures only by unique tool and enclosing interval', () => {
  const trace = [start(1, 120), finish(1, 10, 'error'), start(2, 135), finish(2, 2, 'ok')];
  const failed = (tool: string, from: number, to: number) => ({
    type: 'tool_use',
    part: { tool, state: { status: 'error', time: { start: from, end: to } } },
  });
  const options = { trace, session: 's', error: null, code: 0, observed: true };
  expect(
    classifyEvents([failed('ontoindex_gn_context', 100, 110), ...final], options),
  ).toMatchObject({
    outcome: 'unresolved_tool_error',
    recoveredToolErrors: 1,
    unresolvedToolErrors: 1,
    toolErrors: 2,
  });
  expect(
    classifyEvents([failed('ontoindex_gn_context', 119, 129), ...final], options),
  ).toMatchObject({ outcome: 'recovered_tool_error', unresolvedToolErrors: 0, toolErrors: 1 });
  expect(
    classifyEvents([failed('lean_ctx_read', 119, 131), ...final], options).unresolvedToolErrors,
  ).toBe(1);
  expect(
    classifyEvents(
      [
        failed('ontoindex_gn_context', 119, 131),
        failed('ontoindex_gn_context', 119, 131),
        ...final,
      ],
      options,
    ).unresolvedToolErrors,
  ).toBe(2);
});

it('separates union of tool intervals, estimated waiting and unclassified time', () => {
  const trace = [start(1, 120), finish(1, 40, 'ok')];
  const events = [
    { type: 'step_start', timestamp: 110 },
    { type: 'text', timestamp: 170 },
    {
      type: 'tool_use',
      part: { tool: 'read', state: { status: 'completed', time: { start: 130, end: 150 } } },
    },
  ];
  expect(sessionTimings(events, trace, 's', 100, 200)).toEqual({
    toolWallMs: 40,
    estimatedModelWaitMs: 20,
    unclassifiedMs: 40,
    observationMs: 100,
  });
});

it('waits for the next step after a delayed tool report and step finish', () => {
  const events = [
    { type: 'step_start', timestamp: 1797349377551, part: { messageID: 'a' } },
    {
      type: 'tool_use',
      timestamp: 1797349377573,
      part: {
        messageID: 'a',
        tool: 'read',
        state: { status: 'completed', time: { start: 1797349377561, end: 1797349377573 } },
      },
    },
    {
      type: 'step_finish',
      timestamp: 1797349377574,
      part: { messageID: 'a', reason: 'tool-calls' },
    },
    { type: 'step_start', timestamp: 1797349379001, part: { messageID: 'b' } },
    { type: 'text', timestamp: 1797349379019, part: { messageID: 'b' } },
    { type: 'step_finish', timestamp: 1797349379024, part: { messageID: 'b', reason: 'stop' } },
  ];
  const timing = sessionTimings(events, [], 's', 1797349377551, 1797349379024);
  expect(timing).toMatchObject({ toolWallMs: 12, estimatedModelWaitMs: 1427, observationMs: 1473 });
  expect(sessionTimings([], [], 's', 1, 10).toolWallMs).toBeNull();
});

it('retains only allowed tool fields and counts failed attempts in totals', () => {
  const events = [
    {
      type: 'tool_use',
      part: {
        tool: 'read',
        state: { status: 'error', error: 'secret', input: { token: 'secret' } },
      },
    },
  ];
  expect(JSON.stringify(toolEvents(events))).not.toContain('secret');
  expect(JSON.stringify(safeCalls([start(1, 100), finish(1, 10, 'error')], 's'))).not.toContain(
    'secret',
  );
  const traced = {
    ...start(2, 100),
    args: {
      type: 'object',
      properties: {
        path: { type: 'string', length: 10, alias: '0123456789abcdef01234567' },
        cursor: { type: 'string', length: 6, alias: 'abcdef0123456789abcdef01' },
        query: { type: 'number', value: 123456789 },
        depth: { type: 'number', value: 3 },
        target: { type: 'object', properties: { depth: { type: 'number', value: 902345678 } } },
        targets: {
          type: 'array',
          length: 1,
          items: [{ type: 'object', properties: { line: { type: 'number', value: 902345678 } } }],
        },
        secret: { type: 'string', value: 'secret' },
      },
    },
  };
  const safe = safeCalls([traced, finish(2, 5, 'ok')], 's');
  expect(safe[0].args.properties.path.alias).toBe('0123456789abcdef01234567');
  expect(safe[0].args.properties.cursor.length).toBe(6);
  expect(safe[0].args.properties.query).toEqual({ type: 'number' });
  expect(safe[0].args.properties.depth.value).toBe(3);
  expect(safe[0].args.properties.target.properties.depth).toEqual({ type: 'number' });
  expect(safe[0].args.properties.targets.items[0].properties.line).toEqual({ type: 'number' });
  expect(JSON.stringify(safe)).not.toContain('secret');
  const summary = summarizeOutcomes([
    { outcome: 'completed', strictOk: true, timing: { toolWallMs: 10 } },
    { outcome: 'timeout', strictOk: false, timing: { toolWallMs: 5 }, unresolvedToolErrors: 1 },
  ]);
  expect(summary).toMatchObject({
    attempts: 2,
    outcomes: { completed: 1, timeout: 1 },
    sums: { toolWallMs: 15, unresolvedToolErrors: 1 },
    measured: { toolWallMs: 2 },
  });
});
