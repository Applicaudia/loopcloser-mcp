/** REQ-MCP-004: Roster tools. See docs/requirements.md. */
/** Roster tool logic (SCN-MCP-003): reads + set_team invariant. */
import { fakeStore, TEST_CTX } from './fakeStore.js';
import { getPerson, listRoster, setTeam } from '../tools/rosterTools.js';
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
