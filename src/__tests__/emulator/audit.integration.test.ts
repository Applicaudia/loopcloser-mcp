/** REQ-MCP-007: full rules-audit catalog against the Firestore emulator. See docs/requirements.md. */
/**
 * SCN-MCP-007 integration leg: the FULL probe catalog runs against a real
 * Firestore emulator with functions/firestore.rules enforced, authenticated
 * as a real Auth-emulator user (same SessionHandle pattern as
 * firestore.integration.test.ts). Every probe must PASS: expected deny ==
 * actual deny, allow controls allow.
 *
 * KNOWN RULE GAP (REQ-MCP-007 audit finding, 2026-12-04): assignment question
 * snapshots are element-opaque to the rules (rules cannot iterate list
 * elements), so an assignment doc carrying a rating question with ratingMax 6
 * is ACCEPTED. schema_assignment_rating_bounds_write therefore reports
 * allow-against-expect-deny. The second test pins that finding as executable
 * evidence: when the rules are hardened, it flips red and the catalog's
 * all-pass assertion moves back into the first test. Never weaken the rules
 * or drop the probe to make it pass; close the gap instead.
 *
 * Run via `npm run test:emulator`; skips on plain `npm test`.
 */
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signOut,
  type Auth,
} from 'firebase/auth';
import { deleteApp, initializeApp } from 'firebase/app';
import { getFirestore, initializeFirestore, terminate } from 'firebase/firestore';
import { firestoreStore, resolveNotebookContext, type NotebookStore } from '../../loopcloser/store.js';
import { notebookDocPath } from '../../loopcloser/paths.js';
import { runProbes } from '../../audit/runner.js';
import { PROBE_CATALOG, PROBE_CATALOG_VERSION, type RuleProbe } from '../../audit/probes.js';
import type { SessionHandle } from '../../auth/firebaseSession.js';

const EMULATOR_FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const EMULATOR_AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '';
const RUN_EMULATOR_TESTS = EMULATOR_FIRESTORE_HOST.length > 0 && EMULATOR_AUTH_HOST.length > 0;

const EMULATOR_PROJECT_ID = 'loopcloser-mcp-emulator';
// getAuth() asserts an apiKey at app init even against the emulator, which
// never validates it; the parent repo's e2e fixtures use the same placeholder.
const EMULATOR_FAKE_API_KEY = 'fake-api-key';
const GENERATION_ID = 'gen-mcp-audit';
// Auth emulator requires passwords of at least 6 characters.
const TEST_USER_PASSWORD = 'mcp-audit-pass';
const TEST_EMAIL_DOMAIN = 'mcp-emulator.test';
// First run in a suite boots gRPC + Auth-emulator round trips; default 5s is tight.
const TEST_TIMEOUT_MS = 30_000;

/** The one probe currently finding a rule gap; see the file header. */
const KNOWN_RULE_GAP_PROBES: string[] = ['schema_assignment_rating_bounds_write'];

interface SessionBundle {
  session: SessionHandle;
  store: NotebookStore;
}

async function createEmulatorSession(emailLocalPart: string): Promise<SessionBundle> {
  const app = initializeApp(
    { projectId: EMULATOR_PROJECT_ID, apiKey: EMULATOR_FAKE_API_KEY },
    `mcp-audit-${emailLocalPart}`
  );
  // Explicit emulator settings: the Firestore JS SDK under Node does not
  // reliably honor FIRESTORE_EMULATOR_HOST for the default instance.
  initializeFirestore(app, { host: EMULATOR_FIRESTORE_HOST, ssl: false });
  const auth: Auth = getAuth(app);
  connectAuthEmulator(auth, `http://${EMULATOR_AUTH_HOST}`, { disableWarnings: true });
  const { user } = await createUserWithEmailAndPassword(auth, `${emailLocalPart}@${TEST_EMAIL_DOMAIN}`, TEST_USER_PASSWORD);
  await user.getIdToken();
  const session: SessionHandle = {
    app,
    auth,
    user,
    uid: user.uid,
    getIdToken: () => user.getIdToken(),
    close: async () => {
      await signOut(auth);
      await terminate(getFirestore(app));
      await deleteApp(app);
    },
  };
  return { session, store: firestoreStore(session) };
}

const maybeDescribe = RUN_EMULATOR_TESTS ? describe : describe.skip;
maybeDescribe('rules audit against the Firestore emulator (rules enforced)', () => {
  jest.setTimeout(TEST_TIMEOUT_MS);

  let owner: SessionBundle;
  let peer: SessionBundle | undefined;
  let verdict: Awaited<ReturnType<typeof runProbes>>;

  beforeAll(async () => {
    owner = await createEmulatorSession(`audit-owner-${Date.now()}`);
    // Rules: notebooks/{uid} create allows exactly these three keys.
    await owner.store.setDoc(notebookDocPath(owner.session.uid), {
      activeGenerationId: GENERATION_ID,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    // Second auth user: the cross-tenant probes run against a REAL other uid.
    peer = await createEmulatorSession(`audit-peer-${Date.now()}`);
    const ctx = await resolveNotebookContext(owner.store, owner.session);
    verdict = await runProbes({
      store: owner.store,
      ctx,
      // The catalog only ever writes synthetic 'audit-' docs; the mutations
      // opt-in exercises the write probes against the real rules.
      allowMutations: true,
      otherUserId: peer?.session.uid,
    });
  });

  afterAll(async () => {
    await owner?.session.close();
    await peer?.session.close();
  });

  it('runs the full catalog to completion (no skips, all results present)', () => {
    expect(verdict.catalogVersion).toBe(PROBE_CATALOG_VERSION);
    expect(verdict.results).toHaveLength(PROBE_CATALOG.length);
    expect(verdict.results.some((result) => result.skipped)).toBe(false);
  });

  it('every probe passes except the pinned rule-gap finding', () => {
    const unexplained = verdict.results.filter(
      (result: (typeof verdict.results)[number]) =>
        !result.pass && !KNOWN_RULE_GAP_PROBES.includes(result.name)
    );
    expect(unexplained).toEqual([]);
    const expectedPasses = PROBE_CATALOG.length - KNOWN_RULE_GAP_PROBES.length;
    expect(verdict.results.filter((result) => result.pass)).toHaveLength(expectedPasses);
  });

  it('KNOWN RULE GAP: assignment question ratingMax is not rules-validated (element-opaque lists)', () => {
    // Executable evidence, not a regression: if this goes RED the rules have
    // been hardened; move the probe out of KNOWN_RULE_GAP_PROBES and the
    // catalog becomes all-pass.
    const gapProbe: RuleProbe | undefined = PROBE_CATALOG.find(
      (probe) => probe.name === 'schema_assignment_rating_bounds_write'
    );
    const result = verdict.results.find((candidate) => candidate.name === gapProbe?.name);
    expect(gapProbe?.expected).toBe('deny');
    expect(result).toMatchObject({ expected: 'deny', actual: 'allow', pass: false });
  });
});
