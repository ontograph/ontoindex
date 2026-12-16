import { expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gnContext } from '../../../src/mcp/super/context.js';

const { explore, edges } = vi.hoisted(() => ({ explore: vi.fn(), edges: vi.fn() }));
vi.mock('../../../src/mcp/super/explore.js', () => ({ gnExplore: explore }));
vi.mock('../../../src/mcp/super/context-imports.js', () => ({ loadImportEdges: edges }));

it('follows a bounded file import to an unambiguous declaration in the workspace snapshot', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-import-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await fs.writeFile(
      path.join(root, 'main.ts'),
      "import { fetchItem } from './lib';\nfetchItem('a');\n",
    );
    await fs.writeFile(
      path.join(root, 'lib.ts'),
      'export function fetchItem(key: string) { return key; }\n',
    );
    explore.mockResolvedValue({
      topSymbols: [{ nodeId: 'seed', name: 'seed', filePath: 'main.ts' }],
      topProcesses: [],
      warnings: [],
    });
    edges.mockResolvedValue([
      { from: 'main.ts', to: 'lib.ts' },
      { from: 'main.ts', to: '../outside.ts' },
    ]);
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({
        status: 'found',
        symbol: { uid: 'seed', filePath: 'main.ts', kind: 'Function', startLine: 0, endLine: 1 },
      }),
    };
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'inspect api import fetchItem', budget_bytes: 16000 },
      runtime,
    );
    expect(edges).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).toContain('fetchItem(key: string)');
    expect(JSON.stringify(result)).not.toContain('outside.ts');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reports when import relationships cannot be retrieved', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-import-error-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await fs.writeFile(path.join(root, 'main.ts'), "import { seed } from './lib';\nseed();\n");
    explore.mockResolvedValue({
      topSymbols: [{ nodeId: 'seed', name: 'seed', filePath: 'main.ts' }],
      topProcesses: [],
      warnings: [],
    });
    edges.mockRejectedValueOnce(new Error('index unavailable'));
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({
        status: 'found',
        symbol: { uid: 'seed', filePath: 'main.ts', kind: 'Function', startLine: 0, endLine: 0 },
      }),
    };
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'inspect api import seed', budget_bytes: 16000 },
      runtime,
    );
    expect(JSON.stringify(result)).toContain('Import relationships unavailable: index unavailable');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('does not present ambiguous definitions and bounds candidate expansion', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-import-limit-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await fs.writeFile(path.join(root, 'main.ts'), "import { value } from './lib';\nvalue();\n");
    await fs.writeFile(path.join(root, 'lib.ts'), 'function value() {}\nfunction value() {}\n');
    explore.mockResolvedValue({
      topSymbols: [{ nodeId: 'seed', name: 'seed', filePath: 'main.ts' }],
      topProcesses: [],
      warnings: [],
    });
    edges.mockResolvedValue([
      { from: 'main.ts', to: 'lib.ts' },
      ...Array.from({ length: 6 }, (_, i) => ({ from: 'main.ts', to: `missing${i}.ts` })),
    ]);
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({
        status: 'found',
        symbol: { uid: 'seed', filePath: 'main.ts', kind: 'Function', startLine: 0, endLine: 1 },
      }),
    };
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'разобрать value', budget_bytes: 8000 },
      runtime,
    );
    expect(JSON.stringify(result)).not.toContain('Definition of value in an indexed import');
    expect(JSON.stringify(result)).toContain('Import expansion was limited to six candidate files');
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8000);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('shows a possible call site inside a graph-linked caller', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-caller-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await fs.writeFile(
      path.join(root, 'api.ts'),
      'export function fetchItem(key: string) { return key; }\n',
    );
    await fs.writeFile(
      path.join(root, 'caller.ts'),
      'function caller() {\n  const key = "a";\n' +
        '\n'.repeat(20) +
        '  return fetchItem(key);\n}\n',
    );
    explore.mockResolvedValue({
      topSymbols: [{ nodeId: 'seed', name: 'fetchItem', filePath: 'api.ts' }],
      topProcesses: [],
      warnings: [],
    });
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async (_tool: string, raw: unknown) => {
        const { uid } = raw as { uid: string };
        return uid === 'seed'
          ? {
              status: 'found',
              symbol: { uid, filePath: 'api.ts', kind: 'Function', startLine: 0, endLine: 0 },
              incoming: { CALLS: [{ uid: 'caller', name: 'caller', filePath: 'caller.ts' }] },
            }
          : {
              status: 'found',
              symbol: { uid, filePath: 'caller.ts', kind: 'Function', startLine: 0, endLine: 23 },
            };
      },
    };
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'trace dispatch', budget_bytes: 16000 },
      runtime,
    );
    expect(JSON.stringify(result)).toContain('Possible call site for fetchItem');
    expect(JSON.stringify(result)).toContain('return fetchItem(key)');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('offers a separate potential boundary scenario from a matching test file', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-boundary-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await fs.writeFile(
      path.join(root, 'fetchItem.ts'),
      'export function fetchItem(key: string) { return key; }\n',
    );
    await fs.writeFile(
      path.join(root, 'fetchItem.test.ts'),
      "test('fetchItem normal', () => fetchItem('ok'));\n" +
        '\n'.repeat(15) +
        "test('empty input fails', () => expect(fetchItem('')).toThrow());\n",
    );
    explore.mockResolvedValue({
      topSymbols: [{ nodeId: 'seed', name: 'fetchItem', filePath: 'fetchItem.ts' }],
      topProcesses: [],
      warnings: [],
    });
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({
        status: 'found',
        symbol: {
          uid: 'seed',
          filePath: 'fetchItem.ts',
          kind: 'Function',
          startLine: 0,
          endLine: 0,
        },
      }),
    };
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'fetchItem test', budget_bytes: 16000 },
      runtime,
    );
    expect(JSON.stringify(result)).toContain('Potential boundary scenario');
    expect(JSON.stringify(result)).toContain('empty input fails');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('does not combine identifiers from different imports or choose between duplicate basenames', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-import-ambiguous-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await fs.mkdir(path.join(root, 'a'));
    await fs.mkdir(path.join(root, 'b'));
    await fs.writeFile(
      path.join(root, 'main.ts'),
      "import { value } from './other';\nimport { other } from './a/lib';\n",
    );
    await fs.writeFile(path.join(root, 'a/lib.ts'), 'export function value() {}\n');
    await fs.writeFile(path.join(root, 'b/lib.ts'), 'export function value() {}\n');
    explore.mockResolvedValue({
      topSymbols: [{ nodeId: 'seed', name: 'seed', filePath: 'main.ts' }],
      topProcesses: [],
      warnings: [],
    });
    edges.mockResolvedValue([{ from: 'main.ts', to: 'a/lib.ts' }]);
    const runtime = {
      resolveRepo: async () => ({ id: 'fixture', repoPath: root }),
      callTool: async () => ({
        status: 'found',
        symbol: { uid: 'seed', filePath: 'main.ts', kind: 'Function', startLine: 0, endLine: 1 },
      }),
    };
    const result = await gnContext(
      'fixture',
      { action: 'context', query: 'value', budget_bytes: 16000 },
      runtime,
    );
    expect(JSON.stringify(result)).not.toContain('Definition of value in an indexed import');
    await fs.writeFile(path.join(root, 'main.ts'), "import { value } from './a/lib';\n");
    edges.mockResolvedValue([
      { from: 'main.ts', to: 'a/lib.ts' },
      { from: 'main.ts', to: 'b/lib.ts' },
    ]);
    const ambiguous = await gnContext(
      'fixture',
      { action: 'context', query: 'value', budget_bytes: 16000 },
      runtime,
    );
    expect(JSON.stringify(ambiguous)).not.toContain('Definition of value in an indexed import');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
