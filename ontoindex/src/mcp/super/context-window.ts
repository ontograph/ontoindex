import { namedFileMatcher } from './context-excerpt-selection.js';
import { behaviorSignals, dependencyLine } from './context-behavior.js';

type Candidate = { path: string; contentTerms: string[] };
type Hit = { line: number; text: string };

export type ImplementationWindow = {
  path: string;
  start: number;
  end: number;
  anchor: number;
  text: string;
  structural?: boolean;
  signature?: { start: number; end: number };
};

// Score a bounded neighborhood rather than a whole file. Paths are not
// evidence of behavior. A rare identifier or a comment can locate behavior
// but imports, tests and standalone documentation should not win on their own.
export function implementationWindow(
  files: Candidate[],
  terms: string[],
  query: string,
  lines: (path: string) => Iterable<Hit>,
  shortlist?: ImplementationWindow[],
): ImplementationWindow | undefined {
  if (terms.length < 3) return;
  const weights = new Map<string, number>();
  for (const term of terms) {
    const stem = term.slice(0, 6);
    if (stem.length < 3) continue;
    const frequency = files.filter((f) => f.contentTerms.includes(term)).length;
    weights.set(stem, 1 + Math.min(2, Math.log((files.length + 1) / (frequency + 1))));
  }
  const words: string[] = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const identifiers = [
    ...new Set(
      words
        .filter(
          (w) => (w.length >= 3 && /[a-z\d][A-Z]|_/.test(w)) || /\d[A-Za-z]|[A-Za-z]\d/.test(w),
        )
        .map((w) => w.toLowerCase()),
    ),
  ].slice(0, 8);
  const named = namedFileMatcher(query);
  const needles = [...weights.keys()];
  let best: ImplementationWindow | undefined;
  let high = 0;
  const signals = shortlist ? behaviorSignals(query) : undefined;
  const finalists: Array<{ strength: number; hint: ImplementationWindow }> = [];
  for (const file of files.slice(0, 16)) {
    if (file.contentTerms.length < 2 || /\.(?:jsonl?|md|map|lock|csv|svg)$/i.test(file.path))
      continue;
    const fileBonus = named(file.path) ? 4 : 0;
    let localBest = 0;
    let local: ImplementationWindow | undefined;
    const recent: Array<{
      line: number;
      text: string;
      keys: string[];
      behavior: boolean;
      comment: boolean;
      exact: boolean;
      score: number;
    }> = [];
    let count = 0;
    for (const { line, text } of lines(file.path)) {
      if (++count > 4096) break;
      if (
        !text ||
        text.length > 512 ||
        (!signals?.init &&
          /^\s*(?:import\b|from\s+\S+\s+import\b|use\s+[\w\\]+;|#include\b)/.test(text))
      )
        continue;
      const lower = text.toLowerCase();
      const keys = needles.filter((k) => lower.includes(k));
      if (!keys.length) continue;
      const dependency = signals?.init && dependencyLine.test(text);
      const comment =
        !dependency &&
        (/^\s*(?:\/\/|\/\*|\*|#|<!--)/.test(text) || Boolean(signals && /^\s*;\s/.test(text)));
      const exact =
        identifiers.length > 0 &&
        (lower.match(/[\p{L}\p{N}_]+/gu) ?? []).some((word) => identifiers.includes(word));
      const behavior =
        !comment &&
        /\b(?:if|throw|raise|catch|except|return|await|case|yield)\b|=>|\?\?|\?|[.\w]\s*\(/.test(
          text,
        );
      // Give definitions and mapping keys more weight than incidental uses.
      const mappedKey = /^\s*['"`]([\p{L}\p{N}_]+)['"`]\s*(?:=>|:)/u.exec(lower)?.[1];
      const declaration = exact
        ? /\b(?:function|class|def|func|fn|const|let|var)\s+([\p{L}\p{N}_]+)/u.exec(lower)?.[1]
        : undefined;
      const defines = identifiers.includes(mappedKey ?? declaration ?? '');
      const score =
        keys.reduce((sum, k) => sum + weights.get(k)!, 0) +
        (behavior ? 1 : 0) +
        (exact ? 2 : 0) +
        (defines ? 6 : 0) +
        (comment ? 0 : (signals?.score(text) ?? 0));
      // Literal diagnostics can repeat the entire task without implementing it.
      if (/^\s*(?:[?:+]\s*)?['"`]/.test(text) && !mappedKey) continue;
      while (recent.length && line - recent[0].line > 5) recent.shift();
      recent.push({ line, text, keys, comment, behavior, exact, score });
      const code = recent.filter((h) => !h.comment);
      if (!code.length) continue;
      const distinct = new Set(recent.flatMap((h) => h.keys));
      if (
        distinct.size < 3 &&
        !code.some((h) => h.exact && h.behavior) &&
        !(dependency && keys.length >= 2)
      )
        continue;
      const anchor = code.reduce((a, b) => (a.score >= b.score ? a : b));
      const coverage = [...distinct].reduce((sum, k) => sum + weights.get(k)!, 0);
      const strength =
        coverage +
        fileBonus +
        anchor.score * 0.55 +
        Number(code.some((h) => h.behavior)) +
        Number(code.some((h) => h.exact)) * 2 -
        (line - recent[0].line) * 0.08;
      if (strength > localBest) {
        localBest = strength;
        const start = Math.max(1, anchor.line - 8);
        local = {
          path: file.path,
          start,
          end: anchor.line + 8,
          anchor: anchor.line,
          text: anchor.text,
        };
      }
    }
    if (local) {
      if (localBest > high) {
        best = local;
        high = localBest;
      }
      if (shortlist) finalists.push({ strength: localBest, hint: local });
    }
  }
  // One alternative per file. A clear winner needs no extra source read.
  if (shortlist && best) {
    const runner = finalists
      .filter((f) => f.hint !== best && f.strength >= high * 0.8)
      .sort((a, b) => b.strength - a.strength)[0];
    if (runner) shortlist.push(runner.hint);
  }
  return best;
}

/** Assemble complete UTF-8 parts only. A partial neighboring line is a
 * boundary, never a reason to discard a verified anchor or claim coverage. */
export function verifiedWindow(hint: ImplementationWindow, parts: Array<Record<string, unknown>>) {
  const complete = new Map<number, string>();
  let pending = '';
  for (const part of parts) {
    const piece = part.part as { index: number; continues: boolean } | undefined;
    if (!piece?.index) pending = '';
    pending += String(part.text);
    if (!piece?.continues) complete.set(Number(part.line), pending);
  }
  const anchor = complete.get(hint.anchor);
  if (anchor !== hint.text) return;
  if (hint.structural && process.env.ONTOINDEX_BLOCK_RANKING === '1') {
    const lines: string[] = [];
    for (let line = hint.start; line <= hint.end; line++) {
      if (!complete.has(line)) break;
      lines.push(line + ': ' + complete.get(line));
    }
    const content = lines.join('\n');
    if (lines.length === hint.end - hint.start + 1 && Buffer.byteLength(content) <= 760)
      return { startLine: hint.start, endLine: hint.end, content };
    // A wide syntax node cannot be represented faithfully in this budget.
    // Fall back to the verified local window.
  }
  let start = hint.anchor,
    end = start;
  const numbered = (line: number) => line + ': ' + complete.get(line);
  const lines = [numbered(start)];
  const maxBytes = 760;
  let bytes = Buffer.byteLength(lines[0]);
  if (bytes > maxBytes) return;
  for (let radius = 1; radius <= 8; radius++) {
    for (const line of [hint.anchor - radius, hint.anchor + radius]) {
      if (!complete.has(line) || (line !== start - 1 && line !== end + 1)) continue;
      const text = numbered(line);
      const size = Buffer.byteLength(text) + 1;
      if (bytes + size > maxBytes) continue;
      bytes += size;
      if (line < start) {
        lines.unshift(text);
        start = line;
      } else {
        lines.push(text);
        end = line;
      }
    }
  }
  return { startLine: start, endLine: end, content: lines.join('\n') };
}
