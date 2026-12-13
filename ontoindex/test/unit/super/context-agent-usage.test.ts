import { describe, expect, it } from 'vitest';
import { collectAgentUsage } from '../../../scripts/context-agent-usage.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const start = { type: 'turn.started' };
const finish = {
  type: 'turn.completed',
  usage: {
    input_tokens: 100,
    cached_input_tokens: 70,
    output_tokens: 11,
    reasoning_output_tokens: 5,
  },
};
const event = (item: object) => ({ type: 'item.completed', item });
const collect = (...items: object[]) =>
  collectAgentUsage(items.map((item) => JSON.stringify(item)));

describe('agent metrics from completed Codex event streams', () => {
  it('sums turn usage without adding cache or reasoning twice, keeps outputs private and counts retries', async () => {
    const command = { type: 'command_execution', exit_code: 3, aggregated_output: 'ёж' };
    const search = {
      type: 'mcp_tool_call',
      server: 'local',
      tool: 'gn_context',
      arguments: { action: 'find', pattern: 'PRIVATE' },
      result: { content: [{ type: 'text', text: '界' }] },
    };
    const result = await collect(
      start,
      { type: 'item.started', item: command },
      event(command),
      event({ type: 'file_change', status: 'completed' }),
      event(search),
      event({ ...search, arguments: { pattern: 'PRIVATE', action: 'find', token_budget: 500 } }),
      event({ ...search, arguments: { action: 'find', cursor: 'next' } }),
      finish,
      start,
      finish,
    );
    expect(result).toMatchObject({
      complete: true,
      usageComplete: true,
      inputTokens: 200,
      cachedInputTokens: 140,
      uncachedInputTokens: 60,
      outputTokens: 22,
      reasoningOutputTokens: 10,
      cacheWriteInputTokens: null,
      mcpCalls: 3,
      mcpTextBytes: 9,
      searches: 2,
      repeatedSearches: 1,
      commandCalls: 1,
      commandOutputBytes: 4,
      commandErrors: 1,
      editsAfterFailedCommand: 1,
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });

  it('keeps transport failures separate from returned content and marks missing measurements', async () => {
    const result = await collect(
      start,
      event({ type: 'mcp_tool_call', error: { message: 'denied' }, result: null }),
      event({ type: 'command_execution' }),
      { type: 'turn.completed', usage: { input_tokens: 80 } },
    );
    expect(result).toMatchObject({
      mcpErrors: 1,
      mcpErrorBytes: 6,
      mcpTextBytes: 0,
      commandUnknownExit: 1,
      commandOutputBytes: null,
      usageComplete: false,
      outputTokens: null,
      cachedInputTokens: null,
      uncachedInputTokens: null,
    });
  });

  it('rejects mixed streams and avoids crediting incomplete usage or exposing malformed input', async () => {
    for (const events of [[start, finish, start], [start, { type: 'turn.failed' }], []]) {
      expect(await collect(...events)).toMatchObject({ usageComplete: false, inputTokens: null });
    }
    await expect(collect(start, finish, finish)).rejects.toThrow('Unmatched');
    await expect(collectAgentUsage(['SECRET'])).rejects.toThrow(/^Invalid event JSON at line 1$/);
  });

  it('counts only capture records that report both raw and returned bytes', async () => {
    const result = await collect(
      start,
      event({
        type: 'command_execution',
        exit_code: 0,
        aggregated_output:
          'capture stats: {"rawBytes":900,"returnedBytes":90}\ncapture stats: {"rawBytes":7}\n',
      }),
      finish,
    );
    expect(result).toMatchObject({
      captureMeasurements: 1,
      capturedRawBytes: 900,
      capturedReturnedBytes: 90,
    });
    expect((await collect(start, finish)).capturedRawBytes).toBeNull();
  });

  it('records command resources without a shell and preserves exit and signal', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'context-measure-test-'));
    try {
      const script = path.resolve('scripts/context-agent-usage.mjs');
      const sidecar = path.join(dir, 'resource.json');
      const call = (program: string) =>
        spawnSync(
          process.execPath,
          [script, '--measure', sidecar, '--', process.execPath, '-e', program],
          { encoding: 'utf8' },
        );
      const failed = call('process.exit(7)');
      expect(failed.status).toBe(7);
      const data = JSON.parse(readFileSync(sidecar, 'utf8'));
      expect(data).toMatchObject({ exitCode: 7, signal: null, measurementComplete: true });
      expect(data.wallMs).toBeGreaterThan(0);
      expect(data.peakRssBytes).toBeGreaterThan(0);
      expect(data.scope).toContain('including measurement helper');
      const signalled = call("process.kill(process.pid, 'SIGTERM')");
      expect(signalled.signal).toBe('SIGTERM');
      expect(JSON.parse(readFileSync(sidecar, 'utf8'))).toMatchObject({
        exitCode: null,
        signal: 'SIGTERM',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
