/**
 * Deployment (Firebase project) selection.
 *
 * REQ-MCP-003: production (closedloop-notes) is the default because the
 * audience is all LoopCloser users; closedloop-qa is opt-in for dogfooding.
 */
export const PROJECT_QA = 'qa';
export const PROJECT_PROD = 'prod';
export type ProjectId = typeof PROJECT_QA | typeof PROJECT_PROD;

/** Env var selecting the QA project; unset/any other value resolves to prod. */
export const ENV_PROJECT = 'LOOPCLOSER_MCP_PROJECT';
/** Env var enabling mutation tools in the distributed entry (REQ-MCP-001). */
export const ENV_ENABLE_WRITES = 'LOOPCLOSER_MCP_ENABLE_WRITES';

export const FIRESTORE_PROJECT_IDS: Record<ProjectId, string> = {
  [PROJECT_QA]: 'closedloop-qa',
  [PROJECT_PROD]: 'closedloop-notes',
} as const;

/** Resolve the target deployment from the environment; prod when unset. */
export function resolveProject(env: NodeJS.ProcessEnv): ProjectId {
  const raw = env[ENV_PROJECT];
  if (raw === PROJECT_QA) return PROJECT_QA;
  return PROJECT_PROD;
}

export function firestoreProjectId(project: ProjectId): string {
  return FIRESTORE_PROJECT_IDS[project];
}

/** Mutation tools stay off unless the explicit env flag is set (REQ-MCP-001). */
export function writesEnabled(env: NodeJS.ProcessEnv): boolean {
  return env[ENV_ENABLE_WRITES] === '1';
}
