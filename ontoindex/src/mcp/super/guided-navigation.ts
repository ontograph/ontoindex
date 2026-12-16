import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';

type Row = Record<string, unknown>;
const string = { type: 'string' };
const integer = { type: 'integer', minimum: 1 };
const common = {
  repo: string,
  task_id: string,
  read_mode: { type: 'string', enum: ['workspace', 'committed'] },
  cursor: string,
  token_budget: integer,
  budget_bytes: integer,
};
const location = {
  path: string,
  symbol: string,
  symbol_uid: string,
  start_line: integer,
  end_line: integer,
};
const definitions = [
  [
    'read',
    'Read code. After context, pass the excerpt ref to expand its method or surrounding lines. For multiple excerpts use targets:[{ref},...]. Otherwise use path with optional symbol or line range. Keep repo, task_id and mode.',
    {
      ...location,
      ref: { type: 'string', description: 'Copy the ref from an excerpt. Omit path and format.' },
      anchored: { type: 'boolean' },
      force_read: { type: 'boolean' },
      format: {
        type: 'string',
        enum: ['auto', 'full', 'slice', 'outline', 'signatures', 'symbol', 'related'],
      },
      targets: {
        type: 'array',
        maxItems: 20,
        items: {
          type: 'object',
          properties: { ...location, ref: string },
          oneOf: [{ required: ['ref'] }, { required: ['path'] }],
        },
      },
    },
  ],
  [
    'find',
    'Search code by pattern or patterns. Add file_glob to filter paths, e.g. {"pattern":"parseInput","file_glob":"**/*.ts"}. Use file_glob alone to list files. Reuse repo and task_id.',
    {
      pattern: string,
      patterns: { type: 'array', items: string },
      scope: string,
      regex: { type: 'boolean' },
      file_glob: {
        type: 'string',
        description: 'Repository-relative glob. No brace or extglob syntax.',
      },
      paths: { type: 'array', items: string },
      context_lines: { type: 'integer', minimum: 0 },
    },
  ],
  [
    'symbol',
    'Look up one exact symbol and callers. Example {"symbol":"parseInput","direction":"upstream"}. Reuse repo and task_id.',
    {
      symbol: string,
      symbol_uid: string,
      direction: { type: 'string', enum: ['upstream', 'downstream'] },
    },
  ],
] as const;
export const guidedTools = definitions.map(([action, description, props]) => ({
  name: 'gn_' + action,
  description,
  inputSchema: { type: 'object', properties: { ...common, ...props }, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}));
const names = new Map(guidedTools.map((tool) => [tool.name, tool.inputSchema.properties]));
const rows = (v: unknown): Row[] =>
  Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : [];
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024;
type Lead = { paths: string[]; tests: string[]; links: Row[] };
type State = {
  refs: Map<string, Row>;
  opened: Set<string>;
  leads: Lead[];
  last: number;
  miss?: string;
  failure?: string;
};
const ttl = 30 * 60 * 1000;
const identity = (args: Row) =>
  JSON.stringify([args.repo, args.task_id, args.read_mode ?? 'workspace']);
const valid = (args: Row) =>
  text(args.repo) &&
  isAbsolute(args.repo) &&
  text(args.task_id) &&
  !!args.task_id.trim() &&
  args.api_version === undefined;
const signature = (args: Row) =>
  createHash('sha256')
    .update(
      JSON.stringify(
        Object.keys(args)
          .sort()
          .map((k) => [k, args[k]]),
      ),
    )
    .digest('hex');

export class GuidedNavigation {
  private tasks = new Map<string, State>();
  private state(args: Row): State {
    const key = identity(args);
    const now = Date.now();
    const previous = this.tasks.get(key);
    const state: State =
      previous && now - previous.last < ttl
        ? previous
        : { refs: new Map(), opened: new Set(), leads: [], last: now };
    this.tasks.delete(key);
    state.last = now;
    this.tasks.set(key, state);
    if (this.tasks.size > 64) this.tasks.delete(this.tasks.keys().next().value!);
    return state;
  }
  supports(name: string) {
    return names.has(name);
  }
  route(name: string, input: Row): Row {
    const schema = names.get(name);
    if (
      schema &&
      Object.keys(input).some(
        (k) =>
          !Object.hasOwn(schema, k) && !(name === 'gn_symbol' && ['query', 'pattern'].includes(k)),
      )
    )
      throw new Error(
        'Invalid shortcut arguments. Omit action and use only the advertised fields.',
      );
    const args: Row = schema ? { ...input, action: name.slice(3) } : { ...input };
    if (args.action === 'auto' && args.ref !== undefined) args.action = 'read';
    const targets = args.targets;
    if (Array.isArray(targets) && targets.some((t) => t && Object.hasOwn(t, 'ref'))) {
      if (
        !valid(args) ||
        !['read', 'auto'].includes(String(args.action)) ||
        targets.length > 20 ||
        Object.keys(args).some(
          (key) =>
            ![
              'action',
              'repo',
              'task_id',
              'read_mode',
              'targets',
              'force_read',
              'task_budget_tokens',
              'response_budget_bytes',
              'budget_bytes',
              'token_budget',
            ].includes(key),
        )
      )
        throw new Error(
          'Use read targets with the original repo, task_id and mode. Each ref is a complete target.',
        );
      const state = this.state(args);
      args.action = 'read';
      args.targets = targets.map((target) => {
        if (!target || !Object.hasOwn(target, 'ref')) return target;
        if (Object.keys(target).length !== 1 || !text(target.ref) || !target.ref.trim())
          throw new Error(
            'A read target must contain either ref alone or path with its selectors.',
          );
        return this.resolveRef(state, target.ref);
      });
    }
    if (args.ref !== undefined) {
      if (
        !valid(args) ||
        args.action !== 'read' ||
        !text(args.ref) ||
        !args.ref.trim() ||
        Object.keys(args).some(
          (k) =>
            ![
              'action',
              'repo',
              'task_id',
              'read_mode',
              'ref',
              'force_read',
              'anchored',
              'task_budget_tokens',
              'response_budget_bytes',
              'token_budget',
              'budget_bytes',
            ].includes(k),
        )
      )
        throw new Error(
          'Use read ref with the original repo, task_id and mode, without other selectors.',
        );
      const target = this.resolveRef(this.state(args), args.ref);
      delete args.ref;
      // An excerpt ref promises the implementation. Auto would return related symbols.
      return { ...args, ...target, ...(target.symbol_uid ? { format: 'symbol' } : {}) };
    }
    if (args.cursor !== undefined || args.api_version !== undefined) return args;
    // Never interpret prose, qualified names or regular expressions as exact symbols.
    if (
      args.action === 'symbol' &&
      args.symbol === undefined &&
      args.symbol_uid === undefined &&
      Object.keys(args).every((k) =>
        [
          'action',
          'repo',
          'task_id',
          'read_mode',
          'direction',
          'token_budget',
          'budget_bytes',
          'query',
          'pattern',
        ].includes(k),
      ) &&
      (args.query === undefined) !== (args.pattern === undefined)
    ) {
      const alias = args.query === undefined ? args.pattern : args.query;
      if (text(alias) && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(alias)) {
        delete args.query;
        delete args.pattern;
        args.symbol = alias;
      }
    }
    return args;
  }

  private resolveRef(state: State, ref: string): Row {
    const target = state.refs.get(ref);
    if (!target)
      throw new Error('expired_ref: repeat context in the same task and use a current ref.');
    return { ...target };
  }

  error(args: Row, message: string): string {
    if (args.api_version !== undefined || args.cursor !== undefined) return message;
    if (!['symbol', 'read', 'context', 'find'].includes(String(args.action))) return message;
    if (
      !/selector|requires?|invalid argument|search pattern|use one|target only|exact symbol/i.test(
        message,
      )
    )
      return message;
    const hint =
      args.action === 'symbol' && text(args.query) && !args.symbol
        ? '{"action":"context","query":"describe the task"}'
        : args.action === 'symbol' && text(args.pattern) && !args.symbol
          ? '{"action":"find","pattern":"exact text"}'
          : args.action === 'symbol'
            ? '{"action":"symbol","symbol":"exactName"}'
            : args.action === 'read'
              ? '{"action":"read","path":"src/file.ts","start_line":1,"end_line":20}'
              : args.action === 'find'
                ? '{"action":"find","pattern":"exact text"}'
                : '{"action":"context","query":"describe the task"}';
    if (valid(args)) {
      const state = this.state(args);
      const key = signature(args);
      if (state.failure === key)
        return (
          message +
          '\nRepeated failure. Change the selector, use gn_find with a literal or gn_read with a known path.'
        );
      state.failure = key;
    }
    return message + '\nUse gn_context with the same repo and task_id. Example: ' + hint;
  }

  /** Only record links that can actually be delivered. A ref is a location, never a cached source grant. */
  deliver(args: Row, page: Row, fits: (candidate: Row) => boolean): Row {
    if (args.action === 'reset') {
      this.tasks.delete(identity(args));
      return page;
    }
    if (!valid(args)) return page;
    if (
      (args.cursor && page.action !== 'changes') ||
      !['read', 'context', 'symbol', 'changes', 'resume', 'find'].includes(String(args.action))
    )
      return page;
    const state = this.state(args);
    state.failure = undefined;
    const changes = page.action === 'changes';
    if (changes && page.changed !== false) {
      const changed = new Set(
        rows(page.files)
          .map((x) => x.path)
          .filter(text),
      );
      if (!changed.size) return page;
      for (const path of changed) state.opened.delete(path);
      for (const [id, target] of state.refs)
        if (changed.has(String(target.path))) state.refs.delete(id);
      const leads = state.leads.filter((x) => x.paths.some((p) => changed.has(p)));
      if (args.cursor) return page;
      const afterEdit = {
        previousLinks: leads.flatMap((x) => x.links).slice(-3),
        candidateTests: [...new Set(leads.flatMap((x) => x.tests))].slice(-3),
        note: 'Prior task evidence only. Recheck callers with gn_symbol and run affected tests.',
      };
      const next = { ...page, afterEdit };
      return fits(next) ? next : page;
    }
    if (args.action === 'read') {
      for (const r of [page, ...rows(page.results)])
        if (
          text(r.path) &&
          (r.status === 'found' ||
            (r.format === 'full' && r.status === undefined && r.binary !== true))
        ) {
          state.opened.add(r.path);
          if (state.opened.size > 32) state.opened.delete(state.opened.values().next().value!);
        }
      return page;
    }
    if (args.action === 'resume') {
      const investigation = {
        openedPaths: [...state.opened].slice(-6),
        leads: state.leads.slice(-1),
        unverifiedPaths: state.leads.at(-1)?.paths.filter((p) => !state.opened.has(p)),
        refs: [...state.refs].slice(-4).map(([ref, target]) => ({ ref, ...target })),
      };
      return fits({ ...page, investigation }) ? { ...page, investigation } : page;
    }
    const excerpts = rows(page.excerpts);
    const symbols = rows(page.symbols);
    const paths = [...new Set([...excerpts, ...symbols].map((x) => x.path).filter(text))].slice(
      0,
      6,
    );
    if (paths.length) {
      const tests = rows(page.tests)
        .map((x) => x.path)
        .filter(text)
        .slice(0, 4);
      const links = rows(page.relationships)
        .filter((x) => text(x.from) && text(x.name) && text(x.path))
        .slice(0, 4)
        .map(({ from, name, path, direction, type }) => ({ from, name, path, direction, type }));
      state.leads.push({ paths, tests, links });
      if (state.leads.length > 6) state.leads.shift();
    }
    const empty =
      args.action === 'find'
        ? Array.isArray(page.matches) && page.matches.length === 0
        : args.action === 'context' &&
          !excerpts.length &&
          !rows(page.files).length &&
          !symbols.length;
    const repeated = empty && state.miss === signature(args);
    state.miss = empty ? signature(args) : undefined;
    if (repeated) {
      const next = {
        ...page,
        nextStep:
          args.action === 'find'
            ? 'No new matches. Broaden scope or use gn_context with a task query.'
            : 'Try gn_find with one exact identifier.',
      };
      return fits(next) ? next : page;
    }
    if (args.action !== 'context' || !excerpts.length) return page;
    const pending = new Map<string, Row>();
    const annotated = excerpts.map((x, i) => {
      if (
        i > 1 ||
        !text(x.path) ||
        typeof x.content !== 'string' ||
        !Number.isSafeInteger(x.startLine) ||
        !Number.isSafeInteger(x.endLine)
      )
        return x;
      const start = Number(x.startLine),
        end = Number(x.endLine);
      if (start < 1 || end < start) return x;
      const enclosing = symbols.filter(
        (s) =>
          s.path === x.path &&
          text(s.uid) &&
          Number(s.startLine) <= start &&
          Number(s.endLine) >= end,
      );
      const ref = 's' + randomBytes(6).toString('base64url');
      pending.set(
        ref,
        enclosing.length === 1
          ? { path: x.path, symbol_uid: enclosing[0].uid }
          : { path: x.path, start_line: Math.max(1, start - 8), end_line: end + 12 },
      );
      return { ...x, ref };
    });
    if (!pending.size) return page;
    const candidate = {
      ...page,
      excerpts: annotated,
      nextStep: { tool: 'gn_read', ref: pending.keys().next().value },
    };
    if (!fits(candidate)) return page;
    for (const [ref, target] of pending) {
      state.refs.set(ref, target);
      if (state.refs.size > 32) state.refs.delete(state.refs.keys().next().value!);
    }
    return candidate;
  }
}
