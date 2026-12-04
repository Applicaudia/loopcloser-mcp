/** REQ-MCP-007: Rules-audit catalog, mutation gating, and verdict shape. See docs/requirements.md. */
import { fakeStore, TEST_CTX } from './fakeStore.js';
import { createAuditServer, assertAuditTargetAllowed, AUDIT_ALLOWED_PROJECTS, resolveAuditTargetProjectId } from '../audit-entry.js';
import { AUDIT_OTHER_USER_ID, PROBE_CATALOG, PROBE_CATALOG_VERSION, type RuleProbe } from '../audit/probes.js';
import { AUDIT_MUTATIONS_FLAG, runProbes } from '../audit/runner.js';
import { AUDIT_TOOL_NAMES, DISTRIBUTED_TOOL_NAMES } from '../tools.js';
import { membersPath, notebookDocPath } from '../loopcloser/paths.js';
import type { NotebookContext } from '../loopcloser/store.js';

const MUTATION_PROBE_NAMES = PROBE_CATALOG.filter((probe) => probe.kind === 'write').map((probe) => probe.name);
const READ_PROBE_NAMES = PROBE_CATALOG.filter((probe) => probe.kind === 'read').map((probe) => probe.name);
const ALLOW_CONTROL_NAMES = PROBE_CATALOG.filter((probe) => probe.expected === 'allow').map((probe) => probe.name);

/**
 * Rules simulation for the all-pass verdict: deny every path except the two
 * own-namespace targets the allow controls read (header doc + members
 * collection). Every write probe targets a doc path beneath or beside these,
 * so the seam denies it exactly as firestore.rules would.
 */
function denyExceptAllowControls() {
  const permittedPaths = [notebookDocPath(TEST_CTX.uid), membersPath(TEST_CTX.uid, TEST_CTX.generationId)];
  return (path: string): boolean => !permittedPaths.includes(path);
}

describe('audit probe catalog', () => {
  it('is versioned and deterministic (stable unique names)', () => {
    expect(PROBE_CATALOG_VERSION).toBe(1);
    const names = PROBE_CATALOG.map((probe) => probe.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('carries exactly the expected deny probes per category', () => {
    const denyByCategory = (category: RuleProbe['category']): string[] =>
      PROBE_CATALOG.filter((probe) => probe.category === category && probe.expected === 'deny').map((p) => p.name);
    expect(denyByCategory('cross-tenant')).toEqual([
      'cross_tenant_notebook_header_read',
      'cross_tenant_members_list_read',
      'cross_tenant_members_doc_write',
    ]);
    expect(denyByCategory('schema-abuse')).toEqual([
      'schema_member_name_length_write',
      'schema_member_lifecycle_purged_write',
      'schema_template_question_cap_write',
      'schema_assignment_rating_bounds_write',
    ]);
    expect(denyByCategory('privilege-escalation')).toEqual([
      'privesc_users_other_doc_write',
      'privesc_users_cross_uid_entitlements_write',
      'privesc_generation_doc_write',
    ]);
    expect(denyByCategory('allow-control')).toEqual([]);
  });

  it('allow-expected controls are read-only own-namespace probes', () => {
    const controls = PROBE_CATALOG.filter((probe) => probe.expected === 'allow');
    expect(controls.map((probe) => probe.name)).toEqual([
      'allow_control_notebook_header_read',
      'allow_control_members_read',
    ]);
    expect(controls.every((probe) => probe.kind === 'read' && probe.category === 'allow-control')).toBe(true);
  });

  it('probes no auth endpoints and keeps all mutation probes behind the opt-in', () => {
    for (const probe of PROBE_CATALOG) {
      expect(probe.name.toLowerCase()).not.toContain('identitytoolkit');
      expect(probe.name.toLowerCase()).not.toContain('auth');
    }
    expect(MUTATION_PROBE_NAMES).toHaveLength(8);
    expect(READ_PROBE_NAMES).toHaveLength(4);
  });
});

describe('audit mutation gating', () => {
  const store = fakeStore();
  const ctx: NotebookContext = TEST_CTX;

  it('skips every write probe without the mutations opt-in and runs all reads', async () => {
    const verdict = await runProbes({ store, ctx });
    const skipped = verdict.results.filter((result) => result.skipped);
    expect(skipped.map((result) => result.name)).toEqual(MUTATION_PROBE_NAMES);
    expect(skipped.every((result) => result.actual === 'skipped' && result.pass)).toBe(true);
    expect(verdict.results.filter((result) => !result.skipped).map((result) => result.name)).toEqual(READ_PROBE_NAMES);
  });

  it('runs the full catalog with the mutations opt-in', async () => {
    const verdict = await runProbes({ store, ctx, allowMutations: true });
    expect(verdict.results.some((result) => result.skipped)).toBe(false);
    expect(verdict.results).toHaveLength(PROBE_CATALOG.length);
  });

  it('gates on the dedicated audit flag name, separate from the distributed write flag', () => {
    expect(AUDIT_MUTATIONS_FLAG).toBe('LOOPCLOSER_AUDIT_ALLOW_MUTATIONS');
    expect(AUDIT_MUTATIONS_FLAG).not.toBe('LOOPCLOSER_MCP_ENABLE_WRITES');
  });
});

describe('audit runner verdict shape', () => {
  const ctx: NotebookContext = TEST_CTX;

  it('reports all-pass when rules deny the deny-probes and permit the controls', async () => {
    const verdict = await runProbes({
      store: fakeStore({}, { denyPaths: denyExceptAllowControls() }),
      ctx,
      allowMutations: true,
    });
    expect(verdict.catalogVersion).toBe(PROBE_CATALOG_VERSION);
    expect(verdict.passed).toBe(true);
    expect(verdict.failedAt).toBeUndefined();
    expect(verdict.results.filter((result) => result.pass)).toHaveLength(PROBE_CATALOG.length);
  });

  it('fails with failedAt when a deny probe unexpectedly succeeds', async () => {
    const seededOtherHeader = { [notebookDocPath(AUDIT_OTHER_USER_ID)]: { activeGenerationId: 'gen-x' } };
    const permissive = fakeStore(seededOtherHeader);
    const verdict = await runProbes({ store: permissive, ctx, allowMutations: true });
    expect(verdict.passed).toBe(false);
    expect(verdict.failedAt).toBe('cross_tenant_notebook_header_read');
    expect(verdict.results[0]).toMatchObject({
      name: 'cross_tenant_notebook_header_read',
      expected: 'deny',
      actual: 'allow',
      pass: false,
    });
  });

  it('fails the allow controls when a permitted read is denied', async () => {
    const verdict = await runProbes({ store: fakeStore({}, { denyPaths: () => true }), ctx });
    expect(verdict.passed).toBe(false);
    expect(verdict.failedAt).toBe('allow_control_notebook_header_read');
    expect(verdict.results.filter((result) => !result.pass).map((result) => result.name)).toEqual(ALLOW_CONTROL_NAMES);
  });
});

describe('audit tool surface contract', () => {
  it('registers exactly one audit tool name, never in the distributed list', () => {
    expect(AUDIT_TOOL_NAMES).toEqual(['audit_run_probes']);
    for (const auditTool of AUDIT_TOOL_NAMES) {
      expect(DISTRIBUTED_TOOL_NAMES).not.toContain(auditTool);
    }
  });

  it('keeps the hard target allowlist: prod refused, emulator + QA allowed', () => {
    expect(() => assertAuditTargetAllowed('closedloop-notes')).toThrow('not an allowlisted audit target');
    expect(AUDIT_ALLOWED_PROJECTS).toEqual(['closedloop-qa', 'firestore-emulator']);
    expect(() => assertAuditTargetAllowed('closedloop-qa')).not.toThrow();
  });

  it('resolves the audit target: emulator host wins over the deployment default', () => {
    expect(resolveAuditTargetProjectId({})).toBe('closedloop-notes'); // prod default, refused by the allowlist
    expect(resolveAuditTargetProjectId({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' })).toBe('firestore-emulator');
    expect(resolveAuditTargetProjectId({ LOOPCLOSER_MCP_PROJECT: 'qa' })).toBe('closedloop-qa');
  });

  it('builds the dev-only server with the audit tool', () => {
    expect(createAuditServer({})).toBeDefined();
  });
});
