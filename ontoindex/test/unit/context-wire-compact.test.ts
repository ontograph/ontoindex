import { expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMCPServer } from '../../src/mcp/server.js';
import { compactContextChecks, DeliveredSourceLines } from '../../src/mcp/shared/context-wire.js';

it('shares recovery instructions and avoids repeating complete find context on the same page', () => {
  const tracker = new DeliveredSourceLines();
  const shared = 'const sharedImplementation = ' + 'x'.repeat(120);
  const result = {
    action: 'find',
    source: 'working-tree',
    warnings: ['incomplete outline'],
    continuationCursor: 'next',
    matches: Array.from({ length: 20 }, (_, index) => ({
      path: 'a.ts',
      line: index + 10,
      text: `match ${index}`,
      textComplete: true,
      context: [{ line: 1, text: shared, textComplete: true }],
      read: { action: 'read', path: 'a.ts', start_line: 1, end_line: index + 10 },
    })),
  };
  const compact = tracker.suppress('scope', 'gn_context', result) as typeof result & {
    repeatedSource: { instruction: string };
  };
  expect(compact.matches[0].context[0].text).toBe(shared);
  expect(compact.matches[1]).toMatchObject({
    text: 'match 1',
    context: [{ line: 1, text: '', repeatedSource: { reused: true } }],
    read: result.matches[1].read,
  });
  expect(compact.repeatedSource.instruction).toContain('force_read: true');
  expect(compact.warnings).toEqual(result.warnings);
  expect(compact.continuationCursor).toBe('next');
  expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(
    Buffer.byteLength(JSON.stringify(result)) * 0.8,
  );
});

it('retains the first source excerpt and edge while avoiding repeated check text', () => {
  const source = 'if (!ready) throw new Error("a detailed failure message");';
  const input = {
    action: 'context',
    excerpts: [{ path: 'a.ts', content: `3:   ${source}` }],
    relationships: [{ fromUid: 'a', uid: 'b', direction: 'outgoing', type: 'CALLS' }],
    navigation: { checks: [{ path: 'a.ts', line: 3, kind: 'error', text: source }] },
    warnings: ['warning'],
    continuationCursor: 'next',
  };
  const output = compactContextChecks(input) as any;
  expect(output.excerpts).toEqual(input.excerpts);
  expect(output.relationships).toEqual(input.relationships);
  expect(output.navigation.checks[0]).toEqual({
    path: 'a.ts',
    line: 3,
    kind: 'error',
    textFromExcerpt: true,
  });
  expect(output.warnings).toEqual(input.warnings);
  expect(output.continuationCursor).toBe('next');
  expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(
    Buffer.byteLength(JSON.stringify(input)),
  );
});

it('compacts automatic signatures on the MCP wire and preserves explicit and forced formats', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wire-signatures-'));
  const registrations = vi.spyOn(Server.prototype, 'setRequestHandler');
  try {
    const lines = Array.from(
      { length: 60 },
      (_, i) =>
        `export function example${i}(input: string): string { return input; } // ${'x'.repeat(100)}`,
    );
    await fs.writeFile(path.join(root, 'sample.ts'), lines.join('\n') + '\n');
    const backend = {
      resolveRepo: async () => ({ id: 'fixture', name: 'fixture', repoPath: root }),
      ensureRepoInitialized: async () => {},
      callTool: async () => ({
        symbols: lines.map((_, i) => ({
          uid: `function-${i}`,
          name: `example${i}`,
          type: 'Function',
          startLine: i,
          endLine: i,
        })),
      }),
    };
    const server = createMCPServer(backend as never);
    const handler = registrations.mock.calls.find(
      ([schema]) => schema === CallToolRequestSchema,
    )![1] as any;
    const call = async (args: Record<string, unknown>) => {
      const response = await handler({
        params: {
          name: 'gn_context',
          arguments: {
            repo: 'fixture',
            action: 'read',
            path: 'sample.ts',
            budget_bytes: 38000,
            token_budget: 9500,
            ...args,
          },
        },
      });
      expect(response.isError, JSON.stringify(response)).toBeFalsy();
      return {
        bytes: Buffer.byteLength(JSON.stringify(response)),
        page: JSON.parse(response.content[0].text),
      };
    };
    const automatic = await call({});
    const explicit = await call({ format: 'signatures' });
    expect(automatic.page.format).toBe('signatures');
    expect(automatic.page.symbols.length).toBe(explicit.page.symbols.length);
    expect(automatic.page.symbolDefaults).toMatchObject({
      path: 'sample.ts',
      source: 'working-tree',
    });
    expect(automatic.page.symbols[0].linesText).toContain('export function example0');
    expect(explicit.page.symbols[0]).toMatchObject({
      path: 'sample.ts',
      source: 'working-tree',
      lines: expect.any(Array),
    });
    expect(automatic.bytes).toBeLessThan(explicit.bytes * 0.85);
    const forced = await call({ force_read: true });
    expect(forced.page.format).toBe('full');
    expect(JSON.stringify(forced.page.lines)).toContain('export function example0');
    await server.close();
  } finally {
    registrations.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
