/**
 * Firestore path builders under notebooks/{uid}/generations/{generationId}.
 *
 * Path templates mirror the LoopCloser repo's notebook/paths.ts +
 * review360/paths.ts (drift-guarded by the parent repo's suite).
 */
export const NOTEBOOKS_COLLECTION = 'notebooks';
export const GENERATIONS_COLLECTION = 'generations';
export const ENTRIES_COLLECTION = 'entries';

export function notebookDocPath(uid: string): string {
  return `${NOTEBOOKS_COLLECTION}/${uid}`;
}

export function generationPath(uid: string, generationId: string): string {
  return `${notebookDocPath(uid)}/${GENERATIONS_COLLECTION}/${generationId}`;
}

export function membersPath(uid: string, generationId: string): string {
  return `${generationPath(uid, generationId)}/members`;
}

export function teamsPath(uid: string, generationId: string): string {
  return `${generationPath(uid, generationId)}/teams`;
}

export function entriesPath(uid: string, generationId: string): string {
  return `${generationPath(uid, generationId)}/${ENTRIES_COLLECTION}`;
}

export function reviewTemplatesPath(uid: string, generationId: string): string {
  return `${generationPath(uid, generationId)}/reviewTemplates`;
}

export function reviewCyclesPath(uid: string, generationId: string): string {
  return `${generationPath(uid, generationId)}/reviewCycles`;
}

export function reviewAssignmentsPath(uid: string, generationId: string, cycleId: string): string {
  return `${reviewCyclesPath(uid, generationId)}/${cycleId}/assignments`;
}

export function reviewBundleMirrorsPath(uid: string, generationId: string, cycleId: string): string {
  return `${reviewCyclesPath(uid, generationId)}/${cycleId}/bundles`;
}

export function reviewResponsesPath(uid: string, generationId: string, cycleId: string): string {
  return `${reviewCyclesPath(uid, generationId)}/${cycleId}/responses`;
}
