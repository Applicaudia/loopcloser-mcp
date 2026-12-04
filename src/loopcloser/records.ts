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
