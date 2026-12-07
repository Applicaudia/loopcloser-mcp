/** REQ-MCP-006: Cycle tools and derived progress. See docs/requirements.md. */
/**
 * Cycle tools (REQ-MCP-006): reads (list_cycles, get_cycle, list_assignments,
 * get_cycle_progress) always available; draft-cycle mutations
 * (create_cycle, set_cycle_scope, assign_reviewers) behind the writes flag.
 *
 * Server-only boundaries are respected: responses/ and bundles/ are read
 * only, cycle launch/dispatch stays in-app or via existing callables. The
 * allocation solver stays app-side: assign_reviewers writes manual locked
 * pairs (they survive re-solve per the app's own semantics); it never
 * re-implements the solver.
 */
import { randomBytes } from 'node:crypto';
import { BASE_REVIEW_TEMPLATE_QUESTIONS } from '../loopcloser/baseTemplate.js';
import { canonicalRoleKey } from '../loopcloser/roleKeys.js';
import { McpValidationError, requireSafeId, requires, validateReviewAssignmentRecord, validateReviewCycleRecord, validateReviewTemplateRecord } from '../loopcloser/validators.js';
import type { MemberRecord, ReviewAssignmentRecord, ReviewCycleRecord, ReviewQuestion, ReviewTemplateRecord, TeamRecord } from '../loopcloser/records.js';
import { deleteField, type NotebookStore, type NotebookContext } from '../loopcloser/store.js';
import { membersPath, reviewAssignmentsPath, reviewBundleMirrorsPath, reviewCyclesPath, reviewResponsesPath, reviewTemplatesPath, teamsPath } from '../loopcloser/paths.js';

function cyclePath(ctx: NotebookContext, cycleId: string): string {
  return `${reviewCyclesPath(ctx.uid, ctx.generationId)}/${cycleId}`;
}

export interface CycleSummary {
  id: string;
  name: string;
  state: ReviewCycleRecord['state'];
  reviewerTarget?: number;
  reviewerIntro?: string;
}

export async function listCycles(store: NotebookStore, ctx: NotebookContext): Promise<CycleSummary[]> {
  const cycles = await store.listDocs<ReviewCycleRecord>(reviewCyclesPath(ctx.uid, ctx.generationId));
  return cycles
    .map((cycle) => ({
      id: cycle.id,
      name: cycle.name,
      state: cycle.state,
      reviewerTarget: cycle.reviewerTarget,
      ...(cycle.reviewerIntro !== undefined ? { reviewerIntro: cycle.reviewerIntro } : {}),
    }))
    .sort((a, b) => (b.id.localeCompare(a.id)));
}

export async function getCycle(store: NotebookStore, ctx: NotebookContext, cycleId: string): Promise<ReviewCycleRecord> {
  requireSafeId(cycleId, 'cycleId');
  const cycle = await store.getDoc<ReviewCycleRecord>(cyclePath(ctx, cycleId));
  if (!cycle) throw new McpValidationError(`no review cycle found with id ${cycleId}`);
  // Raw passthrough by design: prod documents may carry schema-era keys this
  // checkout does not model (e.g. revieweeQuestionSetOverrides observed in
  // prod 2026-12-04 while the local SSOT only has revieweeOverrides). Never
  // alias or drop unknown keys: the manager's data is surfaced faithfully.
  return cycle;
}

export interface AssignmentSummary {
  id: string;
  reviewerMemberId: string;
  revieweeMemberId: string;
  delivery: ReviewAssignmentRecord['delivery'];
  response: ReviewAssignmentRecord['response'];
  locked: boolean;
  origin?: ReviewAssignmentRecord['origin'];
}

export async function listAssignments(store: NotebookStore, ctx: NotebookContext, cycleId: string): Promise<AssignmentSummary[]> {
  await getCycle(store, ctx, cycleId);
  const assignments = await store.listDocs<ReviewAssignmentRecord>(reviewAssignmentsPath(ctx.uid, ctx.generationId, cycleId));
  return assignments
    .map((assignment) => ({
      id: assignment.id,
      reviewerMemberId: assignment.reviewerMemberId,
      revieweeMemberId: assignment.revieweeMemberId,
      delivery: assignment.delivery,
      response: assignment.response,
      locked: assignment.locked,
      origin: assignment.origin,
    }))
    .sort((a, b) => a.reviewerMemberId.localeCompare(b.reviewerMemberId) || a.revieweeMemberId.localeCompare(b.revieweeMemberId));
}

export interface CycleProgress {
  cycleId: string;
  state: ReviewCycleRecord['state'];
  assignments: {
    total: number;
    byDelivery: Record<string, number>;
    byResponse: Record<string, number>;
  };
  /** Owner-readable bundle mirrors: per-reviewer delivery projection. */
  bundles: { reviewerMemberId: string; emailStatus?: string; state?: string }[];
  /** Raw submissions are server-owned writes; the owner can read them. */
  responsesRecorded: number;
}

export async function getCycleProgress(store: NotebookStore, ctx: NotebookContext, cycleId: string): Promise<CycleProgress> {
  const cycle = await getCycle(store, ctx, cycleId);
  const [assignments, bundles, responses] = await Promise.all([
    store.listDocs<ReviewAssignmentRecord>(reviewAssignmentsPath(ctx.uid, ctx.generationId, cycleId)),
    store.listDocs<{ reviewerMemberId: string; emailStatus?: string; state?: string }>(reviewBundleMirrorsPath(ctx.uid, ctx.generationId, cycleId)),
    store.listDocs<unknown>(reviewResponsesPath(ctx.uid, ctx.generationId, cycleId)),
  ]);
  const byDelivery: Record<string, number> = {};
  const byResponse: Record<string, number> = {};
  for (const assignment of assignments) {
    byDelivery[assignment.delivery] = (byDelivery[assignment.delivery] ?? 0) + 1;
    byResponse[assignment.response] = (byResponse[assignment.response] ?? 0) + 1;
  }
  return {
    cycleId,
    state: cycle.state,
    assignments: { total: assignments.length, byDelivery, byResponse },
    bundles: bundles
      .map((bundle) => ({ reviewerMemberId: bundle.reviewerMemberId, emailStatus: bundle.emailStatus, state: bundle.state }))
      .sort((a, b) => a.reviewerMemberId.localeCompare(b.reviewerMemberId)),
    responsesRecorded: responses.length,
  };
}

export interface CreateCycleArgs {
  name: string;
  reviewerTarget?: number;
  defaultQuestionSetId?: string;
  reviewerIntro?: string;
}

export async function createCycle(store: NotebookStore, ctx: NotebookContext, args: CreateCycleArgs): Promise<ReviewCycleRecord> {
  const now = Date.now();
  const candidate = validateReviewCycleRecord({
    id: `cycle_${now}_${randomBytes(4).toString('hex')}`,
    name: args.name,
    state: 'draft',
    ...(args.reviewerTarget !== undefined ? { reviewerTarget: args.reviewerTarget } : {}),
    ...(args.defaultQuestionSetId !== undefined ? { defaultQuestionSetId: args.defaultQuestionSetId } : {}),
    ...(args.reviewerIntro !== undefined ? { reviewerIntro: args.reviewerIntro } : {}),
    revieweeOverrides: [],
    createdAt: now,
    updatedAt: now,
  });
  if (candidate.defaultQuestionSetId !== undefined) {
    await requireTemplateExists(store, ctx, candidate.defaultQuestionSetId);
  }
  await store.setDoc(cyclePath(ctx, candidate.id), candidate);
  return candidate;
}

export interface SetCycleScopeArgs {
  cycleId: string;
  reviewerTarget?: number;
  teamReviewerRules?: Record<string, string[]>;
  roleQuestionSetMappings?: Record<string, string>;
  revieweeQuestionSetOverrides?: Record<string, string>;
  defaultQuestionSetId?: string;
  reviewerIntro?: string | null;
}

/** Draft-only scope mutation: launched cycles are configured in-app. */
export async function setCycleScope(store: NotebookStore, ctx: NotebookContext, args: SetCycleScopeArgs): Promise<ReviewCycleRecord> {
  const existing = await getCycle(store, ctx, args.cycleId);
  requires(existing.state === 'draft', 'set_cycle_scope only works on draft cycles; launched cycles are configured in the app');
  requires(
    args.reviewerTarget !== undefined || args.teamReviewerRules !== undefined ||
      args.roleQuestionSetMappings !== undefined || args.revieweeQuestionSetOverrides !== undefined ||
      args.defaultQuestionSetId !== undefined || args.reviewerIntro !== undefined,
    'nothing to update: pass reviewerTarget, teamReviewerRules, roleQuestionSetMappings, revieweeQuestionSetOverrides, defaultQuestionSetId, or reviewerIntro'
  );
  // Cheap local validation before any store traffic.
  const candidate = validateReviewCycleRecord({
    ...existing,
    ...(args.reviewerTarget !== undefined ? { reviewerTarget: args.reviewerTarget } : {}),
    ...(args.teamReviewerRules !== undefined ? { teamReviewerRules: args.teamReviewerRules } : {}),
    ...(args.roleQuestionSetMappings !== undefined ? { roleQuestionSetMappings: args.roleQuestionSetMappings } : {}),
    ...(args.revieweeQuestionSetOverrides !== undefined ? { revieweeQuestionSetOverrides: args.revieweeQuestionSetOverrides } : {}),
    ...(args.defaultQuestionSetId !== undefined ? { defaultQuestionSetId: args.defaultQuestionSetId } : {}),
    ...(args.reviewerIntro !== undefined ? { reviewerIntro: args.reviewerIntro === null ? undefined : args.reviewerIntro } : {}),
    updatedAt: Date.now(),
  });
  // Referential checks after cheap validation, before the write.
  for (const templateId of Object.values(candidate.roleQuestionSetMappings ?? {})) {
    await requireApprovedTemplate(store, ctx, templateId);
  }
  for (const templateId of Object.values(candidate.revieweeQuestionSetOverrides ?? {})) {
    await requireApprovedTemplate(store, ctx, templateId);
  }
  if (args.defaultQuestionSetId !== undefined) {
    await requireApprovedTemplate(store, ctx, args.defaultQuestionSetId);
  }
  const teams = await store.listDocs<TeamRecord>(teamsPath(ctx.uid, ctx.generationId));
  const knownTeamIds = new Set(teams.map((team) => team.id));
  for (const [revieweeTeam, reviewerTeams] of Object.entries(args.teamReviewerRules ?? {})) {
    requires(knownTeamIds.has(revieweeTeam), `unknown team id ${revieweeTeam} in teamReviewerRules keys`);
    for (const reviewerTeam of reviewerTeams) {
      requires(knownTeamIds.has(reviewerTeam), `unknown team id ${reviewerTeam} in teamReviewerRules[${revieweeTeam}]`);
    }
  }
  const patch: Record<string, unknown> = { updatedAt: candidate.updatedAt };
  if (args.reviewerTarget !== undefined) patch.reviewerTarget = candidate.reviewerTarget;
  if (args.teamReviewerRules !== undefined) patch.teamReviewerRules = candidate.teamReviewerRules;
  if (args.roleQuestionSetMappings !== undefined) patch.roleQuestionSetMappings = candidate.roleQuestionSetMappings;
  if (args.revieweeQuestionSetOverrides !== undefined) patch.revieweeQuestionSetOverrides = candidate.revieweeQuestionSetOverrides;
  if (args.defaultQuestionSetId !== undefined) patch.defaultQuestionSetId = candidate.defaultQuestionSetId;
  if (args.reviewerIntro !== undefined) {
    patch.reviewerIntro = candidate.reviewerIntro !== undefined ? candidate.reviewerIntro : deleteField();
  }
  await store.updateFields(cyclePath(ctx, args.cycleId), patch);
  return candidate;
}

async function requireTemplateExists(store: NotebookStore, ctx: NotebookContext, templateId: string): Promise<ReviewTemplateRecord> {
  requireSafeId(templateId, 'templateId');
  const template = await store.getDoc<ReviewTemplateRecord>(`${reviewTemplatesPath(ctx.uid, ctx.generationId)}/${templateId}`);
  if (!template) throw new McpValidationError(`no question set found with id ${templateId}`);
  return template;
}

/** Question snapshots reference the template content: only approved sets are reusable. */
async function requireApprovedTemplate(store: NotebookStore, ctx: NotebookContext, templateId: string): Promise<ReviewTemplateRecord> {
  const template = await requireTemplateExists(store, ctx, templateId);
  requires(template.approvedAt !== undefined, `question set ${templateId} is not approved yet; approve it first (question sets are reusable only after approval)`);
  return template;
}

async function snapshotFromTemplate(store: NotebookStore, ctx: NotebookContext, templateId: string): Promise<ReviewQuestion[]> {
  const template = await requireApprovedTemplate(store, ctx, templateId);
  const questions = validateReviewTemplateRecord(template).questions;
  requires(questions.length > 0, `question set ${templateId} has no questions to snapshot`);
  return questions;
}



export interface AssignReviewersPair {
  reviewerMemberId: string;
  revieweeMemberId: string;
}

export interface AssignReviewersArgs {
  cycleId: string;
  pairs: AssignReviewersPair[];
  /** Question snapshot source; falls back to the cycle's defaultQuestionSetId. */
  templateId?: string;
}

/**
 * Write manual reviewer->reviewee pairs as locked assignments on a DRAFT
 * cycle. Locked manual pairs survive the app's re-solve; the allocation
 * solver itself stays app-side. Questions snapshot from the referenced
 * template, exactly as the app does at assignment creation.
 */
export async function assignReviewers(store: NotebookStore, ctx: NotebookContext, args: AssignReviewersArgs): Promise<{ created: AssignmentSummary[] }> {
  const cycle = await getCycle(store, ctx, args.cycleId);
  requires(cycle.state === 'draft', 'assign_reviewers only works on draft cycles; launched cycles are managed in the app');
  requires(Array.isArray(args.pairs) && args.pairs.length > 0, 'pairs must be a non-empty array');
  // Eligibility + referential integrity: members must exist, must not be
  // purged tombstones, must not review themselves, and must carry the
  // participation flags (absent means true, per the shared schema).
  const members = await store.listDocs<MemberRecord>(membersPath(ctx.uid, ctx.generationId));
  const memberById = new Map(members.map((member) => [member.id, member]));
  const eligible = (id: string, flag: 'mayBeReviewer' | 'mayBeReviewee', label: string): void => {
    const member = memberById.get(id);
    if (!member) throw new McpValidationError(`no person found with id ${id} (${label}); use list_roster ids`);
    requires(member.lifecycle !== 'purged', `person ${id} is a deleted tombstone (${label})`);
    requires(member[flag] ?? true, `person ${id} is not eligible as ${label} (${flag} is false)`);
  };
  for (const pair of args.pairs) {
    requireSafeId(pair.reviewerMemberId, 'pair reviewerMemberId');
    requireSafeId(pair.revieweeMemberId, 'pair revieweeMemberId');
    requires(pair.reviewerMemberId !== pair.revieweeMemberId, `self-review refused: ${pair.reviewerMemberId} cannot review themselves`);
    eligible(pair.reviewerMemberId, 'mayBeReviewer', 'a reviewer');
    eligible(pair.revieweeMemberId, 'mayBeReviewee', 'a reviewee');
  }

  const existing = await store.listDocs<ReviewAssignmentRecord>(reviewAssignmentsPath(ctx.uid, ctx.generationId, args.cycleId));
  const existingPairs = new Set(existing.map((assignment) => `${assignment.reviewerMemberId}->${assignment.revieweeMemberId}`));
  const now = Date.now();
  const created: ReviewAssignmentRecord[] = [];
  for (const pair of args.pairs) {
    const pairKey = `${pair.reviewerMemberId}->${pair.revieweeMemberId}`;
    requires(!existingPairs.has(pairKey), `assignment already exists for ${pairKey}`);
    existingPairs.add(pairKey);
    // Question snapshot resolution mirrors the app (resolveRoleQuestionSet):
    // explicit templateId wins, else the reviewee's role mapping, else the
    // cycle default, else the static base starter questions (cycles without
    // any mapping are legitimate app records).
    const revieweeRole = memberById.get(pair.revieweeMemberId)?.role;
    const snapshotSourceId = args.templateId
      ?? cycle.roleQuestionSetMappings?.[canonicalRoleKey(revieweeRole)]
      ?? cycle.defaultQuestionSetId;
    const questions: ReviewQuestion[] = snapshotSourceId !== undefined
      ? await snapshotFromTemplate(store, ctx, snapshotSourceId)
      : [...BASE_REVIEW_TEMPLATE_QUESTIONS];
    created.push(validateReviewAssignmentRecord({
      id: `asg_${now}_${randomBytes(4).toString('hex')}_${created.length}`,
      cycleId: cycle.id,
      reviewerMemberId: pair.reviewerMemberId,
      revieweeMemberId: pair.revieweeMemberId,
      locked: true,
      origin: 'manual',
      delivery: 'not-sent',
      response: 'not-started',
      questions,
      createdAt: now,
      updatedAt: now,
    }));
  }
  // Atomic batched write: no partial assignment sets on failure.
  await store.batchSet(created.map((record) => ({
    path: `${reviewAssignmentsPath(ctx.uid, ctx.generationId, args.cycleId)}/${record.id}`,
    data: record,
  })));
  return {
    created: created.map((record) => ({
      id: record.id,
      reviewerMemberId: record.reviewerMemberId,
      revieweeMemberId: record.revieweeMemberId,
      delivery: record.delivery,
      response: record.response,
      locked: record.locked,
      origin: record.origin,
    })),
  };
}
