/** REQ-MCP-005: Question set tools. REQ-MCP-006: Cycle tools and derived progress. See docs/requirements.md. */
/** REQ-MCP-002: Firebase session. REQ-MCP-004: Roster tools. REQ-MCP-005: Question set tools. REQ-MCP-006: Cycle tools and derived progress. REQ-MCP-009: Person 1:1 entry listing. Firestore-emulator integration tests. See docs/requirements.md. */
/**
 * Integration leg for SCN-MCP-001/003/004/005: the MCP tool logic running
 * against a real Firestore emulator with the parent repo's security rules
 * (functions/firestore.rules) enforced, authenticated as real Firebase Auth
 * users created in the Auth emulator. A SessionHandle is built directly
 * (no OAuth module); every read/write flows through firestoreStore as the
 * signed-in user, exactly as in production (REQ-MCP-002).
 *
 * Run via `npm run test:emulator` (scripts/run-emulator-tests.sh). The suite
 * skips when the emulator env vars are absent (plain `npm test`).
 */
import { deleteApp, initializeApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signOut,
  type Auth,
} from 'firebase/auth';
import { getFirestore, initializeFirestore, terminate } from 'firebase/firestore';
import {
  firestoreStore,
  resolveNotebookContext,
  type NotebookContext,
  type NotebookStore,
} from '../../loopcloser/store.js';
import { getPerson, listRoster, setTeam } from '../../tools/rosterTools.js';
import { listPersonEntries } from '../../tools/entryTools.js';
import { createQuestionSet, getQuestionSet, listQuestionSets } from '../../tools/questionSetTools.js';
import { assignReviewers, createCycle, getCycleProgress } from '../../tools/cycleTools.js';
import { McpValidationError } from '../../loopcloser/validators.js';
import { REVIEW_RATING_MAX, type MemberRecord, type ReviewAssignmentRecord, type TeamRecord } from '../../loopcloser/records.js';
import {
  entriesPath,
  membersPath,
  notebookDocPath,
  reviewAssignmentsPath,
  reviewBundleMirrorsPath,
  reviewResponsesPath,
  teamsPath,
} from '../../loopcloser/paths.js';
import type { SessionHandle } from '../../auth/firebaseSession.js';

// ---- Emulator wiring (set by scripts/run-emulator-tests.sh) ----------------

const EMULATOR_FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const EMULATOR_AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '';
const RUN_EMULATOR_TESTS = EMULATOR_FIRESTORE_HOST.length > 0 && EMULATOR_AUTH_HOST.length > 0;

const EMULATOR_PROJECT_ID = 'loopcloser-mcp-emulator';
// getAuth() asserts an apiKey at app init even against the emulator, which
// never validates it; the parent repo's e2e fixtures use the same placeholder.
const EMULATOR_FAKE_API_KEY = 'fake-api-key';
const GENERATION_ID = 'gen-mcp-emulator';
// Auth emulator requires passwords of at least 6 characters.
const TEST_USER_PASSWORD = 'mcp-emulator-pass';
const TEST_EMAIL_DOMAIN = 'mcp-emulator.test';
// First run in a suite boots gRPC + Auth-emulator round trips; default 5s is tight.
const TEST_TIMEOUT_MS = 30_000;

interface SessionBundle {
  session: SessionHandle;
  store: NotebookStore;
}

async function createEmulatorSession(emailLocalPart: string): Promise<SessionBundle> {
  const app = initializeApp(
    { projectId: EMULATOR_PROJECT_ID, apiKey: EMULATOR_FAKE_API_KEY },
    `mcp-emulator-${emailLocalPart}`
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

// ---- Seed helpers (shape-pinned to functions/firestore.rules allowlists) ---

function memberRecord(id: string, name: string, overrides: Partial<MemberRecord> = {}): MemberRecord {
  const now = Date.now();
  return { id, name, lifecycle: 'active', createdAt: now, updatedAt: now, ...overrides };
}

function teamRecord(id: string, name: string): TeamRecord {
  const now = Date.now();
  return { id, name, createdAt: now, updatedAt: now };
}

async function seedHeader(store: NotebookStore, uid: string): Promise<void> {
  const now = Date.now();
  // Rules: notebooks/{uid} create allows exactly these three keys.
  await store.setDoc(notebookDocPath(uid), { activeGenerationId: GENERATION_ID, createdAt: now, updatedAt: now });
}

async function seedMember(store: NotebookStore, ctx: NotebookContext, member: MemberRecord): Promise<void> {
  await store.setDoc(`${membersPath(ctx.uid, ctx.generationId)}/${member.id}`, member);
}

async function seedTeam(store: NotebookStore, ctx: NotebookContext, team: TeamRecord): Promise<void> {
  await store.setDoc(`${teamsPath(ctx.uid, ctx.generationId)}/${team.id}`, team);
}

// ---- Suite ------------------------------------------------------------------

const maybeDescribe = RUN_EMULATOR_TESTS ? describe : describe.skip;
maybeDescribe('MCP tool logic against the Firestore emulator (rules enforced)', () => {
  jest.setTimeout(TEST_TIMEOUT_MS);

  let owner: SessionBundle;
  let peer: SessionBundle | undefined;
  let ctx: NotebookContext;

  beforeAll(async () => {
    owner = await createEmulatorSession(`owner-${Date.now()}`);
    await seedHeader(owner.store, owner.session.uid);
    ctx = await resolveNotebookContext(owner.store, owner.session);
  });

  afterAll(async () => {
    await owner?.session.close();
    await peer?.session.close();
  });

  it('resolveNotebookContext resolves the active generation from the header doc', async () => {
    expect(ctx).toEqual({ uid: owner.session.uid, generationId: GENERATION_ID });
  });

  it('roster round trip: rules accept member/team writes; setTeam persists the teamIds mirror invariant', async () => {
    await seedTeam(owner.store, ctx, teamRecord('t-engineering', 'Engineering'));
    await seedTeam(owner.store, ctx, teamRecord('t-product', 'Product'));
    await seedMember(owner.store, ctx, memberRecord('mem-alice', 'Alice Andersson', { role: 'Engineer' }));
    await seedMember(owner.store, ctx, memberRecord('mem-bob', 'Bob Berg', { role: 'Designer' }));

    const roster = await listRoster(owner.store, ctx);
    expect(roster.members.map((member) => member.id)).toEqual(['mem-alice', 'mem-bob']);
    expect(roster.teams).toEqual([
      { id: 't-engineering', name: 'Engineering' },
      { id: 't-product', name: 'Product' },
    ]);

    const updated = await setTeam(owner.store, ctx, { memberId: 'mem-alice', teamIds: ['t-product', 't-engineering'] });
    expect(updated.teamIds[0]).toBe('t-product');
    expect(updated.teamIds).toEqual(['t-product', 't-engineering']);

    // Rules-accepted persistence of the mirror invariant (teamId === teamIds[0]).
    const persisted = await owner.store.getDoc<MemberRecord>(
      `${membersPath(ctx.uid, ctx.generationId)}/mem-alice`
    );
    expect(persisted?.teamId).toBe('t-product');
    expect(persisted?.teamIds).toEqual(['t-product', 't-engineering']);

    const person = await getPerson(owner.store, ctx, 'mem-alice');
    expect(person.teamNames).toEqual(['Product', 'Engineering']);

    // Clearing teams deletes the mirror keys; the narrow update stays rules-legal.
    await setTeam(owner.store, ctx, { memberId: 'mem-alice', teamIds: [] });
    const cleared = await owner.store.getDoc<MemberRecord>(
      `${membersPath(ctx.uid, ctx.generationId)}/mem-alice`
    );
    expect(cleared?.teamId).toBeUndefined();
    expect(cleared?.teamIds).toBeUndefined();
  });

  it('person entries: rule-accepted meeting-entry seeds list back newest first with ink flag, bounds and continuation; unknown person is a typed error', async () => {
    await seedMember(owner.store, ctx, memberRecord('mem-carol', 'Carol Cedergren'));
    const entry = (id: string, date: string, overrides: Record<string, unknown> = {}) => ({
      id,
      memberId: 'mem-carol',
      date,
      entryType: 'meeting',
      content: `1:1 notes ${id}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...overrides,
    });
    const seeds = [
      entry('ent-1', '2026-11-01'),
      // Ink entries carry the marker and may have empty markdown content.
      entry('ent-2', '2026-11-02', { ink: true, content: '' }),
      entry('ent-3', '2026-11-03'),
      // Real notebooks store full ISO timestamps as well as bare dates.
      entry('ent-ts', '2026-11-04T09:30:00.000Z'),
      // Note entries (page-id memberId, never a person) and another person's entry never surface.
      entry('ent-note', '2026-11-06', { entryType: 'note', memberId: 'page-abc' }),
      entry('ent-other', '2026-11-05', { memberId: 'mem-bob' }),
    ];
    for (const seed of seeds) {
      await owner.store.setDoc(`${entriesPath(ctx.uid, ctx.generationId)}/${seed.id}`, seed);
    }

    const page = await listPersonEntries(owner.store, ctx, { memberId: 'mem-carol' });
    expect(page.entries.map((entry) => entry.id)).toEqual(['ent-ts', 'ent-3', 'ent-2', 'ent-1']);
    expect(page.entries[2]?.ink).toBe(true);
    expect(page.entries[2]?.content).toBe('');
    expect(page.hasMore).toBe(false);

    const windowed = await listPersonEntries(owner.store, ctx, { memberId: 'mem-carol', from: '2026-11-01', to: '2026-11-02' });
    expect(windowed.entries.map((entry) => entry.id)).toEqual(['ent-2', 'ent-1']);
    // A timestamped entry ON an inclusive bound day belongs to the window.
    const dayWindow = await listPersonEntries(owner.store, ctx, { memberId: 'mem-carol', from: '2026-11-04', to: '2026-11-04' });
    expect(dayWindow.entries.map((entry) => entry.id)).toEqual(['ent-ts']);

    const page1 = await listPersonEntries(owner.store, ctx, { memberId: 'mem-carol', limit: 2 });
    expect(page1.entries.map((entry) => entry.id)).toEqual(['ent-ts', 'ent-3']);
    expect(page1.oldestDateReturned).toBe('2026-11-03');
    const page2 = await listPersonEntries(owner.store, ctx, { memberId: 'mem-carol', limit: 2, before: page1.oldestDateReturned! });
    expect(page2.entries.map((entry) => entry.id)).toEqual(['ent-2', 'ent-1']);
    expect(page2.hasMore).toBe(false);

    await expect(listPersonEntries(owner.store, ctx, { memberId: 'mem-ghost' })).rejects.toBeInstanceOf(McpValidationError);
  });

  it('question sets: a valid record persists rule-accepted; an invalid ratingMax is rejected locally with no write', async () => {
    const created = await createQuestionSet(owner.store, ctx, {
      name: 'Engineering 360',
      questions: [
        { id: 'q1', prompt: 'Communicates clearly', kind: 'rating', ratingMax: REVIEW_RATING_MAX },
        { id: 'q2', prompt: 'What should this person keep doing?', kind: 'free-text' },
      ],
      approve: true,
    });
    const persisted = await getQuestionSet(owner.store, ctx, created.id);
    expect(persisted).toEqual(created);
    expect(persisted.approvedAt).toBeDefined();

    const before = await listQuestionSets(owner.store, ctx);
    expect(before.some((set) => set.id === created.id)).toBe(true);

    await expect(
      createQuestionSet(owner.store, ctx, {
        name: 'Invalid scale',
        questions: [{ id: 'q1', prompt: 'Out of range', kind: 'rating', ratingMax: REVIEW_RATING_MAX + 1 }],
      })
    ).rejects.toBeInstanceOf(McpValidationError);

    const after = await listQuestionSets(owner.store, ctx);
    expect(after).toHaveLength(before.length);
    expect(after.some((set) => set.name === 'Invalid scale')).toBe(false);
  });

  it('cycles: createCycle + assignReviewers persist assignments; progress tallies derive; responses/bundles stay client-read-only', async () => {
    const template = await createQuestionSet(owner.store, ctx, {
      name: 'Cycle snapshot set',
      questions: [{ id: 'q1', prompt: 'Delivery impact', kind: 'rating', ratingMax: 4 }],
      // assign_reviewers snapshots only approved sets (reusable-after-approval).
      approve: true,
    });
    const cycle = await createCycle(owner.store, ctx, {
      name: 'Q4 360',
      reviewerTarget: 3,
      defaultQuestionSetId: template.id,
    });
    expect(cycle.state).toBe('draft');

    const { created } = await assignReviewers(owner.store, ctx, {
      cycleId: cycle.id,
      templateId: template.id,
      pairs: [
        { reviewerMemberId: 'mem-alice', revieweeMemberId: 'mem-bob' },
        { reviewerMemberId: 'mem-bob', revieweeMemberId: 'mem-alice' },
      ],
    });
    expect(created).toHaveLength(2);
    expect(created.every((assignment) => assignment.locked && assignment.origin === 'manual')).toBe(true);

    // The stored cycleId must match the parent path segment (rules enforce it).
    const firstAssignmentId = created[0]?.id;
    expect(firstAssignmentId).toBeDefined();
    const firstAssignment = await owner.store.getDoc<ReviewAssignmentRecord>(
      `${reviewAssignmentsPath(ctx.uid, ctx.generationId, cycle.id)}/${firstAssignmentId}`
    );
    expect(firstAssignment).toBeDefined();
    expect(firstAssignment?.cycleId).toBe(cycle.id);
    expect(firstAssignment?.questions).toEqual(template.questions);

    const progress = await getCycleProgress(owner.store, ctx, cycle.id);
    expect(progress.state).toBe('draft');
    expect(progress.assignments).toEqual({
      total: 2,
      byDelivery: { 'not-sent': 2 },
      byResponse: { 'not-started': 2 },
    });
    expect(progress.bundles).toEqual([]);
    expect(progress.responsesRecorded).toBe(0);

    // Server-owned subcollections: the owner can read but never write.
    await expect(
      owner.store.setDoc(`${reviewResponsesPath(ctx.uid, ctx.generationId, cycle.id)}/resp-x`, { score: 5 })
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(
      owner.store.setDoc(`${reviewBundleMirrorsPath(ctx.uid, ctx.generationId, cycle.id)}/rev-x`, {
        reviewerMemberId: 'mem-alice',
      })
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  it('cross-tenant isolation: a second auth user is denied the first user notebook', async () => {
    peer = await createEmulatorSession(`peer-${Date.now()}`);
    await expect(peer.store.getDoc(notebookDocPath(owner.session.uid))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    await expect(
      peer.store.listDocs(membersPath(owner.session.uid, ctx.generationId))
    ).rejects.toMatchObject({ code: 'permission-denied' });
    // REQ-MCP-009: the entries collection of another manager's notebook is equally denied.
    await expect(
      peer.store.listDocs(entriesPath(owner.session.uid, ctx.generationId))
    ).rejects.toMatchObject({ code: 'permission-denied' });
    // The peer own header is absent (read is allowed, snapshot missing), so
    // context resolution fails with the domain error, not a rules error.
    await expect(resolveNotebookContext(peer.store, peer.session)).rejects.toThrow(
      'no active notebook generation found for this account'
    );
  });
});
