import { describe, it, expect } from 'vitest';
import { gnToolContract } from '../../../src/mcp/super/tool-contract.js';
import { getPublicToolRegistry } from '../../../src/mcp/shared/tool-registry.js';
import { EXPERIMENTAL_ISOLATION_RULE } from '../../../src/mcp/shared/release-policy.js';

describe('gnToolContract — release policies', () => {
  it('marks scoped path observations advisory without audit authority', () => {
    const tool = getPublicToolRegistry().find((entry) => entry.name === 'gn_path_verify');
    expect(tool).toMatchObject({ advisoryOnly: true, auditAuthority: false });
  });
  it('surfaces release policy checks in structuralChecks', () => {
    const report = gnToolContract({ includeFacades: true });

    const policyChecks = report.structuralChecks.filter((check) =>
      check.check.startsWith('policy:'),
    );

    expect(policyChecks.map((check) => check.check)).toEqual(
      expect.arrayContaining(['policy:stable-structured-output', 'policy:experimental-isolation']),
    );

    expect(
      policyChecks.find((check) => check.check === 'policy:stable-structured-output')?.status,
    ).toBe('pass');
    expect(
      policyChecks.find((check) => check.check === 'policy:experimental-isolation')?.status,
    ).toBe('pass');
  });

  it('allows the read-only context tool while rejecting other experimental tools', () => {
    const context = getPublicToolRegistry().find((entry) => entry.name === 'gn_context');
    if (!context) throw new Error('gn_context is missing from the public registry');
    expect(context).toMatchObject({
      contractStatus: 'experimental',
      permissionProfile: 'read_only',
    });
    expect(context.modes).toContain('query-projects');
    expect(EXPERIMENTAL_ISOLATION_RULE.evaluate([context]).status).toBe('pass');
    expect(
      EXPERIMENTAL_ISOLATION_RULE.evaluate([{ ...context, name: 'other_experiment' }]).status,
    ).toBe('fail');
    expect(
      EXPERIMENTAL_ISOLATION_RULE.evaluate([{ ...context, permissionProfile: 'write_apply' }])
        .status,
    ).toBe('fail');
  });
});
