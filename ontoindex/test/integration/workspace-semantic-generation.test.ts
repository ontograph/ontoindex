import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import * as documents from '../../src/core/embeddings/embedder.js';
import { EMBEDDING_DIMS } from '../../src/core/lbug/schema.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import * as queries from '../../src/mcp/core/embedder.js';
import { resetOverlaySnapshotCache } from '../../src/mcp/local/backend-overlay.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { createMCPServer } from '../../src/mcp/server.js';

// Keep Ladybug, the indexer, the cache and MCP real. Stub only model inference.
it('searches only the current workspace generation and reuses exact local chunks', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-vectors-')));
  const repo = path.join(root, 'fixture');
  const home = path.join(root, 'home');
  const put = (file: string, text: string) => fs.writeFile(path.join(repo, file), text + '\n');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        repo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { stdio: 'pipe' },
    );
  const vector = new Float32Array(EMBEDDING_DIMS);
  vector[0] = 1;
  const backend = new LocalBackend();
  const server = createMCPServer(backend);
  const client = new Client({ name: 'workspace-vectors', version: '1' });
  try {
    await fs.mkdir(repo);
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, 'registry.json'), '[]');
    vi.stubEnv('ONTOINDEX_HOME', home);
    vi.stubEnv('ONTOINDEX_AUTO_WORKSPACE', '1');
    vi.stubEnv('ONTOINDEX_AUTO_REFRESH', '0');
    vi.stubEnv('ONTOINDEX_MCP_AUTO_ANALYZE', '0');
    vi.stubEnv('ONTOINDEX_VECTOR_BACKEND', 'lbug');
    vi.stubEnv('ONTOINDEX_EMBEDDING_URL', undefined);
    vi.stubEnv('ONTOINDEX_EMBEDDING_MODEL_HASH', undefined);
    vi.stubEnv('ONTOINDEX_EMBEDDING_REVISION', 'a'.repeat(40));
    vi.spyOn(documents, 'initEmbedder').mockResolvedValue(undefined);
    const batch = vi
      .spyOn(documents, 'embedBatch')
      .mockImplementation(async (texts) => texts.map(() => vector));
    vi.spyOn(queries, 'embedQuery').mockResolvedValue(Array.from(vector));
    await put('.gitignore', '.ontoindex/');
    await put('stable.ts', 'export function stableSymbol() { return 1; }');
    await put('edit.ts', 'export function originalSymbol() { return 2; }');
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    await put('edit.ts', 'export function indexedDraft() { return 3; }');
    await put('gone.ts', 'export function deletedDraft() { return 4; }');
    const callbacks = { onProgress() {} };
    await runFullAnalysis(
      repo,
      {
        embeddings: true,
        skipNativeClose: true,
        skipAiContext: true,
        skipAgentsMd: true,
        noStats: true,
      },
      callbacks,
    );
    await backend.init();
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.connect(right);
    await client.connect(left);
    const search = async (explicit = false, candidateCount = 3, partial = false) => {
      const response = await client.callTool({
        name: 'search',
        arguments: {
          repo,
          action: 'semantic',
          query: 'locate a relevant operation',
          retrieval_diagnostics: true,
          ...(explicit ? { read_mode: 'workspace' } : {}),
        },
      });
      expect(response.isError).not.toBe(true);
      const result = JSON.parse(
        (response.content as { text: string }[])[0].text.split('\n\n---')[0],
      );
      expect(result.retrieval_diagnostics.lanes).toContainEqual(
        expect.objectContaining({ name: 'vector', executed: true, candidateCount }),
      );
      if (partial) {
        expect(result.readContext.semanticCoverage).toBe('partial');
        expect(result.readContext.parseErrorPathSample).toContain('broken.ts');
        expect(result.warnings).toContainEqual(expect.stringContaining('coverage is partial'));
      } else {
        expect(result.warnings ?? []).not.toContainEqual(
          expect.stringContaining('not in the graph'),
        );
      }
      return result.definitions.map((row: { name: string }) => row.name).sort();
    };
    expect(await search()).toEqual(['deletedDraft', 'indexedDraft', 'stableSymbol']);
    batch.mockClear();
    await fs.unlink(path.join(repo, 'gone.ts'));
    await put('edit.ts', 'export function replacementSymbol() { return 5; }');
    await put('new.ts', 'export function addedSymbol() { return 6; }');
    await runFullAnalysis(repo, { workspaceGraph: true, skipNativeClose: true }, callbacks);
    resetOverlaySnapshotCache();
    if (process.getBuiltinModule?.('node:sqlite')) {
      expect(batch.mock.calls.flatMap(([texts]) => texts)).toHaveLength(2);
    }
    for (const explicit of [false, true]) {
      expect(await search(explicit)).toEqual(['addedSymbol', 'replacementSymbol', 'stableSymbol']);
    }
    // HEAD is clean again, but the base still includes the removed draft.
    git('restore', 'edit.ts');
    await fs.unlink(path.join(repo, 'new.ts'));
    await runFullAnalysis(repo, { workspaceGraph: true, skipNativeClose: true }, callbacks);
    resetOverlaySnapshotCache();
    expect(await search(false, 2)).toEqual(['originalSymbol', 'stableSymbol']);
    await put('broken.ts', 'export function broken( {');
    await runFullAnalysis(repo, { workspaceGraph: true, skipNativeClose: true }, callbacks);
    resetOverlaySnapshotCache();
    expect(await search(true, 2, true)).toEqual(['originalSymbol', 'stableSymbol']);
  } finally {
    await client.close();
    await server.close();
    await backend.disconnect();
    resetOverlaySnapshotCache();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 120_000);
