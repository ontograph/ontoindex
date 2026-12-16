import { describe, expect, it } from 'vitest';
import {
  prioritizeMatchingTest,
  promoteContextExcerpt,
  selectAdditionalLexicalPath,
  selectContextExcerptAnchor,
  selectLexicalCompanion,
  preferRuleDefinition,
  LEXICAL_COMPANION_REASON,
} from '../../../src/mcp/super/context-excerpt-selection.js';

describe('context excerpt selection', () => {
  it('inserts a verified alternative without losing displaced parts or changing the first excerpt', () => {
    const first = { path: 'a.ts', content: '1: first' };
    const part = { path: 'a.ts', content: '2: split', part: { index: 0 } };
    const continuation = { path: 'a.ts', content: '2: continued', part: { index: 1 } };
    const alternative = {
      path: 'b.ts',
      content: '8: before\n9: matching text\n10: after',
      reason: 'original',
    };
    const hint = { path: 'b.ts', anchor: 9, text: 'matching text' };
    const rows = [first, part, continuation, alternative];
    expect(selectLexicalCompanion(rows, alternative, hint, false)).toBe(true);
    expect(rows).toEqual([
      first,
      { ...alternative, originalReason: 'original', reason: LEXICAL_COMPANION_REASON },
      part,
      continuation,
    ]);
    const blocked = [first, part, continuation];
    expect(selectLexicalCompanion(blocked, alternative, hint, true)).toBe(false);
    expect(selectLexicalCompanion(blocked, alternative, { ...hint, text: 'stale' }, false)).toBe(
      false,
    );
    expect(blocked).toEqual([first, part, continuation]);
    expect(selectLexicalCompanion(blocked, alternative, hint, false)).toBe(true);
    expect(blocked.slice(2)).toEqual([part, continuation]);
  });

  it('only puts a rule definition first when declaration, use, branching and query terms agree', () => {
    const use = { path: 'caller.ts', content: '1: return acceptsParcel(item);' };
    const rule = {
      path: 'rules.ts',
      content:
        '1: function acceptsParcel(parcel) {\n2: if (parcel.expired) return false;\n3: return true;\n4: }',
    };
    const rows = [use, rule];
    preferRuleDefinition(rows, ['parcel', 'expired'], false);
    expect(rows).toEqual([rule, use]);
    for (const [terms, protectedPair] of [
      [['parcel'], false],
      [['parcel', 'expired'], true],
    ] as const) {
      const unchanged = [use, rule];
      preferRuleDefinition(unchanged, [...terms], protectedPair);
      expect(unchanged).toEqual([use, rule]);
    }
    const unrelated = [
      use,
      { ...rule, content: rule.content.replace('acceptsParcel', 'differentRule') },
    ];
    preferRuleDefinition(unrelated, ['parcel', 'expired'], false);
    expect(unrelated[0]).toBe(use);
    const declarationOnly = {
      ...use,
      content: '1: function acceptsParcel(parcel) { return parcel; }',
    };
    const declarations = [declarationOnly, rule];
    preferRuleDefinition(declarations, ['parcel', 'expired'], false);
    expect(declarations[0]).toBe(declarationOnly);
  });
  it('uses the complete filename phrase from the query when search terms are reduced', () => {
    const query =
      'Investigate how the parcel ledger handles records and explain the relevant processing and persistence flow for all users across the service';
    const match = {
      path: 'src/parcel-ledger.ts',
      pathTerms: ['ledger'],
      contentTerms: ['ledger'],
    };
    expect(selectAdditionalLexicalPath([match], [], query)).toBe(match.path);
    expect(
      selectAdditionalLexicalPath([match], [], query.replace('parcel ledger', 'parcel_ledger')),
    ).toBe(match.path);
    expect(
      selectAdditionalLexicalPath([{ ...match, path: 'src/parcelLedger.ts' }], [], query),
    ).toBe('src/parcelLedger.ts');
    expect(
      selectAdditionalLexicalPath([{ ...match, contentTerms: [] }], [], query),
    ).toBeUndefined();
    expect(
      selectAdditionalLexicalPath([match], [], query.replace('parcel ledger', 'parcels ledger')),
    ).toBeUndefined();
    expect(
      selectAdditionalLexicalPath([match], [], query.replace('parcel ledger', 'ledger')),
    ).toBeUndefined();
    const excerpts = [
      { path: 'src/other.ts', content: '1: return ledger;' },
      { path: 'src/parcelLedger.ts', content: '2: return ledger;' },
    ];
    promoteContextExcerpt(excerpts, [{ path: 'src/other.ts' }], query, ['ledger']);
    expect(excerpts[0].path).toBe('src/parcelLedger.ts');
    const unrelated = [
      { path: 'src/other.ts', content: '1: return ledger;' },
      { path: 'src/parcelLedger.ts', content: '2: return ledger;' },
    ];
    promoteContextExcerpt(
      unrelated,
      [{ path: 'src/other.ts' }],
      query.replace('parcel ledger', 'parcels ledger'),
      ['ledger'],
    );
    expect(unrelated[0].path).toBe('src/other.ts');
  });
  it('requires corroborating content and a distinctive path before sampling another file', () => {
    const query =
      'Trace all of the relevant processing through the service and explain how the system selects the retry policy when it handles failures in production';
    const weak = { path: 'src/other.ts', pathTerms: ['service'], contentTerms: ['service'] };
    const strong = {
      path: 'src/retry-policy.ts',
      pathTerms: ['retry', 'policy'],
      contentTerms: ['retry', 'policy'],
    };
    expect(selectAdditionalLexicalPath([weak], [], query)).toBeUndefined();
    expect(selectAdditionalLexicalPath([weak, strong], [], query)).toBe(strong.path);
    expect(selectAdditionalLexicalPath([strong], [{ path: strong.path }], query)).toBeUndefined();
    expect(selectAdditionalLexicalPath([strong], [], 'retry policy')).toBeUndefined();
  });
  it('promotes an exact implementation over an earlier incidental match for a long task', () => {
    const excerpts = [
      {
        path: 'src/other.ts',
        content:
          '1: // reconcileParcelManifest\n2: import { reconcileParcelManifest } from "./parcel";',
      },
      {
        path: 'src/parcel-manifest.ts',
        content:
          '30: export function reconcileParcelManifest(parcel) {\n31: return persistManifest(parcel);',
      },
    ];
    const query =
      'Investigate the processing workflow and identify where the incoming parcel manifest is reconciled and persisted after validation, including reconcileParcelManifest and its surrounding implementation';
    promoteContextExcerpt(
      excerpts,
      [{ path: 'src/other.ts' }, { path: 'src/parcel-manifest.ts' }],
      query,
      ['parcel', 'manifest', 'reconcile', 'persist'],
    );
    expect(excerpts[0].path).toBe('src/parcel-manifest.ts');
  });

  it('promotes an existing later window without disturbing other fragments', () => {
    const excerpts = [
      { path: 'src/policy.ts', content: '1: export function configure() {' },
      { path: 'src/other.ts', content: '2: return true;' },
      {
        path: 'src/policy.ts',
        content: '40: export function resolveRetryPolicy() {\n41: return retryPolicy;',
      },
    ];
    const query =
      'Please trace the retry configuration in the service and explain how the policy is selected during execution with resolveRetryPolicy as the relevant implementation';
    promoteContextExcerpt(excerpts, [{ path: 'src/policy.ts' }, { path: 'src/other.ts' }], query, [
      'retry',
      'policy',
      'resolve',
    ]);
    expect(excerpts.map((item) => item.content)).toEqual([
      '40: export function resolveRetryPolicy() {\n41: return retryPolicy;',
      '1: export function configure() {',
      '2: return true;',
    ]);
  });

  it('chooses the highest score when later candidates differ by less than the promotion threshold', () => {
    const excerpts = [
      { path: 'src/first.ts', content: '1: return result;' },
      { path: 'src/second.ts', content: '2: return alpha + bravo + charlie;' },
      { path: 'src/third.ts', content: '3: return alpha + bravo + charlie + delta;' },
    ];
    const query =
      'Please inspect the code and determine the behavior across all stages while tracing alpha bravo charlie delta through the relevant implementation in this service';
    promoteContextExcerpt(excerpts, [], query, ['alpha', 'bravo', 'charlie', 'delta']);
    expect(excerpts[0].path).toBe('src/third.ts');
  });

  it('leaves short queries and line parts in their original order', () => {
    const excerpts = [
      { path: 'src/a.ts', content: '1: return a;' },
      { path: 'src/b.ts', part: { index: 1 }, content: '2: function resolveRetryPolicy() {}' },
    ];
    promoteContextExcerpt(excerpts, [], 'resolveRetryPolicy', ['retry']);
    expect(excerpts[0].path).toBe('src/a.ts');
    promoteContextExcerpt(
      excerpts,
      [],
      'explain the relevant policy and its execution in detail while tracing each stage of the retry logic surrounding resolveRetryPolicy for the service',
      ['retry'],
    );
    expect(excerpts[0].path).toBe('src/a.ts');
  });

  it('prefers implementation evidence and nearby query coverage over an import', () => {
    const lines = [
      { line: 1, text: "import { invoice } from './invoice';" },
      { line: 2, text: '// invoice validation' },
      { line: 3, text: 'export function validateInvoice(invoice) {' },
      { line: 4, text: '  return checkInvoice(invoice);' },
      { line: 5, text: '}' },
    ];
    expect(selectContextExcerptAnchor(lines, ['invoice', 'validate'])?.line).toBe(3);
  });

  it('returns no anchor without a query match and keeps comments as a fallback', () => {
    const lines = [
      { line: 1, text: '// retry policy' },
      { line: 2, text: 'return result;' },
    ];
    expect(selectContextExcerptAnchor(lines, ['missing'])).toBeUndefined();
    expect(selectContextExcerptAnchor(lines, ['retry'])?.line).toBe(1);
  });

  it('promotes only a same-name test with query evidence', () => {
    const tests = [{ path: 'test/other.test.ts' }, { path: 'test/invoice.test.ts' }];
    const match = { path: 'test/invoice.test.ts', pathTerms: ['invoice'], contentTerms: [] };
    expect(prioritizeMatchingTest(tests, [match], 'src/invoice.ts')[0]).toEqual(tests[1]);
    expect(prioritizeMatchingTest(tests, [{ ...match, pathTerms: [] }], 'src/invoice.ts')).toEqual(
      tests,
    );
  });
});
