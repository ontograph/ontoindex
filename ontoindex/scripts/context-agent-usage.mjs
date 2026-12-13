// Read one completed 'codex exec --json' stream. Never emit prompts, paths, command text or tool replies.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const bytes = (value) => Buffer.byteLength(value, 'utf8');
const number = (value) => Number.isSafeInteger(value) && value >= 0;
const usageKeys = {
  inputTokens: 'input_tokens',
  cachedInputTokens: 'cached_input_tokens',
  cacheWriteInputTokens: 'cache_write_input_tokens',
  outputTokens: 'output_tokens',
  reasoningOutputTokens: 'reasoning_output_tokens',
};
function searchKey(item) {
  const { tool, server, arguments: args } = item;
  if (!args || typeof args !== 'object') return;
  if (tool === 'gn_context') {
    if (
      !['context', 'find', 'auto'].includes(args.action) ||
      args.cursor ||
      !(args.query || args.pattern || args.patterns)
    )
      return;
  } else if (!['search', 'ctx_search', 'ctx_compose'].includes(tool) || args.cursor) return;
  const selectors = Object.keys(args)
    .sort()
    .filter(
      (key) =>
        ![
          'task_id',
          'budget_bytes',
          'response_budget_bytes',
          'token_budget',
          'task_budget_tokens',
        ].includes(key),
    )
    .map((key) => [key, args[key]]);
  return createHash('sha256')
    .update(JSON.stringify([server, tool, selectors]))
    .digest('hex');
}

/** A turn's cached input is included in its input, and reasoning in its output.
 * Never add either twice or infer a subscription price from a usage event. */
export async function collectAgentUsage(lines) {
  const counters = {
    completedTurns: 0,
    failedTurns: 0,
    mcpCalls: 0,
    mcpErrors: 0,
    mcpTextBytes: 0,
    mcpErrorBytes: 0,
    commandCalls: 0,
    commandErrors: 0,
    commandUnknownExit: 0,
    commandOutputBytes: 0,
    searches: 0,
    repeatedSearches: 0,
    editsAfterFailedCommand: 0,
  };
  const searches = new Set();
  const totals = Object.fromEntries(Object.keys(usageKeys).map((key) => [key, 0]));
  let active = false,
    threadSeen = false,
    failedSinceEdit = false,
    lineNumber = 0;
  let mcpBytesKnown = true,
    commandBytesKnown = true;
  let capturedRawBytes = 0,
    capturedReturnedBytes = 0,
    captureMeasurements = 0;
  for await (const line of lines) {
    lineNumber++;
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw Error('Invalid event JSON at line ' + lineNumber);
    }
    if (typeof event?.type !== 'string') throw Error('Missing event type at line ' + lineNumber);
    if (event.type === 'thread.started') {
      if (threadSeen || active || counters.completedTurns || counters.failedTurns)
        throw Error('Expected one agent run per stream.');
      threadSeen = true;
    } else if (event.type === 'turn.started') {
      if (active) throw Error('Overlapping turns at line ' + lineNumber);
      active = true;
    } else if (event.type === 'turn.completed' || event.type === 'turn.failed') {
      if (!active) throw Error('Unmatched turn end at line ' + lineNumber);
      active = false;
      if (event.type === 'turn.failed') {
        counters.failedTurns++;
        continue;
      }
      counters.completedTurns++;
      for (const [key, field] of Object.entries(usageKeys)) {
        const observed = event.usage?.[field];
        if (number(observed) && totals[key] !== null && number(totals[key] + observed))
          totals[key] += observed;
        else totals[key] = null;
      }
    } else if (event.type === 'item.completed') {
      if (!active) throw Error('Item outside a turn at line ' + lineNumber);
      const item = event.item;
      if (item?.type === 'mcp_tool_call') {
        counters.mcpCalls++;
        if (item.error || item.status === 'failed' || item.result?.isError || item.result?.is_error)
          counters.mcpErrors++;
        if (typeof item.error?.message === 'string')
          counters.mcpErrorBytes += bytes(item.error.message);
        if (item.result == null && item.error) continue; // Transport failure has no MCP content blocks.
        if (!Array.isArray(item.result?.content)) mcpBytesKnown = false;
        else
          for (const part of item.result.content) {
            if (part.type === 'text' && typeof part.text === 'string')
              counters.mcpTextBytes += bytes(part.text);
          }
        const key = searchKey(item);
        if (key) {
          counters.searches++;
          if (searches.has(key)) counters.repeatedSearches++;
          searches.add(key);
        }
      } else if (item?.type === 'command_execution') {
        counters.commandCalls++;
        if (typeof item.aggregated_output === 'string') {
          counters.commandOutputBytes += bytes(item.aggregated_output);
          for (const match of item.aggregated_output.matchAll(
            /^capture stats: (\{[^\n]*\})\s*$/gm,
          )) {
            try {
              const stats = JSON.parse(match[1]);
              if (number(stats.rawBytes) && number(stats.returnedBytes)) {
                capturedRawBytes += stats.rawBytes;
                capturedReturnedBytes += stats.returnedBytes;
                captureMeasurements++;
              }
            } catch {
              /* Ignore malformed optional metadata. */
            }
          }
        } else commandBytesKnown = false;
        if (!Number.isInteger(item.exit_code)) counters.commandUnknownExit++;
        if (
          item.status === 'failed' ||
          (Number.isInteger(item.exit_code) && item.exit_code !== 0)
        ) {
          counters.commandErrors++;
          failedSinceEdit = true;
        }
      } else if (item?.type === 'file_change' && item.status === 'completed' && failedSinceEdit) {
        counters.editsAfterFailedCommand++;
        failedSinceEdit = false;
      }
    }
  }
  if (!mcpBytesKnown) counters.mcpTextBytes = null;
  if (!commandBytesKnown) counters.commandOutputBytes = null;
  const complete = !active && !counters.failedTurns && counters.completedTurns > 0;
  if (!complete) for (const key of Object.keys(totals)) totals[key] = null;
  const { inputTokens, cachedInputTokens, outputTokens } = totals;
  return {
    ...counters,
    ...totals,
    complete,
    captureMeasurements,
    capturedRawBytes: captureMeasurements ? capturedRawBytes : null,
    capturedReturnedBytes: captureMeasurements ? capturedReturnedBytes : null,
    captureScope: 'reported capture records only; not all command output',
    usageComplete: complete && number(inputTokens) && number(outputTokens),
    uncachedInputTokens:
      number(inputTokens) && number(cachedInputTokens) && cachedInputTokens <= inputTokens
        ? inputTokens - cachedInputTokens
        : null,
  };
}

/** Execute without a shell. The time utility measures the helper and its command tree. */
async function measureCommand(sidecar, command) {
  if (!command.length) throw Error('Expected a command after --.');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'context-measure-'));
  const timing = path.join(dir, 'time');
  const statusPath = path.join(dir, 'status');
  const started = process.hrtime.bigint();
  try {
    const timeArgs = [
      process.platform === 'darwin' ? '-l' : '-v',
      '-o',
      timing,
      process.execPath,
      process.argv[1],
      '--measure-child',
      statusPath,
      '--',
      ...command,
    ];
    const result = await run('/usr/bin/time', timeArgs);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    let status = null,
      report = '';
    try {
      status = JSON.parse(await readFile(statusPath, 'utf8'));
    } catch {
      /* helper did not complete */
    }
    try {
      report = await readFile(timing, 'utf8');
    } catch {
      /* time unavailable */
    }
    const value = (regex) => {
      const match = report.match(regex);
      return match ? Number(match[1]) : null;
    };
    const userSeconds =
      process.platform === 'darwin'
        ? value(/([\d.]+) user/)
        : value(/User time \(seconds\):\s*([\d.]+)/);
    const systemSeconds =
      process.platform === 'darwin'
        ? value(/([\d.]+) sys/)
        : value(/System time \(seconds\):\s*([\d.]+)/);
    const rss =
      process.platform === 'darwin'
        ? value(/(\d+)\s+maximum resident set size/)
        : value(/Maximum resident set size \(kbytes\):\s*(\d+)/);
    await writeFile(
      sidecar,
      JSON.stringify(
        {
          version: 1,
          scope:
            'time utility child process tree, including measurement helper; wall time includes utility startup',
          wallMs: elapsedMs,
          userCpuMs: userSeconds === null ? null : userSeconds * 1000,
          systemCpuMs: systemSeconds === null ? null : systemSeconds * 1000,
          peakRssBytes: rss === null ? null : rss * (process.platform === 'darwin' ? 1 : 1024),
          exitCode: status?.exitCode ?? null,
          signal: status?.signal ?? result.signal ?? null,
          measurementComplete:
            Boolean(status) && userSeconds !== null && systemSeconds !== null && rss !== null,
        },
        null,
        2,
      ) + '\n',
    );
    return status ?? result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function run(file, args) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: 'inherit' });
    child.once('error', () => resolve({ exitCode: null, signal: null }));
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
  });
}

function propagateStatus(status) {
  if (status.signal) process.kill(process.pid, status.signal);
  else process.exitCode = status.exitCode ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === '--measure-child') {
      if (process.argv[4] !== '--' || !process.argv[5]) throw Error('Expected command.');
      const status = await run(process.argv[5], process.argv.slice(6));
      await writeFile(process.argv[3], JSON.stringify(status));
      process.exitCode =
        status.exitCode ?? (status.signal ? 128 + (os.constants.signals[status.signal] ?? 1) : 1);
    } else if (process.argv[2] === '--measure') {
      if (!process.argv[3] || process.argv[4] !== '--')
        throw Error('Expected --measure sidecar.json -- command.');
      propagateStatus(await measureCommand(process.argv[3], process.argv.slice(5)));
    } else {
      if (process.argv.length !== 3) throw Error('Expected a single JSONL file or - for stdin.');
      const input = process.argv[2] === '-' ? process.stdin : createReadStream(process.argv[2]);
      const result = await collectAgentUsage(createInterface({ input, crlfDelay: Infinity }));
      console.log(JSON.stringify(result));
      if (!result.usageComplete) process.exitCode = 2;
    }
  } catch (error) {
    console.error(
      'Cannot process the agent event stream. Provide a single complete Codex JSONL run.',
    );
    process.exitCode = 1;
  }
}
