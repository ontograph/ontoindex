import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { assert, fingerprint, hash, schedule, tokenizer, validate } from './plan.mjs';
import { preflight, retrieve } from './retrieval.mjs';
import { scoreRetrieval, summarize } from './metrics.mjs';
import { runAgent } from './opencode-agent.mjs';
import { summarizeOutcomes } from './comparison-events.mjs';

const exec = promisify(execFile);
const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
const record = async (file, value) => {
  const temp = file + '.' + randomUUID();
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(temp, file);
};
const optional = async (file) => {
  try {
    return await json(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return null;
  }
};
const key = ({ task, arm, trial }) => hash(JSON.stringify([task, arm, trial]));
const substitute = (str, row) =>
  str.replaceAll('{arm}', row.arm).replaceAll('{trial}', String(row.trial));
// Clients may describe the same verified index with different optional metadata.
const identify = ({ head, digest, model, embeddings }) => ({
  head,
  digest,
  model,
  embeddings: embeddings?.count ?? embeddings,
});
const safeError = (e) => {
  const m = e instanceof Error ? e.message : '';
  return /^(?:MCP|Index|HEAD|Embedding|Invalid|Unexpected|Missing|No |Lean|OpenCode|Snapshot|Model|Failed|Non-|Empty|Tool |Repeated|Runtime|Git |ctx_compose|gn_context|manage|Malformed|Cursor)[A-Za-z0-9 ,._:/()-]{1,140}$/.test(
    m,
  )
    ? m
    : 'Attempt failed (' +
        (typeof e?.code === 'string' && /^E[A-Z_]+$/.test(e.code) ? e.code : e?.name || 'Error') +
        ')';
};

async function git(repo, ...args) {
  return (
    await exec('git', ['-C', repo, ...args], { maxBuffer: 32 * 1024 * 1024 })
  ).stdout.trimEnd();
}

async function checkRepo(repo, t, stage) {
  const top = await git(repo, 'rev-parse', '--show-toplevel');
  assert((await realpath(top)) === repo, 'Git root must equal the snapshot directory');
  assert(
    !(await git(repo, 'status', '--porcelain', '--untracked-files=normal')),
    'Git snapshot is dirty',
  );
  if (t.head) assert((await git(repo, 'rev-parse', 'HEAD')) === t.head, 'Git revision mismatch');
  if (stage === 'search') {
    for (const e of t.expected) {
      const file = await realpath(path.join(repo, e.path));
      assert(
        file.startsWith(repo + path.sep) && (await lstat(file)).isFile(),
        'Invalid expected location',
      );
    }
  }
}

async function agentIteration(args, t, dir, ticket) {
  const { repo, stage, arm, policy } = args;
  const snapshot = identify(await preflight(args));
  // Search and preflight may use an index-specific HOME. The agent gets its own.
  function isolated(server) {
    const env = Object.fromEntries(
      Object.entries(server.env ?? {}).filter(
        ([name]) => !/^(HOME|TMPDIR|XDG_.+|OPENCODE_CONFIG.*)$/.test(name),
      ),
    );
    return { ...server, env };
  }
  const result = await runAgent({
    ...args,
    policy: { ...policy, snapshotHead: snapshot.head },
    arm: { ...isolated(arm), ...(arm.lean && { lean: isolated(arm.lean) }) },
  });
  const { answer, mcp, error, ...usage } = result;
  const observed = mcp?.observed === true && (!arm.lean || mcp.lean?.observed === true);
  const toolRequirementMet = policy.opencode.neutralTools ? usage.available === true : observed;
  const evidence = { answer, query: t.query };
  const row = { ...snapshot, ...usage, ticket, observed, passed: null };
  if (stage === 'solve') {
    // Capture tracked and new source files using a private, disposable index.
    const index = path.join(dir, 'index-' + ticket);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    const run = async (args) =>
      (await exec('git', ['-C', repo, ...args], { env, maxBuffer: 32 * 1024 * 1024 })).stdout;
    try {
      await run(['read-tree', 'HEAD']);
      await run(['add', '-A', '--', '.']);
      evidence.patch = await run(['diff', '--cached', '--no-ext-diff', '--no-textconv', 'HEAD']);
    } finally {
      await rm(index, { force: true });
    }
    if (!error && answer && toolRequirementMet) {
      try {
        const qa = await exec(t.qa.command, t.qa.args, {
          cwd: repo,
          env: { PATH: process.env.PATH, ...t.qa.env },
          timeout: policy.qaTimeoutMs ?? 300000,
          maxBuffer: 16 * 1024 * 1024,
        });
        evidence.qa = { exit: 0, stdout: qa.stdout, stderr: qa.stderr };
      } catch (e) {
        evidence.qa = {
          exit: typeof e.code === 'number' ? e.code : null,
          signal: e.signal ?? null,
          stdout: e.stdout,
          stderr: e.stderr,
        };
      }
      row.qaExit = evidence.qa.exit;
    }
  } else await checkRepo(repo, t, stage);
  await record(path.join(dir, 'blind', ticket + '.json'), evidence);
  if (
    error ||
    !answer ||
    !toolRequirementMet ||
    !['completed', 'recovered_tool_error'].includes(row.outcome)
  )
    return {
      ...row,
      ok: false,
      error: error
        ? safeError(new Error(error))
        : !answer
          ? 'OpenCode returned no answer'
          : !toolRequirementMet
            ? policy.opencode.neutralTools
              ? 'Missing advertised MCP tools'
              : 'Missing required MCP invocation'
            : 'OpenCode did not complete successfully',
    };
  return { ...row, ok: true };
}

async function measure(plan, item, repo, dir, countTokens, prior) {
  const t = plan.tasks.find((t) => t.id === item.task);
  const source = plan.arms.find((a) => a.id === item.arm);
  const temporary = await mkdtemp(path.join(tmpdir(), 'compare-'));
  const env = (spec) =>
    Object.fromEntries(
      Object.entries(spec ?? {}).map(([k, v]) => [k, v.replaceAll('{repo}', repo)]),
    );
  const arm = { ...source, env: { ...env(t.env), ...env(source.env) } };
  if (arm.lean)
    arm.lean = {
      ...arm.lean,
      env: {
        ...env(arm.lean.env),
        HOME: temporary,
        TMPDIR: temporary,
        XDG_CACHE_HOME: temporary,
        XDG_DATA_HOME: temporary,
        XDG_CONFIG_HOME: temporary,
      },
    };
  const ticket = randomUUID();
  const args = {
    repo,
    arm,
    stage: plan.stage,
    policy: { ...plan.policy, digest: t.digest },
    query: t.query,
    taskId: ticket,
  };
  try {
    await checkRepo(repo, t, plan.stage);
    let data;
    if (plan.stage === 'search') {
      const x = await retrieve(args);
      const scores = await scoreRetrieval(x, t.expected, { repo, countTokens });
      await checkRepo(repo, t, plan.stage);
      data = {
        ...identify(x),
        ...scores,
        pages: x.pages.length,
        lean: Boolean(x.lean),
        leanFiles: x.lean?.body?.files?.length ?? null,
        leanExcerpts: x.lean?.body?.excerpts?.length ?? null,
        leanMs: x.lean?.ms ?? null,
        leanTokens: x.lean ? countTokens(x.lean.wire) : null,
        warnings: x.pages[0].body.warnings?.length ?? 0,
        modelLoaded: x.modelLoaded ?? null,
        leanLocal: x.lean ? /Ranked files \(local BM25\)/i.test(x.lean.wire) : null,
        leanRankingDeferred: x.lean?.body?.rankingDeferred ?? null,
        leanRankingResults: x.lean?.body?.rankingResults ?? null,
        leanPartial: x.lean?.body?.partial ?? null,
        ok: true,
      };
    } else data = await agentIteration(args, t, dir, ticket);
    if (prior)
      assert(
        JSON.stringify(identify(prior)) === JSON.stringify(identify(data)),
        'Snapshot differs between trials or arms',
      );
    if (data.verificationErrors > 0)
      return { ...data, ok: false, error: 'Snapshot line verification failed' };
    return data;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export function grade(rows, reviews) {
  const tickets = new Set(rows.filter((r) => r.ticket).map((r) => r.ticket));
  for (const [k, v] of Object.entries(reviews))
    assert(tickets.has(k) && typeof v === 'boolean', 'Invalid review ticket or verdict');
  return rows.map((r) => {
    if (r.stage === 'search' || !r.ok) return r;
    return {
      ...r,
      passed: r.stage === 'solve' && r.qaExit !== 0 ? false : (reviews[r.ticket] ?? null),
    };
  });
}

export function costPerSuccess(rows) {
  const passed = rows.filter((r) => r.ok === true && r.passed === true).length;
  const missing = rows.some(
    (r) => r.ok !== false && (r.ok !== true || typeof r.passed !== 'boolean'),
  );
  const costs = {};
  for (const k of [
    'inputTokens',
    'cachedTokens',
    'outputTokens',
    'reasoningTokens',
    'ms',
    'elapsedMs',
    'calls',
    'callErrors',
  ]) {
    costs[k] =
      !passed || missing || rows.some((r) => !Number.isFinite(r[k]))
        ? null
        : rows.reduce((total, row) => total + row[k], 0) / passed;
  }
  return { passed, missing, costs };
}

async function report(plan, rows, out, reviews, providerStop = null) {
  const judged = grade(rows, reviews);
  const summary = summarize(judged, { baseline: plan.baseline });
  const cohorts = new Map(plan.tasks.map((t) => [t.id, t.cohort]));
  for (const cohort of ['regression', 'holdout']) {
    const subset = judged.filter((row) => cohorts.get(row.task) === cohort);
    if (!subset.length) continue;
    const part = summarize(subset, { baseline: plan.baseline });
    if (plan.stage !== 'search')
      for (const cfg of part.configurations)
        cfg.perSuccess = costPerSuccess(subset.filter((r) => r.arm === cfg.arm));
    (summary.cohorts ??= {})[cohort] = part;
  }
  if (providerStop) summary.providerStop = providerStop;
  if (plan.stage !== 'search')
    for (const cfg of summary.configurations) {
      cfg.perSuccess = costPerSuccess(judged.filter((r) => r.arm === cfg.arm));
      cfg.outcomes = summarizeOutcomes(judged.filter((r) => r.arm === cfg.arm && r.ok !== null));
    }
  await record(path.join(out, 'results.json'), judged);
  await record(path.join(out, 'summary.json'), summary);
  return summary;
}

async function identity(cfg, configPath, version) {
  const builds = {};
  for (const a of cfg.arms)
    for (const target of [a, a.lean].filter(Boolean)) {
      const file = path.resolve(path.dirname(configPath), target.buildRoot);
      builds[file] ??= await fingerprint(file);
    }
  const modules = await fingerprint(path.dirname(fileURLToPath(import.meta.url)));
  return {
    format: 1,
    plan: hash(JSON.stringify(cfg)),
    builds,
    modules,
    node: process.version,
    tokenizer: version,
  };
}

export async function execute(config, output, options = {}) {
  const configPath = await realpath(config);
  const plan = validate(await json(configPath));
  const out = path.resolve(output);
  const stage = plan.stage;
  if (stage !== 'search')
    assert(options.report || options.allowAgents, 'OpenCode execution requires --allow-agents');
  const entries = schedule(plan);
  const only = options.only?.split(',');
  if (only)
    assert(
      only.every((id) => plan.tasks.some((t) => t.id === id)),
      'Invalid task selection',
    );
  const roots = new Map(),
    seen = new Set();
  for (const item of entries) {
    const t = plan.tasks.find((x) => x.id === item.task);
    if (options.report || (stage !== 'solve' && only && !only.includes(item.task))) continue;
    const target = path.resolve(path.dirname(configPath), substitute(t.repo, item));
    assert(!out.startsWith(target + path.sep) && target !== out, 'Keep results outside snapshots');
    if (stage === 'solve') {
      const root = await realpath(target);
      assert(!seen.has(root) && root === target, 'Overlapping or aliased solve roots');
      seen.add(root);
    }
    roots.set(key(item), target);
  }
  const { countTokens, version } =
    stage === 'search' && !options.report ? tokenizer(configPath, plan.policy.encoding) : {};
  const run = options.report ? null : await identity(plan, configPath, version);
  await mkdir(out, { recursive: true, mode: 0o700 });
  const lock = path.join(out, '.lock');
  const fd = await open(lock, 'wx', 0o600);
  try {
    await fd.writeFile(String(process.pid));
    const header = path.join(out, 'run.json');
    const saved = await optional(header);
    if (saved)
      assert(
        options.report
          ? hash(JSON.stringify(plan)) === saved.plan
          : JSON.stringify(run) === JSON.stringify(saved),
        'Plan or implementation changed. Use a new output directory.',
      );
    else {
      assert(!options.report, 'Missing recorded run');
      await record(header, run);
    }
    if (stage !== 'search') await mkdir(path.join(out, 'blind'), { recursive: true, mode: 0o700 });
    const rows = [];
    let providerStop = null;
    for (const item of entries) {
      const file = path.join(out, key(item) + '.json');
      const old = await optional(file);
      if (old)
        assert(
          key(old) === key(item) && old.stage === stage && typeof old.ok === 'boolean',
          'Invalid saved record',
        );
      if (
        options.report ||
        (only && !only.includes(item.task)) ||
        (old && (stage !== 'search' || old.ok || !options.retryFailed))
      ) {
        rows.push(old ?? { ...item, ok: null });
        continue;
      }
      if (providerStop) {
        rows.push({ ...item, ok: null, blockedBy: 'provider_error' });
        continue;
      }
      assert(!old || stage === 'search', 'Start a separate trial for another agent attempt');
      const target = roots.get(key(item));
      const prior = rows.find((row) => row.task === item.task && row.ok);
      // Never restart a potentially billable attempt after interruption.
      if (stage !== 'search') {
        await record(file, {
          ...item,
          ok: false,
          error: 'Agent attempt was interrupted',
          attempt: 1,
        });
      }
      const started = Date.now();
      let result;
      try {
        result = await measure(plan, item, await realpath(target), out, countTokens, prior);
      } catch (e) {
        result = { ok: false, error: safeError(e) };
      }
      const row = {
        ...item,
        ...result,
        elapsedMs: Date.now() - started,
        attempt: 1 + (old?.attempt ?? 0),
      };
      if (old) await record(file + '.attempt-' + old.attempt, old);
      await record(file, row);
      rows.push(row);
      if (
        stage !== 'search' &&
        ['rate_limit', 'quota', 'credentials'].includes(row.providerError?.category)
      )
        providerStop = row.providerError;
      console.log(item.task, item.arm, item.trial, row.ok ? 'ok' : row.error, row.elapsedMs);
    }
    const reviews = options.reviews ? await json(options.reviews) : {};
    const summary = await report(plan, rows, out, reviews, providerStop);
    return { rows, summary, providerStop };
  } finally {
    await fd.close();
    await rm(lock, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    options: {
      'allow-agents': { type: 'boolean' },
      'retry-failed': { type: 'boolean' },
      only: { type: 'string' },
      report: { type: 'boolean' },
      reviews: { type: 'string' },
    },
    allowPositionals: true,
  });
  assert(
    positionals.length === 2,
    'Usage: node scripts/comparison/run.mjs PLAN.json OUTPUT [--only id,id] [--retry-failed] [--allow-agents] [--report] [--reviews FILE]',
  );
  const { rows, providerStop } = await execute(...positionals, {
    ...values,
    allowAgents: values['allow-agents'],
    retryFailed: values['retry-failed'],
  });
  if (
    providerStop ||
    rows.some(
      (r) =>
        r.ok === false ||
        r.complete === false ||
        r.passed === false ||
        (!values.only && r.ok === null),
    )
  )
    process.exitCode = 1;
}
