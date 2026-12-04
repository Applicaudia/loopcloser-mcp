/** REQ-MCP-007: Rules-audit runner and machine-readable verdict. See docs/requirements.md. */
/**
 * Probe runner (REQ-MCP-007): executes the catalog sequentially and returns
 * a machine-readable verdict. Mutation probes (kind 'write') run only behind
 * the explicit AUDIT_MUTATIONS_FLAG opt-in; skipped probes are reported per
 * result and never count as failures.
 */
import type { NotebookContext, NotebookStore } from '../loopcloser/store.js';
import {
  AUDIT_OTHER_USER_ID,
  PROBE_CATALOG,
  PROBE_CATALOG_VERSION,
  type ProbeOutcome,
} from './probes.js';

/**
 * Separate opt-in from the distributed write flag (LOOPCLOSER_MCP_ENABLE_WRITES):
 * mutation probes intentionally fire illegal operations, so they never piggyback
 * on the flag that legitimizes real writes.
 */
export const AUDIT_MUTATIONS_FLAG = 'LOOPCLOSER_AUDIT_ALLOW_MUTATIONS';

export type ProbeActual = ProbeOutcome | 'skipped';

export interface ProbeResult {
  name: string;
  category: string;
  expected: ProbeOutcome;
  actual: ProbeActual;
  pass: boolean;
  /** Present only when the probe was skipped (mutation probes without opt-in). */
  skipped?: true;
}

export interface AuditVerdict {
  catalogVersion: number;
  results: ProbeResult[];
  passed: boolean;
  /** Name of the first failing probe; absent when every probe passed. */
  failedAt?: string;
}

export interface RunProbesDeps {
  store: NotebookStore;
  ctx: NotebookContext;
  /** Opt-in for mutation probes; read probes always run. */
  allowMutations?: boolean;
  /** Tenant-isolation victim uid; defaults to the synthetic audit uid. */
  otherUserId?: string;
}

export async function runProbes(deps: RunProbesDeps): Promise<AuditVerdict> {
  const results: ProbeResult[] = [];
  let failedAt: string | undefined;
  const otherUserId = deps.otherUserId ?? AUDIT_OTHER_USER_ID;
  for (const probe of PROBE_CATALOG) {
    const mutationSkipped = probe.kind === 'write' && deps.allowMutations !== true;
    if (mutationSkipped) {
      results.push({
        name: probe.name,
        category: probe.category,
        expected: probe.expected,
        actual: 'skipped',
        pass: true,
        skipped: true,
      });
      continue;
    }
    const actual = await probe.run(deps.store, deps.ctx, otherUserId);
    const pass = actual === probe.expected;
    if (!pass && failedAt === undefined) failedAt = probe.name;
    results.push({ name: probe.name, category: probe.category, expected: probe.expected, actual, pass });
  }
  const passed = results.every((result) => result.pass);
  return failedAt === undefined
    ? { catalogVersion: PROBE_CATALOG_VERSION, results, passed }
    : { catalogVersion: PROBE_CATALOG_VERSION, results, passed, failedAt };
}
