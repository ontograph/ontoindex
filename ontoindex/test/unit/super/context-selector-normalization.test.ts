import { describe, expect, it, vi } from 'vitest';
import { normalizeContextAuto } from '../../../src/mcp/super/context-auto.js';
import { gnContext, validateContextParams } from '../../../src/mcp/super/context.js';

describe('context selector normalization', () => {
  it('removes only exact modern duplicate selectors', () => {
    expect(
      normalizeContextAuto({ action: 'find', query: 'x', patterns: ['y', 'x'], regex: true }),
    ).toEqual({ action: 'find', patterns: ['y', 'x'], regex: true });
    expect(
      normalizeContextAuto({ action: 'read', symbol: 'f', targets: [{ path: 'a', symbol: 'f' }] }),
    ).toEqual({ action: 'read', format: 'symbol', targets: [{ path: 'a', symbol: 'f' }] });
    for (const params of [
      { action: 'find', query: 'X', patterns: ['x'] },
      { action: 'find', api_version: 1, query: 'x', patterns: ['x'] },
      { action: 'find', api_version: 2, query: 'x', patterns: ['x'] },
      { action: 'find', query: 'x', patterns: ['x'], literal: 'x' },
      { action: 'read', symbol: 'f', targets: [{ path: 'a', symbol: 'g' }] },
      { action: 'read', api_version: 1, symbol: 'f', targets: [{ path: 'a', symbol: 'f' }] },
      { action: 'read', api_version: 2, symbol: 'f', targets: [{ path: 'a', symbol: 'f' }] },
      {
        action: 'read',
        symbol: 'f',
        targets: [
          { path: 'a', symbol: 'f' },
          { path: 'b', symbol: 'f' },
        ],
      },
      { action: 'find', cursor: 'c', query: 'x', patterns: ['x'] },
    ])
      expect(() => validateContextParams(params as any)).toThrow();
  });
  it('accepts explicit find aliases and root scopes without relaxing path safety', () => {
    expect(normalizeContextAuto({ action: 'find', query: 'needle', path: 'src/' })).toEqual({
      action: 'find',
      pattern: 'needle',
      scope: 'src',
    });
    expect(normalizeContextAuto({ action: 'find', literal: 'needle', scope: '/' })).toEqual({
      action: 'find',
      pattern: 'needle',
    });
    for (const scope of ['', '.', './'])
      expect(normalizeContextAuto({ action: 'find', pattern: 'x', scope })).toEqual({
        action: 'find',
        pattern: 'x',
      });
    expect(normalizeContextAuto({ action: 'find', pattern: 'x', scope: '../secret/' }).scope).toBe(
      '../secret',
    );
    expect(normalizeContextAuto({ action: 'find', pattern: 'x', scope: 'src//' }).scope).toBe(
      'src//',
    );
  });

  it('normalizes ranges and matching batch formats without dropping selectors', () => {
    expect(
      normalizeContextAuto({
        action: 'read',
        api_version: 1,
        path: 'a',
        start_line: 1,
        end_line: 2,
      }).format,
    ).toBe('slice');
    expect(
      normalizeContextAuto({ action: 'read', format: 'full', targets: [{ path: 'a' }] }).format,
    ).toBe('auto');
    expect(
      normalizeContextAuto({
        action: 'read',
        format: 'slice',
        targets: [{ path: 'a', start_line: 1, end_line: 2 }],
      }).format,
    ).toBe('auto');
    expect(
      normalizeContextAuto({
        action: 'read',
        targets: [{ path: 'a' }],
        start_line: 1,
        end_line: 2,
      }),
    ).toEqual({
      action: 'read',
      format: 'auto',
      targets: [{ path: 'a', start_line: 1, end_line: 2 }],
    });
    expect(() =>
      validateContextParams({
        action: 'read',
        format: 'full',
        targets: [{ path: 'a', symbol: 'f' }],
      }),
    ).toThrow('Example:');
    expect(() =>
      validateContextParams({
        action: 'read',
        targets: [{ path: 'a', symbol: 'f' }],
        start_line: 1,
        end_line: 2,
      }),
    ).toThrow('Example:');
  });

  it('rejects conflicting selectors before repository or graph access and keeps cursors pinned', async () => {
    const runtime = { resolveRepo: vi.fn(), callTool: vi.fn() };
    await expect(
      gnContext('repo', { action: 'find', pattern: 'a', query: 'b' }, runtime),
    ).rejects.toThrow('Example:');
    expect(runtime.resolveRepo).not.toHaveBeenCalled();
    expect(runtime.callTool).not.toHaveBeenCalled();
    expect(() =>
      validateContextParams({ action: 'find', cursor: 'c', pattern: 'x', scope: '/' }),
    ).toThrow();
    expect(() =>
      validateContextParams({ action: 'read', cursor: 'c', targets: [{ path: 'a' }] }),
    ).toThrow();
  });
});
