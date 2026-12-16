// Usage: node scripts/context-replay.mjs <git-root> <completed.jsonl>
// Accept codex exec --json events or one gn_context argument object per line.
// For a standalone initial context request, add a local "expected" array
// with {path,startLine,endLine,symbolStartLine?,symbolEndLine?}. The replay
// reads up to 24 extra pages for rank diagnostics. Use independent tasks for
// these probes because reading cursors updates session evidence.
// This replays navigation against ONE current checkout. It never replays edits,
// commands, artifacts, checkpoints or data from a tool's response as commands.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const allowed = new Set(['read', 'context', 'find', 'symbol', 'auto']);
const argumentsFor = (event) => {
  if (!event || typeof event !== 'object') return;
  if (event.type === 'item.completed') {
    const item = event.item;
    return item?.type === 'mcp_tool_call' && item.tool === 'gn_context'
      ? item.arguments
      : undefined;
  }
  if (!event.type && event.action) return event;
};

function decode(response) {
  const text = response.content?.[0]?.text ?? '';
  if (response.isError) return { text, failed: true };
  try {
    const result = JSON.parse(text.split('\n---\n')[0]);
    return {
      text,
      result,
      failed:
        !result ||
        Boolean(result.error) ||
        result.status === 'error' ||
        Boolean(result.results?.some((item) => item.error || item.status === 'error')),
    };
  } catch {
    return { text, failed: true };
  }
}

// An optional expectation is local to replay. It never becomes a retrieval
// hint. Reconstruct the package order from its cursor, outside request timing.
const validRange = (s, e) => Number.isSafeInteger(s) && s > 0 && Number.isSafeInteger(e) && e >= s;
function sourceLines(rows) {
  const lines = [];
  for (const [index, row] of (rows ?? []).entries()) {
    if (!row || row.part || typeof row.path !== 'string' || typeof row.content !== 'string')
      continue;
    for (const text of row.content.split('\n')) {
      const m = /^(\d+): (.*)$/.exec(text);
      if (m && Number(m[1]) >= row.startLine && Number(m[1]) <= row.endLine)
        lines.push({ path: row.path, line: Number(m[1]), text: m[2], rank: index + 1 });
    }
  }
  return lines;
}
export function contextQuality(pages, expected) {
  if (
    !Array.isArray(expected) ||
    !expected.length ||
    expected.some(
      (e) =>
        !e ||
        typeof e.path !== 'string' ||
        !e.path ||
        !validRange(e.startLine, e.endLine) ||
        ((e.symbolStartLine !== undefined || e.symbolEndLine !== undefined) &&
          !validRange(e.symbolStartLine, e.symbolEndLine)),
    )
  )
    throw Error('Invalid local context expectations');
  const first = pages[0];
  const files = pages.flatMap((p) => p.files ?? []);
  const lines = sourceLines(first.excerpts);
  const candidates = sourceLines(pages.flatMap((p) => p.excerpts ?? []));
  const matches = (f) => expected.some((e) => e.path === f.path);
  const distance = (l) =>
    expected.reduce(
      (d, e) =>
        e.path !== l.path ? d : Math.min(d, Math.max(0, e.startLine - l.line, l.line - e.endLine)),
      Infinity,
    );
  const nearest = lines.reduce((d, l) => Math.min(d, distance(l)), Infinity);
  const file = files.findIndex(matches);
  return {
    fileHit: Boolean(first.files?.some(matches)),
    excerptHit: lines.some(matches),
    symbolHit: expected.some((e) => e.symbolStartLine !== undefined)
      ? lines.some((l) =>
          expected.some(
            (e) => e.path === l.path && e.symbolStartLine <= l.line && e.symbolEndLine >= l.line,
          ),
        )
      : null,
    directHit: nearest === 0,
    nearest: Number.isFinite(nearest) ? nearest : null,
    fileRank: file < 0 ? null : file + 1,
    excerptRank: candidates.find((l) => distance(l) === 0)?.rank ?? null,
    complete: !pages.at(-1).continuationCursor,
  };
}
export function duplicateEvidence(result, seen) {
  let repeatedBytes = 0,
    sourceBytes = 0;
  const evidence = sourceLines(result.excerpts);
  for (const item of result.results ?? [result]) {
    if (typeof item?.path !== 'string') continue;
    for (const entry of item.lines ?? []) {
      if (Number.isSafeInteger(entry?.line) && typeof entry.text === 'string' && !entry.part)
        evidence.push({ path: item.path, line: entry.line, text: entry.text });
    }
    if (typeof item.linesText === 'string')
      for (const entry of item.linesText.split('\n')) {
        const m = /^(\d+)\|(.*)$/.exec(entry);
        if (m) evidence.push({ path: item.path, line: Number(m[1]), text: m[2] });
      }
  }
  for (const { path, line, text } of evidence) {
    const digest = createHash('sha256')
      .update(JSON.stringify([path, line, text]))
      .digest('hex');
    const bytes = Buffer.byteLength(text);
    sourceBytes += bytes;
    if (seen.has(digest)) repeatedBytes += bytes;
    else if (seen.size < 10000) seen.add(digest);
  }
  return { sourceBytes, repeatedBytes };
}

export async function replay(events, call) {
  const sources = new Map();
  const steps = [];
  const tasks = new Map(),
    cursors = new Map();
  let skipped = 0,
    originalRepo;
  for await (const line of events) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    const args = argumentsFor(event);
    if (!args) continue;
    if (
      !allowed.has(args.action) ||
      args.request ||
      args.operations ||
      args.snapshot_id ||
      args.known_read_receipt ||
      args.expected_sha256 ||
      args.format === 'diff' ||
      args.decisions ||
      args.open_issues
    ) {
      skipped++;
      continue;
    }
    if (args.repo !== undefined) {
      originalRepo ??= args.repo;
      if (originalRepo !== args.repo) throw new Error('Use a single repository per replay.');
    }
    const task = args.task_id ?? '';
    if (!tasks.has(task)) tasks.set(task, 'replay-' + tasks.size);
    const task_id = tasks.get(task);
    const key = task_id + '/' + args.action;
    const incoming = event.type ? key + '/' + args.cursor : key;
    const request = { ...args, task_id };
    delete request.repo;
    const expected = request.expected;
    delete request.expected;
    if (expected !== undefined && (args.action !== 'context' || args.cursor))
      throw Error('Expectations require an initial context request.');
    // Previously issued cursors are not valid in a new MCP process.
    if (args.cursor) {
      if (!cursors.has(incoming)) {
        steps.push({ action: args.action, failed: true, missingCursor: true });
        continue;
      }
      request.cursor = cursors.get(incoming);
    }
    cursors.delete(incoming);
    const start = performance.now();
    const response = await call(request);
    const ms = performance.now() - start;
    const { result, text, failed } = decode(response);
    if (!failed && result.continuationCursor) {
      const prior = event.type
        ? decode(event.item.result ?? {}).result?.continuationCursor
        : undefined;
      if (!event.type || typeof prior === 'string') {
        const outgoing = task_id + '/' + result.action + (event.type ? '/' + prior : '');
        cursors.set(outgoing, result.continuationCursor);
      }
    }
    let quality;
    if (!failed && expected !== undefined) {
      const pages = [result];
      while (pages.at(-1).continuationCursor && pages.length < 25) {
        const next = decode(
          await call({
            action: 'context',
            task_id,
            cursor: pages.at(-1).continuationCursor,
            budget_bytes: 40000,
            token_budget: 10000,
          }),
        );
        if (next.failed) throw Error('Cannot verify candidate rank.');
        pages.push(next.result);
      }
      quality = contextQuality(pages, expected);
    }
    const scope = JSON.stringify([
      task_id,
      args.read_mode ??
        result?.graph?.readMode ??
        result?.readContext?.mode ??
        result?.provenance?.readMode ??
        'workspace',
    ]);
    if (!sources.has(scope)) sources.set(scope, new Set());
    steps.push({
      action: args.action,
      ...(quality ? { quality } : {}),
      ...(!failed && ['context', 'read'].includes(result.action)
        ? duplicateEvidence(result, sources.get(scope))
        : {}),
      failed,
      ms: Math.round(ms * 100) / 100,
      bytes: Buffer.byteLength(text),
      warnings: result?.warnings?.length ?? 0,
      reused: Boolean(
        result?.repeatedEvidence ||
        result?.repeatRead ||
        result?.repeatedSource ||
        result?.results?.some?.((item) => item?.repeatedSource),
      ),
      hasExcerpt: Boolean(result?.excerpts?.some?.((item) => item?.content)),
    });
  }
  return {
    steps,
    skipped,
    errors: steps.filter((s) => s.failed).length,
    bytes: steps.reduce((n, s) => n + (s.bytes ?? 0), 0),
    ms: steps.reduce((n, s) => n + (s.ms ?? 0), 0),
  };
}

export async function replayFile(
  root,
  file,
  entry = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url)),
) {
  const repo = await realpath(root);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  if ((await realpath(git('rev-parse', '--show-toplevel'))) !== repo)
    throw new Error('Expected a worktree root.');
  const client = new Client({ name: 'context-replay', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, 'mcp', '--project', repo],
    cwd: repo,
    stderr: 'ignore',
    env: Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(PATH|HOME|TMPDIR|TEMP|TMP|USERPROFILE|SystemRoot|ONTOINDEX_.+)$/.test(key),
      ),
    ),
  });
  const call = (name, args) =>
    client.callTool({ name, arguments: { ...args, repo } }, undefined, { timeout: 300000 });
  try {
    await client.connect(transport);
    const manage = async (args) => {
      const { result, failed } = decode(await call('manage', args));
      if (failed) throw new Error('Index check failed.');
      return result;
    };
    const ensure = () => manage({ action: 'ensure_fresh', autoAnalyze: true });
    let gate = await ensure();
    if (['queued', 'reused'].includes(gate.analysisSubmission?.status)) {
      const jobId = gate.analysisSubmission.jobId;
      if (!jobId) throw new Error('Missing analysis job.');
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const response = await manage({ action: 'analyze_job', jobId });
        const job = response.job ?? response.analysisJob ?? response;
        if (['queued', 'pending', 'running', 'starting'].includes(job.status)) continue;
        if (job.status !== 'complete' || job.exitCode !== 0) throw new Error('Indexing failed.');
        break;
      }
      gate = await ensure();
    }
    const head = git('rev-parse', 'HEAD');
    if (
      !head ||
      gate.indexedCommit !== head ||
      gate.headCommit !== head ||
      gate.isStale !== false ||
      gate.needsAnalysis ||
      gate.analysisJob?.status ||
      gate.runtimeHealth?.freshnessState !== 'clean' ||
      gate.runtimeHealth.degradedReason ||
      gate.analysisSubmission?.status !== 'not-needed'
    )
      throw new Error('Current trusted index required.');
    const input = createReadStream(file);
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      return { head, ...(await replay(lines, (args) => call('gn_context', args))) };
    } finally {
      lines.close();
      input.destroy();
    }
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw new Error();
    const report = await replayFile(process.argv[2], process.argv[3]);
    console.log(JSON.stringify(report));
    if (!report.steps.length || report.errors) process.exitCode = 1;
  } catch {
    console.error(
      'Replay failed. Check the build, checkout, index and completed single-repository JSONL input.',
    );
    process.exitCode = 2;
  }
}
