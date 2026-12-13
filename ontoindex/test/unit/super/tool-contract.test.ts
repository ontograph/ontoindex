import { afterEach, describe, expect, it } from 'vitest';
import { gnToolContract } from '../../../src/mcp/super/tool-contract.js';
import {
  getPublicToolRegistry,
  getPublicToolDefinitions,
  getRegisteredFacadeToolNames,
} from '../../../src/mcp/shared/tool-registry.js';

const ORIGINAL_STARTUP_PROFILE = process.env.ONTOINDEX_MCP_STARTUP_PROFILE;

afterEach(() => {
  if (ORIGINAL_STARTUP_PROFILE === undefined) {
    delete process.env.ONTOINDEX_MCP_STARTUP_PROFILE;
  } else {
    process.env.ONTOINDEX_MCP_STARTUP_PROFILE = ORIGINAL_STARTUP_PROFILE;
  }
});

describe('gnToolContract — ADR26 classification metadata', () => {
  it('emits classification inventory for every selected registry entry', () => {
    const report = gnToolContract({ includeFacades: true });
    const registry = getPublicToolRegistry({ includeFacades: true });

    expect(report.classificationInventory).toHaveLength(registry.length);
    expect(report.classificationInventory.every((entry) => entry.workflowIntents.length > 0)).toBe(
      true,
    );
    expect(
      report.classificationInventory.every((entry) => entry.producesEvidenceClasses.length > 0),
    ).toBe(true);
  });

  it('emits deterministic classification summary counts', () => {
    const report = gnToolContract({ includeFacades: true });
    const summary = report.classificationReport;

    expect(summary.totalTools).toBe(report.classificationInventory.length);
    expect(summary.nonAuthoritativeEvidenceClasses).toEqual([
      'advisory_memory',
      'runtime_diagnostic',
    ]);

    const stabilityTotal = Object.values(summary.byStability).reduce((sum, n) => sum + n, 0);
    expect(stabilityTotal).toBe(summary.totalTools);
  });

  it('includes runtime source identity so stale MCP sessions are visible', () => {
    const report = gnToolContract({ includeFacades: true });

    expect(report.runtime.sourceIdentity).toMatchObject({
      moduleUrl: expect.stringContaining('/mcp/super/tool-contract.'),
      processId: process.pid,
      nodeVersion: process.version,
    });
    expect(Date.parse(report.runtime.sourceIdentity.processStartTime)).not.toBeNaN();
  });

  it('keeps advisory/diagnostic classes non-authoritative by default', () => {
    const report = gnToolContract({ includeFacades: true });
    const nonAuthoritative = report.classificationInventory.filter((entry) =>
      entry.producesEvidenceClasses.some(
        (evidenceClass) =>
          evidenceClass === 'advisory_memory' || evidenceClass === 'runtime_diagnostic',
      ),
    );

    expect(nonAuthoritative.length).toBeGreaterThan(0);
    expect(nonAuthoritative.every((entry) => entry.auditAuthority === false)).toBe(true);
  });

  it('declares ADR28 evidence source metadata for every public evidence-producing entry', () => {
    const registry = getPublicToolRegistry({ includeFacades: true });
    const evidenceProducingEntries = registry.filter((entry) =>
      entry.producesEvidenceClasses.some((evidenceClass) => evidenceClass !== 'unknown'),
    );

    expect(evidenceProducingEntries.length).toBeGreaterThan(0);
    for (const entry of evidenceProducingEntries) {
      expect(entry.evidenceSources.map((source) => source.evidenceClass)).toEqual(
        [...entry.producesEvidenceClasses].sort(),
      );
      expect(entry.evidenceSources.every((source) => source.freshnessBehavior.length > 0)).toBe(
        true,
      );
      expect(entry.evidenceSources.every((source) => source.provenanceFields.length > 0)).toBe(
        true,
      );
      expect(entry.evidenceSources.every((source) => source.truncationPolicy.length > 0)).toBe(
        true,
      );
      expect(entry.evidenceSources.every((source) => source.responsePolicy.length > 0)).toBe(true);
    }

    const advisorySources = evidenceProducingEntries.flatMap((entry) =>
      entry.evidenceSources.filter(
        (source) =>
          source.evidenceClass === 'advisory_memory' ||
          source.evidenceClass === 'runtime_diagnostic',
      ),
    );
    expect(advisorySources.length).toBeGreaterThan(0);
    expect(
      advisorySources.every(
        (source) =>
          source.advisoryOnly === true &&
          source.auditAuthority === false &&
          source.safeForBasedOnReads === false,
      ),
    ).toBe(true);
  });
});

describe('gnToolContract — ADR27 startup-profile metadata', () => {
  it('reports default core compatibility with hidden callable tools', () => {
    delete process.env.ONTOINDEX_MCP_STARTUP_PROFILE;
    const report = gnToolContract({ includeFacades: true });
    const fullPublic = getPublicToolRegistry({
      includeFacades: true,
      startupProfile: 'public-full',
    });
    const advertised = getPublicToolRegistry({ includeFacades: true, startupProfile: 'core' })
      .map((entry) => entry.name)
      .sort();
    const hiddenButCallable = fullPublic
      .map((entry) => entry.name)
      .filter((name) => !advertised.includes(name))
      .sort();

    expect(report.startupProfile).toMatchObject({
      activeProfile: 'core',
      source: 'default',
      advertisedCount: advertised.length,
      hiddenButCallableCount: hiddenButCallable.length,
      fullPublicCount: fullPublic.length,
      facadesIncluded: true,
      enforcementMode: 'advertise_only',
      compatibilityMode: true,
    });
    expect(report.startupProfile.advertised).toEqual(advertised);
    expect(advertised).toHaveLength(9);
    expect(advertised.filter((name) => name.startsWith('gn_'))).toEqual(['gn_context']);
    expect(report.startupProfile.hiddenButCallableCount).toBe(54);
    expect(report.callable).toHaveLength(63);
    expect(report.callable).toEqual(expect.arrayContaining(['gn_help', 'gn_tool_contract']));
    expect(report.startupProfile.hiddenButCallable).toEqual(hiddenButCallable);
    expect(hiddenButCallable.length).toBeGreaterThan(0);
    expect(report.callable).toEqual(expect.arrayContaining(hiddenButCallable));
  });

  it('reports hidden-but-callable names and counts for advertise-only profiles', () => {
    process.env.ONTOINDEX_MCP_STARTUP_PROFILE = 'core';
    const report = gnToolContract({ includeFacades: true });

    expect(report.startupProfile.activeProfile).toBe('core');
    expect(report.startupProfile.hiddenButCallable).toContain('gn_audit_ingest');
    expect(report.startupProfile.hiddenButCallable).toContain('gn_safe_refactor');
    expect(report.startupProfile.hiddenButCallableCount).toBe(
      report.startupProfile.hiddenButCallable.length,
    );
    expect(report.startupProfile.hiddenButCallableCount).toBeGreaterThan(0);
    expect(report.startupProfile.enforcementMode).toBe('advertise_only');
  });

  it('keeps public-full explicit env selection compatible with the full public frontier', () => {
    process.env.ONTOINDEX_MCP_STARTUP_PROFILE = 'public-full';
    const report = gnToolContract({ includeFacades: true });

    expect(report.startupProfile.source).toBe('env');
    expect(report.startupProfile.activeProfile).toBe('public-full');
    expect(report.startupProfile.advertisedCount).toBe(report.startupProfile.fullPublicCount);
    expect(report.startupProfile.hiddenButCallableCount).toBe(0);
  });
});

describe('gnToolContract — facade action inventory', () => {
  it('matches expanded facade schema actions and records structured output metadata', () => {
    const report = gnToolContract({ includeFacades: true });
    const registry = getPublicToolRegistry({ includeFacades: true });

    expect(report.facadeActionDrift).toEqual([]);
    const addedActions = {
      discover: ['help', 'tool_contract'],
      inspect: ['graph_walk', 'propose_location', 'explore', 'module', 'related'],
      audit: [
        'safe_edit_check',
        'can_delete',
        'bundle',
        'ingest',
        'verify',
        'bundle_conflicts',
        'dedupe',
        'diff',
        'dispatch_prompt',
        'export',
        'fix_history',
        'lint',
        'pr_marker_scan',
        'replay',
        'scope_guard',
      ],
      manage: ['analyze_job', 'ensure_fresh', 'diagnose', 'quality_mode'],
    } as const;

    for (const [facade, actions] of Object.entries(addedActions)) {
      const metadata = registry.find((entry) => entry.name === facade);
      expect(metadata).toBeDefined();
      for (const action of actions) {
        expect(metadata?.actions).toContainEqual(
          expect.objectContaining({
            action,
            contractStatus: 'stable',
            structuredOutput: action !== 'quality_mode',
          }),
        );
      }
    }
  });
});

describe('gnToolContract — visible frontier', () => {
  it.each(['core', 'public-full'] as const)(
    'matches server advertisement in %s regardless of facade and mode display filters',
    (startupProfile) => {
      process.env.ONTOINDEX_MCP_STARTUP_PROFILE = startupProfile;
      const advertised = getPublicToolDefinitions({ startupProfile })
        .map(({ name }) => name)
        .sort();
      for (const includeFacades of [undefined, false, true]) {
        const report = gnToolContract({ includeFacades, mode: 'audit' });
        expect(report.visibleFrontier.hostVisible).toEqual(advertised);
        expect(report.visibleFrontier.internalOnly).toEqual(
          report.startupProfile.hiddenButCallable,
        );
        expect(report.visibleFrontier.clientOnly).toEqual([]);
      }
      if (startupProfile === 'core') {
        expect(advertised).toHaveLength(9);
        expect(advertised).toContain('gn_context');
      }
    },
  );

  it('includes an explicit internal vs host-visible frontier summary with caveat text', () => {
    const report = gnToolContract({ includeFacades: true });

    expect(report.visibleFrontier).toMatchObject({
      mode: 'default',
      activeStartupProfile: 'core',
      hostVisible: expect.any(Array),
      clientVisible: expect.any(Array),
      internalCallable: expect.any(Array),
      internalOnly: expect.any(Array),
      clientOnly: expect.any(Array),
      facadeFirst: expect.any(Array),
      compatibilityTools: expect.any(Array),
      note: expect.stringContaining('Facade-first guidance prefers'),
    });
    expect(new Set(report.visibleFrontier.facadeFirst)).toEqual(
      new Set(getRegisteredFacadeToolNames()),
    );
    expect(report.visibleFrontier.note).toContain('discover({action: "tools"})');
    expect(report.visibleFrontier.note).toContain('Client visibility is unobserved');
    expect(report.visibleFrontier.note).toContain(
      'clientVisible is a compatibility alias of hostVisible',
    );
    expect(report.visibleFrontier.clientVisible).toEqual(report.visibleFrontier.hostVisible);
    expect(report.visibleFrontier.hostVisible).toEqual(report.startupProfile.advertised);
    expect(report.visibleFrontier.compatibilityTools).toEqual(['gn_context']);
    process.env.ONTOINDEX_MCP_STARTUP_PROFILE = 'public-full';
    expect(gnToolContract({ includeFacades: true }).visibleFrontier.compatibilityTools).toEqual(
      expect.arrayContaining(['gn_help', 'gn_tool_contract']),
    );
    for (const tool of report.visibleFrontier.hostVisible) {
      expect(report.visibleFrontier.internalCallable).toContain(tool);
    }
    for (const tool of report.visibleFrontier.internalOnly) {
      expect(report.visibleFrontier.internalCallable).toContain(tool);
      expect(report.visibleFrontier.hostVisible).not.toContain(tool);
    }
  });

  it('marks host-hidden internal callable tools when startup profile is reduced', () => {
    process.env.ONTOINDEX_MCP_STARTUP_PROFILE = 'core';
    const report = gnToolContract({ includeFacades: true });

    expect(report.visibleFrontier.activeStartupProfile).toBe('core');
    expect(report.visibleFrontier.mode).toBe('default');
    expect(report.visibleFrontier.note).toContain('Client visibility is unobserved');
    expect(report.visibleFrontier.clientVisible).toEqual(report.visibleFrontier.hostVisible);
    expect(report.visibleFrontier.hostVisible).toEqual(report.startupProfile.advertised);
    expect(report.warnings).toContainEqual(
      expect.stringContaining(
        'review visibleFrontier.hostVisible and visibleFrontier.internalOnly',
      ),
    );
    expect(report.visibleFrontier.internalOnly.length).toBeGreaterThan(0);
    for (const tool of report.visibleFrontier.internalOnly) {
      expect(report.visibleFrontier.hostVisible).not.toContain(tool);
      expect(report.visibleFrontier.internalCallable).toContain(tool);
    }
    expect(new Set(report.visibleFrontier.internalOnly)).toEqual(
      new Set(report.startupProfile.hiddenButCallable),
    );
  });
});
