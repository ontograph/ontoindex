import { describe, expect, it, vi } from 'vitest';
import { structuralWindow } from '../../../src/mcp/super/context-structural-window.js';
import {
  dedupeContextExcerpts,
  promoteContextExcerpt,
} from '../../../src/mcp/super/context-excerpt-selection.js';
import { verifiedWindow } from '../../../src/mcp/super/context-window.js';

describe('structural context windows', () => {
  it('assesses candidate strength and separation without treating duplicate windows as alternatives', () => {
    const assessments: Array<{ score: number; gap?: number }> = [];
    const a = { path: 'a.ts', startLine: 1, endLine: 1, content: '1: return parcel.retry(queue)' };
    const b = { ...a, path: 'b.ts' };
    promoteContextExcerpt(
      [a, { ...a }, b],
      [],
      'parcel retry queue',
      ['parcel', 'retry', 'queue'],
      {
        verified: new Map(),
        symbols: [],
        edges: [],
        bias: () => 0,
        assess: (_best, score, gap) => assessments.push({ score, gap }),
      },
    );
    expect(assessments[0].score).toBeGreaterThan(0);
    expect(assessments[0].gap).toBe(0);
  });
  it('uses size for ordering without discounting relevance below the alternative threshold', () => {
    vi.stubEnv('ONTOINDEX_BLOCK_RANKING', '1');
    try {
      const longer = {
        path: 'a.ts',
        startLine: 1,
        endLine: 1,
        content: '1: return parcel.retry(queue);',
      };
      const shorter = { path: 'b.ts', startLine: 1, endLine: 1, content: '1: parcel.retry(queue)' };
      const rows = [longer, shorter];
      const alternative = promoteContextExcerpt(
        rows,
        [],
        'parcel retry queue',
        ['parcel', 'retry', 'queue'],
        {
          verified: new Map(),
          symbols: [],
          edges: [],
          bias: () => 0,
        },
      );
      expect(rows[0]).toBe(shorter);
      expect(alternative).toBe(longer);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('retains a short method with original lines only in block ranking mode', async () => {
    vi.stubEnv('ONTOINDEX_BLOCK_RANKING', '1');
    try {
      const source = [
        'function validate(ticket: Ticket) {',
        '  if (ticket.expired) {',
        '    return reject(ticket);',
        '  }',
        '  return ticket;',
        '}',
      ];
      const hint = { path: 'example.ts', start: 1, end: 6, anchor: 2, text: source[1] };
      const actual = await structuralWindow(
        hint.path,
        source.join('\n'),
        'reject expired ticket',
        ['reject', 'expired', 'ticket'],
        hint,
      );
      expect(actual).toMatchObject({ start: 1, end: 6, structural: true });
      const parts = source.map((text, index) => ({ line: index + 1, text }));
      expect(verifiedWindow(actual, parts)).toEqual({
        startLine: 1,
        endLine: 6,
        content: source.map((line, i) => `${i + 1}: ${line}`).join('\n'),
      });
      expect(verifiedWindow(actual, parts.slice(1))).toMatchObject({ startLine: 2, endLine: 6 });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('retains a branch and identifies the signature of a long method', async () => {
    vi.stubEnv('ONTOINDEX_BLOCK_RANKING', '1');
    try {
      const source = [
        'function validate(ticket: Ticket) {',
        ...Array(25).fill('  audit();'),
        '  if (ticket.expired) {',
        '    return reject(ticket);',
        '  }',
        '}',
      ];
      const hint = { path: 'example.ts', start: 22, end: 30, anchor: 27, text: source[26] };
      const actual = await structuralWindow(
        hint.path,
        source.join('\n'),
        'reject expired ticket condition',
        ['reject', 'expired', 'ticket'],
        hint,
      );
      expect(actual).toMatchObject({ start: 27, end: 29, signature: { start: 1, end: 1 } });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('uses the lexical window when the language is unsupported or parsing fails', async () => {
    const hint = { path: 'example.unknown', start: 1, end: 3, anchor: 2, text: 'calculate total' };
    expect(
      await structuralWindow(
        hint.path,
        'calculate total',
        'calculate total',
        ['calculate', 'total'],
        hint,
      ),
    ).toEqual(hint);
    const bad = { ...hint, path: 'example.ts' };
    expect(
      await structuralWindow(
        bad.path,
        'function {',
        'calculate total',
        ['calculate', 'total'],
        bad,
      ),
    ).toEqual(bad);
  });

  it('finds a matching executable statement within the bounded neighborhood', async () => {
    const text =
      'function calculate(items: number[]) {\n  const total = items.reduce((a, b) => a + b, 0);\n  return total;\n}';
    const hint = {
      path: 'example.ts',
      start: 1,
      end: 4,
      anchor: 1,
      text: 'function calculate(items: number[]) {',
    };
    const actual = await structuralWindow(
      hint.path,
      text,
      'calculate total',
      ['calculate', 'total'],
      hint,
    );
    expect(actual.anchor).toBe(2);
    expect(actual.text).toContain('const total');
  });

  it('ranks a later block by combined terms and behavior', async () => {
    const text = [
      'function first() { return ticket; }',
      ...Array(100).fill(''),
      'function validate(ticket: Ticket) {',
      '  if (ticket.expired) return reject(ticket);',
      '}',
    ].join('\n');
    const hint = {
      path: 'example.ts',
      start: 1,
      end: 5,
      anchor: 1,
      text: 'function first() { return ticket; }',
    };
    const actual = await structuralWindow(
      hint.path,
      text,
      'reject expired ticket',
      ['reject', 'expired', 'ticket'],
      hint,
    );
    expect(actual.anchor).toBe(103);
  });

  it('visits the lexical anchor before exhausting the node budget on earlier code', async () => {
    const text = [
      'function unrelated() { return ticket; }',
      ...Array.from({ length: 1400 }, (_, i) => `const item${i} = ${i};`),
      'function validate(ticket: Ticket) {',
      '  if (ticket.expired) return reject(ticket);',
      '}',
    ].join('\n');
    const hint = {
      path: 'example.ts',
      start: 1400,
      end: 1405,
      anchor: 1402,
      text: 'function validate(ticket: Ticket) {',
    };
    const actual = await structuralWindow(
      hint.path,
      text,
      'reject expired ticket',
      ['reject', 'expired', 'ticket'],
      hint,
    );
    expect(actual.anchor).toBe(1403);
  });

  it('preserves an exact identifier when another block lacks it', async () => {
    const text = [
      'function checkTicket() { return ticket; }',
      'function other(ticket: Ticket) {',
      '  if (ticket.expired) return reject(ticket);',
      '}',
    ].join('\n');
    const hint = {
      path: 'example.ts',
      start: 1,
      end: 4,
      anchor: 1,
      text: 'function checkTicket() { return ticket; }',
    };
    const actual = await structuralWindow(
      hint.path,
      text,
      'checkTicket reject expired ticket',
      ['checkticket', 'reject', 'expired', 'ticket'],
      hint,
    );
    expect(actual.anchor).toBe(1);
  });

  it('keeps new lines and never joins or drops partial lines', () => {
    const rows = [
      { path: 'a.ts', startLine: 1, endLine: 2, content: '1: one\n2: two' },
      { path: 'a.ts', startLine: 2, endLine: 3, content: '2: two\n3: three' },
      { path: 'a.ts', startLine: 2, endLine: 2, content: '2: two' },
      {
        path: 'a.ts',
        startLine: 2,
        endLine: 2,
        content: '2: tw',
        part: { index: 0, continues: true },
      },
    ];
    expect(dedupeContextExcerpts(rows)).toEqual([
      rows[0],
      { ...rows[1], startLine: 3, content: '3: three' },
      rows[3],
    ]);
  });

  it('retains call identities and does not merge conflicting or partially covered links', () => {
    const whole = {
      path: 'a.ts',
      source: 'working-tree',
      startLine: 1,
      endLine: 3,
      content: '1: one\n2: two\n3: three',
    };
    const call = {
      path: 'a.ts',
      source: 'working-tree',
      startLine: 2,
      endLine: 2,
      content: '2: two',
      relatedUid: 'callee',
      calledByUid: 'caller',
    };
    const other = { ...call, relatedUid: 'other' };
    const partial = {
      ...call,
      startLine: 3,
      endLine: 4,
      content: '3: three\n4: four',
      relatedUid: 'third',
    };
    const actual = dedupeContextExcerpts([whole, call, other, partial]);
    expect(actual).toEqual([
      { ...whole, relatedUid: 'callee', calledByUid: 'caller' },
      other,
      partial,
    ]);
  });
});
