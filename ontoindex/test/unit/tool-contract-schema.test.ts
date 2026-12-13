import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getPublicToolRegistry } from '../../src/mcp/shared/tool-registry.js';
import { serializeToolContract } from '../../src/mcp/shared/tool-contract-schema.js';
import { validateSuperParams } from '../../src/mcp/super/dispatch.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.resolve(__dirname, '../../fixtures/mcp-tool-contract');
const SNAPSHOT_PATH = path.join(FIXTURE_DIR, 'stable-tools.snapshot.json');

describe('tool-contract-schema — snapshot (Phase 3)', () => {
  it('advertises task-scoped context tracking and explicit source recovery on inspect', () => {
    const schema = serializeToolContract(getPublicToolRegistry({ includeFacades: true }), {
      includeExperimental: false,
    });
    const properties = schema.tools.find((tool) => tool.name === 'inspect')!.inputSchema
      .properties as Record<string, { type: string; description: string }>;
    expect(properties.task_id).toMatchObject({
      type: 'string',
      description: expect.stringContaining('For context:'),
    });
    expect(properties.force_read).toMatchObject({
      type: 'boolean',
      description: expect.stringContaining('For context:'),
    });
  });
  it('advertises established refactor arguments with distinct action-specific defaults', () => {
    const schema = serializeToolContract(getPublicToolRegistry({ includeFacades: true }), {
      includeExperimental: false,
    });
    const input = schema.tools.find((tool) => tool.name === 'refactor')!.inputSchema;
    const properties = input.properties as Record<string, { type: string; description: string }>;
    expect(input.required).toEqual(['action']);
    expect(input.properties).toMatchObject({
      new_body: { type: 'string' },
      new_name: { type: 'string' },
      dry_run: { type: 'boolean' },
      dryRun: { type: 'boolean' },
    });
    for (const key of ['new_body', 'new_name', 'dry_run', 'dryRun']) {
      expect(properties[key]).not.toHaveProperty('default');
    }
    expect(properties.dry_run.description).toContain('For rename: defaults to true');
    expect(properties.dry_run.description).toContain('For replace: only explicit true');
    expect(properties.dryRun.description).toContain('For safe_refactor');
    expect(properties.confirm.description).toContain('backend write permission');
    expect(input.properties).not.toHaveProperty('newBody');
    expect(input.properties).not.toHaveProperty('newName');
  });

  it('keeps every facade registry action aligned with its input schema', () => {
    const facades = getPublicToolRegistry({ includeFacades: true }).filter(
      (entry) => entry.kind === 'facade',
    );
    for (const entry of facades) {
      expect(entry.actions?.map(({ action }) => action).sort(), entry.name).toEqual(
        [...entry.definition.inputSchema.properties.action.enum].sort(),
      );
    }
  });

  it('generates a deterministic snapshot of stable tool contracts', () => {
    const registry = getPublicToolRegistry({ includeFacades: true });
    const schema = serializeToolContract(registry, { includeExperimental: false });
    const comparableSchema = stripAdr28SourceMetadata(schema);
    const shouldUpdateSnapshots = process.env.UPDATE_SNAPSHOTS === '1';

    if (!fs.existsSync(FIXTURE_DIR)) {
      if (!shouldUpdateSnapshots) {
        throw new Error(
          `Snapshot fixture directory missing at ${FIXTURE_DIR}. Run 'UPDATE_SNAPSHOTS=1 npm test -- test/unit/tool-contract-schema.test.ts' to generate it.`,
        );
      }
      fs.mkdirSync(FIXTURE_DIR, { recursive: true });
    }

    const snapshotContent = JSON.stringify(comparableSchema, null, 2);

    if (!fs.existsSync(SNAPSHOT_PATH)) {
      if (shouldUpdateSnapshots) {
        fs.writeFileSync(SNAPSHOT_PATH, snapshotContent, 'utf-8');
      } else {
        throw new Error(
          `Snapshot fixture missing at ${SNAPSHOT_PATH}. Run 'UPDATE_SNAPSHOTS=1 npm test -- test/unit/tool-contract-schema.test.ts' to generate it.`,
        );
      }
    } else if (shouldUpdateSnapshots) {
      fs.writeFileSync(SNAPSHOT_PATH, snapshotContent, 'utf-8');
    }

    const existingSnapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf-8'));

    // If they differ, the test fails. This forces developers to intentionally
    // update the snapshot when contracts change. Compare semantic JSON so the
    // repository formatter can own fixture whitespace.
    expect(existingSnapshot).toEqual(comparableSchema);
  });

  it('omits experimental tools from the stable snapshot', () => {
    const registry = getPublicToolRegistry({ includeFacades: true });

    // Find an experimental tool if any exists
    const experimentalEntry = registry.find((e) => e.contractStatus === 'experimental');

    const schema = serializeToolContract(registry, { includeExperimental: false });

    if (experimentalEntry) {
      expect(schema.tools.map((t) => t.name)).not.toContain(experimentalEntry.name);
    }
  });

  it('advertises session alternatives while retaining other required fields', () => {
    const schema = serializeToolContract(getPublicToolRegistry({ includeFacades: true }), {
      includeExperimental: false,
    });
    expect(schema.tools).toHaveLength(61);
    for (const tool of schema.tools) {
      const input = tool.inputSchema as any;
      if (!input.anyOf?.some((branch: any) => branch.required.includes('session'))) continue;
      expect(input.anyOf).toEqual([{ required: ['session'] }, { required: ['sessionId'] }]);
      expect(input.required).not.toContain('session');
      expect(input.properties.sessionId.type).toBe('string');
    }
    expect(
      schema.tools.find((tool) => tool.name === 'gn_audit_tombstone_create')!.inputSchema.required,
    ).toEqual(['findingId', 'reason']);
  });

  it('serializes required alias alternatives consistently with dispatch validation', () => {
    const registry = getPublicToolRegistry({ includeFacades: true });
    const schema = serializeToolContract(registry, { includeExperimental: false });
    const cases = [
      [
        'gn_taint_trace',
        [
          ['source', 'sourceName'],
          ['sink', 'sinkName'],
        ],
      ],
      ['gn_simulate_fault', [['target', 'targetCall']]],
    ] as const;

    for (const [name, families] of cases) {
      const inputSchema = schema.tools.find((tool) => tool.name === name)?.inputSchema;
      const clauses = families.map((family) => ({
        anyOf: family.map((key) => ({ required: [key] })),
      }));
      expect(inputSchema?.required).toEqual([]);
      expect(inputSchema?.allOf).toEqual(families.length === 1 ? undefined : clauses);
      expect(inputSchema?.anyOf).toEqual(families.length === 1 ? clauses[0].anyOf : undefined);
      const fields = families.flat();
      for (let mask = 0; mask < 2 ** fields.length; mask++) {
        const params = Object.fromEntries(
          fields.filter((_, index) => mask & (1 << index)).map((key) => [key, 'sample']),
        );
        const accepted = families.every((family) =>
          family.some((key) => Object.hasOwn(params, key)),
        );
        const validate = () => validateSuperParams(name, params);
        if (accepted) expect(validate).not.toThrow();
        else expect(validate).toThrow('Required');
      }
    }
  });

  it('serializes ADR26 registry metadata fields in tool contract output', () => {
    const registry = getPublicToolRegistry({ includeFacades: true });
    const schema = serializeToolContract(registry, { includeExperimental: false });
    const tool = schema.tools.find((entry) => entry.name === 'gn_docs');

    expect(tool).toBeDefined();
    expect(Array.isArray(tool?.workflowIntents)).toBe(true);
    expect(Array.isArray(tool?.producesEvidenceClasses)).toBe(true);
    expect(typeof tool?.auditAuthority).toBe('boolean');
    expect(typeof tool?.advisoryOnly).toBe('boolean');
    expect(typeof tool?.permissionProfile).toBe('string');
  });

  it('serializes ADR28 evidence source metadata deterministically', () => {
    const registry = getPublicToolRegistry({ includeFacades: true });
    const schema = serializeToolContract(registry, { includeExperimental: false });
    const docsTool = schema.tools.find((entry) => entry.name === 'gn_docs');
    const auditTool = schema.tools.find((entry) => entry.name === 'gn_audit_verify');

    expect(docsTool?.evidenceSources).toEqual([
      {
        evidenceClass: 'advisory_memory',
        freshnessBehavior: 'memory_freshness_declared',
        auditAuthority: false,
        provenanceFields: ['memoryId', 'memoryFreshness', 'notAuditEvidence'],
        truncationPolicy: 'caller_limited_response',
        responsePolicy: 'structured_response',
        safeForBasedOnReads: false,
        advisoryOnly: true,
      },
      {
        evidenceClass: 'docs_evidence',
        freshnessBehavior: 'docs_policy_checked',
        auditAuthority: false,
        provenanceFields: ['repo', 'path', 'commit', 'section', 'freshness'],
        truncationPolicy: 'caller_limited_response',
        responsePolicy: 'structured_response',
        safeForBasedOnReads: true,
        advisoryOnly: true,
      },
    ]);

    expect(
      auditTool?.evidenceSources?.find((source) => source.evidenceClass === 'audit_evidence'),
    ).toMatchObject({
      auditAuthority: true,
      safeForBasedOnReads: true,
      advisoryOnly: false,
    });
  });
});

function stripAdr28SourceMetadata(schema: ReturnType<typeof serializeToolContract>) {
  return {
    ...schema,
    tools: schema.tools.map(({ evidenceSources: _evidenceSources, ...tool }) => tool),
  };
}
