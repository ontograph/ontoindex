import { describe, expect, it } from 'vitest';
import {
  handlerWindow,
  selectCaller,
  possibleCall,
  takeCaller,
} from '../../../src/mcp/super/context-call-site.js';

describe('source selection using observed CALLS paths', () => {
  const lead = {
    path: 'a.ts',
    startLine: 10,
    endLine: 11,
    content: '10: export const decode = (input) => {\n11:   return parse(input);',
  };
  const a = { path: 'a.ts', uid: 'a', startLine: 10, endLine: 12 };
  const b = { path: 'b.ts', uid: 'b', startLine: 30, endLine: 90 };
  const c = { path: 'c.ts', uid: 'c', startLine: 30, endLine: 90 };
  const call = {
    path: b.path,
    startLine: 31,
    endLine: 32,
    content: '31:   return decode(x);\n32: }',
  };
  const other = { ...call, path: c.path };
  const edge = {
    fromUid: 'b',
    direction: 'outgoing',
    type: 'calls',
    uid: 'a',
    name: 'decode',
    path: 'a.ts',
  };
  const reverse = {
    fromUid: 'a',
    from: 'decode',
    direction: 'incoming',
    type: 'CALLS',
    uid: 'c',
    path: 'c.ts',
  };
  const chain = { fromUid: 'c', direction: 'incoming', type: 'CALLS', uid: 'parent' };
  it('uses the second hop in either direction, without treating a back edge as a longer chain', () => {
    const pick = (extra: Record<string, unknown>) =>
      selectCaller([lead, call, other], [a, b, c], [edge, reverse, extra], []);
    expect(pick(chain)).toBe(2);
    expect(pick({ ...chain, uid: 'c', fromUid: 'parent', direction: 'outgoing' })).toBe(2);
    expect(pick({ ...chain, uid: 'a' })).toBe(1);
    expect(pick({ ...chain, type: 'imports' })).toBe(1);
  });
  it('retains the guard exactly once across pagination and never joins partial blocks', () => {
    const guard = {
      path: 'b.ts',
      startLine: 29,
      endLine: 30,
      content: '29: if (active) {\n30:   try {',
    };
    const list = [lead, guard, call];
    expect(takeCaller(list, 2)).toMatchObject({
      startLine: 29,
      endLine: 32,
      content: guard.content + '\n' + call.content,
    });
    expect(list).toEqual([lead]);
    expect(takeCaller([lead, { ...guard, truncated: true }, call], 2)).toMatchObject(call);
  });
  it('finds an exact cross-file invocation when a graph candidate is missing', () => {
    const hint = { path: 'a.py', start: 4, end: 20, anchor: 12, text: '    value: bytes' };
    const lines = (f: string) =>
      f === 'a.py'
        ? [{ line: 11, text: 'def parsePayload(' }]
        : [
            { line: 2, text: '# parsePayload()' },
            { line: 4, text: 'reparsePayload()' },
            { line: 6, text: 'def parsePayload():' },
            { line: 8, text: 'return parsePayload(data)' },
          ];
    expect(possibleCall(hint, ['a.py', 'b.py'], lines)).toMatchObject({
      name: 'parsePayload',
      window: { anchor: 8, path: 'b.py' },
    });
    expect(possibleCall(hint, ['a.py'], lines)).toBeUndefined();
  });
  it('accepts a source block already resolved by UID', () => {
    expect(selectCaller([lead, { ...other, relatedUid: 'c' }], [a], [reverse], [])).toBe(1);
  });
  it('rejects ambiguous declarations, wrong paths, unrelated ranges and partial text', () => {
    const pick = (change: object) =>
      selectCaller([lead, { ...call, ...change }], [a, b], [edge], []);
    expect(pick({})).toBe(1);
    for (const change of [
      { startLine: 29 },
      { endLine: 91 },
      { part: {} },
      { truncated: true },
      { path: 'other.ts' },
      { content: '31: // decode(x)' },
      { content: '31: redecode(x)' },
      { content: '31: return x; // decode(x)' },
      { content: '31: log("decode(x)")' },
      { content: '31: function decode(x) {' },
    ])
      expect(pick(change)).toBe(-1);
    expect(selectCaller([lead, call], [a, b], [edge, { ...edge, uid: 'ambiguous' }], [])).toBe(-1);
    expect(selectCaller([lead, call], [a, b], [{ ...edge, path: 'other.ts' }], [])).toBe(-1);
  });
  it('requires a named exception and exact typed handler in the same source', () => {
    const hint = {
      path: 'x.py',
      start: 1,
      end: 12,
      anchor: 4,
      text: '    raise QuotaExceeded(limit)',
    };
    const hits = [
      { line: 7, text: 'except QuotaExceeded:' },
      { line: 90, text: 'except QuotaExceededLater:' },
      { line: 101, text: 'except QuotaExceeded as error:' },
    ];
    expect(handlerWindow(hint, 'handle QuotaExceeded', hits)).toMatchObject({
      anchor: 101,
      path: 'x.py',
      end: 104,
    });
    expect(handlerWindow(hint, 'handle QuotaExceededLater', hits)).toBeUndefined();
    expect(
      handlerWindow({ ...hint, text: '// raise QuotaExceeded(x)' }, 'QuotaExceeded', hits),
    ).toBeUndefined();
    expect(
      handlerWindow({ ...hint, text: 'throw new QuotaExceeded();' }, 'QuotaExceeded', [
        { line: 30, text: '} catch (QuotaExceeded ex) {' },
      ]),
    ).toMatchObject({ anchor: 30 });
  });
});
