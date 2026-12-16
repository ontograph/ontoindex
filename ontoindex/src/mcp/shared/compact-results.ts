type Row = Record<string, unknown>;

/** Optional wire representation. Every reference indexes the accompanying table. */
export function compactResults(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const page = value as Row;
  const field = page.action === 'find' ? 'matches' : page.action === 'read' ? 'results' : '';
  if (!field || !Array.isArray(page[field]) || (page[field] as unknown[]).length < 2) return value;
  const entries = page[field] as unknown[];
  if (entries.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry)))
    return value;
  const keys =
    field === 'matches' ? ['path'] : ['path', 'provenance', 'totalLines', 'byteLength', 'binary'];
  const tables: Record<string, unknown[]> = {};
  const lines: string[] = [];
  const lineObjects: unknown[] = [];
  const lineIndexes = new Map<string, number>();
  const objectIndexes = new Map<string, number>();
  const packed = entries.map((entry) => {
    const copy = { ...(entry as Row) };
    const refs: Record<string, number> = {};
    for (const key of keys) {
      if (!(key in copy)) continue;
      const table = (tables[key] ??= []);
      const serialized = JSON.stringify(copy[key]);
      let index = table.findIndex((item) => JSON.stringify(item) === serialized);
      if (index < 0) index = table.push(copy[key]) - 1;
      refs[key] = index;
      delete copy[key];
    }
    let readRef: number | undefined;
    if (
      field === 'matches' &&
      copy.read &&
      typeof copy.read === 'object' &&
      !Array.isArray(copy.read)
    ) {
      const read = { ...(copy.read as Row) };
      const template: Row = {};
      for (const key of ['action', 'path', 'read_mode']) {
        if (key in read) {
          template[key] = read[key];
          delete read[key];
        }
      }
      const table = (tables.readTemplate ??= []);
      let index = table.findIndex((item) => JSON.stringify(item) === JSON.stringify(template));
      if (index < 0) index = table.push(template) - 1;
      readRef = index;
      copy.read = read;
    }
    let lineRefs: number[] | undefined;
    let objectRefs: number[] | undefined;
    if (field === 'results' && Array.isArray(copy.lines)) {
      objectRefs = copy.lines.map((line) => {
        const serialized = JSON.stringify(line);
        let index = objectIndexes.get(serialized);
        if (index === undefined) {
          index = lineObjects.push(line) - 1;
          objectIndexes.set(serialized, index);
        }
        return index;
      });
      delete copy.lines;
    }
    if (field === 'results' && typeof copy.linesText === 'string') {
      lineRefs = copy.linesText.split('\n').map((line) => {
        let index = lineIndexes.get(line);
        if (index === undefined) {
          index = lines.push(line) - 1;
          lineIndexes.set(line, index);
        }
        return index;
      });
      delete copy.linesText;
    }
    return {
      value: copy,
      refs,
      ...(readRef !== undefined ? { readRef } : {}),
      ...(lineRefs ? { lineRefs } : {}),
      ...(objectRefs ? { objectRefs } : {}),
    };
  });
  const instruction =
    field === 'matches'
      ? 'For each entry, copy value, restore refs from tables[key][index], and merge tables.readTemplate[readRef] into read.'
      : 'For each entry, copy value, restore refs from tables[key][index], join lineRefs through lines with newline for linesText, and map objectRefs through lineObjects for lines.';
  const result = {
    ...page,
    [field]: packed,
    compactResults: {
      version: 1,
      tables,
      ...(lines.length ? { lines } : {}),
      ...(lineObjects.length ? { lineObjects } : {}),
      instruction,
    },
  };
  if ('compactResults' in page) return value;
  return Buffer.byteLength(JSON.stringify(result)) < Buffer.byteLength(JSON.stringify(value))
    ? result
    : value;
}
