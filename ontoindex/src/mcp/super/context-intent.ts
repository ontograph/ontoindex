export type ContextIntent = 'definition' | 'usage' | 'impact' | 'tests' | 'error' | 'general';

/** Recognize broad retrieval goals; uncertain queries retain the neutral ranking. */
export function contextIntent(query: string): ContextIntent {
  const q = query.toLowerCase();
  if (
    /\b(?:impact|affected|dependents|consumers|breaks|breaking|dependencies)\b|влияни\p{L}*|затрон\p{L}*|завис\p{L}*/u.test(
      q,
    )
  )
    return 'impact';
  if (
    /\b(?:errors?|exceptions?|failures?|debug|diagnos\w*)\b|ошиб\p{L}*|исключени\p{L}*|сбо\p{L}*/u.test(
      q,
    )
  )
    return 'error';
  if (/\b(?:tests?|testing|specs?|coverage)\b|тест\p{L}*|покрыти\p{L}*/u.test(q)) return 'tests';
  if (
    /\b(?:usage|usages|uses|used|callers?|calls?|invok\w*|references?)\b|использ\p{L}*|вызыва\p{L}*|вызов\p{L}*/u.test(
      q,
    )
  )
    return 'usage';
  if (
    /\b(?:implement\w*|definition|defined|declare\w*|source)\b|реализац\p{L}*|реализова\p{L}*|определен\p{L}*/u.test(
      q,
    )
  )
    return 'definition';
  return 'general';
}
