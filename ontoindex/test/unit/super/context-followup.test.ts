import { afterEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskMemory } from '../../../src/mcp/super/task-memory.js';
import {
  DeliveredSourceLines,
  DeliveredReadTracker,
} from '../../../src/mcp/shared/context-wire.js';
import { searchTaskFiles } from '../../../src/mcp/super/task-context-search.js';

const roots: string[] = [];
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'follow-up-')));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

it('rechecks delivered scenarios against a later explicit test report without treating source presence as success', async () => {
  const root = await fixture();
  const memory = new TaskMemory();
  const file = 'case.test.ts';
  const text = "test('handles empty input', () => {});";
  await fs.writeFile(path.join(root, file), text);
  await memory.delivered(
    root,
    'behavior',
    { action: 'context', query: 'empty input' },
    {
      navigation: { checks: [{ kind: 'scenario', path: file, line: 1, text }] },
      tests: [{ path: file }],
    },
  );
  expect((await memory.resume(root, 'behavior')).behaviorChecks).toMatchObject([
    { sourceStatus: 'present', verification: 'unverified' },
  ]);
  await fs.writeFile(
    path.join(root, 'report.json'),
    JSON.stringify({
      testResults: [
        {
          name: path.join(root, file),
          assertionResults: [{ title: 'handles empty input', status: 'passed' }],
        },
      ],
    }),
  );
  await memory.delivered(
    root,
    'behavior',
    { action: 'output', path: 'report.json', exit_code: 0 },
    {},
  );
  expect((await memory.resume(root, 'behavior')).behaviorChecks).toMatchObject([
    { sourceStatus: 'present', verification: 'passed', resultSource: 'client-provided-report' },
  ]);
  for (const [status, expected] of [
    ['failed', 'failed'],
    ['pending', 'skipped'],
  ] as const) {
    await fs.writeFile(
      path.join(root, 'report.json'),
      JSON.stringify({
        testResults: [
          {
            name: path.join(root, file),
            assertionResults: [{ title: 'handles empty input', status }],
          },
        ],
      }),
    );
    expect((await memory.resume(root, 'behavior')).behaviorChecks).toMatchObject([
      { verification: expected },
    ]);
  }
  await fs.writeFile(
    path.join(root, 'report.json'),
    JSON.stringify({
      testResults: [
        {
          name: path.join(root, file),
          assertionResults: [
            { title: 'handles empty input', status: 'passed' },
            { title: 'handles empty input', status: 'passed' },
          ],
        },
      ],
    }),
  );
  expect((await memory.resume(root, 'behavior')).behaviorChecks).toMatchObject([
    { verification: 'unverified' },
  ]);
  await fs.writeFile(
    path.join(root, 'later.json'),
    JSON.stringify({
      testResults: [
        {
          name: path.join(root, file),
          assertionResults: [{ title: 'handles empty input', status: 'failed' }],
        },
      ],
    }),
  );
  const future = new Date(Date.now() + 2000);
  await fs.utimes(path.join(root, 'later.json'), future, future);
  await memory.delivered(
    root,
    'behavior',
    { action: 'output', path: 'later.json', exit_code: 1 },
    {},
  );
  expect((await memory.resume(root, 'behavior')).behaviorChecks).toMatchObject([
    { verification: 'failed' },
  ]);
  await fs.writeFile(
    path.join(root, 'later.json'),
    JSON.stringify({
      testResults: [
        {
          name: path.join(root, file),
          assertionResults: Array.from({ length: 1001 }, () => ({
            title: 'other',
            status: 'passed',
          })),
        },
      ],
    }),
  );
  expect((await memory.resume(root, 'behavior')).behaviorChecks).toMatchObject([
    { verification: 'unverified' },
  ]);
  await fs.writeFile(path.join(root, file), "test('handles different input', () => {});");
  expect((await memory.resume(root, 'behavior')).behaviorChecks).toMatchObject([
    { sourceStatus: 'changed_or_missing', verification: 'unverified' },
  ]);
});

it('counts reworded queries and unordered selector sets without folding literals or scopes', async () => {
  const memory = new TaskMemory();
  const root = await fixture();
  const find = { action: 'find', patterns: ['Hello', 'world'], paths: ['a', 'b'] };
  for (const args of [
    { action: 'context', query: 'Where is the payment handler?' },
    { action: 'context', query: 'payment HANDLER where is the' },
    find,
    { ...find, patterns: ['world', 'Hello'], paths: ['b', 'a'] },
    { ...find, paths: ['a'] },
    { ...find, patterns: ['hello', 'world'] },
    { ...find, regex: true },
  ])
    memory.account(root, 't', 'gn_context', args, '{}', [], {});
  expect((await memory.resume(root, 't')).statistics).toMatchObject({ repeatedSearches: 2 });
});

it('promotes an unread sibling only for a related task and a verified read', async () => {
  const memory = new TaskMemory(),
    root = await fixture();
  const file = 'demo.ts';
  await fs.writeFile(path.join(root, file), 'first');
  await memory.delivered(
    root,
    't',
    { action: 'context', query: 'parcel route' },
    { files: [{ path: file }] },
  );
  await memory.delivered(
    root,
    't',
    { action: 'read', path: file, format: 'symbol', symbol: 'first' },
    {
      format: 'symbol',
      path: file,
      linesText: '1|first',
      provenance: {
        readMode: 'workspace',
        sha256: createHash('sha256').update('first').digest('hex'),
      },
    },
  );
  async function lead(query: string) {
    const result = {
      files: [{ path: file }],
      symbols: ['first', 'second'].map((name, i) => ({ name, path: file, rank: 7 + i })),
    };
    await memory.rerank(root, 't', query, result);
    expect(result.symbols.map((s) => s.rank)).toEqual([7, 8]);
    return result.symbols[0].name;
  }
  expect(await lead('parcel handler')).toBe('second');
  expect(await lead('parcel first')).toBe('first');
  expect(await lead('other feature')).toBe('first');
  await fs.writeFile(path.join(root, file), 'changed');
  expect(await lead('parcel handler')).toBe('first');
});

it('merges overlapping ranges on one page without acknowledging an unsent page', () => {
  const tracker = new DeliveredSourceLines(),
    scope = JSON.stringify(['root', 't', 'workspace']);
  const entry = (index: number) => ({
    action: 'read',
    targetIndex: index,
    path: 'a.ts',
    format: 'slice',
    status: 'found',
    lines: [1, 2, 3].map((n) => ({ line: n + index, text: 'x'.repeat(250) })),
  });
  const batch = { action: 'read', results: [entry(0), entry(1)] };
  const out = tracker.suppress(scope, 'gn_context', batch);
  expect(out).toMatchObject({
    results: [
      entry(0),
      {
        targetIndex: 1,
        lines: [{ line: 4 }],
        repeatedSource: { ranges: [{ startLine: 2, endLine: 3 }] },
      },
    ],
  });
  expect(tracker.suppress(scope, 'gn_context', batch)).toEqual(out);
});

it.each(['full', 'symbol'])(
  'uses only delivered %s versions, including shifted and deleted lines',
  (format) => {
    const tracker = new DeliveredReadTracker();
    const args = {
      action: 'read',
      format,
      path: 'x',
      task_id: 't',
      ...(format === 'symbol' ? { symbol: 'process' } : {}),
    };
    function make(sha256: string, linesText: string) {
      const read = {
        ...args,
        status: 'found',
        linesText,
        provenance: { readMode: 'workspace', sha256 },
      };
      const key = tracker.key(args, read, 'root')!;
      const version = tracker.prepareDelta(key, read)!;
      return {
        version,
        commit() {
          version.delivered();
          tracker.delivered(key, undefined, undefined);
        },
      };
    }
    const first = make('a', '1|one\n2|two\n3|three');
    expect(make('b', '1|one\n2|three').version.delta).toBeUndefined();
    first.commit();
    const deletion = make('b', '1|one\n2|three');
    expect(deletion.version.delta).toMatchObject({
      linesText: '',
      repeatedSource: { baseSha256: 'a', removedLines: 1, unchangedSuffix: 1 },
    });
    deletion.commit();
    expect(make('c', '1|one\n2|new\n3|three').version.delta).toMatchObject({
      linesText: '2|new',
      repeatedSource: { baseSha256: 'b', removedLines: 0 },
    });
    tracker.reset('root', 't', 'workspace');
    expect(make('c', '1|one\n2|new\n3|three').version.delta).toBeUndefined();
  },
);

it('anchors a large file on nearby distinct terms instead of isolated hits', async () => {
  const root = await fixture();
  execFileSync('git', ['init', '-q'], { cwd: root });
  await fs.writeFile(
    path.join(root, 'mod.ts'),
    'function invoice() {}\n' + '\n'.repeat(500) + 'if(invoice) {\nreturn refund();\n}\n',
  );
  await fs.writeFile(
    path.join(root, 'strong.ts'),
    'const invoiceRefund = true;\n' + '\n'.repeat(500) + 'if(invoice) {\nreturn refund();\n}\n',
  );
  const result = await searchTaskFiles(root, 'invoice refund');
  expect(result.files.find((f) => f.path === 'mod.ts')?.anchorLine).toBe(503);
  expect(result.files.find((f) => f.path === 'strong.ts')?.anchorLine).toBe(1);
});
