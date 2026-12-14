import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { capturePath } from './context-output.js';
import { serializedMcpToolResultBytes } from '../shared/response-pages.js';
import { resolveContainedMetadataPath } from '../local/path-util.js';

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_LINES = 100_000;
const MAX_LINE = 4096;
const TTL = 24 * 60 * 60 * 1000;
const MAX_ARTIFACTS = 100;
const MAX_ANALYSIS_BYTES = 1024 * 1024;
const artifactsV2 = process.env.ONTOINDEX_ARTIFACTS_V2 === '1';

function sensitivePath(value: string): boolean {
  return value
    .split(/[\\/]/)
    .some((part) =>
      /^(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|private[-_.]?key(?:\..*)?|service[-_.]?account(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i.test(
        part,
      ),
    );
}
function rejectPrivateKey(text: string): void {
  if (/-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----/.test(text))
    throw new Error('Private key content cannot be ingested.');
}

function bounded(value: unknown, fallback: number, max: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, max)
    : fallback;
}
function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w.-]{1,128}$/.test(value))
    throw new Error('Invalid artifact id.');
  return value;
}
function fit(result: Record<string, unknown>, budget: number): Record<string, unknown> {
  const limit = Math.max(512, Math.min(40000, budget));
  const size = () => serializedMcpToolResultBytes(JSON.stringify(result));
  for (const key of ['matches', 'rows', 'artifacts', 'groups', 'fields', 'segments']) {
    const items = result[key];
    if (!Array.isArray(items) || size() <= limit) continue;
    result.complete = false;
    // Avoid serializing a 10,000-field schema once for each omitted field.
    let low = 0,
      high = items.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      result[key] = items.slice(0, mid);
      if (size() > limit) high = mid - 1;
      else low = mid;
    }
    result[key] = items.slice(0, low);
  }
  if (size() > limit) throw new Error('Artifact response exceeds budget.');
  return result;
}

async function openStore(): Promise<DatabaseSync> {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite?.DatabaseSync)
    throw new Error(
      'Artifact storage requires node:sqlite. Enable --experimental-sqlite on Node 22.12 or 23.0–23.3, or use a supported Node version with SQLite enabled.',
    );
  const parent = path.join(os.homedir(), '.ontoindex');
  await fs.mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const parentStat = await fs.lstat(parent);
  if (
    !parentStat.isDirectory() ||
    (parentStat.mode & 0o022) !== 0 ||
    (process.getuid && parentStat.uid !== process.getuid())
  )
    throw new Error('Artifact parent directory is not trusted.');
  const dir = path.join(parent, 'context-artifacts');
  await fs.mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const stat = await fs.lstat(dir);
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new Error('Artifact directory is not private.');
  const file = path.join(dir, 'store.sqlite');
  const handle = await fs.open(
    file,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const s = await handle.stat();
    if (!s.isFile() || (s.mode & 0o077) !== 0 || (process.getuid && s.uid !== process.getuid()))
      throw new Error('Artifact database is not private.');
  } finally {
    await handle.close();
  }
  const db = new sqlite.DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000; PRAGMA max_page_count=65536;
    CREATE TABLE IF NOT EXISTS artifacts (scope TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL, content TEXT NOT NULL, metadata TEXT NOT NULL, expires INTEGER NOT NULL, incomplete INTEGER NOT NULL, PRIMARY KEY(scope,id));
    CREATE VIRTUAL TABLE IF NOT EXISTS artifact_lines USING fts5(scope UNINDEXED, id UNINDEXED, line UNINDEXED, text);
    INSERT INTO artifact_lines(artifact_lines, rank) VALUES('secure-delete', 1);`);
  return db;
}

async function readInput(repo: string, request: Record<string, unknown>) {
  if ((typeof request.text === 'string') === (typeof request.path === 'string'))
    throw new Error('Provide exactly one of text or path.');
  if (typeof request.text === 'string') {
    if (Buffer.byteLength(request.text) > MAX_BYTES || request.text.includes('\0'))
      throw new Error('Artifact must be text of at most 32 MiB.');
    rejectPrivateKey(request.text);
    return { text: request.text, source: 'inline', metadata: {} };
  }
  const source = request.path as string;
  const capture = source.startsWith('capture:');
  if (!capture && sensitivePath(source))
    throw new Error('Sensitive repository paths cannot be ingested.');
  if (
    !capture &&
    (path.isAbsolute(source) || source.length > 256 || source.split(/[\\/]/).includes('..'))
  )
    throw new Error('Artifact path must be repository-relative without traversal.');
  const captured = capture ? await capturePath(repo, source) : undefined;
  const file = captured?.file ?? (await resolveContainedMetadataPath(repo, source));
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size > MAX_BYTES ||
      (capture && ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())))
    )
      throw new Error(
        'Artifact must be a regular private capture or repository file of at most 32 MiB.',
      );
    const buffer = await handle.readFile();
    const after = await handle.stat();
    if (
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    )
      throw new Error('Artifact changed while reading.');
    if (buffer.includes(0)) throw new Error('Artifact must be text.');
    const text = buffer.toString('utf8');
    rejectPrivateKey(text);
    return { text, source, metadata: captured ? { outcome: captured.outcome ?? null } : {} };
  } finally {
    await handle.close();
  }
}

function xmlRecords(text: string): Array<Record<string, unknown>> {
  // Strict subset: <root><row><field>text</field>...</row>...</root>.
  // No attributes, namespaces, DTD, processing instructions, comments or CDATA.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))
    throw new Error('Invalid XML control character.');
  let pos = 0;
  const ws = () => {
    while (/\s/.test(text[pos] ?? '') && pos < text.length) pos++;
  };
  const tag = (closing = false): string => {
    const match = /^<([/]?)([A-Za-z_][A-Za-z0-9_.-]*)>/.exec(text.slice(pos, pos + 140));
    if (!match || Boolean(match[1]) !== closing || match[2].length > 128)
      throw new Error('Unsupported or malformed XML row format.');
    pos += match[0].length;
    return match[2];
  };
  const decode = (value: string): string =>
    value.replace(/&([^;]*);/g, (_all, entity: string) => {
      const predefined: Record<string, string> = {
        amp: '&',
        lt: '<',
        gt: '>',
        quot: '"',
        apos: "'",
      };
      if (Object.hasOwn(predefined, entity)) return predefined[entity];
      if (/^#(?:[0-9]+|x[0-9a-fA-F]+)$/.test(entity)) {
        const code =
          entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        if (
          code === 9 ||
          code === 10 ||
          code === 13 ||
          (code >= 32 &&
            code <= 0x10ffff &&
            !(code >= 0xd800 && code <= 0xdfff) &&
            code !== 0xfffe &&
            code !== 0xffff)
        )
          return String.fromCodePoint(code);
      }
      throw new Error('Unsupported XML entity.');
    });
  ws();
  const declaration = /^<\?xml\s+version=(?:"1\.0"|'1\.0')\s*\?>/.exec(text.slice(pos));
  if (declaration) {
    pos += declaration[0].length;
    ws();
  }
  const root = tag();
  const rows: Array<Record<string, unknown>> = [];
  let rowName: string | undefined;
  while (true) {
    ws();
    if (text.startsWith(`</${root}>`, pos)) {
      tag(true);
      break;
    }
    const name = tag();
    if (rowName && rowName !== name) throw new Error('XML rows must use the same element name.');
    rowName = name;
    const row: Record<string, unknown> = Object.create(null);
    let count = 0;
    while (true) {
      ws();
      if (text.startsWith(`</${name}>`, pos)) {
        tag(true);
        break;
      }
      const key = tag();
      if (++count > 128 || Object.hasOwn(row, key))
        throw new Error('XML rows require at most 128 unique fields.');
      const end = text.indexOf('<', pos);
      if (end < 0) throw new Error('Malformed XML field.');
      const value = text.slice(pos, end);
      if (/&(?![^;\s<&]+;)/.test(value)) throw new Error('Malformed XML entity.');
      pos = end;
      if (tag(true) !== key) throw new Error('Mismatched XML field.');
      row[key] = decode(value);
    }
    rows.push(row);
    if (rows.length > 10000) throw new Error('XML exceeds 10000 records.');
  }
  ws();
  if (pos !== text.length) throw new Error('Unexpected XML content.');
  return rows;
}

function records(text: string): Array<Record<string, unknown>> {
  if (Buffer.byteLength(text) > MAX_ANALYSIS_BYTES)
    throw new Error(
      'Structured analysis is limited to 1 MiB; text search and line reads remain available.',
    );
  if (text.trimStart().startsWith('<')) return xmlRecords(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // CSV supports quoted fields, doubled quotes, and embedded newlines.
    const table: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let quoted = false;
    let closed = false;
    const csv = text.replace(/^\uFEFF/, '');
    for (let i = 0; i < csv.length; i++) {
      const ch = csv[i];
      if (quoted) {
        if (ch === '"' && csv[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (ch === '"') {
          quoted = false;
          closed = true;
        } else cell += ch;
      } else if (ch === '"' && cell === '' && !closed) quoted = true;
      else if (ch === ',' || ch === '\n' || ch === '\r') {
        row.push(cell);
        cell = '';
        closed = false;
        if (row.length > 128) throw new Error('CSV exceeds 128 columns.');
        if (ch !== ',') {
          if (ch === '\r' && csv[i + 1] === '\n') i++;
          table.push(row);
          row = [];
          if (table.length > 10001) throw new Error('CSV exceeds 10000 records.');
        }
      } else if (closed || ch === '"') throw new Error('Invalid CSV quoting.');
      else cell += ch;
    }
    if (quoted) throw new Error('Invalid CSV quoting.');
    if (cell || row.length || closed) {
      row.push(cell);
      table.push(row);
    }
    const headers = table.shift();
    if (
      !headers ||
      headers.length < 2 ||
      headers.length > 128 ||
      headers.some((h) => !h || h.length > 128) ||
      new Set(headers).size !== headers.length ||
      table.length > 10000 ||
      table.some((r) => r.length !== headers.length)
    )
      throw new Error(
        'Analysis requires JSON records or a CSV with a unique header and consistent columns.',
      );
    return table.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i]])));
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  if (
    rows.length > 10000 ||
    rows.some(
      (row) =>
        !row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length > 128,
    )
  )
    throw new Error('Analysis requires at most 10000 JSON objects with at most 128 fields each.');
  return rows as Array<Record<string, unknown>>;
}
function* iterateRecords(text: string): Generator<Record<string, unknown>> {
  let pos = 0;
  const ws = () => {
    while (pos < text.length && /\s/.test(text[pos])) pos++;
  };
  ws();
  if (text[pos] !== '[') {
    yield* records(text);
    return;
  }
  pos++;
  ws();
  let count = 0;
  if (text[pos] === ']') {
    pos++;
    ws();
    if (pos !== text.length) throw new Error('Invalid JSON array.');
    return;
  }
  while (pos < text.length) {
    ws();
    if (text[pos] !== '{') throw new Error('JSON array must contain objects.');
    const start = pos;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    do {
      const ch = text[pos++];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') quoted = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
      if (pos - start > MAX_ANALYSIS_BYTES) throw new Error('JSON record exceeds 1 MiB.');
    } while (pos < text.length && depth > 0);
    if (depth !== 0 || quoted) throw new Error('Invalid JSON record.');
    let row: unknown;
    try {
      row = JSON.parse(text.slice(start, pos));
    } catch {
      throw new Error('Invalid JSON record.');
    }
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length > 128)
      throw new Error('JSON records require at most 128 fields.');
    if (++count > 100000) throw new Error('JSON exceeds 100000 records.');
    yield row as Record<string, unknown>;
    ws();
    const delimiter = text[pos++];
    if (delimiter === ']') {
      ws();
      if (pos !== text.length) throw new Error('Invalid JSON array.');
      return;
    }
    if (delimiter !== ',') throw new Error('Invalid JSON array.');
    ws();
    if (text[pos] === ']') throw new Error('Invalid JSON array.');
  }
  throw new Error('Invalid JSON array.');
}
function field(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128)
    throw new Error('A field name of at most 128 characters is required.');
  return value;
}
function analyze(text: string, req: Record<string, unknown>): Record<string, unknown> {
  const operation = req.operation;
  const limit = bounded(req.limit, 20, 100);
  if (operation === 'diagnostics') {
    const groups = new Map<
      string,
      {
        severity: string;
        message: string;
        messageTruncated: boolean;
        count: number;
        samples: Array<{ line: number; text: string; truncated: boolean }>;
      }
    >();
    let line = 0,
      count = 0,
      capped = false,
      clipped = false,
      offset = 0;
    while (offset <= text.length) {
      const end = text.indexOf('\n', offset);
      const textLine = text.slice(offset, end < 0 ? text.length : end);
      offset = end < 0 ? text.length + 1 : end + 1;
      line++;
      const match = /\b(fatal|error|warning|warn)\b\s*:?[\t ]*(.*)/i.exec(textLine);
      if (!match) continue;
      count++;
      const severity = match[1].toLowerCase().replace(/^warn$/, 'warning');
      const fullMessage = match[2].trim();
      const message = fullMessage.slice(0, 512);
      const key = `${severity}\0${createHash('sha256').update(fullMessage).digest('hex')}`;
      if (message.length < fullMessage.length || textLine.length > 400) clipped = true;
      let group = groups.get(key);
      if (!group) {
        if (groups.size >= 10000) {
          capped = true;
          continue;
        }
        group = {
          severity,
          message,
          messageTruncated: message.length < fullMessage.length,
          count: 0,
          samples: [],
        };
        groups.set(key, group);
      }
      group.count++;
      if (group.samples.length < 3)
        group.samples.push({
          line,
          text: textLine.slice(0, 400),
          truncated: textLine.length > 400,
        });
    }
    const sorted = [...groups.values()].sort(
      (a, b) =>
        b.count - a.count ||
        a.severity.localeCompare(b.severity) ||
        a.message.localeCompare(b.message),
    );
    return {
      groups: sorted.slice(0, limit),
      count,
      complete: !capped && !clipped && sorted.length <= limit,
      warnings: ['Diagnostic grouping uses severity words; inspect source lines for context.'],
      ...(capped ? { groupsCapped: true } : {}),
    };
  }
  if (artifactsV2 && operation === 'segments') {
    if (Buffer.byteLength(text) > MAX_ANALYSIS_BYTES)
      throw new Error('Segment analysis is limited to 1 MiB.');
    const lines = text.split('\n');
    const segments: Array<{ kind: string; startLine: number; endLine: number }> = [];
    const classify = (line: string): string | undefined => {
      if (/\b(?:fatal|error|exception|traceback)\b/i.test(line)) return 'error';
      if (/^\s*(?:FAIL|PASS|✓|✗|×|(?:describe|it|test)\s*\()/i.test(line)) return 'test';
      if (/^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|def|fn)\s+/.test(line))
        return 'code';
      if (/^\s*[\[{]/.test(line)) return 'json';
      return undefined;
    };
    let start = 0;
    let kind = classify(lines[0]) ?? 'text';
    for (let i = 1; i <= lines.length; i++) {
      const next = i < lines.length ? classify(lines[i]) : undefined;
      const boundary = i === lines.length || i - start >= 40 || (next && next !== kind);
      if (!boundary) continue;
      segments.push({ kind, startLine: start + 1, endLine: i });
      start = i;
      kind = next ?? 'text';
    }
    return {
      segments: segments.slice(0, limit),
      count: segments.length,
      complete: segments.length <= limit,
      warnings: ['Segment kinds are heuristics; read the original lines for context.'],
    };
  }
  if (operation === 'query') {
    if (
      req.where !== undefined &&
      (!req.where || typeof req.where !== 'object' || Array.isArray(req.where))
    )
      throw new Error('where requires {field,value}.');
    const where = req.where as Record<string, unknown> | undefined;
    if (
      where &&
      (Object.keys(where).some((k) => !['field', 'value'].includes(k)) ||
        !Object.hasOwn(where, 'value') ||
        where.value === undefined)
    )
      throw new Error('where requires only field and value.');
    const whereField = where ? field(where.field) : undefined;
    const groupBy = req.group_by === undefined ? undefined : field(req.group_by);
    const fields =
      req.fields === undefined
        ? undefined
        : Array.isArray(req.fields) && req.fields.length > 0 && req.fields.length <= 30
          ? req.fields.map(field)
          : (() => {
              throw new Error('Provide 1 to 30 fields.');
            })();
    if (groupBy && fields) throw new Error('Use group_by or fields, not both.');
    const wanted = where ? JSON.stringify(where.value) : undefined;
    const rows: Record<string, unknown>[] = [];
    const counts = new Map<string, number>();
    let scanned = 0,
      count = 0;
    for (const row of iterateRecords(text)) {
      scanned++;
      if (
        where &&
        (!Object.hasOwn(row, whereField!) || JSON.stringify(row[whereField!]) !== wanted)
      )
        continue;
      count++;
      if (groupBy) {
        const key = JSON.stringify(row[groupBy] ?? null);
        if (!counts.has(key) && counts.size >= 10000)
          throw new Error('Query exceeds 10000 distinct groups.');
        counts.set(key, (counts.get(key) ?? 0) + 1);
      } else if (fields && rows.length < limit)
        rows.push(
          Object.fromEntries(fields.filter((k) => Object.hasOwn(row, k)).map((k) => [k, row[k]])),
        );
    }
    if (groupBy) {
      const groups = [...counts]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([value, n]) => ({ value: JSON.parse(value), count: n }));
      return { scanned, count, groups: groups.slice(0, limit), complete: groups.length <= limit };
    }
    return { scanned, count, ...(fields ? { rows } : {}), complete: !fields || count <= limit };
  }
  if (operation === 'schema') {
    const map = new Map<string, { name: string; types: Set<string>; present: number }>();
    let count = 0;
    for (const row of iterateRecords(text)) {
      count++;
      for (const [name, value] of Object.entries(row)) {
        if (!map.has(name)) {
          if (map.size >= 10000) throw new Error('Schema exceeds 10000 fields.');
          map.set(name, { name, types: new Set(), present: 0 });
        }
        const item = map.get(name)!;
        item.present++;
        item.types.add(value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
      }
    }
    const fields = [...map.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((item) => ({ ...item, types: [...item.types].sort() }));
    return { fields, count, complete: true };
  }
  if (operation === 'count') {
    let count = 0;
    for (const _ of iterateRecords(text)) count++;
    return { count, complete: true };
  }
  if (operation === 'project') {
    if (!Array.isArray(req.fields) || req.fields.length > 30 || req.fields.length === 0)
      throw new Error('Provide 1 to 30 fields.');
    const fields = req.fields.map(field);
    const rows: Record<string, unknown>[] = [];
    let count = 0;
    for (const row of iterateRecords(text)) {
      count++;
      if (rows.length < limit)
        rows.push(
          Object.fromEntries(fields.filter((k) => Object.hasOwn(row, k)).map((k) => [k, row[k]])),
        );
    }
    return { rows, count, complete: count <= limit };
  }
  const key = field(req.field);
  if (operation === 'group') {
    const counts = new Map<string, number>();
    let count = 0;
    for (const row of iterateRecords(text)) {
      count++;
      const value = JSON.stringify(row[key] ?? null);
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    const groups = [...counts]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([value, count]) => ({ value: JSON.parse(value), count }));
    return { groups: groups.slice(0, limit), count, complete: groups.length <= limit };
  }
  if (operation === 'anomaly') {
    let n = 0;
    let mean = 0;
    let m2 = 0;
    for (const row of iterateRecords(text)) {
      const v = row[key];
      if (typeof v === 'number' && Number.isFinite(v)) {
        n++;
        const delta = v - mean;
        mean += delta / n;
        m2 += delta * (v - mean);
      }
    }
    if (n < 2) throw new Error('Anomaly analysis requires at least two numeric values.');
    const deviation = Math.sqrt(m2 / n);
    const rows: Record<string, unknown>[] = [];
    let count = 0;
    for (const row of iterateRecords(text))
      if (typeof row[key] === 'number' && Math.abs((row[key] as number) - mean) > 2 * deviation) {
        count++;
        if (rows.length < limit) rows.push(row);
      }
    return {
      mean,
      deviation,
      threshold: 'absolute distance > 2 standard deviations',
      count,
      rows,
      complete: count <= limit,
    };
  }
  if (!['filter', 'sort', 'compare'].includes(operation as string))
    throw new Error('Unknown analysis operation.');
  const other = operation === 'compare' ? field(req.otherField) : undefined;
  const rows: Record<string, unknown>[] = [];
  let total = 0;
  let count = 0;
  for (const row of iterateRecords(text)) {
    total++;
    const match =
      operation === 'sort' ||
      (operation === 'filter'
        ? Object.hasOwn(row, key) && JSON.stringify(row[key]) === JSON.stringify(req.value)
        : JSON.stringify(row[key]) !== JSON.stringify(row[other!]));
    if (match) {
      count++;
      if (operation === 'sort') {
        if (rows.length >= 10000) throw new Error('Sort is limited to 10000 records.');
        rows.push(row);
      } else if (rows.length < limit) rows.push(row);
    }
  }
  if (operation === 'sort')
    rows.sort(
      (a, b) =>
        String(a[key] ?? '').localeCompare(String(b[key] ?? ''), undefined, { numeric: true }) *
        (req.descending === true ? -1 : 1),
    );
  return {
    rows: rows.slice(0, limit),
    count: operation === 'compare' ? total : count,
    ...(operation === 'compare' ? { different: count } : {}),
    complete: count <= limit,
  };
}

/** Internal capability export. The caller must explicitly select every artifact. */
export async function exportHandoffArtifacts(
  repo: string,
  taskId: string,
  ids: unknown,
): Promise<Array<{ id: string; source: string; content: string; sha256: string }>> {
  if (!Array.isArray(ids) || ids.length > 8 || new Set(ids).size !== ids.length)
    throw new Error('Select at most eight distinct artifact ids.');
  const selected = ids.map(identifier);
  const scope = createHash('sha256')
    .update(await fs.realpath(repo))
    .update('\0')
    .update(taskId)
    .digest('hex');
  const db = await openStore();
  try {
    const get = db.prepare(
      'SELECT source,content,metadata FROM artifacts WHERE scope = ? AND id = ? AND expires > ?',
    );
    const items = selected.map((id) => {
      const row = get.get(scope, id, Date.now()) as
        | { source: string; content: string; metadata: string }
        | undefined;
      if (!row) throw new Error('Artifact not found or expired.');
      return {
        id,
        source: row.source,
        content: row.content,
        sha256: createHash('sha256').update(row.content).digest('hex'),
      };
    });
    if (Buffer.byteLength(JSON.stringify(items)) > 96 * 1024)
      throw new Error('Selected artifacts exceed the handoff limit of 96 KiB.');
    return items;
  } finally {
    db.close();
  }
}

/** Compare original bytes where the source still exists; inline material is immutable. */
export async function handoffArtifactFresh(
  repo: string,
  source: string,
  sha256: string,
): Promise<boolean> {
  if (source === 'inline') return true;
  try {
    const input = await readInput(repo, { path: source });
    return createHash('sha256').update(input.text).digest('hex') === sha256;
  } catch {
    return false;
  }
}

export async function contextStore(
  repo: string,
  taskId: string,
  request: Record<string, unknown>,
  budget: number,
): Promise<Record<string, unknown>> {
  if (typeof taskId !== 'string' || taskId.length < 1 || taskId.length > 256)
    throw new Error('A task id is required.');
  const scope = createHash('sha256')
    .update(await fs.realpath(repo))
    .update('\0')
    .update(taskId)
    .digest('hex');
  const op = request.op;
  if (
    !['put', 'search', 'analyze', 'list', 'discover', 'delete', 'read', 'common'].includes(
      op as string,
    )
  )
    throw new Error('Unknown artifact operation.');
  const input = op === 'put' ? await readInput(repo, request) : undefined;
  const db = await openStore();
  try {
    if (input) {
      const space = await fs.statfs(path.join(os.homedir(), '.ontoindex', 'context-artifacts'));
      const free = Number(space.bavail) * Number(space.bsize);
      const required = 64 * 1024 * 1024 + 10 * Buffer.byteLength(input.text);
      if (!Number.isFinite(free) || free < required)
        throw new Error(
          `Insufficient disk space for artifact ingestion: need ${required} bytes free for database, index and rollback.`,
        );
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      db.prepare(
        'DELETE FROM artifact_lines WHERE (scope || char(0) || id) IN (SELECT scope || char(0) || id FROM artifacts WHERE expires <= ?)',
      ).run(now);
      db.prepare('DELETE FROM artifacts WHERE expires <= ?').run(now);
      db.prepare('UPDATE artifacts SET expires = ? WHERE scope = ?').run(now + TTL, scope);
      let result: Record<string, unknown> = { op, complete: true, warnings: [] };
      if (op === 'put') {
        const metadata = {
          ...input!.metadata,
          sha256: createHash('sha256').update(input!.text, 'utf8').digest('hex'),
        };
        const id = request.id === undefined ? randomUUID() : identifier(request.id);
        const count = db
          .prepare('SELECT count(*) AS n FROM artifacts WHERE scope = ?')
          .get(scope) as { n: number };
        const exists = db
          .prepare('SELECT 1 FROM artifacts WHERE scope = ? AND id = ?')
          .get(scope, id);
        if (count.n >= MAX_ARTIFACTS && !exists) throw new Error('Task artifact limit reached.');
        db.prepare('DELETE FROM artifact_lines WHERE scope = ? AND id = ?').run(scope, id);
        let incomplete = false;
        const insert = db.prepare('INSERT INTO artifact_lines(scope,id,line,text) VALUES(?,?,?,?)');
        let offset = 0;
        let indexedLines = 0;
        while (offset <= input!.text.length && indexedLines < MAX_LINES) {
          const end = input!.text.indexOf('\n', offset);
          const stop = end < 0 ? input!.text.length : end;
          if (stop - offset > MAX_LINE) incomplete = true;
          insert.run(
            scope,
            id,
            ++indexedLines,
            input!.text.slice(offset, Math.min(stop, offset + MAX_LINE)),
          );
          if (end < 0) {
            offset = input!.text.length + 1;
            break;
          }
          offset = end + 1;
        }
        if (offset <= input!.text.length) incomplete = true;
        const outcome = (
          metadata as {
            outcome?: {
              logError?: string | null;
              omittedBytes?: number;
              spawnError?: string | null;
            } | null;
          }
        ).outcome;
        if (
          input!.source.startsWith('capture:') &&
          (!outcome || outcome.logError || outcome.omittedBytes || outcome.spawnError)
        )
          incomplete = true;
        db.prepare('INSERT OR REPLACE INTO artifacts VALUES(?,?,?,?,?,?,?)').run(
          scope,
          id,
          input!.source,
          input!.text,
          JSON.stringify(metadata),
          now + TTL,
          incomplete ? 1 : 0,
        );
        result = {
          ...result,
          id,
          source: input!.source,
          bytes: Buffer.byteLength(input!.text),
          indexedLines,
          complete: !incomplete,
          metadata,
          warnings: incomplete
            ? ['Index or capture is incomplete; the ingested text and source are retained.']
            : [],
        };
      } else if (op === 'list') {
        const artifacts = db
          .prepare(
            'SELECT id, source, length(CAST(content AS BLOB)) AS bytes, metadata, expires, incomplete FROM artifacts WHERE scope = ? ORDER BY id LIMIT 101',
          )
          .all(scope)
          .map((r: any) => ({
            ...r,
            metadata: JSON.parse(r.metadata),
            incomplete: !!r.incomplete,
            complete: !r.incomplete,
            warnings: r.incomplete ? ['Capture or search index incomplete.'] : [],
          }));
        result = { ...result, artifacts };
      } else if (op === 'discover') {
        for (const name of ['source_prefix', 'id_prefix'] as const)
          if (
            request[name] !== undefined &&
            (typeof request[name] !== 'string' || (request[name] as string).length > 256)
          )
            throw new Error(`${name} must be a string of at most 256 characters.`);
        const source = (request.source_prefix as string | undefined) ?? '';
        const prefix = (request.id_prefix as string | undefined) ?? '';
        const limit = bounded(request.limit, 20, 100);
        const rows = db
          .prepare(
            'SELECT id, source, length(CAST(content AS BLOB)) AS bytes, metadata, incomplete FROM artifacts WHERE scope = ? AND substr(source,1,length(?)) = ? AND substr(id,1,length(?)) = ? ORDER BY id LIMIT ?',
          )
          .all(scope, source, source, prefix, prefix, limit + 1) as Array<{
          id: string;
          source: string;
          bytes: number;
          metadata: string;
          incomplete: number;
        }>;
        result = {
          ...result,
          artifacts: rows.slice(0, limit).map((row) => ({
            ...row,
            metadata: JSON.parse(row.metadata),
            incomplete: !!row.incomplete,
          })),
          complete: rows.length <= limit && !rows.some((row) => row.incomplete),
          warnings: rows.some((row) => row.incomplete)
            ? ['Some artifacts have a partial search index or capture.']
            : [],
        };
      } else if (op === 'delete') {
        const id = identifier(request.id);
        db.prepare('DELETE FROM artifact_lines WHERE scope = ? AND id = ?').run(scope, id);
        const deleted = db
          .prepare('DELETE FROM artifacts WHERE scope = ? AND id = ?')
          .run(scope, id).changes;
        result = { ...result, id, deleted: Number(deleted) > 0 };
      } else if (op === 'analyze') {
        const id = identifier(request.id);
        const row = db
          .prepare('SELECT content, incomplete FROM artifacts WHERE scope = ? AND id = ?')
          .get(scope, id) as { content: string; incomplete: number } | undefined;
        if (!row) throw new Error('Artifact not found.');
        result = { ...result, id, operation: request.operation, ...analyze(row.content, request) };
        if (row.incomplete) {
          result.complete = false;
          result.warnings = [
            ...(Array.isArray(result.warnings) ? result.warnings : []),
            'Capture or search index incomplete.',
          ];
        }
      } else if (op === 'read') {
        const id = identifier(request.id);
        const line = bounded(request.line, 1, MAX_BYTES + 1);
        const offset = request.offset ?? 0;
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
          throw new Error('Invalid line offset.');
        const context = request.context === 0 || offset ? 0 : bounded(request.context, 1, 20);
        const row = db
          .prepare('SELECT content, incomplete FROM artifacts WHERE scope = ? AND id = ?')
          .get(scope, id) as { content: string; incomplete: number } | undefined;
        if (!row) throw new Error('Artifact not found.');
        const lines: Array<{
          line: number;
          text: string;
          truncated?: boolean;
          nextOffset?: number;
        }> = [];
        let pos = 0;
        let n = 1;
        let clipped = false;
        while (pos <= row.content.length && n <= line + context) {
          const end = row.content.indexOf('\n', pos);
          const stop = end < 0 ? row.content.length : end;
          if (n >= Math.max(1, line - context)) {
            if (offset > stop - pos) throw new Error('Line offset exceeds line length.');
            const start = pos + offset;
            let endPart = Math.min(stop, start + 4096);
            while (
              endPart > start &&
              serializedMcpToolResultBytes(JSON.stringify(row.content.slice(start, endPart))) >
                budget - 300
            )
              endPart = start + Math.floor((endPart - start) / 2);
            if (endPart < stop && /[\uD800-\uDBFF]/.test(row.content[endPart - 1])) endPart--;
            if (endPart <= start && stop > start)
              throw new Error('Increase the artifact read budget.');
            const truncated = endPart < stop;
            if (truncated) clipped = true;
            lines.push({
              line: n,
              text: row.content.slice(start, endPart),
              ...(truncated ? { truncated: true, nextOffset: endPart - pos } : {}),
            });
          }
          if (end < 0) break;
          pos = end + 1;
          n++;
        }
        if (!lines.some((r) => r.line === line)) throw new Error('Requested line does not exist.');
        // Keep the requested line ahead of optional neighbours under a small wire limit.
        if (serializedMcpToolResultBytes(JSON.stringify(lines)) > budget - 300) {
          lines.sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line));
        }
        result = {
          ...result,
          id,
          rows: lines,
          complete: !clipped && !row.incomplete,
          warnings: row.incomplete ? ['Capture or search index incomplete.'] : [],
        };
      } else if (op === 'common') {
        if (
          !Array.isArray(request.ids) ||
          request.ids.length < 2 ||
          request.ids.length > 10 ||
          new Set(request.ids).size !== request.ids.length
        )
          throw new Error('Common requires 2 to 10 distinct artifact ids.');
        const ids = request.ids.map(identifier);
        const limit = bounded(request.limit, 20, 100);
        const meta = ids.map(
          (id) =>
            db
              .prepare('SELECT incomplete FROM artifacts WHERE scope = ? AND id = ?')
              .get(scope, id) as { incomplete: number } | undefined,
        );
        if (meta.some((item) => !item)) throw new Error('Artifact not found.');
        const get = db.prepare(
          'SELECT line,text FROM artifact_lines WHERE scope = ? AND id = ? LIMIT 10001',
        );
        let capped = false;
        const index = new Map<string, number[]>();
        for (let i = 0; i < ids.length; i++) {
          const batch = get.all(scope, ids[i]) as Array<{ line: number; text: string }>;
          if (batch.length > 10000) capped = true;
          const seen = new Set<string>();
          for (const row of batch.slice(0, 10000)) {
            if (!row.text.trim() || seen.has(row.text)) continue;
            seen.add(row.text);
            if (i === 0) index.set(row.text, [row.line]);
            else if (index.has(row.text)) index.get(row.text)!.push(row.line);
          }
          if (i) for (const [text, lines] of index) if (lines.length !== i + 1) index.delete(text);
        }
        const common = [...index].map(([text, lines]) => ({
          text: text.slice(0, 400),
          lines,
          truncated: text.length > 400,
        }));
        result = {
          ...result,
          ids,
          matches: common.slice(0, limit),
          complete:
            common.length <= limit &&
            !capped &&
            !meta.some((x) => x!.incomplete) &&
            !common.some((r) => r.truncated),
          warnings: ['Exact matching compares at most 10000 indexed lines per artifact.'],
        };
      } else {
        if (
          typeof request.query !== 'string' ||
          request.query.length < 1 ||
          request.query.length > 256
        )
          throw new Error('Search query must contain 1 to 256 characters.');
        const terms = request.query.match(/[\p{L}\p{N}_]+/gu) ?? [];
        if (terms.length > 20) throw new Error('Search accepts at most 20 terms.');
        if (!terms.length) throw new Error('Search query requires a word.');
        const ids =
          request.ids === undefined
            ? undefined
            : Array.isArray(request.ids) && request.ids.length <= 100
              ? request.ids.map(identifier)
              : (() => {
                  throw new Error('ids must be an array of at most 100 artifact ids.');
                })();
        if (
          ids?.some(
            (id) =>
              !db.prepare('SELECT 1 FROM artifacts WHERE scope = ? AND id = ?').get(scope, id),
          )
        )
          throw new Error('Artifact not found.');
        const limit = bounded(request.limit, 20, 100);
        if (
          request.source_prefix !== undefined &&
          (typeof request.source_prefix !== 'string' || request.source_prefix.length > 256)
        )
          throw new Error('source_prefix must be a string of at most 256 characters.');
        if (
          artifactsV2 &&
          request.task_query !== undefined &&
          (typeof request.task_query !== 'string' || request.task_query.length > 512)
        )
          throw new Error('task_query must be a string of at most 512 characters.');
        const taskTerms = new Set(
          (
            (artifactsV2 ? (request.task_query as string | undefined) : undefined)
              ?.toLocaleLowerCase()
              .match(/[\p{L}\p{N}_]{3,}/gu) ?? []
          ).slice(0, 40),
        );
        const source = (request.source_prefix as string | undefined) ?? '';
        const candidates = db
          .prepare(
            `SELECT artifact_lines.id AS id, artifact_lines.line AS line, artifact_lines.text AS text, artifacts.source AS source, artifacts.metadata AS metadata, artifacts.incomplete AS incomplete FROM artifact_lines JOIN artifacts ON artifacts.scope = artifact_lines.scope AND artifacts.id = artifact_lines.id WHERE artifact_lines MATCH ? AND artifact_lines.scope = ? AND substr(artifacts.source,1,length(?)) = ? ${ids ? `AND artifact_lines.id IN (${ids.map(() => '?').join(',') || "''"})` : ''} ORDER BY rank LIMIT ?`,
          )
          .all(
            terms.map((t) => `"${t}"`).join(' AND '),
            scope,
            source,
            source,
            ...(ids ?? []),
            taskTerms.size ? 1001 : limit + 1,
          ) as Array<{
          id: string;
          line: number;
          text: string;
          source: string;
          metadata: string;
          incomplete: number;
        }>;
        const incompleteIndex = db
          .prepare(
            `SELECT count(*) AS n FROM artifacts WHERE scope = ? AND incomplete = 1 AND substr(source,1,length(?)) = ? ${ids ? `AND id IN (${ids.map(() => '?').join(',') || "''"})` : ''}`,
          )
          .get(scope, source, source, ...(ids ?? [])) as { n: number };
        const candidatesCapped = !!taskTerms.size && candidates.length > 1000;
        if (candidatesCapped) candidates.pop();
        if (taskTerms.size) {
          const score = (row: (typeof candidates)[number]) => {
            const words = new Set(
              `${row.source} ${row.text}`.toLocaleLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [],
            );
            return [...taskTerms].filter((term) => words.has(term)).length;
          };
          candidates.sort((a, b) => score(b) - score(a));
        }
        const matches = candidates.slice(0, limit).map((r) => {
          const at = r.text.toLocaleLowerCase().indexOf(terms[0].toLocaleLowerCase());
          const start = Math.max(0, at - 100);
          return {
            ...r,
            metadata: JSON.parse(r.metadata),
            incomplete: !!r.incomplete,
            text: r.text.slice(start, start + 400),
            snippetOffset: start,
            truncated: start > 0 || r.text.length > start + 400,
          };
        });
        result = {
          ...result,
          matches,
          complete:
            !candidatesCapped &&
            candidates.length <= limit &&
            !incompleteIndex.n &&
            !matches.some((r) => r.truncated),
          warnings: [
            ...(incompleteIndex.n
              ? ['Some artifacts have a partial search index or capture.']
              : []),
            ...(candidatesCapped
              ? ['Task ranking examined only the first 1000 search candidates.']
              : []),
          ],
        };
      }
      result = fit(result, budget);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}
