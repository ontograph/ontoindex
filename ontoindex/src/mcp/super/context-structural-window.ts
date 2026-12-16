import { getLanguageFromFilename } from 'ontoindex-shared';
import { createParserForLanguage } from '../../core/tree-sitter/parser-loader.js';
import { getTreeSitterBufferSize } from '../../core/ingestion/constants.js';
import { behaviorSignals } from './context-behavior.js';
import type { ImplementationWindow } from './context-window.js';

/** Refine a lexical hit using a bounded AST walk. An unsupported or invalid
 * grammar leaves the original lexical candidate untouched. */
export async function structuralWindow(
  path: string,
  text: string,
  query: string,
  terms: string[],
  fallback: ImplementationWindow,
): Promise<ImplementationWindow> {
  const language = getLanguageFromFilename(path);
  if (!language || Buffer.byteLength(text) > 512 * 1024) return fallback;
  try {
    const parser = await createParserForLanguage(language, path, text);
    parser.setTimeoutMicros(50_000);
    const tree = parser.parse(text, undefined, {
      bufferSize: getTreeSitterBufferSize(text.length),
    });
    if (tree.rootNode.hasError) return fallback;
    const needles = [...new Set(terms.map((term) => term.toLowerCase().slice(0, 6)))].filter(
      (term) => term.length >= 3,
    );
    const signals = behaviorSignals(query);
    const words: string[] = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    const identifiers = words
      .filter(
        (word) =>
          word.length >= 3 && (/[a-z\d][A-Z]|_/.test(word) || /\d[A-Za-z]|[A-Za-z]\d/.test(word)),
      )
      .map((word) => word.toLowerCase());
    const exact = (line: string) =>
      (line.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).some((word) =>
        identifiers.includes(word),
      );
    const fallbackExact = exact(fallback.text);
    const sourceLines = text.split('\n');
    const blockRanking = process.env.ONTOINDEX_BLOCK_RANKING === '1';
    const kinds = blockRanking
      ? [
          [/(?:condition|branch|if|услови|ветв)/iu, /(?:if|conditional|switch|case|match)/i],
          [/(?:calculat|comput|sum|расч|вычисл)/iu, /(?:binary|arithmetic|assignment)/i],
          [/(?:assign|update|set|присва|измен)/iu, /(?:assignment|declaration)/i],
          [/(?:call|invok|вызов)/iu, /call/i],
          [/(?:error|fail|throw|ошиб|исключ)/iu, /(?:throw|raise|catch|if)/i],
          [/(?:return|result|возвращ|результ)/iu, /return/i],
          [/(?:parameter|argument|параметр|аргумент)/iu, /(?:function|method|call)/i],
          [/(?:constraint|validat|огранич|провер)/iu, /(?:if|conditional|throw)/i],
        ]
          .filter(([intent]) => intent.test(query))
          .map(([, kind]) => kind)
      : [];
    const stack = [tree.rootNode];
    let remaining = 5000;
    let bestScore = 0;
    let best = fallback;
    while (stack.length && remaining-- > 0) {
      const node = stack.pop()!;
      const start = node.startPosition.row + 1;
      const end = node.endPosition.row + 1;
      // Spend the shared node budget near the verified lexical hit first.
      // Other branches remain eligible after that neighborhood is visited.
      const containing = [];
      const nearby = [];
      const distant = [];
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (!child) continue;
        const first = child.startPosition.row + 1;
        const last = child.endPosition.row + 1;
        if (first <= fallback.anchor && last >= fallback.anchor) containing.push(child);
        else if (first <= fallback.anchor + 80 && last >= fallback.anchor - 80) nearby.push(child);
        else distant.push(child);
      }
      for (const group of [distant, nearby, containing])
        for (let i = group.length - 1; i >= 0; i--) stack.push(group[i]);
      if (!/(?:statement|expression|clause|branch|declaration|definition|method)/i.test(node.type))
        continue;
      if (end - start > 20 || node.endIndex - node.startIndex > 3000) continue;
      const lines = node.text.split('\n');
      const covered = new Set<string>();
      let blockBehavior = 0;
      let blockExact = false;
      let anchorScore = 0;
      let anchor = -1;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*(?:\/\/|\/\*|\*|#|import\b)/.test(line)) continue;
        const lower = line.toLowerCase();
        const matched = needles.filter((term) => lower.includes(term));
        for (const term of matched) covered.add(term);
        const coverage = matched.length;
        const lineExact = exact(line);
        blockExact ||= lineExact;
        const behavior = signals.score(line);
        blockBehavior = Math.max(blockBehavior, behavior);
        if (!coverage) continue;
        const score = coverage * 2 + behavior + (lineExact ? 4 : 0);
        if (score > anchorScore) {
          anchorScore = score;
          anchor = start + i;
        }
      }
      if (anchor < 0 || (fallbackExact && !blockExact)) continue;
      const kindBonus = blockRanking && kinds.some((kind) => kind.test(node.type)) ? 1 : 0;
      const score =
        covered.size * 2 + blockBehavior + (blockExact ? 4 : 0) + anchorScore * 0.25 + kindBonus;
      if (score > bestScore) {
        bestScore = score;
        // Preserve the complete enclosing method when small; otherwise use the
        // complete statement/branch containing the matched behavior.
        let selected = node;
        let signature: { start: number; end: number } | undefined;
        if (blockRanking) {
          for (let parent = node.parent; parent; parent = parent.parent) {
            const span = parent.endPosition.row - parent.startPosition.row;
            if (/(?:function|method|constructor)/i.test(parent.type)) {
              if (span <= 20 && Buffer.byteLength(parent.text) <= 650) selected = parent;
              else {
                const body = parent.childForFieldName('body');
                const start = parent.startPosition.row + 1;
                const end = body ? body.startPosition.row + 1 : start;
                if (end - start <= 4 && end < selected.startPosition.row + 1)
                  signature = { start, end };
              }
              break;
            }
            if (
              span <= 20 &&
              Buffer.byteLength(parent.text) <= 650 &&
              /(?:if_statement|conditional|call_expression)/i.test(parent.type)
            )
              selected = parent;
          }
        }
        best = {
          path,
          start: blockRanking ? selected.startPosition.row + 1 : Math.max(1, anchor - 4),
          end: blockRanking ? selected.endPosition.row + 1 : anchor + 4,
          anchor,
          text: sourceLines[anchor - 1].replace(/\r$/, ''),
          ...(blockRanking ? { structural: true } : {}),
          ...(signature ? { signature } : {}),
        };
      }
    }
    return best;
  } catch {
    return fallback;
  }
}
