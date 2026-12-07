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
  NOTEBOOK_ARRAY_MAX_ITEMS,
  NOTEBOOK_SHORT_FIELD_MAX,
  ROLE_QUESTION_SET_MAPPINGS_MAX_ENTRIES,
  REVIEWEE_QUESTION_SET_OVERRIDES_MAX_ENTRIES,
  TEAM_REVIEWER_RULES_MAX_ENTRIES,
  NOTEBOOK_TEXT_FIELD_MAX,
  REVIEW360_ID_LIST_JOIN_MAX,
  REVIEW360_INTRO_MAX,
  REVIEW_TARGET_MAX,
  REVIEWER_TARGET_MIN,
  REVIEW_RATING_MAX,
  REVIEW_RATING_MIN_FLOOR,
  REVIEW_TEMPLATE_QUESTIONS_MAX,
  type MemberRecord,
  type ReviewAssignmentRecord,
  type ReviewCycleRecord,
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

/**
 * Ported inner-list normalizer (upstream normalizeCappedStringList): trims,
 * drops empties, dedupes, sorts, caps item count and joined size. Rules
 * cannot iterate map values, so the app validator owns this shape; a
 * rule-passing-but-app-rejected list would brick later app writes.
 */
const CAPPED_LIST_JOIN_SEPARATOR = '|';

export function normalizeCappedStringList(values: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') {
      throw new McpValidationError('list entries must be strings');
    }
    const trimmed = value.trim();
    if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed);
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  requires(out.length <= NOTEBOOK_ARRAY_MAX_ITEMS, `lists are capped at ${NOTEBOOK_ARRAY_MAX_ITEMS} entries`);
  requires(
    out.join(CAPPED_LIST_JOIN_SEPARATOR).length <= REVIEW360_ID_LIST_JOIN_MAX,
    `lists are capped at ${REVIEW360_ID_LIST_JOIN_MAX} joined characters`
  );
  return out;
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

/** Rules-mirrored key allowlist for reviewCycles (upstream REVIEW360_ALLOWED_KEYS.reviewCycles). */
export const CYCLE_ALLOWED_KEYS = ['id', 'name', 'policyId', 'state', 'reviewerTarget', 'teamReviewerRules', 'roleQuestionSetMappings', 'revieweeQuestionSetOverrides', 'defaultQuestionSetId', 'reviewerIntro', 'revieweeOverrides', 'launchedAt', 'closedAt', 'dueDate', 'reminderCadence', 'autoCloseAtDue', 'remindersSent', 'lastReminderAt', 'createdAt', 'updatedAt'] as const;

/** Rules-mirrored key allowlist for assignments (upstream REVIEW360_ALLOWED_KEYS.assignments). */
export const ASSIGNMENT_ALLOWED_KEYS = ['id', 'cycleId', 'reviewerMemberId', 'revieweeMemberId', 'locked', 'origin', 'delivery', 'response', 'questions', 'manualFeedback', 'sentAt', 'completedAt', 'createdAt', 'updatedAt'] as const;

const CYCLE_STATES: ReviewCycleRecord['state'][] = ['draft', 'launched', 'collecting', 'closed', 'archived'];
const DELIVERY_STATES: ReviewAssignmentRecord['delivery'][] = ['not-sent', 'sent', 'cancelled', 'reissued'];
const RESPONSE_STATES: ReviewAssignmentRecord['response'][] = ['not-started', 'in-progress', 'complete'];
const ASSIGNMENT_ORIGINS: NonNullable<ReviewAssignmentRecord['origin']>[] = ['manual', 'suggested'];

function requireShortString(value: unknown, label: string): string {
  requires(typeof value === 'string' && value.trim().length > 0, `${label} must be a non-empty string`);
  requires((value as string).length <= NOTEBOOK_SHORT_FIELD_MAX, `${label} exceeds the short-field cap`);
  return (value as string).trim();
}

function requireFiniteEpoch(value: number | undefined, label: string): void {
  requires(value === undefined || Number.isFinite(value), `${label} must be epoch milliseconds when present`);
}

export function validateReviewCycleRecord(record: ReviewCycleRecord): ReviewCycleRecord {
  record = { ...record };
  for (const key of Object.keys(record)) {
    requires((CYCLE_ALLOWED_KEYS as readonly string[]).includes(key), `unknown reviewCycles key: ${key}`);
  }
  const id = requireShortString(record.id, 'cycle id');
  requireSafeId(id, 'cycle id');
  const name = requireShortString(record.name, 'cycle name');
  requires(
    record.policyId === undefined || (typeof record.policyId === 'string' && record.policyId.trim().length > 0),
    'cycle policyId must be a non-empty string when present'
  );
  requires(
    record.reviewerTarget === undefined ||
      (Number.isInteger(record.reviewerTarget) &&
        record.reviewerTarget >= REVIEWER_TARGET_MIN &&
        record.reviewerTarget <= REVIEW_TARGET_MAX),
    `reviewerTarget must be an integer between ${REVIEWER_TARGET_MIN} and ${REVIEW_TARGET_MAX} when present`
  );
  if (record.teamReviewerRules !== undefined) {
    if (typeof record.teamReviewerRules !== 'object' || record.teamReviewerRules === null || Array.isArray(record.teamReviewerRules)) {
      throw new McpValidationError('teamReviewerRules must be a plain object when present');
    }
    const ruleKeys = Object.keys(record.teamReviewerRules);
    requires(ruleKeys.length <= TEAM_REVIEWER_RULES_MAX_ENTRIES, `teamReviewerRules are capped at ${TEAM_REVIEWER_RULES_MAX_ENTRIES} entries`);
    const rules: Record<string, string[]> = {};
    for (const [revieweeTeam, reviewerTeams] of Object.entries(record.teamReviewerRules)) {
      const key = requireShortString(revieweeTeam, 'teamReviewerRules key');
      requires(Array.isArray(reviewerTeams), `teamReviewerRules[${key}] must be a string array`);
      rules[key] = normalizeCappedStringList(reviewerTeams);
    }
    record = { ...record, teamReviewerRules: rules };
  }
  if (record.roleQuestionSetMappings !== undefined) {
    if (typeof record.roleQuestionSetMappings !== 'object' || record.roleQuestionSetMappings === null || Array.isArray(record.roleQuestionSetMappings)) {
      throw new McpValidationError('roleQuestionSetMappings must be a plain object when present');
    }
    const mappingKeys = Object.keys(record.roleQuestionSetMappings);
    requires(mappingKeys.length <= ROLE_QUESTION_SET_MAPPINGS_MAX_ENTRIES, `roleQuestionSetMappings are capped at ${ROLE_QUESTION_SET_MAPPINGS_MAX_ENTRIES} entries`);
    const mappings: Record<string, string> = {};
    for (const [role, templateId] of Object.entries(record.roleQuestionSetMappings)) {
      const key = requireShortString(role, 'roleQuestionSetMappings key');
      mappings[key] = requireSafeId(requireShortString(templateId, `roleQuestionSetMappings[${key}]`), 'roleQuestionSetMappings template id');
    }
    record = { ...record, roleQuestionSetMappings: mappings };
  }
  if (record.revieweeQuestionSetOverrides !== undefined) {
    if (typeof record.revieweeQuestionSetOverrides !== 'object' || record.revieweeQuestionSetOverrides === null || Array.isArray(record.revieweeQuestionSetOverrides)) {
      throw new McpValidationError('revieweeQuestionSetOverrides must be a plain object when present');
    }
    const overrideKeys = Object.keys(record.revieweeQuestionSetOverrides);
    requires(overrideKeys.length <= REVIEWEE_QUESTION_SET_OVERRIDES_MAX_ENTRIES, `revieweeQuestionSetOverrides are capped at ${REVIEWEE_QUESTION_SET_OVERRIDES_MAX_ENTRIES} entries`);
    const overrides: Record<string, string> = {};
    for (const [revieweeId, templateId] of Object.entries(record.revieweeQuestionSetOverrides)) {
      const key = requireShortString(revieweeId, 'revieweeQuestionSetOverrides key');
      overrides[key] = requireSafeId(requireShortString(templateId, `revieweeQuestionSetOverrides[${key}]`), 'revieweeQuestionSetOverrides template id');
    }
    record = { ...record, revieweeQuestionSetOverrides: overrides };
  }
  if (record.defaultQuestionSetId !== undefined) {
    record = {
      ...record,
      defaultQuestionSetId: requireSafeId(requireShortString(record.defaultQuestionSetId, 'defaultQuestionSetId'), 'defaultQuestionSetId'),
    };
  }
  if (record.reviewerIntro !== undefined) {
    requires(typeof record.reviewerIntro === 'string', 'reviewerIntro must be a string when present');
    const trimmedIntro = record.reviewerIntro.trim();
    requires(
      trimmedIntro.length <= REVIEW360_INTRO_MAX,
      `reviewerIntro exceeds the ${REVIEW360_INTRO_MAX}-character cap`
    );
    record = {
      ...record,
      reviewerIntro: trimmedIntro.length > 0 ? trimmedIntro : undefined,
    };
  }
  requires(CYCLE_STATES.includes(record.state), 'cycle state is invalid');
  requireFiniteEpoch(record.launchedAt, 'launchedAt');
  requireFiniteEpoch(record.closedAt, 'closedAt');
  requires(record.dueDate === undefined || (Number.isFinite(record.dueDate) && record.dueDate > 0), 'dueDate must be a positive epoch-milliseconds number when present');
  requires(Array.isArray(record.revieweeOverrides), 'revieweeOverrides must be an array');
  requires(Number.isFinite(record.createdAt), 'createdAt must be epoch milliseconds');
  requires(Number.isFinite(record.updatedAt), 'updatedAt must be epoch milliseconds');
  return omitUndefined({ ...record, id, name });
}

export function validateReviewAssignmentRecord(record: ReviewAssignmentRecord): ReviewAssignmentRecord {
  for (const key of Object.keys(record)) {
    requires((ASSIGNMENT_ALLOWED_KEYS as readonly string[]).includes(key), `unknown assignments key: ${key}`);
  }
  requireSafeId(record.id, 'assignment id');
  requireSafeId(requireShortString(record.cycleId, 'assignment cycleId'), 'assignment cycleId');
  requireSafeId(record.reviewerMemberId, 'assignment reviewerMemberId');
  requireSafeId(record.revieweeMemberId, 'assignment revieweeMemberId');
  requires(typeof record.locked === 'boolean', 'assignment locked must be a boolean');
  requires(record.origin === undefined || ASSIGNMENT_ORIGINS.includes(record.origin), 'assignment origin must be manual or suggested when present');
  requires(DELIVERY_STATES.includes(record.delivery), 'assignment delivery is invalid');
  requires(RESPONSE_STATES.includes(record.response), 'assignment response is invalid');
  requires(Array.isArray(record.questions) && record.questions.length > 0, 'assignment questions snapshot must be a non-empty array');
  record = { ...record, questions: normalizeQuestions(record.questions) };
  requireFiniteEpoch(record.sentAt, 'sentAt');
  requireFiniteEpoch(record.completedAt, 'completedAt');
  requires(Number.isFinite(record.createdAt), 'createdAt must be epoch milliseconds');
  requires(Number.isFinite(record.updatedAt), 'updatedAt must be epoch milliseconds');
  return omitUndefined(record);
}
