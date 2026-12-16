import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

export const hash = (data) => createHash('sha256').update(data).digest('hex');
export const assert = (ok, message) => {
  if (!ok) throw Error(message);
};
const id = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value);
const nonempty = (value) => typeof value === 'string' && !!value.trim();
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const interval = (x, y) => positive(x) && Number.isSafeInteger(y) && y >= x;
const inside = (file) =>
  nonempty(file) && !path.isAbsolute(file) && !file.split(/[\\/]/).includes('..');

function command(spec) {
  assert(
    nonempty(spec?.command) &&
      Array.isArray(spec.args) &&
      spec.args.every((v) => typeof v === 'string'),
    'Expected command and args',
  );
  assert(
    !spec.env ||
      (typeof spec.env === 'object' &&
        !Array.isArray(spec.env) &&
        Object.entries(spec.env).every(
          ([k, v]) =>
            /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) &&
            typeof v === 'string' &&
            !/(?:TOKEN|PASSWORD|SECRET|API_KEY|PRIVATE_KEY|AUTHORIZATION)$/i.test(k),
        )),
    'Use non-secret environment settings only',
  );
}

export function validateOpenCode(opt, stage, arm) {
  if (opt?.neutralTools !== undefined)
    assert(typeof opt.neutralTools === 'boolean', 'Invalid neutralTools');
  assert(nonempty(opt?.model), 'OpenCode model is required');
  if (opt.verifyFirstTools !== undefined)
    assert(typeof opt.verifyFirstTools === 'boolean', 'Invalid verifyFirstTools');
  if (opt.verifyFirstTools)
    assert(
      opt.neutralTools === true &&
        (opt.envFile || opt.authFile) &&
        (opt.apiPath === undefined || opt.apiPath === '/chat/completions'),
      'OpenCode verifyFirstTools requires neutralTools and a credentialed chat completions proxy',
    );
  if (arm?.firstContext !== undefined)
    assert(
      typeof arm.firstContext === 'boolean' && (!arm.firstContext || opt.verifyFirstTools),
      'OpenCode firstContext requires verifyFirstTools',
    );
  assert(/^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/.test(opt.model), 'Expected provider/model');
  if (opt.provider !== undefined)
    assert(opt.provider === opt.model.split('/')[0], 'OpenCode provider does not match model');
  if (opt.baseURL !== undefined || opt.envFile !== undefined || opt.authFile !== undefined)
    assert(
      nonempty(opt.provider) && nonempty(opt.baseURL),
      'Provider and baseURL are required for custom endpoints',
    );
  assert(!opt.envFile || !opt.authFile, 'Choose envFile or authFile');
  if (opt.envFile !== undefined || opt.keyEnv !== undefined)
    assert(nonempty(opt.envFile) && nonempty(opt.keyEnv), 'Use envFile and keyEnv together');
  if (opt.authFile !== undefined) assert(nonempty(opt.authFile), 'Invalid authFile');
  if (opt.committedSnapshot !== undefined)
    assert(
      typeof opt.committedSnapshot === 'boolean' &&
        (!opt.committedSnapshot || stage === 'navigation'),
      'Committed snapshots require navigation',
    );
}

export function validate(plan) {
  assert(
    plan?.version === 1 && ['search', 'navigation', 'solve'].includes(plan.stage),
    'Invalid benchmark version or stage',
  );
  assert(
    positive(plan.trials) && plan.trials <= 100 && nonempty(plan.seed),
    'Expected trials (1–100) and seed',
  );
  for (const list of [plan.arms, plan.tasks]) {
    assert(
      Array.isArray(list) &&
        list.length &&
        list.every((x) => id(x?.id)) &&
        list.length === new Set(list.map((x) => x.id)).size,
      'Expected nonempty list of unique IDs',
    );
  }
  assert(
    plan.arms.length >= 2 && plan.arms.some((a) => a.id === plan.baseline),
    'Expected a baseline and at least one candidate',
  );
  assert(
    plan.policy && (plan.policy.withEmbeddings === false || nonempty(plan.policy.model)),
    'Pin the embedding model or explicitly opt out',
  );
  for (const a of plan.arms) {
    command(a);
    if (plan.stage !== 'search') validateOpenCode(plan.policy.opencode, plan.stage, a);
    else assert(a.firstContext === undefined, 'OpenCode firstContext is unsupported for search');
    if (a.lean) command(a.lean);
    assert(
      nonempty(a.buildRoot) && (!a.lean || nonempty(a.lean.buildRoot)),
      'Each MCP needs a binary or build directory to fingerprint',
    );
  }
  for (const t of plan.tasks) {
    if (t.cohort !== undefined)
      assert(['regression', 'holdout'].includes(t.cohort), 'Invalid task cohort');
    assert(
      nonempty(t.query) && nonempty(t.repo) && nonempty(t.digest),
      'Each task requires query, repo and pinned source digest',
    );
    if (plan.stage === 'search') {
      assert(
        Array.isArray(t.expected) &&
          t.expected.length &&
          t.expected.every(
            (e) =>
              inside(e?.path) &&
              interval(e.startLine, e.endLine) &&
              ((e.symbolStartLine === undefined && e.symbolEndLine === undefined) ||
                interval(e.symbolStartLine, e.symbolEndLine)),
          ),
        'Invalid expectations',
      );
    }
    if (plan.stage === 'solve') {
      assert(
        t.repo.includes('{arm}') && (plan.trials === 1 || t.repo.includes('{trial}')),
        'Solve needs an isolated checkout per arm and trial',
      );
      command(t.qa);
    }
  }
  return plan;
}

// A deterministic rotation per trial keeps the arms for one task adjacent.
export function schedule(plan) {
  const list = [];
  for (let trial = 1; trial <= plan.trials; trial++) {
    const rank = (key) => hash(JSON.stringify([plan.seed, trial, key]));
    const tasks = [...plan.tasks].sort((a, b) => rank(a.id).localeCompare(rank(b.id)));
    const arms = [...plan.arms].sort((a, b) => rank(a.id).localeCompare(rank(b.id)));
    for (const [i, t] of tasks.entries())
      for (let j = 0; j < arms.length; j++) {
        list.push({ task: t.id, trial, stage: plan.stage, arm: arms[(i + j) % arms.length].id });
      }
  }
  return list;
}

export async function fingerprint(target) {
  const digester = createHash('sha256');
  let count = 0;
  async function visit(file, relative) {
    const stat = await lstat(file);
    if (stat.isDirectory()) {
      for (const entry of (await readdir(file)).sort())
        await visit(path.join(file, entry), path.join(relative, entry));
    } else {
      assert(stat.isFile(), 'Build artifacts must be regular files');
      digester
        .update(relative)
        .update('\0')
        .update(hash(await readFile(file)));
      count++;
    }
  }
  await visit(await realpath(target), '');
  assert(count, 'Empty build directory');
  return digester.digest('hex');
}

export function tokenizer(configPath, encoding) {
  if (!encoding) return { countTokens: () => null, version: null };
  const require = createRequire(configPath);
  const enc = require('js-tiktoken').getEncoding(encoding);
  const pkg = path.resolve(path.dirname(require.resolve('js-tiktoken')), '../package.json');
  return { countTokens: (text) => enc.encode(text, [], []).length, version: require(pkg).version };
}
