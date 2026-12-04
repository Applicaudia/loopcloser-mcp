/** REQ-MCP-005: Question set tools. See docs/requirements.md. */
/**
 * Question set tools (REQ-MCP-005): list/get/create/update over
 * reviewTemplates. Records are validated with the ported repository
 * validator before any write, so app-written and MCP-written records are
 * indistinguishable. New ids mirror the app's tpl_ prefix plus random
 * entropy so concurrent creates can never collide; updates are narrow
 * field patches so a concurrent app edit to other fields is never reverted.
 */
import { randomBytes } from 'node:crypto';
import { McpValidationError, requireSafeId, requires, validateReviewTemplateRecord } from '../loopcloser/validators.js';
import type { ReviewQuestion, ReviewTemplateRecord } from '../loopcloser/records.js';
import { deleteField, type NotebookStore, type NotebookContext } from '../loopcloser/store.js';
import { reviewTemplatesPath } from '../loopcloser/paths.js';

export interface QuestionSetSummary {
  id: string;
  name: string;
  origin: ReviewTemplateRecord['origin'];
  questionCount: number;
  approvedAt?: number;
}

function templatePath(ctx: NotebookContext, templateId: string): string {
  return `${reviewTemplatesPath(ctx.uid, ctx.generationId)}/${templateId}`;
}

export async function listQuestionSets(store: NotebookStore, ctx: NotebookContext): Promise<QuestionSetSummary[]> {
  const templates = await store.listDocs<ReviewTemplateRecord>(reviewTemplatesPath(ctx.uid, ctx.generationId));
  return templates
    .map((template) => ({
      id: template.id,
      name: template.name,
      origin: template.origin,
      questionCount: template.questions.length,
      approvedAt: template.approvedAt,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function getQuestionSet(store: NotebookStore, ctx: NotebookContext, templateId: string): Promise<ReviewTemplateRecord> {
  requireSafeId(templateId, 'templateId');
  const template = await store.getDoc<ReviewTemplateRecord>(templatePath(ctx, templateId));
  if (!template) throw new McpValidationError(`no question set found with id ${templateId}`);
  return template;
}

export interface CreateQuestionSetArgs {
  name: string;
  questions: ReviewQuestion[];
  /** Approve immediately (default false: reusable only after approval). */
  approve?: boolean;
}

export async function createQuestionSet(
  store: NotebookStore,
  ctx: NotebookContext,
  args: CreateQuestionSetArgs,
): Promise<ReviewTemplateRecord> {
  requires(typeof args.name === 'string' && args.name.trim().length > 0, 'name must be a non-empty string');
  requires(Array.isArray(args.questions) && args.questions.length > 0, 'questions must be a non-empty array');
  const now = Date.now();
  // Random entropy in the id itself: two creates can never collide, so no
  // check-then-write race exists. Ids are opaque to readers.
  const candidate: ReviewTemplateRecord = validateReviewTemplateRecord({
    id: `tpl_${now}_${randomBytes(4).toString('hex')}`,
    name: args.name,
    origin: 'base',
    questions: args.questions,
    ...(args.approve ? { approvedAt: now } : {}),
    createdAt: now,
    updatedAt: now,
  });
  await store.setDoc(templatePath(ctx, candidate.id), candidate);
  return candidate;
}

export async function updateQuestionSet(
  store: NotebookStore,
  ctx: NotebookContext,
  args: { templateId: string; name?: string; questions?: ReviewQuestion[]; approve?: boolean },
): Promise<ReviewTemplateRecord> {
  requireSafeId(args.templateId, 'templateId');
  if (args.questions !== undefined) {
    requires(Array.isArray(args.questions) && args.questions.length > 0, 'questions must be a non-empty array');
  }
  const existing = await store.getDoc<ReviewTemplateRecord>(templatePath(ctx, args.templateId));
  if (!existing) throw new McpValidationError(`no question set found with id ${args.templateId}`);
  if (args.name === undefined && args.questions === undefined && !args.approve) {
    throw new McpValidationError('nothing to update: pass name, questions, or approve');
  }
  const contentChanged = args.name !== undefined || args.questions !== undefined;
  // App semantics (approval lifecycle, see shared schema REQ docs): editing the content of an approved set
  // unapproves it (the revision is a proposal again); an explicit
  // approve=true re-approves the revised content in the same write.
  const approving = args.approve === true;
  const unapproving = contentChanged && existing.approvedAt !== undefined && !approving;
  if (!contentChanged && !args.approve) {
    throw new McpValidationError('nothing to update: pass name, questions, or approve');
  }
  if (!contentChanged && approving && existing.approvedAt !== undefined) {
    // Already-approved re-approve with no other change: no write at all.
    return existing;
  }
  const now = Date.now();
  const candidate = validateReviewTemplateRecord({
    ...existing,
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.questions !== undefined ? { questions: args.questions } : {}),
    ...(approving ? { approvedAt: now } : {}),
    updatedAt: now,
  });
  // Narrow field update: only the manager-requested fields change, so a
  // concurrent app edit to other template fields is never reverted. The
  // write targets the requested path even if the stored id drifted.
  const patch: Record<string, unknown> = { updatedAt: candidate.updatedAt };
  if (args.name !== undefined) patch.name = candidate.name;
  if (args.questions !== undefined) patch.questions = candidate.questions;
  if (approving) patch.approvedAt = candidate.approvedAt;
  else if (unapproving) patch.approvedAt = deleteField();
  await store.updateFields(templatePath(ctx, args.templateId), patch);
  const result = { ...candidate, id: args.templateId };
  if (unapproving) delete result.approvedAt;
  return result;
}
