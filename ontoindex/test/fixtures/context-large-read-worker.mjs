import fs from 'node:fs/promises';
import path from 'node:path';
import { gnContext } from '../../src/mcp/super/context.ts';

const repoPath = process.env.CONTEXT_READ_ROOT;
const filePath = process.env.CONTEXT_READ_PATH;
const readMode = process.env.CONTEXT_READ_MODE;
const indexedCommit = process.env.CONTEXT_READ_COMMIT;
const storagePath = process.env.CONTEXT_READ_STORAGE_PATH;
if (!repoPath || !filePath || !readMode) throw new Error('Read fixture environment is incomplete.');

const runtime = {
  resolveRepo: async (id) => ({
    id,
    repoPath,
    ...(storagePath ? { storagePath } : {}),
    ...(indexedCommit ? { lastCommit: indexedCommit } : {}),
  }),
  callTool: async () => ({}),
  getPinnedCommittedGeneration: () => indexedCommit,
};
const first = await gnContext(
  'fixture',
  {
    action: 'read',
    path: filePath,
    format: 'full',
    read_mode: readMode,
    budget_bytes: 1_024,
    token_budget: 256,
  },
  runtime,
);
if (typeof first.continuationCursor !== 'string')
  throw new Error('Large source did not return a continuation cursor.');

await fs.writeFile(path.join(repoPath, filePath), 'changed after the first page\n');
const next = await gnContext(
  'fixture',
  {
    action: 'read',
    cursor: first.continuationCursor,
    budget_bytes: 1_024,
    token_budget: 256,
  },
  runtime,
);

const changesFirst = await gnContext(
  'fixture',
  {
    action: 'changes',
    snapshot_id: first.snapshotId,
    budget_bytes: 4_096,
    token_budget: 1_024,
  },
  runtime,
);
if (typeof changesFirst.continuationCursor !== 'string')
  throw new Error('Large snapshot diff did not return a continuation cursor.');

await fs.writeFile(path.join(repoPath, filePath), 'changed again after the diff page\n');
const changesNext = await gnContext(
  'fixture',
  {
    action: 'changes',
    cursor: changesFirst.continuationCursor,
    budget_bytes: 4_096,
    token_budget: 1_024,
  },
  runtime,
);
console.log(
  JSON.stringify({
    first,
    next,
    changesFirst,
    changesNext,
    firstBytes: first.budget?.returnedBytes,
    nextBytes: next.budget?.returnedBytes,
    changesFirstBytes: changesFirst.budget?.returnedBytes,
    changesNextBytes: changesNext.budget?.returnedBytes,
  }),
);
