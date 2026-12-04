/**
 * Write validators ported from the LoopCloser repository validators
 * (normalizeMemberTeamFields, validateReviewQuestion, normalizeQuestions,
 * validateReviewTemplateRecord). Firestore rules deliberately delegate
 * element-shape validation to these: a rule-passing record the app's own
 * validators would reject is a corruption bug (REQ-MCP-006/008), so MCP
 * write tools must produce records the app accepts.
 *
 * Precondition failures throw McpValidationError (typed, message only:
 * never echo payload content).
 */
import {
  MEMBER_TEAM_IDS_MAX,
  NOTEBOOK_SHORT_FIELD_MAX,
  NOTEBOOK_TEXT_FIELD_MAX,
  REVIEW_RATING_MAX,
  REVIEW_RATING_MIN_FLOOR,
  REVIEW_TEMPLATE_QUESTIONS_MAX,
  type MemberRecord,
  type ReviewQuestion,
  type ReviewTemplateRecord,
} from './records.js';

export class McpValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpValidationError';
  }
}

/** Precondition check in the loopcloser-contracts style. */
export function requires(condition: boolean, message: string): void {
  if (!condition) throw new McpValidationError(message);
}

const QUESTION_KINDS: ReviewQuestion['kind'][] = ['free-text', 'rating'];
const TEMPLATE_ORIGINS: ReviewTemplateRecord['origin'][] = ['base', 'copy', 'imported', 'ai-proposal'];

/**
 * Doc-id safety: Firestore path segments must not contain separators or
 * traversal segments, or an agent-supplied id could target a different
 * collection depth entirely.
 */
export function requireSafeId(id: unknown, label: string): string {
  // Direct narrowing: `requires` cannot narrow for tsc.
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new McpValidationError(`${label} must be a non-empty string`);
  }
  requires(!id.includes('/'), `${label} must not contain path separators`);
  requires(id !== '.' && id !== '..', `${label} must not be a path-traversal segment`);
  return id;
}

/** Build a record omitting undefined-valued keys: Firestore rejects undefined values. */
function omitUndefined<T extends object>(record: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

export function validateReviewQuestion(question: ReviewQuestion): ReviewQuestion {
  requireSafeId(question.id, 'question id');
  requires(typeof question.prompt === 'string' && question.prompt.trim().length > 0, 'question prompt must be a non-empty string');
  requires(question.prompt.length <= NOTEBOOK_TEXT_FIELD_MAX, `question prompt exceeds the text-field cap (${NOTEBOOK_TEXT_FIELD_MAX})`);
  requires(QUESTION_KINDS.includes(question.kind), 'question kind must be free-text or rating');
  if (question.kind === 'rating') {
    // Direct narrowing: `requires` is a function, so it cannot narrow for tsc.
    const ratingMax = question.ratingMax;
    if (typeof ratingMax !== 'number' || !Number.isInteger(ratingMax)) {
      throw new McpValidationError('rating questions require an integer ratingMax');
    }
    requires(ratingMax >= 2 && ratingMax <= REVIEW_RATING_MAX, `ratingMax must be between 2 and ${REVIEW_RATING_MAX}`);
    const { ratingMin } = question;
    if (ratingMin !== undefined) {
      requires(
        Number.isInteger(ratingMin) && ratingMin >= REVIEW_RATING_MIN_FLOOR && ratingMin < ratingMax,
        `ratingMin must be an integer between ${REVIEW_RATING_MIN_FLOOR} and below ratingMax (${ratingMax})`
      );
    }
    requires(
      question.clarificationRequired === undefined || typeof question.clarificationRequired === 'boolean',
      'clarificationRequired must be a boolean when present'
    );
  } else {
    requires(question.ratingMax === undefined, 'free-text questions must not carry ratingMax');
    requires(question.ratingMin === undefined, 'free-text questions must not carry ratingMin');
    requires(question.clarificationRequired === undefined, 'free-text questions must not carry clarificationRequired');
  }
  return omitUndefined({ ...question, prompt: question.prompt.trim() });
}

/** Validate each question, drop duplicate kind:prompt pairs (first wins), cap the count.
 * Mirrors upstream normalizeQuestions exactly: duplicate prompts are dropped,
 * duplicate ids are tolerated (imports and app writes allow them). */
export function normalizeQuestions(questions: readonly ReviewQuestion[]): ReviewQuestion[] {
  const out: ReviewQuestion[] = [];
  const seenPrompts = new Set<string>();
  for (const question of questions) {
    const validated = validateReviewQuestion(question);
    const key = `${validated.kind}:${validated.prompt}`;
    if (seenPrompts.has(key)) continue;
    seenPrompts.add(key);
    out.push(validated);
  }
  requires(out.length <= REVIEW_TEMPLATE_QUESTIONS_MAX, `templates are capped at ${REVIEW_TEMPLATE_QUESTIONS_MAX} questions`);
  return out;
}

/** Rules-mirrored key allowlist for reviewTemplates (upstream REVIEW360_ALLOWED_KEYS.reviewTemplates; pinned by the parent drift-guard suite). */
export const TEMPLATE_ALLOWED_KEYS = ['id', 'name', 'origin', 'questions', 'sourceId', 'approvedAt', 'createdAt', 'updatedAt'] as const;

export function validateReviewTemplateRecord(record: ReviewTemplateRecord): ReviewTemplateRecord {
  for (const key of Object.keys(record)) {
    requires((TEMPLATE_ALLOWED_KEYS as readonly string[]).includes(key), `unknown reviewTemplates key: ${key}`);
  }
  requireSafeId(record.id, 'template id');
  requires(typeof record.name === 'string' && record.name.trim().length > 0, 'template name must be a non-empty string');
  requires(record.name.length <= NOTEBOOK_SHORT_FIELD_MAX, 'template name exceeds the short-field cap');
  requires(TEMPLATE_ORIGINS.includes(record.origin), 'origin must be base, copy, imported, or ai-proposal');
  if (record.origin === 'imported') {
    requires(typeof record.sourceId === 'string' && record.sourceId.trim().length > 0, 'imported templates must reference their template source');
  }
  requires(record.approvedAt === undefined || (Number.isFinite(record.approvedAt) && record.approvedAt > 0), 'approvedAt must be epoch milliseconds when present');
  requires(Number.isFinite(record.createdAt), 'createdAt must be epoch milliseconds');
  requires(Number.isFinite(record.updatedAt), 'updatedAt must be epoch milliseconds');
  return omitUndefined({
    ...record,
    name: record.name.trim(),
    questions: normalizeQuestions(record.questions),
  });
}

/**
 * Ported mirror invariant (multi-team membership, see shared schema): teamIds capped at
 * MEMBER_TEAM_IDS_MAX, primary first, teamId === teamIds[0]. Mutating only
 * the team fields keeps every other member field exactly as read.
 */
export function normalizeMemberTeamFields(
  teamIds: string[],
): Pick<MemberRecord, 'teamId' | 'teamIds'> {
  requires(Array.isArray(teamIds), 'teamIds must be an array');
  requires(
    teamIds.every((id) => typeof id === 'string' && id.trim().length > 0),
    'teamIds entries must be non-empty strings'
  );
  requires(teamIds.length <= MEMBER_TEAM_IDS_MAX, `teamIds are capped at ${MEMBER_TEAM_IDS_MAX} entries`);
  requires(new Set(teamIds).size === teamIds.length, 'teamIds must not contain duplicates');
  if (teamIds.length === 0) {
    return { teamId: undefined, teamIds: undefined };
  }
  return { teamId: teamIds[0], teamIds: [...teamIds] };
}
