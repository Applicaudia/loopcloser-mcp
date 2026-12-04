/**
 * Base starter questions used when a cycle has no role mappings and no
 * default question set (upstream SSOT: review360/roleStarters.ts
 * BASE_REVIEW_TEMPLATE_QUESTIONS in the LoopCloser repo; pinned by the
 * parent drift-guard suite).
 */
import type { ReviewQuestion } from './records.js';

export const BASE_REVIEW_TEMPLATE_QUESTIONS: readonly ReviewQuestion[] = [
  {
    id: 'base-strengths',
    prompt: 'What should this person keep doing because it works well?',
    kind: 'free-text',
  },
  {
    id: 'base-growth',
    prompt: 'What is one thing they could change to be more effective?',
    kind: 'free-text',
  },
  {
    id: 'base-collaboration',
    prompt: 'How effectively does this person collaborate with you?',
    kind: 'rating',
    ratingMax: 5,
  },
  {
    id: 'base-context',
    prompt: 'Anything else worth knowing about working with this person?',
    kind: 'free-text',
  },
];
