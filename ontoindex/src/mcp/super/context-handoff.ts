import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TaskMemory } from './task-memory.js';

type Row = Record<string, unknown>;
export type HandoffCheckpoint = {
  objective?: string;
  constraints?: string[];
  decisions?: string[];
  confirmedFacts?: string[];
  evidencePaths?: string[];
  edits?: string[];
  checks?: unknown[];
  outstandingIssues?: string[];
  resultHandles?: string[];
};
type Scope = { root: string; readMode: 'workspace' | 'committed'; head: string };
type Save = Scope & {
  taskId: string;
  memory: TaskMemory;
  checkpoint: HandoffCheckpoint;
  ttlMs?: number;
  artifactScope?: string;
  artifactIds?: unknown;
};
type Load = Scope & { capability: string };
const MAX_TTL = 24 * 60 * 60_000;
const LIMIT = 256 * 1024;
const artifactsV2 = process.env.ONTOINDEX_ARTIFACTS_V2 === '1';
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function validateCheckpoint(value: unknown): asserts value is HandoffCheckpoint {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid handoff checkpoint');
  const checkpoint = value as Row;
  const fields = [
    'objective',
    'constraints',
    'decisions',
    'confirmedFacts',
    'evidencePaths',
    'edits',
    'checks',
    'outstandingIssues',
    'resultHandles',
  ];
  if (Object.keys(checkpoint).some((key) => !fields.includes(key)))
    throw new Error('Invalid handoff checkpoint');
  if (
    checkpoint.objective !== undefined &&
    (typeof checkpoint.objective !== 'string' || checkpoint.objective.length > 8192)
  )
    throw new Error('Invalid handoff checkpoint');
  for (const key of fields.slice(1).filter((key) => key !== 'checks')) {
    const items = checkpoint[key];
    if (
      items !== undefined &&
      (!Array.isArray(items) ||
        items.length > 256 ||
        items.some((item) => typeof item !== 'string' || item.length > 4096))
    )
      throw new Error('Invalid handoff checkpoint');
  }
  if (
    checkpoint.checks !== undefined &&
    (!Array.isArray(checkpoint.checks) ||
      checkpoint.checks.length > 256 ||
      checkpoint.checks.some((item) => {
        if (typeof item === 'string') return item.length > 4096;
        if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
        const entries = Object.entries(item);
        return (
          entries.length > 16 ||
          entries.some(
            ([key, value]) =>
              key.length > 128 ||
              !(['string', 'number', 'boolean'].includes(typeof value) || value === null) ||
              (typeof value === 'string' && value.length > 4096),
          )
        );
      }))
  )
    throw new Error('Invalid handoff checkpoint');
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new Error('Invalid handoff checkpoint');
  }
  if (Buffer.byteLength(encoded) > LIMIT / 2) throw new Error('Invalid handoff checkpoint');
}

function validateScope(args: Scope): void {
  if (
    typeof args.root !== 'string' ||
    !path.isAbsolute(args.root) ||
    !['workspace', 'committed'].includes(args.readMode) ||
    typeof args.head !== 'string' ||
    !args.head ||
    args.head.length > 256
  )
    throw new Error('Invalid handoff scope');
}

async function directory(): Promise<string> {
  const dir = path.join(
    os.tmpdir(),
    `ontoindex-handoff-${typeof process.getuid === 'function' ? process.getuid() : os.userInfo().username}`,
  );
  await fs.mkdir(dir, { mode: 0o700, recursive: true });
  const stat = await fs.lstat(dir);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  )
    throw new Error('Unsafe handoff directory');
  return dir;
}

async function cleanup(dir: string): Promise<void> {
  const names = await fs.readdir(dir);
  for (const name of names.filter((name) => /^[a-f0-9]{64}$/.test(name)).slice(0, 1024)) {
    const file = path.join(dir, name);
    try {
      const stat = await fs.lstat(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > LIMIT ||
        (stat.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid())
      )
        continue;
      const item = JSON.parse(await fs.readFile(file, 'utf8')) as Row;
      if (typeof item.expiresAt === 'string' && Date.parse(item.expiresAt) <= Date.now())
        await fs.unlink(file).catch(() => undefined);
    } catch {
      /* Leave unrecognised files untouched. */
    }
  }
}

async function fingerprint(root: string, file: string): Promise<string | null> {
  if (typeof file !== 'string' || path.isAbsolute(file)) return null;
  const resolved = path.resolve(root, file);
  if (!resolved.startsWith(`${root}${path.sep}`)) return null;
  try {
    const real = await fs.realpath(resolved);
    if (!real.startsWith(`${root}${path.sep}`)) return null;
    const stat = await fs.stat(real);
    if (!stat.isFile() || stat.size > 1_000_000) return null;
    return hash(await fs.readFile(real));
  } catch {
    return null;
  }
}

/** Explicit, private export. The capability is the only way to locate the checkpoint. */
export async function saveHandoff(args: Save): Promise<{ capability: string; expiresAt: string }> {
  if (!artifactsV2 && args.artifactIds !== undefined)
    throw new Error('Artifact handoff requires ONTOINDEX_ARTIFACTS_V2=1.');
  validateScope(args);
  validateCheckpoint(args.checkpoint);
  if (typeof args.taskId !== 'string' || args.taskId.length > 2048)
    throw new Error('Invalid handoff task');
  const root = await fs.realpath(args.root);
  const ttl = args.ttlMs ?? 30 * 60_000;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > MAX_TTL)
    throw new Error('Invalid handoff TTL');
  const resume = await args.memory.resume(root, args.taskId);
  const paths = [
    ...new Set([
      ...(args.checkpoint.evidencePaths ?? []),
      ...(args.checkpoint.edits ?? []),
      ...['files', 'tests', 'reads', 'changes'].flatMap((key) =>
        Array.isArray(resume[key]) ? (resume[key] as string[]) : [],
      ),
    ]),
  ];
  if (paths.length > 256 || paths.some((item) => typeof item !== 'string'))
    throw new Error('Invalid handoff paths');
  const evidence = Object.fromEntries(
    await Promise.all(paths.map(async (file) => [file, await fingerprint(root, file)])),
  );
  const artifacts =
    args.artifactIds === undefined
      ? []
      : await (async () => {
          if (typeof args.artifactScope !== 'string') throw new Error('Artifact scope required.');
          const { exportHandoffArtifacts } = await import('./context-store.js');
          return exportHandoffArtifacts(root, args.artifactScope, args.artifactIds);
        })();
  const secretPattern =
    /-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+\/-]{12,}|\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]{16,}|(?:password|passwd|secret|api[_-]?key|access[_-]?token|captureSession|readReceipt|capability)["'\s]*[:=]\s*["']?[^\s"',}]{8,}/i;
  if (
    secretPattern.test(JSON.stringify(args.checkpoint)) ||
    secretPattern.test(JSON.stringify(resume)) ||
    artifacts.some((item) => secretPattern.test(item.content))
  )
    throw new Error('Handoff appears to contain a credential; remove it before saving.');
  const expiresAt = new Date(Date.now() + ttl).toISOString();
  const payload = JSON.stringify({
    version: 1,
    root,
    readMode: args.readMode,
    head: args.head,
    expiresAt,
    ttlMs: ttl,
    checkpoint: args.checkpoint,
    resume,
    evidence,
    ...(artifactsV2 ? { artifacts } : {}),
  });
  // Check both explicit notes and the derived resume before writing or sharing.
  // This detects common credential forms, but callers must still omit secrets.
  if (Buffer.byteLength(payload) > LIMIT) throw new Error('Handoff too large');
  const capability = randomBytes(32).toString('base64url');
  const dir = await directory();
  await cleanup(dir);
  await fs.writeFile(path.join(dir, hash(capability)), payload, { mode: 0o600, flag: 'wx' });
  return { capability, expiresAt };
}

/** Loads facts only; it never imports another recipient's read receipts or seen history. */
export async function loadHandoff(args: Load): Promise<Row> {
  validateScope(args);
  if (!/^[A-Za-z0-9_-]{43}$/.test(args.capability)) throw new Error('Invalid or expired handoff');
  const root = await fs.realpath(args.root);
  const dir = await directory();
  const file = path.join(dir, hash(args.capability));
  let payload: Row;
  try {
    const stat = await fs.lstat(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > LIMIT ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      throw new Error();
    payload = JSON.parse(await fs.readFile(file, 'utf8')) as Row;
  } catch {
    throw new Error('Invalid or expired handoff');
  }
  if (
    payload.version !== 1 ||
    payload.root !== root ||
    payload.readMode !== args.readMode ||
    typeof payload.expiresAt !== 'string'
  )
    throw new Error('Invalid or expired handoff');
  if (
    !Number.isFinite(Date.parse(payload.expiresAt)) ||
    Date.parse(payload.expiresAt) <= Date.now()
  ) {
    await fs.unlink(file).catch(() => undefined);
    throw new Error('Invalid or expired handoff');
  }
  if (
    typeof payload.ttlMs !== 'number' ||
    !Number.isSafeInteger(payload.ttlMs) ||
    payload.ttlMs < 1 ||
    payload.ttlMs > MAX_TTL
  )
    throw new Error('Invalid or expired handoff');
  const evidence =
    payload.evidence && typeof payload.evidence === 'object' && !Array.isArray(payload.evidence)
      ? (payload.evidence as Record<string, string | null>)
      : {};
  const stalePaths = (
    await Promise.all(
      Object.entries(evidence).map(async ([name, digest]) =>
        digest === null || (await fingerprint(root, name)) !== digest ? name : undefined,
      ),
    )
  ).filter((name): name is string => !!name);
  const headChanged = payload.head !== args.head;
  const artifacts = Array.isArray(payload.artifacts) ? payload.artifacts : [];
  if (!artifactsV2 && artifacts.length)
    throw new Error('Artifact handoff requires ONTOINDEX_ARTIFACTS_V2=1.');
  let restoredArtifacts: Array<{
    id: string;
    content: string;
    sha256: string;
    stale: boolean;
    source: string;
  }> = [];
  if (artifactsV2) {
    const { handoffArtifactFresh } = await import('./context-store.js');
    restoredArtifacts = await Promise.all(
      artifacts.map(async (value: unknown) => {
        const item = value as { id: string; source: string; content: string; sha256: string };
        if (
          !item ||
          typeof item.id !== 'string' ||
          typeof item.source !== 'string' ||
          typeof item.content !== 'string' ||
          typeof item.sha256 !== 'string' ||
          hash(item.content) !== item.sha256
        )
          throw new Error('Invalid or expired handoff');
        const stale = !(await handoffArtifactFresh(root, item.source, item.sha256));
        return {
          id: item.id,
          content: item.content,
          sha256: item.sha256,
          stale,
          source: item.source.startsWith('capture:') ? 'capture' : item.source,
        };
      }),
    );
  }
  const expiresAt = new Date(Date.now() + payload.ttlMs).toISOString();
  const temporary = path.join(dir, `${hash(randomBytes(32))}.tmp`);
  try {
    await fs.writeFile(temporary, JSON.stringify({ ...payload, expiresAt }), {
      mode: 0o600,
      flag: 'wx',
    });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
  await cleanup(dir);
  return {
    version: 1,
    checkpoint: payload.checkpoint,
    resume: payload.resume,
    ...(artifactsV2 ? { artifacts: restoredArtifacts } : {}),
    expiresAt,
    stale: headChanged || stalePaths.length > 0 || restoredArtifacts.some((item) => item.stale),
    headChanged,
    stalePaths,
    limitation:
      'Checkpoint is historical evidence. Revalidate stale items; read history is not imported.',
  };
}
