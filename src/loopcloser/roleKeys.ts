/**
 * Canonical role key for role->question-set resolution (upstream SSOT:
 * review360/roleKeys.ts in the LoopCloser repo; pinned by the parent
 * drift-guard suite). Case-fold drift here means assignments snapshot the
 * wrong question set, so this port is load-bearing for write correctness.
 */
export const UNASSIGNED_ROLE_KEY = 'unassigned';

export function canonicalRoleKey(role?: string): string {
  const trimmed = role?.trim().toLowerCase();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : UNASSIGNED_ROLE_KEY;
}
