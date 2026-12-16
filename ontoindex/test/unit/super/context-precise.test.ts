import { describe, expect, it } from 'vitest';
import { selectContextExcerptAnchor } from '../../../src/mcp/super/context-excerpt-selection.js';

describe('precise context anchor', () => {
  it('prefers a distinctive behavior over repeated generic declarations', () => {
    const lines = [
      ...Array.from({ length: 20 }, (_, i) => ({
        line: i + 1,
        text: `const request${i} = request;`,
      })),
      { line: 21, text: 'const expired = clock();' },
    ];
    expect(selectContextExcerptAnchor(lines, ['request', 'expired'], true)?.line).toBe(21);
    expect(selectContextExcerptAnchor(lines, ['request', 'expired'], false)?.line).toBe(16);
  });

  it('does not let a comment containing every term beat matching code', () => {
    const lines = [
      { line: 40, text: '// cache eviction threshold' },
      { line: 41, text: 'if (cache.size > threshold) evict(cache);' },
      { line: 42, text: 'return cache;' },
    ];
    expect(selectContextExcerptAnchor(lines, ['cache', 'threshold'], true)?.line).toBe(41);
  });

  it('returns no invented anchor when terms are absent', () => {
    expect(
      selectContextExcerptAnchor([{ line: 8, text: 'return value;' }], ['missing'], true),
    ).toBeUndefined();
  });
});
