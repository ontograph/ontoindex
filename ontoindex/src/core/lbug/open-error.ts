export type LbugOpenErrorKind =
  | 'lock'
  | 'resource'
  | 'permission'
  | 'corrupt'
  | 'incompatible'
  | 'unknown';

/** Diagnostics used by the pool's existing lock retry and WAL recovery policy. */
export function classifyLbugOpenDiagnostic(message: string): 'lock' | 'wal' | 'other' {
  if (
    /Could not set lock/i.test(message) ||
    /\b(file|database|db)\s+lock\b|\block\s+(held|file|conflict)\b/i.test(message) ||
    /resource temporarily unavailable|\b(EAGAIN|EWOULDBLOCK)\b/i.test(message)
  )
    return 'lock';
  if (
    /\bwal\b/i.test(message) &&
    /corrupt|checksum|replay|past the end of the file|truncat/i.test(message)
  )
    return 'wal';
  return 'other';
}

const NATIVE_READ_FAILURE = /reading past the end of the file|cannot read from file/i;

/** Retry only the native buffer-pool contention error, never other resource failures. */
export function isLbugBufferPoolExhausted(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /buffer pool is full and no memory could be freed/i.test(message);
}

export async function retryLbugBufferPoolRead<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isLbugBufferPoolExhausted(error)) throw error;
    if (signal?.aborted) throw error;
    return operation();
  }
}

/** Wait for siblings to release their buffers before retrying failed reads one at a time. */
export async function settleLbugReads<T>(
  operations: Array<() => Promise<T>>,
  signal?: AbortSignal,
): Promise<PromiseSettledResult<T>[]> {
  const results = await Promise.allSettled(operations.map((operation) => operation()));
  for (let index = 0; index < results.length; index++) {
    const result = results[index];
    if (result.status === 'rejected' && isLbugBufferPoolExhausted(result.reason)) {
      if (signal?.aborted) continue;
      const [retry] = await Promise.allSettled([operations[index]()]);
      results[index] = retry;
    }
  }
  return results;
}

export function classifyLbugOpenError(error: unknown): LbugOpenErrorKind {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  const diagnostic = `${code} ${message}`;
  if (classifyLbugOpenDiagnostic(diagnostic) === 'lock') return 'lock';
  if (
    /\b(ENOMEM|EMFILE|ENFILE)\b|allocation|out of memory|unable to allocate memory|buffer pool is full and no memory could be freed/i.test(
      diagnostic,
    )
  )
    return 'resource';
  if (/\b(EACCES|EPERM)\b/i.test(diagnostic)) return 'permission';
  if (
    /corrupt|checksum|truncated|malformed database|invalid database file|not a valid [\w-]* ?database file/i.test(
      message,
    )
  )
    return 'corrupt';
  if (NATIVE_READ_FAILURE.test(message) && classifyLbugOpenDiagnostic(diagnostic) !== 'wal')
    return 'corrupt';
  if (/storage version|incompatible|unsupported version|version mismatch/i.test(message))
    return 'incompatible';
  return 'unknown';
}

export class LbugOpenError extends Error {
  declare readonly cause: unknown;
  readonly phase = 'native-open' as const;
  readonly kind: LbugOpenErrorKind;

  constructor(
    readonly dbPath: string,
    cause: unknown,
    message = cause instanceof Error ? cause.message : String(cause),
  ) {
    super(message, { cause });
    this.name = 'LbugOpenError';
    this.kind = classifyLbugOpenError(cause);
  }
}
