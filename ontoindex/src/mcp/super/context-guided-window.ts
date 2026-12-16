import { behaviorSignals, dependencyLine } from './context-behavior.js';
import { verifiedWindow, type ImplementationWindow } from './context-window.js';

type Row = Record<string, unknown>;

/** Refine only the chosen file, using the same pinned text as lexical retrieval. */
export function guidedWindow(
  path: string,
  lines: string[],
  query: string,
  terms: string[],
  symbols: Row[],
  previous = '',
) {
  const signals = behaviorSignals(query);
  if (
    signals.checkDependencies ||
    /\b(?:imports?|requires?|includes?|signature|declaration)\b|импорт|сигнатур|объявлен/iu.test(
      query,
    )
  )
    return;
  const words = new Set(query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
  const ranges = symbols.filter(
    (s) =>
      s.path === path &&
      typeof s.name === 'string' &&
      words.has(s.name.toLowerCase()) &&
      Number(s.startLine) >= 1 &&
      Number(s.endLine) >= Number(s.startLine) &&
      Number(s.endLine) <= lines.length &&
      lines[Number(s.startLine) - 1]?.toLowerCase().includes(s.name.toLowerCase()),
  );
  // Keep independent matches, but never let an enclosing class widen a named method.
  const named = ranges.filter(
    (outer) =>
      !ranges.some(
        (inner) =>
          Number(inner.startLine) >= Number(outer.startLine) &&
          Number(inner.endLine) <= Number(outer.endLine) &&
          (Number(inner.startLine) > Number(outer.startLine) ||
            Number(inner.endLine) < Number(outer.endLine)),
      ),
  );
  const needles = [...new Set(terms.map((t) => t.toLowerCase().slice(0, 6)))];
  const frequency = new Map<string, number>();
  const evidence = lines.map((text) => {
    if (
      text.length > 512 ||
      !text.trim() ||
      /^\s*(?:\/\/|\/\*|\*|#|<!--)/.test(text) ||
      dependencyLine.test(text)
    )
      return undefined;
    const lower = text.toLowerCase();
    const matches = needles.filter((term) => lower.includes(term));
    for (const term of matches) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return matches;
  });
  let high = 0;
  let best: ImplementationWindow | undefined;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const anchor = i + 1;
    const owner = named.find((s) => Number(s.startLine) <= anchor && anchor <= Number(s.endLine));
    if (named.length && !owner) continue;
    const matches = evidence[i];
    if (!matches || (!owner && !matches.length)) continue;

    const control =
      /\b(?:if|unless|switch|match|case|catch|except|throw|raise|return|yield|await)\b|\?\?/.test(
        text,
      );
    const signature =
      /\b(?:function|class|interface|def|func|fn)\s+|(?:=>|\)\s*(?::\s*[\w.<>[\]]+)?)\s*[{:]\s*$/.test(
        text,
      );
    if (!control && (signature || !/(?:[^!=<>])=(?!=)|[.\w]\s*\(/.test(text))) continue;
    const start = Math.max(Number(owner?.startLine ?? 1), anchor - 3);
    const end = Math.min(Number(owner?.endLine ?? lines.length), anchor + 4);
    const coverage = new Set(evidence.slice(start - 1, end).flatMap((terms) => terms ?? []));
    const rarity = matches.reduce((sum, term) => sum + 1 / Math.sqrt(frequency.get(term)!), 0);
    const score = coverage.size + rarity + signals.score(text) * 2 + Number(control);
    if (score > high) {
      high = score;
      best = { path, start, end, anchor, text };
    }
  }
  if (!best) return;
  const { start, end } = best;
  const block = verifiedWindow(
    best,
    lines.slice(start - 1, end).map((text, i) => ({ line: start + i, text })),
  );
  // Without a verified owner, a matching word elsewhere in the file
  // must not displace a more precise identifier in the original evidence.
  if (!named.length && previous && block) {
    const identifiers = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    if (
      identifiers.some(
        (id) => /[a-z\d][A-Z]|_/.test(id) && previous.includes(id) && !block.content.includes(id),
      )
    )
      return;
  }
  return block;
}
