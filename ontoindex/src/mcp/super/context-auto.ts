import type { ContextParams } from './context.js';

/** Resolve only explicit selectors; prose is never guessed to be a symbol or path. */
export function normalizeContextAuto(params: ContextParams): ContextParams {
  // Cursor requests must retain every supplied selector for strict pinning validation.
  if (params.cursor) {
    if (params.action === 'auto')
      throw new Error('Continue with the action returned by auto, not action=auto.');
    return params;
  }
  if (params.action === 'find') {
    if (
      params.api_version === undefined &&
      typeof params.query === 'string' &&
      Array.isArray(params.patterns) &&
      params.patterns.every((p) => typeof p === 'string') &&
      params.patterns.includes(params.query) &&
      params.pattern === undefined &&
      params.literal === undefined
    ) {
      const { query: _query, ...rest } = params;
      params = rest;
    }
    const aliases = [params.pattern, params.query, params.literal].filter((v) => v !== undefined);
    if (aliases.length > 1 || (params.patterns !== undefined && aliases.length))
      throw new Error('Use one search selector. Example: {action:"find",pattern:"name"}.');
    if (params.query !== undefined || params.literal !== undefined) {
      const { query, literal, ...rest } = params;
      params = { ...rest, pattern: query ?? literal };
    }
  }
  if (
    (params.action === 'find' || params.action === 'auto') &&
    (params.pattern !== undefined ||
      params.patterns !== undefined ||
      params.file_glob !== undefined)
  ) {
    if (
      params.paths !== undefined &&
      (params.path !== undefined ||
        params.scope !== undefined ||
        params.symbol !== undefined ||
        params.within_symbol !== undefined)
    )
      throw new Error(
        'Use paths without scope or symbol. Example: {action:"find",pattern:"name",paths:["src/a.ts","lib"]}.',
      );
    if (params.query !== undefined)
      throw new Error(
        'A search pattern cannot be combined with a task query; use separate requests.',
      );
    if (params.path !== undefined && params.scope !== undefined && params.path !== params.scope)
      throw new Error('find path and scope disagree; use one repository-relative scope.');
    if (
      params.symbol !== undefined &&
      params.within_symbol !== undefined &&
      params.symbol !== params.within_symbol
    )
      throw new Error('find symbol and within_symbol disagree; use one symbol scope.');
    const { path, symbol, ...rest } = params;
    params = {
      ...rest,
      action: 'find',
      ...(path !== undefined ? { scope: path } : {}),
      ...(symbol !== undefined ? { within_symbol: symbol } : {}),
    };
  }
  // A complete range is more specific than the generic full-file format.
  // Leave incomplete or conflicting selectors to the normal validation path.
  const modern = params.api_version === undefined;
  if (modern && params.action === 'find' && params.format === 'focus') {
    const { format: _focus, ...rest } = params;
    params = rest;
  }
  if (params.action === 'find' && typeof params.scope === 'string') {
    const scope = params.scope;
    if (scope === '' || scope === '.' || scope === './' || scope === '/') {
      const { scope: _scope, ...rest } = params;
      params = rest;
    } else if (scope.endsWith('/') && !scope.endsWith('//'))
      params = { ...params, scope: scope.slice(0, -1) };
  }
  if (params.action === 'find' && Array.isArray(params.paths))
    params = {
      ...params,
      paths: params.paths.map((p) =>
        typeof p === 'string' && p.endsWith('/') && !p.endsWith('//') && p !== '/'
          ? p.slice(0, -1)
          : p,
      ),
    };
  if (params.action === 'read' && Array.isArray(params.targets)) {
    if (
      params.api_version === undefined &&
      params.targets.length === 1 &&
      typeof params.symbol === 'string' &&
      params.targets[0]?.symbol === params.symbol &&
      params.symbol_uid === undefined &&
      params.start_line === undefined &&
      params.end_line === undefined &&
      params.targets[0].symbol_uid === undefined &&
      params.targets[0].start_line === undefined &&
      params.targets[0].end_line === undefined
    ) {
      const { symbol: _symbol, ...rest } = params;
      params = rest;
    }
    const hasTop =
      params.symbol !== undefined ||
      params.symbol_uid !== undefined ||
      params.start_line !== undefined ||
      params.end_line !== undefined;
    if (
      hasTop &&
      params.targets.length === 1 &&
      params.targets[0] &&
      typeof params.targets[0] === 'object'
    ) {
      const target = params.targets[0];
      if (
        target.symbol !== undefined ||
        target.symbol_uid !== undefined ||
        target.start_line !== undefined ||
        target.end_line !== undefined
      )
        throw new Error(
          'Put selectors in the target only. Example: {action:"read",targets:[{path:"a.ts",start_line:1,end_line:2}]}.',
        );
      const { symbol, symbol_uid, start_line, end_line, ...rest } = params;
      params = {
        ...rest,
        targets: [
          {
            ...target,
            ...(symbol !== undefined ? { symbol } : {}),
            ...(symbol_uid !== undefined ? { symbol_uid } : {}),
            ...(start_line !== undefined ? { start_line } : {}),
            ...(end_line !== undefined ? { end_line } : {}),
          },
        ],
      };
    }
    params = {
      ...params,
      targets: params.targets!.map((target) => {
        if (!target || typeof target !== 'object' || !('format' in target)) return target;
        const { format, ...rest } = target as typeof target & { format?: unknown };
        const hasSymbol = rest.symbol !== undefined || rest.symbol_uid !== undefined;
        const hasRange = rest.start_line !== undefined || rest.end_line !== undefined;
        if (
          !(
            format === 'auto' ||
            (format === 'full' &&
              !hasSymbol &&
              (!hasRange ||
                (modern && rest.start_line !== undefined && rest.end_line !== undefined))) ||
            (format === 'slice' && !hasSymbol && rest.start_line !== undefined) ||
            (format === 'symbol' && hasSymbol && !hasRange)
          )
        )
          throw new Error(
            'Target format conflicts with its selector. Example: {action:"read",targets:[{path:"a.ts",format:"slice",start_line:1,end_line:2}]}.',
          );
        return rest;
      }),
    };
    const targets = params.targets!;
    if (!params.format)
      return {
        ...params,
        format: targets.every((t) => t && (t.symbol || t.symbol_uid)) ? 'symbol' : 'auto',
      };
    if (
      params.format === 'full' &&
      targets.every(
        (t) =>
          t &&
          t.symbol === undefined &&
          t.symbol_uid === undefined &&
          ((t.start_line === undefined && t.end_line === undefined) ||
            (modern && t.start_line !== undefined && t.end_line !== undefined)),
      )
    )
      return { ...params, format: 'auto' };
    if (
      params.format === 'slice' &&
      targets.every(
        (t) =>
          t && t.start_line !== undefined && t.symbol === undefined && t.symbol_uid === undefined,
      )
    )
      return { ...params, format: 'auto' };
  }
  if (
    params.action === 'read' &&
    (!params.format ||
      (modern &&
        params.format === 'full' &&
        params.start_line !== undefined &&
        params.end_line !== undefined &&
        !params.symbol &&
        !params.symbol_uid)) &&
    (params.start_line !== undefined || params.end_line !== undefined)
  )
    return { ...params, format: 'slice' };
  if (params.action !== 'auto') return params;
  const search =
    params.pattern !== undefined || params.patterns !== undefined || params.file_glob !== undefined;
  const read = Boolean(params.path || params.targets);
  const symbol = Boolean(params.symbol || params.symbol_uid);
  if ((search && (read || symbol || params.query)) || (params.query && (read || symbol)))
    throw new Error('auto accepts one task, search, path, or symbol selector.');
  if (search) return { ...params, action: 'find' };
  if (read) return normalizeContextAuto({ ...params, action: 'read' });
  if (symbol) return { ...params, action: 'symbol' };
  if (params.query?.trim()) return { ...params, action: 'context' };
  throw new Error('auto requires query, pattern, patterns, path, targets, or symbol.');
}
