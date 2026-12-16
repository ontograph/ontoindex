/** Machine-readable diagnostics supplement the existing human-readable MCP error. */
export function contextErrorDetails(
  error: unknown,
  args: Record<string, unknown>,
  invalid: boolean,
): Record<string, unknown> {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (invalid) {
    if (args.action === 'symbol' && args.depth !== undefined)
      return {
        code: 'INVALID_ARGUMENT',
        field: 'depth',
        nextRequest: { action: 'symbol', symbol: 'name', direction: 'upstream' },
      };
    if (args.action === 'find' && args.pattern !== undefined && args.literal !== undefined)
      return {
        code: 'INVALID_ARGUMENT',
        field: 'literal',
        nextRequest: { action: 'find', pattern: 'name' },
      };
    const message = error instanceof Error ? error.message : '';
    if (/^scope\b/.test(message) && ['context', 'symbol'].includes(String(args.action)))
      return {
        code: 'INVALID_ARGUMENT',
        field: 'scope',
        nextRequest:
          args.action === 'context'
            ? { action: 'context', query: 'describe the task' }
            : { action: 'symbol', symbol: 'name' },
      };
    const fields = [
      'response_budget_bytes',
      'task_budget_tokens',
      'expected_sha256',
      'within_symbol',
      'context_lines',
      'symbol_uid',
      'start_line',
      'end_line',
      'read_mode',
      'known_read_receipt',
      'track_reads',
      'budget_bytes',
      'token_budget',
      'api_version',
      'file_glob',
      'patterns',
      'pattern',
      'literal',
      'targets',
      'paths',
      'path',
      'scope',
      'depth',
      'symbol',
      'direction',
      'query',
      'format',
      'cursor',
      'task_id',
      'action',
    ];
    const field = fields.find((name) => new RegExp(`\\b${name}\\b`).test(message)) ?? 'action';
    const examples: Record<string, Record<string, unknown>> = {
      read: { action: 'read', path: 'src/example.ts' },
      find: { action: 'find', pattern: 'name' },
      symbol: { action: 'symbol', symbol: 'name' },
      context: { action: 'context', query: 'describe the task' },
    };
    return {
      code: 'INVALID_ARGUMENT',
      field,
      ...(typeof args.action === 'string' && examples[args.action]
        ? { nextRequest: examples[args.action] }
        : {}),
    };
  }
  if (code === 'CONTEXT_FILE_NOT_FOUND') return { code: 'FILE_NOT_FOUND', field: 'path' };
  if (code === 'EACCES' || code === 'EPERM' || code === 'CONTEXT_ACCESS_DENIED')
    return { code: 'PERMISSION_DENIED' };
  if (typeof code === 'string' && code.startsWith('workspace_')) return { code };
  return { code: 'INTERNAL_ERROR' };
}
