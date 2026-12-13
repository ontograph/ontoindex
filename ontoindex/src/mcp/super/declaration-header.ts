/** Extract a conservative callable header from bounded, numbered source parts. */
export function declarationHeader(
  parts: Array<Record<string, unknown>>,
  _truncated: boolean,
): Array<Record<string, unknown>> | undefined {
  if (parts.length === 0) return undefined;
  let depth = 0;
  let completedParameters = false;
  let angleDepth = 0;
  const python = /^\s*(?:async\s+)?def\s/.test(String(parts[0]?.text ?? ''));
  const result: Array<Record<string, unknown>> = [];
  for (const part of parts) {
    const text = String(part.text ?? '');
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      // Complex strings and comments before the body require a language parser.
      if (
        char === "'" ||
        char === '"' ||
        char === '`' ||
        (char === '/' && (text[i + 1] === '/' || text[i + 1] === '*'))
      )
        return undefined;
      if (char === '(') {
        depth++;
      } else if (char === ')') {
        if (depth === 0) return undefined;
        depth--;
        if (depth === 0) completedParameters = true;
      } else if (
        python &&
        char === ':' &&
        completedParameters &&
        depth === 0 &&
        text.slice(i + 1).trim()
      )
        return undefined;
      else if (char === '<') angleDepth++;
      else if (char === '>' && angleDepth > 0) angleDepth--;
      else if ((char === '{' || char === ';') && depth > 0) return undefined;
      else if ((char === '{' || char === ';') && completedParameters && depth === 0) {
        if (angleDepth > 0 || text.slice(0, i).trimEnd().endsWith(':')) return undefined;
        const prefix = text.slice(0, i);
        if (prefix) result.push({ line: part.line, text: prefix });
        return result;
      }
    }
    // A partial line before the terminator cannot safely be reconstructed here.
    if (part.part) return undefined;
    result.push({ line: part.line, text });
    if (python && completedParameters && depth === 0 && text.trimEnd().endsWith(':')) return result;
  }
  return undefined;
}
