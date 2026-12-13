import { expect, it } from 'vitest';
import { DeliveredSourceLines } from '../../src/mcp/shared/context-wire.js';

it('shortens overlapping compact read ranges while keeping new lines and warnings', () => {
  const tracker = new DeliveredSourceLines();
  tracker.delivered('scope', 'gn_context', {
    action: 'read',
    path: 'a',
    linesText: '1|one\n2|two',
  });
  const read = {
    action: 'read',
    path: 'a',
    lines: [],
    linesText: '2|two\n3|three',
    warnings: ['warning'],
  };
  expect(tracker.suppress('scope', 'gn_context', read)).toMatchObject({
    linesText: '3|three',
    warnings: ['warning'],
    repeatedSource: { ranges: [{ startLine: 2, endLine: 2 }] },
  });
  expect(tracker.suppress('other', 'gn_context', read)).toEqual(read);
  expect(
    tracker.suppress('scope', 'gn_context', { ...read, linesText: '2|changed' }),
  ).toMatchObject({ linesText: '2|changed' });
});

it('does not repeat navigation check text already delivered, while retaining new checks and task isolation', () => {
  const tracker = new DeliveredSourceLines();
  tracker.delivered('one', 'gn_context', {
    action: 'read',
    path: 'a',
    linesText: '3|  if (bad) throw error;',
  });
  const result = {
    action: 'context',
    excerpts: [
      { path: 'a', startLine: 3, content: '3:   if (bad) throw error;\n4: if (fresh) return;' },
    ],
    navigation: {
      checks: [
        { path: 'a', line: 3, text: 'if (bad) throw error;', kind: 'error' },
        { path: 'a', line: 4, text: 'if (fresh) return;', kind: 'condition' },
      ],
    },
  };
  expect(
    (tracker.suppress('one', 'gn_context', result) as typeof result).navigation.checks,
  ).toEqual([result.navigation.checks[1]]);
  expect(
    (tracker.suppress('two', 'gn_context', result) as typeof result).navigation.checks,
  ).toEqual(result.navigation.checks);
});
