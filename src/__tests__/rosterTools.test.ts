/** REQ-MCP-004: Roster tools. See docs/requirements.md. */
/** Roster tool logic (SCN-MCP-003): reads + set_team invariant; create_team / create_person. */
import { fakeStore, TEST_CTX } from './fakeStore.js';
import { createPerson, createTeam, getPerson, listRoster, setParticipation, setTeam } from '../tools/rosterTools.js';
import { McpValidationError } from '../loopcloser/validators.js';
import type { MemberRecord, TeamRecord } from '../loopcloser/records.js';
import { membersPath, teamsPath } from '../loopcloser/paths.js';

const team = (id: string, name: string): TeamRecord => ({ id, name, createdAt: 1, updatedAt: 1 });
const member = (overrides: Partial<MemberRecord> & { id: string; name: string }): MemberRecord => ({
  lifecycle: 'active',
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

describe('list_roster', () => {
  it('lists people with team names and absent-means-true flags', async () => {
    const store = fakeStore({
      [`${teamsPath(TEST_CTX.uid, TEST_CTX.generationId)}/t1`]: team('t1', 'Platform'),
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`]: member({ id: 'm1', name: 'Zed', teamId: 't1', teamIds: ['t1'] }),
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m2`]: member({ id: 'm2', name: 'Amy' }),
    });
    const roster = await listRoster(store, TEST_CTX);
    expect(roster.teams).toEqual([{ id: 't1', name: 'Platform' }]);
    expect(roster.members.map((m) => m.name)).toEqual(['Amy', 'Zed']);
    const amy = roster.members[0]!;
    expect(amy.teamIds).toEqual([]);
    expect(amy.mayBeReviewee).toBe(true);
    expect(amy.mayBeReviewer).toBe(true);
    expect(amy.trackDevelopment).toBe(true);
    const zed = roster.members[1]!;
    expect(zed.teamNames).toEqual(['Platform']);
  });
});

describe('get_person', () => {
  it('returns the person summary', async () => {
    const store = fakeStore({
      [`${teamsPath(TEST_CTX.uid, TEST_CTX.generationId)}/t1`]: team('t1', 'Platform'),
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`]: member({ id: 'm1', name: 'Zed', role: 'Backend', teamIds: ['t1'], teamId: 't1' }),
    });
    const person = await getPerson(store, TEST_CTX, 'm1');
    expect(person.role).toBe('Backend');
    expect(person.teamNames).toEqual(['Platform']);
  });

  it('rejects unknown member ids without leaking other data', async () => {
    const store = fakeStore({});
    await expect(getPerson(store, TEST_CTX, 'nope')).rejects.toBeInstanceOf(McpValidationError);
  });
});

describe('set_team (SCN-MCP-003)', () => {
  it('writes teamIds with the primary-first mirror invariant and bumps updatedAt', async () => {
    const memberPath = `${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`;
    const store = fakeStore({
      [`${teamsPath(TEST_CTX.uid, TEST_CTX.generationId)}/t1`]: team('t1', 'Platform'),
      [`${teamsPath(TEST_CTX.uid, TEST_CTX.generationId)}/t2`]: team('t2', 'Apps'),
      [memberPath]: member({ id: 'm1', name: 'Zed', teamId: 't1', teamIds: ['t1'] }),
    });
    const result = await setTeam(store, TEST_CTX, { memberId: 'm1', teamIds: ['t2', 't1'] });
    expect(result.teamIds).toEqual(['t2', 't1']);
    const written = (store.dump())[memberPath] as MemberRecord;
    expect(written.teamId).toBe('t2');
    expect(written.teamIds).toEqual(['t2', 't1']);
    expect(written.updatedAt).toBeGreaterThan(1);
    expect(written.name).toBe('Zed');
  });

  it('clears membership on an empty list by removing the keys outright', async () => {
    const memberPath = `${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`;
    const store = fakeStore({ [memberPath]: member({ id: 'm1', name: 'Zed', teamId: 't1', teamIds: ['t1'] }) });
    await setTeam(store, TEST_CTX, { memberId: 'm1', teamIds: [] });
    const written = (store.dump())[memberPath] as MemberRecord & Record<string, unknown>;
    expect('teamIds' in written).toBe(false);
    expect('teamId' in written).toBe(false);
    expect(written.updatedAt).toBeGreaterThan(1);
  });

  it('narrow update preserves concurrent edits that land between the read and the write', async () => {
    const memberPath = `${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`;
    const teamsPathKey = teamsPath(TEST_CTX.uid, TEST_CTX.generationId);
    const store = fakeStore(
      {
        [memberPath]: member({ id: 'm1', name: 'Zed', teamId: 't1', teamIds: ['t1'] }),
        [`${teamsPathKey}/t2`]: team('t2', 'Apps'),
      },
      {
        // Inject the app-side concurrent edit inside the tool's read.
        onGetDoc: (path) => {
          if (path === memberPath) {
            void store.setDoc(memberPath, member({ id: 'm1', name: 'Zed Renamed', intro: 'concurrent intro', teamId: 't1', teamIds: ['t1'] }));
          }
        },
      },
    );
    await setTeam(store, TEST_CTX, { memberId: 'm1', teamIds: ['t2'] });
    const written = (store.dump())[memberPath] as MemberRecord;
    expect(written.name).toBe('Zed Renamed');
    expect(written.intro).toBe('concurrent intro');
    expect(written.teamIds).toEqual(['t2']);
  });

  it('refuses to mutate a purged tombstone', async () => {
    const memberPath = `${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m9`;
    const store = fakeStore({ [memberPath]: member({ id: 'm9', name: 'Ghost', lifecycle: 'purged' }) });
    await expect(setTeam(store, TEST_CTX, { memberId: 'm9', teamIds: [] })).rejects.toThrow('tombstone');
  });

  it('rejects path-traversal member ids', async () => {
    const store = fakeStore({});
    await expect(setTeam(store, TEST_CTX, { memberId: 'm1/../other', teamIds: [] })).rejects.toThrow('path separators');
    await expect(getPerson(store, TEST_CTX, '..')).rejects.toThrow('path-traversal');
  });

  it('rejects unknown team ids (referential integrity)', async () => {
    const store = fakeStore({});
    await expect(setTeam(store, TEST_CTX, { memberId: 'm1', teamIds: ['ghost'] })).rejects.toThrow('unknown team id');
  });

  it('rejects more than five teams', async () => {
    const store = fakeStore({});
    await expect(setTeam(store, TEST_CTX, { memberId: 'm1', teamIds: ['1', '2', '3', '4', '5', '6'] })).rejects.toThrow('capped at 5');
  });
});

describe('create_team', () => {
  it('creates a team with an app-shaped id and returns it by name on a repeated call', async () => {
    const store = fakeStore();
    const created = await createTeam(store, TEST_CTX, { name: '  Stakeholders ' });
    expect(created.name).toBe('Stakeholders');
    expect(created.id).toMatch(/^team_[0-9a-f-]{36}$/);
    expect(created.createdAt).toBe(created.updatedAt);
    const written = Object.values(store.dump()) as TeamRecord[];
    expect(written).toEqual([created]);

    const again = await createTeam(store, TEST_CTX, { name: 'stakeholders' });
    expect(again).toEqual(created);
    expect(Object.values(store.dump())).toHaveLength(1);
  });

  it('rejects a blank name', async () => {
    await expect(createTeam(fakeStore(), TEST_CTX, { name: '   ' })).rejects.toBeInstanceOf(McpValidationError);
  });
});

describe('create_person', () => {
  it('creates an active person with trimmed fields and the teamIds mirror invariant', async () => {
    const store = fakeStore({ [`${teamsPath(TEST_CTX.uid, TEST_CTX.generationId)}/t1`]: team('t1', 'Stakeholders') });
    const created = await createPerson(store, TEST_CTX, { name: ' Lars Matsson ', email: ' lars@example.com ', teamIds: ['t1'] });
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.name).toBe('Lars Matsson');
    expect(created.email).toBe('lars@example.com');
    expect(created.teamIds).toEqual(['t1']);
    expect(created.teamNames).toEqual(['Stakeholders']);
    expect(created.mayBeReviewee).toBe(true);
    const written = (store.dump())[`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/${created.id}`] as MemberRecord;
    expect(written).toMatchObject({ teamId: 't1', teamIds: ['t1'], status: 'active', lifecycle: 'active' });
    expect(written.createdAt).toBe(written.updatedAt);
    expect('role' in written).toBe(false);
  });

  it('rejects unknown team ids', async () => {
    await expect(createPerson(fakeStore(), TEST_CTX, { name: 'Zed', teamIds: ['ghost'] })).rejects.toThrow('unknown team id');
  });

  it("refuses a person whose name already exists and is not purged, like the app's add screen (case and whitespace ignored)", async () => {
    const activeStore = fakeStore({
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`]: member({ id: 'm1', name: ' lars matsson ' }),
    });
    await expect(createPerson(activeStore, TEST_CTX, { name: 'Lars Matsson' })).rejects.toThrow('a person with this name already exists (id m1)');
    const archivedStore = fakeStore({
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`]: member({ id: 'm1', name: 'Lars Matsson', lifecycle: 'archived' }),
    });
    await expect(createPerson(archivedStore, TEST_CTX, { name: 'Lars Matsson' })).rejects.toThrow('a person with this name already exists');
    // A purged person's name is free again.
    const purgedNameStore = fakeStore({
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`]: member({ id: 'm1', name: 'Lars Matsson', lifecycle: 'purged' }),
    });
    await expect(createPerson(purgedNameStore, TEST_CTX, { name: 'Lars Matsson' })).resolves.toBeDefined();
    // A different name is allowed even without an email.
    await expect(createPerson(activeStore, TEST_CTX, { name: 'Lars Matsson Jr' })).resolves.toBeDefined();
  });

  it('refuses a second active person with the same email, ignoring case and whitespace', async () => {
    const store = fakeStore({
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`]: member({ id: 'm1', name: 'Someone', email: 'Lars@example.com' }),
    });
    await expect(createPerson(store, TEST_CTX, { name: 'Lars Matsson', email: 'lars@example.com' })).rejects.toThrow('already exists');
    // A legacy record without the lifecycle field is still on the roster.
    const legacyStore = fakeStore({
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`]: { id: 'm1', name: 'Someone', email: 'lars@example.com', createdAt: 1, updatedAt: 1 },
    });
    await expect(createPerson(legacyStore, TEST_CTX, { name: 'Lars Matsson', email: 'lars@example.com' })).rejects.toThrow('already exists');
    // An archived or purged person's email does not block a re-add.
    const archivedStore = fakeStore({
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`]: member({ id: 'm1', name: 'Someone', email: 'lars@example.com', lifecycle: 'archived' }),
    });
    await expect(createPerson(archivedStore, TEST_CTX, { name: 'Lars Matsson', email: 'lars@example.com' })).resolves.toBeDefined();
    const purgedStore = fakeStore({
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`]: member({ id: 'm1', name: 'Someone', email: 'lars@example.com', lifecycle: 'purged' }),
    });
    await expect(createPerson(purgedStore, TEST_CTX, { name: 'Lars Matsson', email: 'lars@example.com' })).resolves.toBeDefined();
  });

  it('rejects a blank name or blank email', async () => {
    await expect(createPerson(fakeStore(), TEST_CTX, { name: '' })).rejects.toBeInstanceOf(McpValidationError);
    await expect(createPerson(fakeStore(), TEST_CTX, { name: 'Zed', email: ' ' })).rejects.toBeInstanceOf(McpValidationError);
  });
});

describe('set_participation', () => {
  it('writes only the passed flags and leaves the rest of the person unchanged', async () => {
    const memberPath = `${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`;
    const store = fakeStore({
      [`${teamsPath(TEST_CTX.uid, TEST_CTX.generationId)}/t1`]: team('t1', 'Stakeholders'),
      [memberPath]: member({ id: 'm1', name: 'Zed', teamId: 't1', teamIds: ['t1'], mayBeReviewer: false, intro: 'keep me' }),
    });
    const updateFields = jest.spyOn(store, 'updateFields');
    const result = await setParticipation(store, TEST_CTX, { memberId: 'm1', mayBeReviewee: false });
    expect(result.mayBeReviewee).toBe(false);
    expect(result.mayBeReviewer).toBe(false);
    expect(result.trackDevelopment).toBe(true);
    expect(result.teamNames).toEqual(['Stakeholders']);
    // Narrow update: a whole-record write would replay the earlier read and
    // overwrite a concurrent app edit to any other field.
    expect(updateFields).toHaveBeenCalledTimes(1);
    expect(Object.keys(updateFields.mock.calls[0]![1]).sort()).toEqual(['mayBeReviewee', 'updatedAt']);
    const written = (store.dump())[memberPath] as MemberRecord & Record<string, unknown>;
    expect(written.mayBeReviewee).toBe(false);
    expect(written.mayBeReviewer).toBe(false);
    expect('trackDevelopment' in written).toBe(false);
    expect(written.intro).toBe('keep me');
    expect(written.updatedAt).toBeGreaterThan(1);
  });

  it('sets reviewer and development-tracking flags together', async () => {
    const memberPath = `${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`;
    const store = fakeStore({ [memberPath]: member({ id: 'm1', name: 'Zed', mayBeReviewer: false }) });
    const result = await setParticipation(store, TEST_CTX, { memberId: 'm1', mayBeReviewer: true, trackDevelopment: false });
    expect(result.mayBeReviewer).toBe(true);
    expect(result.trackDevelopment).toBe(false);
    expect(result.mayBeReviewee).toBe(true);
    const written = (store.dump())[memberPath] as MemberRecord;
    expect(written.mayBeReviewer).toBe(true);
    expect(written.trackDevelopment).toBe(false);
    expect('mayBeReviewee' in written).toBe(false);
  });

  it('can turn a flag back on explicitly', async () => {
    const memberPath = `${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`;
    const store = fakeStore({ [memberPath]: member({ id: 'm1', name: 'Zed', mayBeReviewee: false }) });
    const result = await setParticipation(store, TEST_CTX, { memberId: 'm1', mayBeReviewee: true });
    expect(result.mayBeReviewee).toBe(true);
    expect(((store.dump())[memberPath] as MemberRecord).mayBeReviewee).toBe(true);
  });

  it('rejects a call with no flags, an unknown person, and a purged tombstone', async () => {
    const memberPath = `${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m9`;
    const store = fakeStore({ [memberPath]: member({ id: 'm9', name: 'Ghost', lifecycle: 'purged' }) });
    await expect(setParticipation(store, TEST_CTX, { memberId: 'm9' })).rejects.toThrow('nothing to update');
    await expect(setParticipation(fakeStore(), TEST_CTX, { memberId: 'nope', mayBeReviewee: false })).rejects.toThrow('no person found');
    await expect(setParticipation(store, TEST_CTX, { memberId: 'm9', mayBeReviewee: false })).rejects.toThrow('tombstone');
  });
});
