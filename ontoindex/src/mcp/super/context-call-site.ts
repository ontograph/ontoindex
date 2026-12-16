import type { ImplementationWindow } from './context-window.js';

type Row = Record<string, unknown>;
export const CALL_SITE = 'Caller of the displayed declaration (CALLS).';
export const HANDLER = 'Same exception type; handler reachability unverified.';

// An exception type is not a CALLS edge. Only suggest a typed handler when
// the query names the thrown type and the same file contains the handler.
export function handlerWindow(
  hint: ImplementationWindow,
  query: string,
  hits: Iterable<{ line: number; text: string }>,
): ImplementationWindow | undefined {
  const name = /^\s*(?:throw|raise)\s+(?:new\s+)?([A-Za-z_]\w*)\s*\(/.exec(hint.text)?.[1];
  if (!name || !query.match(/[\p{L}\p{N}_]+/gu)?.includes(name)) return;
  const handler = new RegExp(String.raw`^\s*(?:}\s*)?(?:except\s+|catch\s*\(\s*)${name}\b`);
  let count = 0;
  for (const { line, text } of hits) {
    if (++count > 4096) break;
    if (text.length <= 512 && handler.test(text) && Math.abs(line - hint.anchor) > 8)
      return { path: hint.path, start: line, end: line + 3, anchor: line, text };
  }
}

export const POSSIBLE_CALL = 'Matching invocation; target unverified.';
export function isCompanion(value: unknown) {
  return value === CALL_SITE || value === HANDLER || value === POSSIBLE_CALL;
}

export function declaredName(content: string) {
  return /^(?:\d+: )?\s*(?:(?:export|default|public|private|static|async|protected)\s+)*(?:function|const|let|def|func|fn)\s+([A-Za-z_]\w*)\b/m.exec(
    content,
  )?.[1];
}

// Do not promote examples in inline comments or diagnostic strings. This
// is a conservative single-line filter, not a language-specific parser.
function hasInvocation(text: string, call: RegExp, name: string) {
  if (declaredName(text) === name) return false;
  const code = text.replace(
    /"(?:\\.|[^"\\])*("|$)|'(?:\\.|[^'\\])*('|$)|`(?:\\.|[^`\\])*(`|$)|\/\*.*?(?:\*\/|$)|(?:\/\/|#).*$/g,
    ' ',
  );
  return call.test(code);
}

// A ranked file may have no symbol in the short graph response. Look for an
// exact invocation of a distinctive name in the existing lexical results.
// Never report this as a graph relationship.
export function possibleCall(
  hint: ImplementationWindow,
  paths: string[],
  lines: (path: string) => Iterable<{ line: number; text: string }>,
) {
  let name: string | undefined;
  let count = 0;
  for (const hit of lines(hint.path)) {
    if (++count > 4096 || hit.line > hint.anchor) break;
    if (hint.anchor - hit.line <= 3 && hit.text.length <= 512)
      name = declaredName(hit.text) ?? name;
  }
  if (!name || name.length < 8) return;
  const call = new RegExp(String.raw`(?:^|[^\w$])${name}\s*\(`);
  for (const path of paths.slice(0, 8)) {
    if (path === hint.path) continue;
    for (const { line, text } of lines(path)) {
      if (++count > 8192) return;
      if (text.length > 512 || /^\s*\*/.test(text)) continue;
      if (hasInvocation(text, call, name))
        return {
          name,
          window: { path, start: Math.max(1, line - 4), end: line + 2, anchor: line, text },
        };
    }
  }
}

// Four-line pagination can separate an invocation from its guard. Join
// adjacent complete blocks of the same symbol without duplicating them.
export function takeCaller(excerpts: Row[], index: number): Row {
  const [caller] = excerpts.splice(index, 1);
  const pos = excerpts.findIndex(
    (e, i) =>
      i > 0 &&
      e.path === caller.path &&
      e.source === caller.source &&
      e.indexedCommit === caller.indexedCommit &&
      e.reason === caller.reason &&
      e.relatedUid === caller.relatedUid &&
      !e.part &&
      !e.truncated &&
      Number(e.endLine) + 1 === caller.startLine &&
      typeof e.content === 'string' &&
      /^\d+: \s*(?:if|try|unless|while|case|catch|except|for|switch|match)\b/m.test(e.content),
  );
  if (pos > 0) {
    const previous = excerpts[pos];
    const content = previous.content + '\n' + caller.content;
    if (Buffer.byteLength(content) <= 760) {
      excerpts.splice(pos, 1);
      return { ...caller, startLine: previous.startLine, content, reason: CALL_SITE };
    }
  }
  return { ...caller, reason: CALL_SITE };
}

// Reuse verified, already pageable source blocks. A path or a similar name
// alone is insufficient: require an unambiguous graph endpoint, a caller
// identity, and a visible invocation inside the caller.
export function selectCaller(
  excerpts: Row[],
  symbols: Row[],
  calls: Row[],
  terms: string[],
): number {
  const lead = excerpts[0];
  if (!lead || lead.part || lead.truncated || typeof lead.content !== 'string') return -1;
  const name = declaredName(lead.content);
  if (!name) return -1;
  const callers = new Set<string>();
  const targets = new Set<string>();
  const incoming = new Map<string, Set<string>>();
  for (const edge of calls) {
    if (
      String(edge.type).toLowerCase() !== 'calls' ||
      typeof edge.uid !== 'string' ||
      typeof edge.fromUid !== 'string' ||
      edge.uid === edge.fromUid
    )
      continue;
    const reverse = edge.direction === 'incoming';
    if (!reverse && edge.direction !== 'outgoing') continue;
    const caller = reverse ? edge.uid : edge.fromUid;
    const target = reverse ? edge.fromUid : edge.uid;
    if (!incoming.has(target)) incoming.set(target, new Set());
    incoming.get(target)!.add(caller);
    if ((reverse ? edge.from : edge.name) !== name) continue;
    if (
      reverse
        ? !symbols.some(
            (s) =>
              s.uid === target &&
              s.path === lead.path &&
              s.startLine !== undefined &&
              Number(s.startLine) >= Number(lead.startLine) &&
              Number(s.startLine) <= Number(lead.endLine),
          )
        : edge.path !== lead.path
    )
      continue;
    callers.add(caller);
    targets.add(target);
  }
  if (targets.size !== 1) return -1;
  const invocation = new RegExp(String.raw`(?:^|[^\w$])${name}\s*\(`);
  let best = -1,
    high = -1;
  for (let i = 1; i < excerpts.length; i++) {
    const block = excerpts[i];
    if (
      block.part ||
      block.truncated ||
      typeof block.content !== 'string' ||
      Buffer.byteLength(block.content) > 760
    )
      continue;
    const uid =
      block.relatedUid ??
      symbols.find(
        (s) =>
          s.path === block.path &&
          callers.has(String(s.uid)) &&
          Number(s.startLine) <= Number(block.startLine) &&
          Number(s.endLine) >= Number(block.endLine),
      )?.uid;
    if (typeof uid !== 'string' || !callers.has(uid)) continue;
    const body = block.content
      .split('\n')
      .map((line) => line.replace(/^\d+: \s*/, ''))
      .filter((line) => !/^(?:\/\/|#|\/\*|\*|['"@`])/.test(line));
    if (!body.some((line) => hasInvocation(line, invocation, name))) continue;
    // Prefer a distinct caller with another observed incoming edge. Avoid
    // counting a two-node cycle as an additional hop.
    const chained = Array.from(incoming.get(uid) ?? []).some((parent) => !targets.has(parent));
    const text = body.join(' ').toLowerCase();
    const score =
      Number(chained) +
      2 * Number(block.path !== lead.path) +
      terms.filter((t) => text.includes(t.slice(0, 6))).length;
    if (score > high) {
      high = score;
      best = i;
    }
  }
  return best;
}
