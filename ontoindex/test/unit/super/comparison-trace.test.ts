import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyError, createTrace } from '../../../scripts/comparison/comparison-trace.mjs';
import { safeCalls } from '../../../scripts/comparison/comparison-events.mjs';

it.each(['selector_conflict', 'search_failure', 'provider_failure'])(
  'retains safe reason %s',
  (reason) => {
    const session = 'session';
    const common = { version: 1, session, server: 'ontoindex', request: 1 };
    const calls = safeCalls(
      [
        { ...common, phase: 'start', started_at: 1, tool: 'gn_context', action: 'find' },
        { ...common, phase: 'finish', status: 'error', error_reason: reason },
      ],
      session,
    );
    expect(calls[0].errorReason).toBe(reason);
  },
);

it('classifies allowlisted machine codes without retaining payloads', () => {
  expect(
    classifyError({ result: { structuredContent: { code: 'MISSING_PATH', secret: 'private' } } }),
  ).toBe('missing_path');
  expect(
    classifyError({ result: { structuredContent: { code: 'FILE_NOT_FOUND', field: 'private' } } }),
  ).toBe('missing_file');
  expect(classifyError({ result: { structuredContent: { code: 'private' } } })).toBe('unknown');
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('retains the literal flag and aliases long paths without exposing them', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'comparison-trace-'));
  dirs.push(dir);
  const file = path.join(dir, 'trace.jsonl');
  const session = '12345678-1234-1234-1234-123456789abc';
  const trace = createTrace({ file, session, server: 'ontoindex', key: 'a'.repeat(64) });
  const longPath = '/private/' + 'secret'.repeat(1000);
  trace.start(
    {
      method: 'tools/call',
      id: 1,
      params: { name: 'gn_context', arguments: { literal: true, path: longPath } },
    },
    1,
  );
  trace.finish(1, 'ok', 1, null, { path: longPath });
  const raw = readFileSync(file, 'utf8');
  expect(raw).not.toContain('secret');
  const entries = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const calls = safeCalls(entries, session);
  expect(calls[0].args.properties.literal).toEqual({ type: 'boolean', value: true });
  expect(calls[0].responsePaths).toHaveLength(1);
});

it('correlates out-of-order replies and links safe aliases across servers without storing input', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'comparison-trace-'));
  dirs.push(dir);
  const file = path.join(dir, 'trace.jsonl');
  const shared = { file, session: '12345678-1234-1234-1234-123456789abc', key: 'a'.repeat(64) };
  const onto = createTrace({ ...shared, server: 'ontoindex' });
  const lean = createTrace({ ...shared, server: 'lean' });
  const secret = 'private search text and /sensitive/source.ts';
  const input = (id: number, tool: string) => ({
    method: 'tools/call',
    id,
    params: {
      name: tool,
      arguments: {
        path: '/sensitive/source.ts',
        query: secret,
        token: secret,
        start_line: 12,
        end_line: 25,
      },
    },
  });
  onto.start(input(1, 'gn_context'), 120);
  onto.start(input(2, 'gn_context'), 100);
  lean.start(input(3, 'ctx_read'), 80);
  onto.finish(2, 'error', 32, 'tool_error');
  onto.finish(1, 'ok', 50, null, {
    content: [
      {
        type: 'text',
        text: `${JSON.stringify({ files: [{ path: '/sensitive/source.ts' }] })}\n---\nprivate recommendation`,
      },
    ],
  });
  lean.interrupt();
  const raw = readFileSync(file, 'utf8');
  expect(raw).not.toContain(secret);
  expect(raw).not.toContain('/sensitive/source.ts');
  expect(raw).not.toContain('token');
  const entries = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(entries.map((entry) => entry.phase)).toEqual([
    'start',
    'start',
    'start',
    'finish',
    'finish',
    'finish',
  ]);
  expect(entries[0].args.properties.path.alias).toBe(entries[2].args.properties.path.alias);
  expect(entries[0].args.properties.query.alias).toBe(entries[2].args.properties.query.alias);
  expect(entries[3]).toMatchObject({
    server: 'ontoindex',
    request: 2,
    status: 'error',
    error_category: 'tool_error',
  });
  expect(entries[4]).toMatchObject({ server: 'ontoindex', request: 1, status: 'ok' });
  expect(entries[4].response_paths).toEqual([entries[0].args.properties.path.alias]);
  expect(entries[5]).toMatchObject({ server: 'lean', request: 1, status: 'interrupted' });
  expect(typeof entries[0].started_at).toBe('number');
  expect(entries[4].duration_ms).toBeGreaterThanOrEqual(0);
});

it.each([
  ['Invalid arguments', 'invalid_arguments'],
  ['Cursor expired', 'cursor'],
  ['Action not supported', 'unsupported'],
  ['Use one search selector. Example:', 'selector_conflict'],
  ['Search failed', 'search_failure'],
  ['Provider rejected request', 'provider_failure'],
  ['Token budget exceeded', 'budget'],
  ['File not found', 'missing_file'],
  ['Symbol not found', 'missing_symbol'],
  ['Index not found', 'missing_index'],
  ['Timed out', 'timeout'],
  ['Permission denied', 'permission'],
  ['Internal error', 'internal'],
  ['unclassified message', 'unknown'],
])('classifies errors using only a safe reason: %s', (message, expected) => {
  expect(classifyError({ result: { isError: true, content: [{ text: message }] } })).toBe(expected);
});

it('classifies JSON-RPC standard error codes', () => {
  expect(classifyError({ error: { code: -32602 } })).toBe('invalid_arguments');
  expect(classifyError({ error: { code: -32601 } })).toBe('unsupported');
});

it('limits categories, keeps aliases session-scoped, and never records unknown fields', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'comparison-trace-'));
  dirs.push(dir);
  const file = path.join(dir, 'trace.jsonl');
  const message = {
    method: 'tools/call',
    id: 1,
    params: {
      name: 'secret-tool',
      arguments: { action: 'secret-action', query: 'secret-query', extra: 'secret-extra' },
    },
  };
  for (const key of ['a'.repeat(64), 'b'.repeat(64)]) {
    const trace = createTrace({ file, key });
    const state = trace.start(message, 50);
    trace.finish(state, 'denied', 0, 'denied');
  }
  const raw = readFileSync(file, 'utf8');
  expect(raw).not.toContain('secret');
  const starts = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((event) => event.phase === 'start');
  expect(starts[0]).toMatchObject({ tool: 'other', action: 'other' });
  expect(starts[0].args.properties.query.alias).not.toBe(starts[1].args.properties.query.alias);
});

it('omits numeric values in text fields, including nested targets', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'comparison-trace-'));
  dirs.push(dir);
  const file = path.join(dir, 'trace.jsonl');
  const trace = createTrace({ file });
  trace.start(
    {
      method: 'tools/call',
      id: 1,
      params: {
        name: 'gn_context',
        arguments: {
          query: 902345678,
          path: 902345679,
          symbol: 902345680,
          cursor: 902345681,
          targets: [{ path: 902345682, query: 902345683, start_line: 12 }],
          depth: 3,
          end_line: -10,
          offset: 1.5,
        },
      },
    },
    1,
  );
  const raw = readFileSync(file, 'utf8');
  for (const secret of [
    '902345678',
    '902345679',
    '902345680',
    '902345681',
    '902345682',
    '902345683',
  ])
    expect(raw).not.toContain(secret);
  const args = JSON.parse(raw).args.properties;
  expect(args.query).toEqual({ type: 'number' });
  expect(args.path).toEqual({ type: 'number' });
  expect(args.targets.items[0].properties).toMatchObject({
    path: { type: 'number' },
    query: { type: 'number' },
    start_line: { type: 'number' },
  });
  expect(args.depth).toEqual({ type: 'number', value: 3 });
  expect(args.end_line).toEqual({ type: 'number' });
  expect(args.offset).toEqual({ type: 'number' });
});

it('omits numeric values nested inside objects and arrays', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'comparison-trace-'));
  dirs.push(dir);
  const file = path.join(dir, 'trace.jsonl');
  const trace = createTrace({ file });
  trace.start(
    {
      method: 'tools/call',
      id: 1,
      params: {
        name: 'gn_context',
        arguments: {
          query: { depth: 902345678 },
          depth: [902345679],
          start_line: 12,
        },
      },
    },
    1,
  );
  const raw = readFileSync(file, 'utf8');
  expect(raw).not.toContain('902345678');
  expect(raw).not.toContain('902345679');
  const args = JSON.parse(raw).args.properties;
  expect(args.query.properties.depth).toEqual({ type: 'number' });
  expect(args.depth.items[0]).toEqual({ type: 'number' });
  expect(args.start_line).toEqual({ type: 'number', value: 12 });
});

it('extracts lean read and search locations without storing returned source', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'comparison-trace-'));
  dirs.push(dir);
  const file = path.join(dir, 'trace.jsonl');
  const trace = createTrace({ file, key: 'a'.repeat(64), server: 'lean' });
  trace.start(
    {
      method: 'tools/call',
      id: 1,
      params: { name: 'ctx_read', arguments: { path: path.join(dir, 'sample.ts') } },
    },
    1,
  );
  trace.finish(1, 'ok', 1, null, { content: [{ type: 'text', text: 'private source' }] });
  trace.start(
    {
      method: 'tools/call',
      id: 2,
      params: { name: 'ctx_search', arguments: { path: dir, pattern: 'private' } },
    },
    1,
  );
  trace.finish(2, 'ok', 1, null, {
    content: [{ type: 'text', text: '1 matches in 1 files:\nsample.ts:12 private source' }],
  });
  const raw = readFileSync(file, 'utf8');
  expect(raw).not.toContain('private');
  expect(raw).not.toContain('sample.ts');
  const events = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(events[1].response_paths).toEqual(events[3].response_paths);
  expect(events[3].response_locations).toEqual([{ path: events[1].response_paths[0], line: 12 }]);
});

it('records wrapper denials, RPC errors, tool errors and unfinished calls', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'comparison-trace-'));
  dirs.push(dir);
  const server = path.join(dir, 'server.mjs');
  const spec = path.join(dir, 'spec.json');
  const file = path.join(dir, 'trace.jsonl');
  writeFileSync(
    server,
    `
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.id === 2) console.log(JSON.stringify({jsonrpc:'2.0', id:2, result:{isError:true,content:[{type:'text',text:'File not found private-name'}]}}));
  if (req.id === 3) console.log(JSON.stringify({jsonrpc:'2.0', id:3, error:{code:-32602,message:'private error'}}));
});
`,
  );
  writeFileSync(
    spec,
    JSON.stringify({
      command: process.execPath,
      args: [server],
      server: 'ontoindex',
      stage: 'navigation',
      traceFile: file,
      traceKey: 'a'.repeat(64),
      traceSession: '12345678-1234-1234-1234-123456789abc',
    }),
  );
  const call = (id: number, name: string) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: { action: 'read', query: 'private-query' } },
    });
  const output = execFileSync(
    process.execPath,
    [fileURLToPath(new URL('../../../scripts/comparison/opencode-mcp.mjs', import.meta.url)), spec],
    {
      input:
        [
          call(1, 'forbidden'),
          call(2, 'gn_context'),
          call(3, 'gn_context'),
          call(4, 'gn_context'),
        ].join('\n') + '\n',
      encoding: 'utf8',
    },
  );
  expect(output.trim().split('\n')).toHaveLength(3);
  const raw = readFileSync(file, 'utf8');
  expect(raw).not.toContain('private');
  const events = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const finishes = events.filter((event) => event.phase === 'finish');
  expect(finishes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ request: 1, status: 'denied', error_category: 'denied' }),
      expect.objectContaining({
        request: 2,
        status: 'error',
        error_category: 'tool_error',
        error_reason: 'missing_file',
      }),
      expect.objectContaining({
        request: 3,
        status: 'error',
        error_category: 'rpc_error',
        error_reason: 'invalid_arguments',
      }),
      expect.objectContaining({ request: 4, status: 'interrupted', error_category: 'interrupted' }),
    ]),
  );
});
