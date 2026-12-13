import { expect, it, vi } from 'vitest';
import * as poolAdapter from '../../src/core/lbug/pool-adapter.js';
import { runRepomap, withRepomapFocusCache } from '../../src/mcp/local/backend-repomap.js';

it('scopes focused row reuse to one operation', async () => {
  const spy = vi
    .spyOn(poolAdapter, 'executeParameterized')
    .mockResolvedValue([
      { id: 'one', name: 'one', type: 'Function', filePath: 'a.ts', startLine: 0, endLine: 0 },
    ] as never);
  try {
    const page = (offset: number) =>
      runRepomap(
        { id: 'repo' },
        {
          focus: ['a.ts'],
          format: 'outline',
          focus_only: true,
          focus_offset: offset,
          token_budget: 60,
        },
      );
    await withRepomapFocusCache(async () => {
      await page(0);
      await page(1);
    });
    expect(spy).toHaveBeenCalledTimes(1);
    await withRepomapFocusCache(() => page(0));
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
  }
});
