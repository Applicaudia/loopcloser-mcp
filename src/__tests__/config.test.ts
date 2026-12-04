/** REQ-MCP-003: Environment selection defaults to production. SCN-MCP-002: project resolution defaults and QA opt-in. See docs/requirements.md. */
import { ENV_PROJECT, PROJECT_PROD, PROJECT_QA, firestoreProjectId, resolveProject, writesEnabled, ENV_ENABLE_WRITES } from '../config.js';

describe('resolveProject', () => {
  it('defaults to prod when the env var is unset', () => {
    expect(resolveProject({})).toBe(PROJECT_PROD);
  });

  it('selects QA only via the explicit env var', () => {
    expect(resolveProject({ [ENV_PROJECT]: PROJECT_QA })).toBe(PROJECT_QA);
  });

  it('maps to any other value than the QA sentinel to prod (typo-safe)', () => {
    expect(resolveProject({ [ENV_PROJECT]: 'production' })).toBe(PROJECT_PROD);
  });

  it('resolves firestore project ids per deployment', () => {
    expect(firestoreProjectId(PROJECT_QA)).toBe('closedloop-qa');
    expect(firestoreProjectId(PROJECT_PROD)).toBe('closedloop-notes');
  });
});

describe('writesEnabled', () => {
  it('is off by default (read-only distributed entry)', () => {
    expect(writesEnabled({})).toBe(false);
  });

  it('turns on only with the exact opt-in value', () => {
    expect(writesEnabled({ [ENV_ENABLE_WRITES]: '1' })).toBe(true);
    expect(writesEnabled({ [ENV_ENABLE_WRITES]: 'true' })).toBe(false);
  });
});
