import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { contextStore } from '../../../src/mcp/super/context-store.js';

const home = process.env.HOME;
let temp: string;
afterEach(async () => {
  vi.restoreAllMocks();
  process.env.HOME = home;
  if (temp) await fs.rm(temp, { recursive: true, force: true });
});

describe('task artifact store', () => {
  it.runIf(process.env.ONTOINDEX_ARTIFACTS_V2 === '1')(
    'segments stored material and ranks search matches against the task',
    async () => {
      temp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-test-'));
      process.env.HOME = temp;
      await contextStore(
        temp,
        'session\0task\0workspace',
        {
          op: 'put',
          id: 'log',
          text: 'error database unavailable\n  at connect\nPASS login test\nfunction retry() {\n}\n{ "result": 1 }',
        },
        4000,
      );
      const segments = await contextStore(
        temp,
        'session\0task\0workspace',
        {
          op: 'analyze',
          id: 'log',
          operation: 'segments',
        },
        4000,
      );
      expect(segments.segments).toEqual([
        { kind: 'error', startLine: 1, endLine: 2 },
        { kind: 'test', startLine: 3, endLine: 3 },
        { kind: 'code', startLine: 4, endLine: 5 },
        { kind: 'json', startLine: 6, endLine: 6 },
      ]);
      await contextStore(
        temp,
        'session\0task\0workspace',
        {
          op: 'put',
          id: 'other',
          text: 'error database login',
        },
        4000,
      );
      const result = await contextStore(
        temp,
        'session\0task\0workspace',
        {
          op: 'search',
          query: 'error',
          task_query: 'login',
        },
        4000,
      );
      expect((result.matches as Array<{ id: string }>)[0].id).toBe('other');
      expect(
        (
          await contextStore(
            temp,
            'other\0task\0workspace',
            {
              op: 'search',
              query: 'error',
              task_query: 'login',
            },
            4000,
          )
        ).matches,
      ).toEqual([]);
    },
  );
  it.runIf(process.env.ONTOINDEX_ARTIFACTS_V2 !== '1')(
    'keeps new segment analysis disabled by default',
    async () => {
      temp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-test-'));
      process.env.HOME = temp;
      await contextStore(temp, 'task', { op: 'put', id: 'log', text: 'error' }, 4000);
      await expect(
        contextStore(
          temp,
          'task',
          { op: 'analyze', id: 'log', operation: 'segments', field: 'message' },
          4000,
        ),
      ).rejects.toThrow('Unknown analysis operation');
    },
  );
  it('explains how to enable SQLite before creating storage when the module is unavailable', async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-test-'));
    process.env.HOME = temp;
    vi.spyOn(process, 'getBuiltinModule').mockReturnValueOnce(undefined);
    await expect(contextStore(temp, 'task', { op: 'list' }, 4000)).rejects.toThrow(
      /node:sqlite.*--experimental-sqlite/,
    );
    expect(await fs.readdir(temp)).toEqual([]);
  });

  it('isolates tasks and repositories, indexes lines, and deletes', async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-test-'));
    process.env.HOME = temp;
    const repo = path.join(temp, 'repo');
    const other = path.join(temp, 'other');
    await fs.mkdir(repo);
    await fs.mkdir(other);
    await contextStore(
      repo,
      'task',
      { op: 'put', id: 'one', text: 'first\nerror apple\nlast' },
      4000,
    );
    await contextStore(repo, 'task', { op: 'put', id: 'two', text: 'error banana' }, 4000);
    const found = await contextStore(
      repo,
      'task',
      { op: 'search', query: 'error', ids: ['one'] },
      4000,
    );
    expect(found.matches).toMatchObject([{ id: 'one', line: 2, text: 'error apple' }]);
    expect(
      (await contextStore(repo, 'other', { op: 'search', query: 'error' }, 4000)).matches,
    ).toEqual([]);
    expect(
      await contextStore(repo, 'task', { op: 'read', id: 'one', line: 2, context: 1 }, 4000),
    ).toMatchObject({ rows: [{ line: 1 }, { line: 2, text: 'error apple' }, { line: 3 }] });
    await contextStore(repo, 'task', { op: 'put', id: 'three', text: 'first\nother' }, 4000);
    await contextStore(repo, 'task', { op: 'put', id: 'four', text: 'other\nfirst' }, 4000);
    expect(
      await contextStore(repo, 'task', { op: 'common', ids: ['one', 'three', 'four'] }, 4000),
    ).toMatchObject({ matches: [{ text: 'first', lines: [1, 1, 2] }] });
    await expect(
      contextStore(repo, 'task', { op: 'search', ids: ['missing'], query: 'error' }, 4000),
    ).rejects.toThrow('not found');
    expect((await contextStore(other, 'task', { op: 'list' }, 4000)).artifacts).toEqual([]);
    await contextStore(repo, 'task', { op: 'delete', id: 'one' }, 4000);
    expect(
      (await contextStore(repo, 'task', { op: 'search', query: 'apple' }, 4000)).matches,
    ).toEqual([]);
    await expect(
      contextStore(repo, 'task', { op: 'put', path: '../outside' }, 4000),
    ).rejects.toThrow();
  });
  it('analyzes structured records without executing code and reports limits', async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-test-'));
    process.env.HOME = temp;
    await contextStore(
      temp,
      'task',
      {
        op: 'put',
        id: 'data',
        text: JSON.stringify([
          { kind: 'a', n: 1 },
          { kind: 'b', n: 3 },
          { kind: 'a', n: 5 },
        ]),
      },
      4000,
    );
    expect(
      await contextStore(
        temp,
        'task',
        { op: 'analyze', id: 'data', operation: 'group', field: 'kind' },
        4000,
      ),
    ).toMatchObject({
      groups: [
        { value: 'a', count: 2 },
        { value: 'b', count: 1 },
      ],
    });
    expect(
      await contextStore(
        temp,
        'task',
        { op: 'analyze', id: 'data', operation: 'filter', field: 'n', value: 3 },
        4000,
      ),
    ).toMatchObject({ count: 1, rows: [{ n: 3 }] });
    expect(
      await contextStore(
        temp,
        'task',
        { op: 'analyze', id: 'data', operation: 'project', fields: ['n'], limit: 1 },
        4000,
      ),
    ).toMatchObject({ complete: false, rows: [{ n: 1 }] });
    await expect(
      contextStore(temp, 'task', { op: 'analyze', id: 'data', operation: 'eval' }, 4000),
    ).rejects.toThrow();
    await contextStore(
      temp,
      'task',
      { op: 'put', id: 'csv', text: 'name,value\n"a,b",1\nother,2' },
      4000,
    );
    expect(
      await contextStore(
        temp,
        'task',
        { op: 'analyze', id: 'csv', operation: 'filter', field: 'name', value: 'a,b' },
        4000,
      ),
    ).toMatchObject({ count: 1, rows: [{ name: 'a,b', value: '1' }] });
    await contextStore(temp, 'task', { op: 'put', id: 'xml', text: '<broken,xml>' }, 4000);
    await expect(
      contextStore(temp, 'task', { op: 'analyze', id: 'xml', operation: 'schema' }, 4000),
    ).rejects.toThrow('XML');
    await contextStore(
      temp,
      'task',
      {
        op: 'put',
        id: 'xml',
        text: '<rows><row><name>A &amp; B</name><count>2</count></row><row><name>C</name><count>3</count></row></rows>',
      },
      4000,
    );
    expect(
      await contextStore(
        temp,
        'task',
        { op: 'analyze', id: 'xml', operation: 'filter', field: 'name', value: 'A & B' },
        4000,
      ),
    ).toMatchObject({ count: 1, rows: [{ name: 'A & B', count: '2' }] });
    await contextStore(
      temp,
      'task',
      {
        op: 'put',
        id: 'xml',
        text: '<!DOCTYPE rows [<!ENTITY x SYSTEM "file:///etc/passwd">]><rows><row><name>&x;</name></row></rows>',
      },
      4000,
    );
    await expect(
      contextStore(temp, 'task', { op: 'analyze', id: 'xml', operation: 'schema' }, 4000),
    ).rejects.toThrow('XML');
  });
  it('filters and projects or groups in one pass, and discovers task-scoped sources', async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-test-'));
    process.env.HOME = temp;
    await fs.writeFile(
      path.join(temp, 'data.json'),
      JSON.stringify([
        { kind: 'a', n: 1 },
        { kind: 'b', n: 2 },
        { kind: 'a', n: 3 },
      ]),
    );
    await fs.writeFile(
      path.join(temp, 'log.txt'),
      'start\nERROR: failed\nWARN: retry\nERROR: failed\n',
    );
    await contextStore(temp, 'task\0workspace', { op: 'put', id: 'data', path: 'data.json' }, 4000);
    await contextStore(temp, 'task\0workspace', { op: 'put', id: 'log', path: 'log.txt' }, 4000);
    const query = (args: object) =>
      contextStore(
        temp,
        'task\0workspace',
        { op: 'analyze', id: 'data', operation: 'query', ...args },
        4000,
      );
    expect(
      await query({ where: { field: 'kind', value: 'a' }, fields: ['n'], limit: 1 }),
    ).toMatchObject({ scanned: 3, count: 2, rows: [{ n: 1 }], complete: false });
    expect(await query({ where: { field: 'kind', value: 'a' }, group_by: 'kind' })).toMatchObject({
      scanned: 3,
      count: 2,
      groups: [{ value: 'a', count: 2 }],
      complete: true,
    });
    await expect(query({ where: { field: 'kind' } })).rejects.toThrow('where');
    await expect(query({ fields: ['n'], group_by: 'kind' })).rejects.toThrow('group_by');
    expect(
      await contextStore(
        temp,
        'task\0workspace',
        { op: 'analyze', id: 'log', operation: 'diagnostics' },
        4000,
      ),
    ).toMatchObject({
      count: 3,
      groups: expect.arrayContaining([
        expect.objectContaining({
          severity: 'error',
          message: 'failed',
          count: 2,
          samples: [expect.objectContaining({ line: 2 }), expect.objectContaining({ line: 4 })],
        }),
      ]),
    });
    expect(
      await contextStore(
        temp,
        'task\0workspace',
        { op: 'read', id: 'log', line: 4, context: 0 },
        4000,
      ),
    ).toMatchObject({ rows: [{ line: 4, text: 'ERROR: failed' }] });
    expect(
      await contextStore(temp, 'task\0workspace', { op: 'discover', source_prefix: 'data' }, 4000),
    ).toMatchObject({
      artifacts: [
        {
          id: 'data',
          source: 'data.json',
          metadata: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
        },
      ],
    });
    expect(
      await contextStore(
        temp,
        'task\0workspace',
        { op: 'search', query: 'failed', source_prefix: 'log' },
        4000,
      ),
    ).toMatchObject({
      matches: expect.arrayContaining([
        expect.objectContaining({
          id: 'log',
          source: 'log.txt',
          line: 2,
          metadata: { sha256: expect.any(String) },
        }),
      ]),
    });
    expect(
      (await contextStore(temp, 'task\0committed', { op: 'discover' }, 4000)).artifacts,
    ).toEqual([]);
    expect(
      (await contextStore(temp, 'other\0workspace', { op: 'search', query: 'failed' }, 4000))
        .matches,
    ).toEqual([]);
    await contextStore(
      temp,
      'task\0workspace',
      { op: 'put', id: 'partial', text: 'x'.repeat(5000) },
      4000,
    );
    expect(
      await contextStore(
        temp,
        'task\0workspace',
        { op: 'search', query: 'failed', ids: ['log'] },
        4000,
      ),
    ).toMatchObject({ complete: true, warnings: [] });
    expect(
      await contextStore(temp, 'task\0workspace', { op: 'search', query: 'failed' }, 4000),
    ).toMatchObject({ complete: false, warnings: [expect.any(String)] });
  });
  it('rejects sensitive paths, private keys, and insufficient disk space', async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-test-'));
    process.env.HOME = temp;
    for (const sensitive of [
      '.env.local',
      '.git/config',
      'config/credentials.json',
      'id_rsa',
      'cert.pem',
    ])
      await expect(
        contextStore(temp, 'task', { op: 'put', path: sensitive }, 4000),
      ).rejects.toThrow('Sensitive');
    await expect(
      contextStore(temp, 'task', { op: 'put', text: '-----BEGIN PRIVATE KEY-----\nsecret' }, 4000),
    ).rejects.toThrow('Private key');
    vi.spyOn(fs, 'statfs').mockResolvedValue({ bavail: 1, bsize: 4096 } as never);
    await expect(contextStore(temp, 'task', { op: 'put', text: 'safe' }, 4000)).rejects.toThrow(
      'Insufficient disk space',
    );
  });
  it('analyzes a JSON array with 50000 records and more than 20 MiB', async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-test-'));
    process.env.HOME = temp;
    const text = JSON.stringify(
      Array.from({ length: 50000 }, (_, i) => ({
        kind: i % 2 ? 'odd' : 'even',
        value: i === 49999 ? 1000000 : 1,
        padding: 'x'.repeat(410),
      })),
    );
    expect(Buffer.byteLength(text)).toBeGreaterThan(20 * 1024 * 1024);
    await contextStore(temp, 'task', { op: 'put', id: 'big', text }, 4000);
    const analyze = (operation: string, extra = {}) =>
      contextStore(temp, 'task', { op: 'analyze', id: 'big', operation, ...extra }, 4000);
    expect(await analyze('count')).toMatchObject({ count: 50000 });
    expect(await analyze('schema')).toMatchObject({
      count: 50000,
      fields: expect.arrayContaining([{ name: 'kind', types: ['string'], present: 50000 }]),
    });
    expect(await analyze('filter', { field: 'kind', value: 'odd', limit: 1 })).toMatchObject({
      count: 25000,
      rows: [{ kind: 'odd' }],
    });
    expect(await analyze('group', { field: 'kind' })).toMatchObject({
      count: 50000,
      groups: [
        { value: 'even', count: 25000 },
        { value: 'odd', count: 25000 },
      ],
    });
    expect(await analyze('project', { fields: ['value'], limit: 1 })).toMatchObject({
      count: 50000,
      rows: [{ value: 1 }],
    });
    expect(
      await analyze('query', {
        where: { field: 'value', value: 1000000 },
        fields: ['kind', 'value'],
      }),
    ).toMatchObject({ scanned: 50000, count: 1, rows: [{ kind: 'odd', value: 1000000 }] });
    expect(await analyze('anomaly', { field: 'value' })).toMatchObject({
      count: 1,
      rows: [{ value: 1000000 }],
    });
  }, 30000);
  it('ingests a large capture and preserves command outcome and source', async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-test-'));
    process.env.HOME = temp;
    const uuid = randomUUID();
    const capture = `capture:${uuid}`;
    const dir = path.join(
      process.platform === 'win32' ? os.tmpdir() : '/tmp',
      `ontoindex-capture-${uuid}`,
    );
    await fs.mkdir(dir, { mode: 0o700 });
    try {
      await fs.writeFile(path.join(dir, 'repo'), await fs.realpath(temp), { mode: 0o600 });
      await fs.writeFile(
        path.join(dir, 'outcome.json'),
        JSON.stringify({ exitCode: 2, signal: null, omittedBytes: 4, logError: 'disk' }),
        { mode: 0o600 },
      );
      await fs.writeFile(path.join(dir, 'output.log'), 'error\n' + 'x'.repeat(21 * 1024 * 1024), {
        mode: 0o600,
      });
      const result = await contextStore(
        temp,
        'task',
        { op: 'put', id: 'large', path: capture },
        4000,
      );
      expect(result).toMatchObject({
        source: capture,
        complete: false,
        metadata: { outcome: { exitCode: 2, omittedBytes: 4, logError: 'disk' } },
      });
      expect(
        await contextStore(temp, 'task', { op: 'search', query: 'error' }, 4000),
      ).toMatchObject({ complete: false, matches: [{ line: 1 }] });
      expect(await contextStore(temp, 'task', { op: 'list' }, 4000)).toMatchObject({
        artifacts: [{ id: 'large', complete: false, warnings: [expect.any(String)] }],
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
