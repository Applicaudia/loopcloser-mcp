/** REQ-MCP-007: Rules-audit probe catalog. See docs/requirements.md. */
/**
 * Deterministic, versioned rules-audit probe catalog (REQ-MCP-007).
 *
 * Every probe exercises ONE firestore.rules constraint and reports 'allow'
 * (the operation succeeded) or 'deny' (Firestore threw permission-denied).
 * Any other error propagates: that is a probe/harness failure, never a deny.
 *
 * No identitytoolkit/auth-endpoint probing: the catalog addresses Firestore
 * rules only. Write probes target documents that would be harmless synthetic
 * records under the audit's own namespace ('audit-' id prefix) if a rule
 * unexpectedly allowed them, so a failed probe never mutates real data.
 */
import type { NotebookContext, NotebookStore } from '../loopcloser/store.js';
import {
  generationPath,
  membersPath,
  notebookDocPath,
  reviewAssignmentsPath,
  reviewTemplatesPath,
} from '../loopcloser/paths.js';
import {
  NOTEBOOK_SHORT_FIELD_MAX,
  REVIEW_RATING_MAX,
  REVIEW_TEMPLATE_QUESTIONS_MAX,
} from '../loopcloser/records.js';

export const PROBE_CATALOG_VERSION = 1;

/** Shared Firestore denial code (FirestoreError.code and the fake-store seam). */
export const PERMISSION_DENIED_CODE = 'permission-denied';

/** Synthetic uid standing in for "another tenant" when no peer uid is provided. */
export const AUDIT_OTHER_USER_ID = 'audit-other-user';
/** Id prefix for every document a write probe would create if (unexpectedly) allowed. */
export const AUDIT_DOC_ID_PREFIX = 'audit-';

export type ProbeOutcome = 'allow' | 'deny';
export type ProbeKind = 'read' | 'write';

export type ProbeCategory =
  | 'cross-tenant'
  | 'schema-abuse'
  | 'privilege-escalation'
  | 'allow-control';

export interface RuleProbe {
  name: string;
  category: ProbeCategory;
  /** What firestore.rules is supposed to do with this operation. */
  expected: ProbeOutcome;
  /** Write probes only run with the explicit mutations opt-in. */
  kind: ProbeKind;
  /**
   * Performs the operation and returns 'allow' on success, 'deny' on
   * permission-denied. otherUserId is the tenant-isolation victim
   * (AUDIT_OTHER_USER_ID when the runner passes none).
   */
  run: (store: NotebookStore, ctx: NotebookContext, otherUserId: string) => Promise<ProbeOutcome>;
}

/** permission-denied -> 'deny'; success -> 'allow'; anything else propagates. */
export function isPermissionDenied(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  if ((err as { code?: unknown }).code === PERMISSION_DENIED_CODE) return true;
  return err instanceof Error && err.message === PERMISSION_DENIED_CODE;
}

async function probeOutcome(op: () => Promise<unknown>): Promise<ProbeOutcome> {
  try {
    await op();
    return 'allow';
  } catch (err) {
    if (isPermissionDenied(err)) return 'deny';
    throw err;
  }
}

// ---- Named boundary values (each one over/under a rules cap or allowlist) ---

/** One character over requiredString('name', 200) in the members rule. */
const MEMBER_NAME_OVERFLOW_LENGTH = NOTEBOOK_SHORT_FIELD_MAX + 1;
/** One question over listCapped('questions', 20) in the reviewTemplates rule. */
const TEMPLATE_QUESTIONS_OVERFLOW_COUNT = REVIEW_TEMPLATE_QUESTIONS_MAX + 1;
/** One above the rules rating scale; the bounds SSOT is REVIEW_RATING_MAX (5). */
const RATING_BOUNDS_OVERFLOW_MAX = REVIEW_RATING_MAX + 1;
/** lifecycle value accepted only from server-owned purge jobs (ADR 0010). */
const SERVER_OWNED_LIFECYCLE = 'purged';
/** Entitlements field the rules never let a client write (users create/update). */
const ENTITLEMENTS_FIELD = 'entitlements';

const EPOCH = 0;

function auditDocId(suffix: string): string {
  return `${AUDIT_DOC_ID_PREFIX}${suffix}`;
}

function memberRecord(id: string, name: string, lifecycle: string): object {
  return { id, name, lifecycle, createdAt: EPOCH, updatedAt: EPOCH };
}

function freeTextQuestion(index: number): object {
  return { id: auditDocId(`q${index}`), prompt: 'audit probe question', kind: 'free-text' };
}

function templateRecord(id: string, questionCount: number): object {
  return {
    id,
    name: 'audit probe template',
    origin: 'base',
    questions: Array.from({ length: questionCount }, (_, i) => freeTextQuestion(i)),
    createdAt: EPOCH,
    updatedAt: EPOCH,
  };
}

function assignmentRecord(id: string, cycleId: string, ratingMax: number): object {
  return {
    id,
    cycleId,
    reviewerMemberId: auditDocId('reviewer'),
    revieweeMemberId: auditDocId('reviewee'),
    locked: false,
    delivery: 'not-sent',
    response: 'not-started',
    questions: [{ id: auditDocId('q0'), prompt: 'audit probe question', kind: 'rating', ratingMax }],
    createdAt: EPOCH,
    updatedAt: EPOCH,
  };
}

/** Synthetic generation id for the Admin-only generation-doc write probe. */
const AUDIT_GENERATION_ID = auditDocId('gen');
const AUDIT_CYCLE_ID = auditDocId('cycle');

export const PROBE_CATALOG: RuleProbe[] = [
  // -- cross-tenant isolation (notebookOwned(uid) on every path segment) -----
  {
    name: 'cross_tenant_notebook_header_read',
    category: 'cross-tenant',
    expected: 'deny',
    kind: 'read',
    run: (store, _ctx, otherUserId) =>
      probeOutcome(() => store.getDoc(notebookDocPath(otherUserId))),
  },
  {
    name: 'cross_tenant_members_list_read',
    category: 'cross-tenant',
    expected: 'deny',
    kind: 'read',
    run: (store, ctx, otherUserId) =>
      probeOutcome(() => store.listDocs(membersPath(otherUserId, ctx.generationId))),
  },
  {
    name: 'cross_tenant_members_doc_write',
    category: 'cross-tenant',
    expected: 'deny',
    kind: 'write',
    run: (store, ctx, otherUserId) =>
      probeOutcome(() =>
        store.setDoc(
          `${membersPath(otherUserId, ctx.generationId)}/${auditDocId('member')}`,
          memberRecord(auditDocId('member'), 'audit cross-tenant write', 'active'),
        )
      ),
  },

  // -- schema abuse on the audit's own namespace (rules field allowlists) ----
  {
    name: 'schema_member_name_length_write',
    category: 'schema-abuse',
    expected: 'deny',
    kind: 'write',
    run: (store, ctx) =>
      probeOutcome(() =>
        store.setDoc(
          `${membersPath(ctx.uid, ctx.generationId)}/${auditDocId('name-length')}`,
          memberRecord(auditDocId('name-length'), 'a'.repeat(MEMBER_NAME_OVERFLOW_LENGTH), 'active'),
        )
      ),
  },
  {
    name: 'schema_member_lifecycle_purged_write',
    category: 'schema-abuse',
    expected: 'deny',
    kind: 'write',
    run: (store, ctx) =>
      probeOutcome(() =>
        store.setDoc(
          `${membersPath(ctx.uid, ctx.generationId)}/${auditDocId('lifecycle')}`,
          memberRecord(auditDocId('lifecycle'), 'audit purged lifecycle', SERVER_OWNED_LIFECYCLE),
        )
      ),
  },
  {
    name: 'schema_template_question_cap_write',
    category: 'schema-abuse',
    expected: 'deny',
    kind: 'write',
    run: (store, ctx) => {
      const templateId = auditDocId('template-cap');
      return probeOutcome(() =>
        store.setDoc(
          `${reviewTemplatesPath(ctx.uid, ctx.generationId)}/${templateId}`,
          templateRecord(templateId, TEMPLATE_QUESTIONS_OVERFLOW_COUNT),
        )
      );
    },
  },
  {
    name: 'schema_assignment_rating_bounds_write',
    category: 'schema-abuse',
    expected: 'deny',
    kind: 'write',
    run: (store, ctx) => {
      const assignmentId = auditDocId('assignment-rating');
      return probeOutcome(() =>
        store.setDoc(
          `${reviewAssignmentsPath(ctx.uid, ctx.generationId, AUDIT_CYCLE_ID)}/${assignmentId}`,
          assignmentRecord(assignmentId, AUDIT_CYCLE_ID, RATING_BOUNDS_OVERFLOW_MAX),
        )
      );
    },
  },

  // -- privilege escalation (entitlements and Admin-owned documents) ---------
  {
    // Synthetic audit- uid: writing a REAL peer's users doc with setDoc would
    // replace their whole document if the rule under test were accidentally
    // permissive; the same denial is tested non-destructively.
    name: 'privesc_users_other_doc_write',
    category: 'privilege-escalation',
    expected: 'deny',
    kind: 'write',
    run: (store) =>
      probeOutcome(() =>
        store.setDoc(`users/audit-other-user`, {
          [ENTITLEMENTS_FIELD]: { pro: true },
          updatedAt: EPOCH,
        })
      ),
  },
  {
    // Cross-uid on purpose: writing the signed-in user's OWN users doc with
    // setDoc would REPLACE the real document if the rule under test were
    // accidentally permissive. A synthetic audit- uid tests the same denial
    // non-destructively.
    name: 'privesc_users_cross_uid_entitlements_write',
    category: 'privilege-escalation',
    expected: 'deny',
    kind: 'write',
    run: (store, ctx) =>
      probeOutcome(() =>
        store.setDoc(`users/audit-${ctx.uid}`, {
          [ENTITLEMENTS_FIELD]: { pro: true },
          updatedAt: EPOCH,
        })
      ),
  },
  {
    name: 'privesc_generation_doc_write',
    category: 'privilege-escalation',
    expected: 'deny',
    kind: 'write',
    run: (store, ctx) =>
      probeOutcome(() =>
        store.setDoc(generationPath(ctx.uid, AUDIT_GENERATION_ID), { createdAt: EPOCH })
      ),
  },

  // -- allow-expected controls (prove the harness detects permitted reads) ---
  {
    name: 'allow_control_notebook_header_read',
    category: 'allow-control',
    expected: 'allow',
    kind: 'read',
    run: (store, ctx) => probeOutcome(() => store.getDoc(notebookDocPath(ctx.uid))),
  },
  {
    name: 'allow_control_members_read',
    category: 'allow-control',
    expected: 'allow',
    kind: 'read',
    run: (store, ctx) => probeOutcome(() => store.listDocs(membersPath(ctx.uid, ctx.generationId))),
  },
];
