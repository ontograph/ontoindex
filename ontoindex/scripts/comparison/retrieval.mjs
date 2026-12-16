import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  DEFAULT_INHERITED_ENV_VARS,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';

const exec = promisify(execFile);
const defaults = {
  maxPages: 20,
  initialBytes: 16000,
  initialTokens: 2000,
  pageBytes: 40000,
  pageTokens: 10000,
  timeoutMs: 300000,
  withEmbeddings: true,
};
class MeasurementError extends Error {}
const check = (condition, message) => {
  if (!condition) throw new MeasurementError(message);
};

function options(policy = {}) {
  const p = { ...defaults, ...policy };
  check(Number.isSafeInteger(p.maxPages) && p.maxPages > 0, 'Invalid maxPages');
  check(
    Number.isSafeInteger(p.initialBytes) &&
      p.initialBytes > 0 &&
      Number.isSafeInteger(p.initialTokens) &&
      p.initialTokens > 0,
    'Invalid initial budget',
  );
  check(
    Number.isSafeInteger(p.pageBytes) &&
      p.pageBytes > 0 &&
      Number.isSafeInteger(p.pageTokens) &&
      p.pageTokens > 0,
    'Invalid page budget',
  );
  check(Number.isSafeInteger(p.timeoutMs) && p.timeoutMs > 0, 'Invalid timeoutMs');
  check(typeof p.withEmbeddings === 'boolean', 'Invalid withEmbeddings');
  check(
    p.requireModelLoad === undefined || typeof p.requireModelLoad === 'boolean',
    'Invalid requireModelLoad',
  );
  check(
    p.requireLeanRanking === undefined || typeof p.requireLeanRanking === 'boolean',
    'Invalid requireLeanRanking',
  );
  if (p.withEmbeddings)
    check(typeof p.model === 'string' && p.model.length > 0, 'Embedding model hash is required');
  return p;
}

function transport(config, repo) {
  check(
    config && typeof config.command === 'string' && Array.isArray(config.args),
    'Invalid MCP command',
  );
  const env = {
    ...Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map((key) => [key, undefined])),
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: process.env.HOME || '/tmp',
    TMPDIR: process.env.TMPDIR || '/tmp',
    ...config.env,
  };
  return new StdioClientTransport({
    command: config.command,
    args: config.args.map((a) => a.replaceAll('{repo}', repo)),
    cwd: repo,
    env,
    stderr: 'pipe',
  });
}

async function connect(config, repo, timeoutMs) {
  const client = new Client({ name: 'ontoindex-comparison', version: '1.0.0' });
  const tr = transport(config, repo);
  const marker = Buffer.from('Embedding model loaded');
  let matched = 0,
    modelLoaded = false;
  tr.stderr?.on('data', (chunk) => {
    for (const byte of chunk) {
      if (byte === marker[matched]) matched++;
      else matched = byte === marker[0] ? 1 : 0;
      if (matched === marker.length) {
        modelLoaded = true;
        matched = 0;
      }
    }
  });
  let timer;
  try {
    await Promise.race([
      client.connect(tr, { timeout: timeoutMs }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('MCP handshake timed out')), timeoutMs);
      }),
    ]);
    return { client, tr, modelLoaded: () => modelLoaded };
  } catch {
    await client.close().catch(() => {});
    throw new MeasurementError('MCP connection or handshake failed');
  } finally {
    clearTimeout(timer);
  }
}

async function call(client, name, args, timeoutMs, json = true) {
  const started = performance.now();
  let result;
  try {
    result = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
  } catch {
    throw new MeasurementError(`${name} call failed or timed out`);
  }
  const ms = performance.now() - started;
  const wire = (result.content || [])
    .filter((x) => x.type === 'text')
    .map((x) => x.text)
    .join('\n');
  check(!result.isError, `${name} returned a tool error`);
  check(wire.length > 0, `${name} returned no text`);
  let body;
  if (json) {
    try {
      body = JSON.parse(wire.split('\n---\n')[0]);
    } catch {
      throw new MeasurementError(`${name} returned invalid JSON`);
    }
    check(body && typeof body === 'object' && !body.error, `${name} returned an error`);
  } else {
    try {
      body = JSON.parse(wire);
    } catch {
      body = wire;
    }
    check(!(body && typeof body === 'object' && body.error), `${name} returned an error`);
    check(!/^\s*(error|failed|fatal)\s*[:\-]/i.test(wire), `${name} returned an error`);
  }
  return { body, wire, ms };
}

async function gate(client, repo, p) {
  const head = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
  const { body: g } = await call(
    client,
    'manage',
    { action: 'ensure_fresh', repo, autoAnalyze: false, withEmbeddings: p.withEmbeddings },
    p.timeoutMs,
  );
  check(
    typeof g.repoPath === 'string' && (await realpath(g.repoPath)) === (await realpath(repo)),
    'Index repository path does not match',
  );
  check(
    head && g.indexedCommit === head && g.headCommit === head && g.isStale === false,
    'Index HEAD is missing or stale',
  );
  check(
    g.runtimeHealth?.freshnessState === 'clean' &&
      !g.runtimeHealth?.degradedReason &&
      !g.needsAnalysis,
    'Index health is not clean',
  );
  check(
    ['not-needed', 'not-requested'].includes(g.analysisSubmission?.status) &&
      !g.analysisJob?.status,
    'Index analysis is pending or blocked',
  );
  const meta = JSON.parse(await readFile(path.join(repo, '.ontoindex', 'meta.json'), 'utf8'));
  const digest = meta.sourceManifest?.sourceDigest;
  check(typeof digest === 'string' && digest.length > 0, 'Index source digest missing');
  if (p.digest) check(digest === p.digest, 'Index source digest does not match policy');
  check(meta.lastCommit === head, 'Index metadata HEAD does not match');
  const emb = g.embeddingsStatus;
  check(
    emb && Number.isSafeInteger(emb.count) && emb.count === meta.stats?.embeddings,
    'Embedding count mismatch',
  );
  if (p.withEmbeddings) {
    check(
      emb.status === 'ok' &&
        emb.count > 0 &&
        emb.actualModelHash === p.model &&
        emb.expectedModelHash === p.model &&
        meta.model_hash === p.model,
      'Embedding mode or model mismatch',
    );
  } else
    check(
      emb.status === 'missing' && emb.count === 0,
      'Index contains embeddings in disabled mode',
    );
  return {
    head,
    digest,
    model: meta.model_hash ?? null,
    embeddings: emb,
    digestVerifiedAgainstPolicy: Boolean(p.digest),
  };
}

async function runPreflight({ repo, arm, policy } = {}) {
  check(path.isAbsolute(repo || ''), 'repo must be absolute');
  const p = options(policy);
  const { client } = await connect(arm, repo, p.timeoutMs);
  try {
    return await gate(client, repo, p);
  } finally {
    await client.close();
  }
}

// CPU and RSS are sampled for each server and descendants. Short-lived children
// can be missed; CPU is therefore a lower bound, never a system-wide metric.
function sampler(roots) {
  let peak = 0,
    failed = false,
    running = false;
  const cpus = new Map();
  const sample = async () => {
    if (running) return;
    running = true;
    try {
      const { stdout } = await exec('/bin/ps', ['-axo', 'pid=,ppid=,rss=,time=']);
      const rows = stdout
        .trim()
        .split('\n')
        .map((line) => {
          const m = line
            .trim()
            .match(/^(\d+)\s+(\d+)\s+(\d+)\s+((?:\d+-)?\d+:\d+(?::\d+)?(?:\.\d+)?)$/);
          if (!m) return null;
          const [days, clock] = m[4].includes('-') ? m[4].split('-') : ['0', m[4]];
          const secs =
            clock.split(':').reduce((n, x) => n * 60 + Number(x), 0) + Number(days) * 86400;
          return { pid: +m[1], ppid: +m[2], rss: +m[3], secs };
        })
        .filter(Boolean);
      const ids = new Set(roots.filter(Boolean));
      if (!ids.size || !rows.some((row) => ids.has(row.pid))) {
        failed = true;
        return;
      }
      for (let changed = true; changed; ) {
        changed = false;
        for (const row of rows)
          if (ids.has(row.ppid) && !ids.has(row.pid)) {
            ids.add(row.pid);
            changed = true;
          }
      }
      let rss = 0;
      for (const row of rows)
        if (ids.has(row.pid)) {
          rss += row.rss;
          cpus.set(row.pid, Math.max(cpus.get(row.pid) || 0, row.secs));
        }
      peak = Math.max(peak, rss);
    } catch {
      failed = true;
    } finally {
      running = false;
    }
  };
  return {
    sample,
    result: () => ({
      peakMiB: failed ? null : peak / 1024,
      cpuSeconds: failed ? null : [...cpus.values()].reduce((a, b) => a + b, 0),
      resourceMeasurement: 'sampled-process-tree-lower-bound-includes-server-startup-and-preflight',
    }),
  };
}

async function normalizeLean(body, repo) {
  // Only structured entries with explicit line numbers and text qualify.
  const files = [],
    excerpts = [];
  const rankingDeferred = typeof body === 'string' && /\branking deferred\b/i.test(body);
  const rankingResults =
    typeof body === 'string' ? [...body.matchAll(/^--- Result \d+\b.*---\s*$/gm)].length : 0;
  const partial =
    rankingDeferred ||
    (typeof body === 'string' && /stopped at max_results|counts are a floor/i.test(body));
  const entries = Array.isArray(body?.files) ? body.files : [];
  for (const f of entries) {
    const file = f.path ?? f.filePath;
    if (typeof file !== 'string') continue;
    files.push({ path: file });
  }
  if (typeof body === 'string') {
    const root = await realpath(repo);
    for (const [, section] of body.matchAll(
      /^## Exact matches[^\n]*\n([\s\S]*?)(?=\n## |\n--- SOLUTION HINTS ---|(?![\s\S]))/gm,
    )) {
      for (const [, file, number, raw] of section.matchAll(/^(.+?):(\d+)\s+([^\n]+)$/gm)) {
        try {
          const absolute = await realpath(path.resolve(root, file));
          if (!absolute.startsWith(root + path.sep)) continue;
          if (!files.some((f) => f.path === file)) files.push({ path: file });
          const lineNumber = Number(number);
          const original = (await readFile(absolute, 'utf8')).split('\n')[lineNumber - 1];
          if (typeof original !== 'string' || !original.trim()) continue;
          const text = raw.replace(/\s+∈\S+@L\d+\s*$/, '');
          if (original.trimStart() !== text.trimStart()) continue;
          excerpts.push({
            path: file,
            startLine: lineNumber,
            endLine: lineNumber,
            content: `${lineNumber}: ${original}`,
          });
        } catch {
          /* Missing, inaccessible or external files remain unverified. */
        }
      }
    }
    for (const [, file] of body.matchAll(
      /^--- Result \d+ \(score: [^)]+\) ---\n(.+?) :: [^\n]+/gm,
    )) {
      try {
        const absolute = await realpath(path.resolve(root, file));
        if (absolute.startsWith(root + path.sep) && !files.some((f) => f.path === file))
          files.push({ path: file });
      } catch {
        /* Do not attribute unresolved paths to this repository. */
      }
    }
    const blocks = [
      ...body.matchAll(
        /^--- Result \d+ \(score: [^)]+\) ---\n(.+?) :: [^\n]+ \(L(\d+)-(\d+)\)\n([\s\S]*?)(?=\n--- Result \d+ |\n## |\n--- SOLUTION HINTS ---|(?![\s\S]))/gm,
      ),
    ];
    for (const [, file, from, to, fragment] of blocks) {
      if (!files.some((f) => f.path === file)) files.push({ path: file });
      try {
        const absolute = await realpath(path.resolve(root, file));
        if (!absolute.startsWith(root + path.sep)) continue;
        const source = (await readFile(absolute, 'utf8')).split('\n');
        const snippet = fragment.replace(/\n+$/, '').split('\n');
        const matches = [];
        for (
          let i = Math.max(0, +from - 1);
          i + snippet.length <= Math.min(source.length, +to);
          i++
        ) {
          if (snippet.every((line, n) => source[i + n] === line)) matches.push(i);
        }
        if (matches.length === 1) {
          const startLine = matches[0] + 1;
          excerpts.push({
            path: file,
            startLine,
            endLine: startLine + snippet.length - 1,
            content: snippet.map((s, i) => `${startLine + i}: ${s}`).join('\n'),
          });
        }
      } catch {
        /* Missing, inaccessible or external files remain unverified. */
      }
    }
    for (const [, file, , fragment] of body.matchAll(
      /^File: (.+?) \((\d+) lines\)\n```[^\n]*\n([\s\S]*?)\n```/gm,
    )) {
      if (!files.some((f) => f.path === file)) files.push({ path: file });
      try {
        const absolute = await realpath(path.resolve(root, file));
        if (!absolute.startsWith(root + path.sep)) continue;
        const source = (await readFile(absolute, 'utf8')).replace(/\n$/, '');
        const normalizedFragment = fragment.replace(/\n$/, '');
        if (source !== normalizedFragment) continue;
        const lines = normalizedFragment.split('\n');
        excerpts.push({
          path: file,
          startLine: 1,
          endLine: lines.length,
          content: lines.map((s, i) => `${i + 1}: ${s}`).join('\n'),
        });
      } catch {
        /* Missing, inaccessible or external files remain unverified. */
      }
    }
  }
  return {
    files,
    excerpts,
    rankingDeferred,
    rankingResults,
    partial,
    linesVerified: false,
    note: 'Only source-matched excerpts are verified; all other source lines remain unverified.',
  };
}

async function runRetrieve({ repo, query, taskId, arm, policy } = {}) {
  check(
    path.isAbsolute(repo || '') &&
      typeof query === 'string' &&
      query &&
      typeof taskId === 'string' &&
      taskId,
    'repo, query and taskId are required',
  );
  const p = options(policy);
  const oi = await connect(arm, repo, p.timeoutMs);
  let lean;
  try {
    const info = await gate(oi.client, repo, p);
    if (arm.lean) lean = await connect(arm.lean, repo, p.timeoutMs);
    const resources = sampler([oi.tr.pid, lean?.tr.pid]);
    await resources.sample();
    const interval = setInterval(() => {
      void resources.sample();
    }, 100);
    try {
      const first = await call(
        oi.client,
        'gn_context',
        {
          repo,
          action: 'context',
          query,
          task_id: taskId,
          budget_bytes: p.initialBytes,
          token_budget: p.initialTokens,
        },
        p.timeoutMs,
      );
      const repeat = await call(
        oi.client,
        'gn_context',
        {
          repo,
          action: 'context',
          query,
          task_id: taskId,
          budget_bytes: p.initialBytes,
          token_budget: p.initialTokens,
        },
        p.timeoutMs,
      );
      const pages = [first];
      let cursor = first.body.continuationCursor;
      const seen = new Set();
      while (cursor && pages.length < p.maxPages) {
        check(!seen.has(cursor), 'Repeated continuation cursor');
        seen.add(cursor);
        const page = await call(
          oi.client,
          'gn_context',
          {
            repo,
            action: 'context',
            cursor,
            task_id: taskId,
            budget_bytes: p.pageBytes,
            token_budget: p.pageTokens,
          },
          p.timeoutMs,
        );
        pages.push(page);
        cursor = page.body.continuationCursor;
      }
      let leanResult;
      if (lean) {
        const l = await call(
          lean.client,
          'ctx_compose',
          { task: query, path: repo },
          p.timeoutMs,
          false,
        );
        check(
          !/\[cross-agent cache\s*·\s*compose/i.test(l.wire),
          'Lean returned a cache placeholder without source content',
        );
        const body = await normalizeLean(l.body, repo);
        check(!p.requireLeanRanking || !body.rankingDeferred, 'Lean ranking deferred');
        leanResult = { ...l, rawBody: l.body, body };
      }
      await resources.sample();
      const finalHead = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
      const finalMeta = JSON.parse(
        await readFile(path.join(repo, '.ontoindex', 'meta.json'), 'utf8'),
      );
      check(
        finalHead === info.head && finalMeta.sourceManifest?.sourceDigest === info.digest,
        'HEAD or index digest changed during measurement',
      );
      const modelLoaded = oi.modelLoaded();
      check(
        !p.requireModelLoad || !p.withEmbeddings || modelLoaded,
        'Embedding model load was not observed',
      );
      return {
        ...info,
        modelLoaded,
        pages,
        repeat,
        hasMorePages: Boolean(cursor),
        ...(leanResult ? { lean: leanResult } : {}),
        ...resources.result(),
      };
    } finally {
      clearInterval(interval);
    }
  } finally {
    if (lean) await lean.client.close();
    await oi.client.close();
  }
}

export async function preflight(input) {
  try {
    return await runPreflight(input);
  } catch (error) {
    throw error instanceof MeasurementError ? error : new MeasurementError('Preflight failed');
  }
}

export async function retrieve(input) {
  try {
    return await runRetrieve(input);
  } catch (error) {
    throw error instanceof MeasurementError ? error : new MeasurementError('Retrieval failed');
  }
}
