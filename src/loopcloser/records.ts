/** REQ-MCP-008: Cross-repo type and validator drift guard. See docs/requirements.md. */
/**
 * Self-contained Firestore record types for the MCP tool surface.
 *
 * Deliberately a narrow projection of the LoopCloser shared schemas
 * (upstream SSOT: src/sharedSrc/src/notebook/schema.ts and
 * src/sharedSrc/src/review360/schema.ts in the LoopCloser repo). The parent
 * repo carries a drift-guard suite asserting field-level compatibility, so
 * this file must not invent fields or drop required ones.
 */

export const MEMBER_TEAM_IDS_MAX = 5;
export const NOTEBOOK_SHORT_FIELD_MAX = 200;
export const NOTEBOOK_TEXT_FIELD_MAX = 20000;
export const REVIEW_TEMPLATE_QUESTIONS_MAX = 20;
export const REVIEW_RATING_MAX = 5;
export const REVIEW_RATING_MIN_FLOOR = 0;
/** Applied by readers when ratingMin is absent; never written into records. */
export const REVIEW_RATING_MIN_DEFAULT = 1;

export type MemberEmploymentStatus = 'active' | 'parental-leave' | 'departed';
/** Full storage lifecycle: reads can see server-owned 'purged' (ADR 0010). */
export type MemberLifecycleState = 'active' | 'archived' | 'purged';

export interface TeamRecord {
  id: string;
  name: string;
  description?: string;
  leadMemberId?: string;
  order?: number;
  createdAt: number;
  updatedAt: number;
}

export interface MemberRecord {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  role?: string;
  /** Primary subteam id; mirror of teamIds[0] whenever teamIds is present. */
  teamId?: string;
  /** All subteam ids, primary first, capped at MEMBER_TEAM_IDS_MAX. */
  teamIds?: string[];
  /** Absent means true (participation checkbox, see shared schema). */
  mayBeReviewee?: boolean;
  /** Absent means true (participation checkbox, see shared schema). */
  mayBeReviewer?: boolean;
  /** Absent means true (cockpit tracking checkbox, see shared schema). */
  trackDevelopment?: boolean;
  status?: MemberEmploymentStatus;
  lifecycle: MemberLifecycleState;
  intro?: string;
  cadenceWeeks?: number;
  createdAt: number;
  updatedAt: number;
}

export type EntryType = 'meeting' | 'note';
/** SSOT discriminator value for 1:1 meeting entries (app schema precedent: filter on the constant). */
export const ENTRY_TYPE_MEETING = 'meeting' as const satisfies EntryType;

/**
 * Narrow projection of the app's MeetingEntryRecord (upstream SSOT:
 * src/sharedSrc/src/notebook/schema.ts). Note entries (entryType 'note') stay
 * app-only: their memberId carries a notes-page id, never a person.
 */
export interface MeetingEntryRecord {
  id: string;
  memberId: string;
  /** ISO date string, e.g. 2026-08-23. */
  date: string;
  entryType: 'meeting';
  /** Read-model ink-page hint (ADR 0014 decision 1); a hint, never authoritative. */
  ink?: true;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export type ReviewQuestionKind = 'free-text' | 'rating';

export interface ReviewQuestion {
  id: string;
  prompt: string;
  kind: ReviewQuestionKind;
  /** Required for kind 'rating'; inclusive maximum (2..REVIEW_RATING_MAX). */
  ratingMax?: number;
  /** rating-only; REVIEW_RATING_MIN_FLOOR <= ratingMin < ratingMax. */
  ratingMin?: number;
  /** rating only: long-form comment required at submission (see shared schema). */
  clarificationRequired?: boolean;
}

export type ReviewTemplateOrigin = 'base' | 'copy' | 'imported' | 'ai-proposal';

export interface ReviewTemplateRecord {
  id: string;
  name: string;
  origin: ReviewTemplateOrigin;
  questions: ReviewQuestion[];
  /** Required for origin 'imported'. */
  sourceId?: string;
  /** A template is reusable only after approval. */
  approvedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export type ReviewCycleState = 'draft' | 'launched' | 'collecting' | 'closed' | 'archived';
export type AssignmentDeliveryState = 'not-sent' | 'sent' | 'cancelled' | 'reissued';
export type AssignmentResponseState = 'not-started' | 'in-progress' | 'complete';
export type AssignmentOrigin = 'manual' | 'suggested';

/** Per-reviewee candidate override on the cycle (include/exclude reviewer ids). */
export interface ReviewCycleOverride {
  revieweeId: string;
  includeReviewerIds?: string[];
  excludeReviewerIds?: string[];
}

export interface ReviewCycleRecord {
  id: string;
  name: string;
  /** LEGACY ONLY: named policies are retired; never the source of new config. */
  policyId?: string;
  state: ReviewCycleState;
  /** Per-reviewee reviewer target (integer 1..REVIEW_TARGET_MAX). */
  reviewerTarget?: number;
  /** Map of reviewee team id -> team ids allowed to review its members. */
  teamReviewerRules?: Record<string, string[]>;
  /** Map of canonical role key -> referenced template id. */
  roleQuestionSetMappings?: Record<string, string>;
  /** Map of reviewee member id -> referenced template id (per-reviewee override). */
  revieweeQuestionSetOverrides?: Record<string, string>;
  /** Fallback question set id for unmapped roles. */
  defaultQuestionSetId?: string;
  /** Optional manager-authored intro shown to reviewers (trimmed, <= REVIEW360_INTRO_MAX). */
  reviewerIntro?: string;
  revieweeOverrides: ReviewCycleOverride[];
  launchedAt?: number;
  closedAt?: number;
  dueDate?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ReviewAssignmentRecord {
  id: string;
  cycleId: string;
  reviewerMemberId: string;
  revieweeMemberId: string;
  /** Manager lock: locked assignments survive re-solve while the cycle is draft. */
  locked: boolean;
  /** Manual pairs (matrix taps) survive re-solve like locks. */
  origin?: AssignmentOrigin;
  delivery: AssignmentDeliveryState;
  response: AssignmentResponseState;
  /** Snapshot of the questions for this assignment, editable until launch. */
  questions: ReviewQuestion[];
  sentAt?: number;
  completedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export const REVIEWER_TARGET_MIN = 1;
export const REVIEW_TARGET_MAX = 20;
/** Rules-mirrored list caps for delegated inner-list shape (upstream SSOT). */
export const NOTEBOOK_ARRAY_MAX_ITEMS = 200;
export const REVIEW360_ID_LIST_JOIN_MAX = 2000;
export const TEAM_REVIEWER_RULES_MAX_ENTRIES = 200;
export const ROLE_QUESTION_SET_MAPPINGS_MAX_ENTRIES = 200;
export const REVIEWEE_QUESTION_SET_OVERRIDES_MAX_ENTRIES = 200;
/** Cap for manager-authored reviewer intro text on a review cycle (upstream SSOT). */
export const REVIEW360_INTRO_MAX = 1500;
