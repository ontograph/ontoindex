import { describe, expect, it } from 'vitest';
import { buildContextNavigation } from '../../../src/mcp/super/context-navigation.js';

const empty = () => ({
  query: '',
  files: [],
  symbols: [],
  relationships: [],
  tests: [],
  excerpts: [],
  warnings: [],
});

describe('context navigation evidence', () => {
  it('labels caller conditions only when a call edge and symbol range connect them', () => {
    const input = {
      ...empty(),
      symbols: [{ uid: 'caller', path: 'caller.ts', startLine: 3, endLine: 9 }],
      relationships: [{ type: 'CALLS', callerUid: 'caller', calleeUid: 'target' }],
      excerpts: [
        { path: 'caller.ts', startLine: 4, content: '4: if (!result) throw new Error();' },
      ],
    };
    expect((buildContextNavigation(input) as any).checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'caller.ts', line: 4, source: 'caller' }),
      ]),
    );
    expect(
      (buildContextNavigation({ ...input, relationships: [] }) as any).checks[0].source,
    ).toBeUndefined();
    expect(
      (
        buildContextNavigation({
          ...input,
          symbols: [{ ...input.symbols[0], startLine: 5 }],
        }) as any
      ).checks[0].source,
    ).toBeUndefined();
  });
  it('uses the direction of ordinary incoming and outgoing relationship records', () => {
    const incoming = {
      from: 'target',
      fromUid: 'Function:src/target.ts:target',
      direction: 'incoming',
      type: 'calls',
      name: 'caller',
      uid: 'Function:src/caller.ts:caller',
      path: 'src/caller.ts',
    };
    const outgoing = {
      from: 'target',
      fromUid: incoming.fromUid,
      direction: 'outgoing',
      type: 'calls',
      name: 'dependency',
      uid: 'Function:src/dependency.ts:dependency',
      path: 'src/dependency.ts',
    };
    const single = buildContextNavigation({ ...empty(), relationships: [incoming] }) as any;
    expect(single.paths).toEqual([
      [
        {
          from: { uid: incoming.uid, path: 'src/caller.ts' },
          to: { uid: incoming.fromUid, path: 'src/target.ts' },
          type: 'CALLS',
        },
      ],
    ]);
    const path = buildContextNavigation({ ...empty(), relationships: [outgoing, incoming] }) as any;
    expect(path.paths[0].map((edge: any) => [edge.from.uid, edge.to.uid])).toEqual([
      [incoming.uid, incoming.fromUid],
      [incoming.fromUid, outgoing.uid],
    ]);
    expect(
      (
        buildContextNavigation({
          ...empty(),
          relationships: [{ ...incoming, direction: 'unknown' }],
        }) as any
      ).paths,
    ).toEqual([]);
  });

  it('retains unmarked calls alongside an annotated chain', () => {
    const rows = [
      {
        type: 'calls',
        fromUid: 'middle',
        uid: 'caller',
        direction: 'incoming',
        callerUid: 'caller',
        calleeUid: 'middle',
        chainEdges: [{ type: 'CALLS', callerUid: 'middle', calleeUid: 'dep' }],
      },
      {
        type: 'calls',
        fromUid: 'middle',
        uid: 'dep',
        direction: 'outgoing',
        callerUid: 'middle',
        calleeUid: 'dep',
      },
      { type: 'calls', fromUid: 'other', uid: 'leaf', direction: 'outgoing' },
    ];
    const result = buildContextNavigation({ ...empty(), relationships: rows }) as any;
    expect(result.paths).toHaveLength(2);
    expect(result.paths[1]).toEqual([
      { from: { uid: 'other' }, to: { uid: 'leaf' }, type: 'CALLS' },
    ]);
  });
  it('builds a directed two-edge path only from observed edges and uses symbol locations', () => {
    const data = {
      ...empty(),
      query: 'fix failure',
      symbols: [
        { uid: 'a', name: 'caller', path: 'caller.ts', startLine: 3 },
        { uid: 'b', name: 'implementation', path: 'impl.ts', startLine: 8 },
        { uid: 'c', name: 'dependency', path: 'dep.ts', startLine: 12 },
      ],
      relationships: [
        {
          type: 'calls',
          callerUid: 'a',
          calleeUid: 'b',
          chain: ['a', 'b', 'invented'],
          chainEdges: [{ type: 'CALLS', callerUid: 'b', calleeUid: 'c' }],
        },
      ],
    };
    const result = buildContextNavigation(data) as any;
    expect(result.intent).toBe('bugfix');
    expect(result.paths).toEqual([
      [
        {
          from: { uid: 'a', name: 'caller', path: 'caller.ts', line: 3 },
          to: { uid: 'b', name: 'implementation', path: 'impl.ts', line: 8 },
          type: 'CALLS',
        },
        {
          from: { uid: 'b', name: 'implementation', path: 'impl.ts', line: 8 },
          to: { uid: 'c', name: 'dependency', path: 'dep.ts', line: 12 },
          type: 'CALLS',
        },
      ],
    ]);
    expect(JSON.stringify(result.paths)).not.toContain('invented');
  });

  it('does not infer connections or locations and reports missing evidence', () => {
    const result = buildContextNavigation({
      ...empty(),
      relationships: [
        { type: 'calls', callerUid: 'a', calleeUid: 'b' },
        { type: 'calls', callerUid: 'c', calleeUid: 'd' },
        { type: 'imports', callerUid: 'b', calleeUid: 'c' },
      ],
    }) as any;
    expect(result.paths).toHaveLength(2);
    expect(result.paths.every((path: unknown[]) => path.length === 1)).toBe(true);
    expect(result.paths[0][0].from).toEqual({ uid: 'a' });
    expect(result.unknowns.join(' ')).toMatch(/two-edge.*unknown|two-edge/i);
    expect(result.unknowns.join(' ')).toMatch(/coverage is unknown/);
  });

  it('prioritizes actual excerpt lines according to intent and records limitations', () => {
    const input = {
      ...empty(),
      excerpts: [
        {
          path: 'src/a.ts',
          startLine: 10,
          content:
            '10: if (!valid) {\n11:   throw new Error("bad");\n12: } else {\n13:   return fallback;\n14: }',
        },
      ],
      tests: [{ path: 'a.test.ts' }],
      warnings: ['partial'],
    };
    const fix = buildContextNavigation({ ...input, query: 'исправить ошибку' }) as any;
    const feature = buildContextNavigation({ ...input, query: 'добавить поддержку' }) as any;
    expect(fix.intent).toBe('bugfix');
    expect(feature.intent).toBe('feature');
    expect(fix.checks[0]).toEqual({
      kind: 'error',
      path: 'src/a.ts',
      line: 11,
      text: 'throw new Error("bad");',
    });
    expect(feature.checks[0]).toMatchObject({ kind: 'condition', line: 10 });
    expect(fix.unknowns.join(' ')).toMatch(/do not establish coverage/);
    expect(fix.unknowns.join(' ')).toMatch(/retrieval warnings/);
  });

  it('is bounded, deterministic and recognises broad intent without guessing', () => {
    expect(buildContextNavigation({ ...empty(), query: 'почему?' }).intent).toBe('diagnostic');
    expect(buildContextNavigation({ ...empty(), query: 'рефакторинг' }).intent).toBe('refactor');
    expect(buildContextNavigation(empty()).intent).toBe('unknown');
    const excerpts = Array.from({ length: 100 }, (_, i) => ({
      path: `f${i}.ts`,
      startLine: 1,
      content: 'if (x) return;',
    }));
    const input = { ...empty(), excerpts };
    const result = buildContextNavigation(input) as any;
    expect(result.checks).toHaveLength(6);
    expect(buildContextNavigation(input)).toEqual(result);
  });

  it('distinguishes explicit actions from error nouns and unrelated fragments', () => {
    process.env.ONTOINDEX_NAVIGATION_V2 = '1';
    expect(buildContextNavigation({ ...empty(), query: 'review the change' })).toMatchObject({
      intent: 'review',
      strategy: expect.stringContaining('branches'),
    });
    delete process.env.ONTOINDEX_NAVIGATION_V2;
    expect(buildContextNavigation({ ...empty(), query: 'review the change' })).not.toHaveProperty(
      'strategy',
    );
    expect(buildContextNavigation({ ...empty(), query: 'почему возникает ошибка' }).intent).toBe(
      'diagnostic',
    );
    expect(buildContextNavigation({ ...empty(), query: 'добавить обработку ошибок' }).intent).toBe(
      'feature',
    );
    expect(buildContextNavigation({ ...empty(), query: 'исправить ошибку' }).intent).toBe('bugfix');
    expect(buildContextNavigation({ ...empty(), query: 'исправность оборудования' }).intent).toBe(
      'unknown',
    );
    expect(buildContextNavigation({ ...empty(), query: 'предпочему и антибаг' }).intent).toBe(
      'unknown',
    );
  });

  it('prefers the two-edge path through the highest ranked symbol', () => {
    const calls = (callerUid: string, calleeUid: string) => ({
      type: 'CALLS',
      callerUid,
      calleeUid,
    });
    const result = buildContextNavigation({
      ...empty(),
      symbols: [{ uid: 'z-target', rank: 1 }],
      relationships: [
        calls('a', 'b'),
        calls('b', 'c'),
        calls('d', 'e'),
        calls('e', 'f'),
        calls('g', 'h'),
        calls('h', 'i'),
        calls('j', 'k'),
        calls('k', 'l'),
        calls('z-caller', 'z-target'),
        calls('z-target', 'z-dependency'),
      ],
    }) as any;
    expect(result.paths[0].map((edge: any) => [edge.from.uid, edge.to.uid])).toEqual([
      ['z-caller', 'z-target'],
      ['z-target', 'z-dependency'],
    ]);
  });

  it('keeps specific missing evidence first and does not treat optional access as a branch', () => {
    const result = buildContextNavigation({
      ...empty(),
      excerpts: [{ path: 'a.ts', startLine: 4, content: 'const x = object?.value;' }],
    }) as any;
    expect(result.checks).toEqual([]);
    expect(result.unknowns[0]).toMatch(/two-edge CALLS/);
    expect(result.unknowns[1]).toMatch(/No located conditions/);
    expect(result.unknowns.join(' ')).toMatch(/test coverage is unknown/);
  });
});
