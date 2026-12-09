/** REQ-MCP-009: Person 1:1 entry listing (list_person_entries). See docs/requirements.md. */
/** list_person_entries unit coverage (SCN-MCP-011): bounds, ordering, pagination without gaps/duplicates, person guard, ink flag, limit and response-budget caps. */
import { fakeStore, TEST_CTX } from './fakeStore.js';
import { ENTRIES_DEFAULT_LIMIT, ENTRIES_MAX_LIMIT, listPersonEntries } from '../tools/entryTools.js';
import { McpValidationError } from '../loopcloser/validators.js';
import { NOTEBOOK_TEXT_FIELD_MAX, type MeetingEntryRecord, type MemberRecord } from '../loopcloser/records.js';
import { entriesPath, membersPath } from '../loopcloser/paths.js';

const member = (overrides: Partial<MemberRecord> & { id: string; name: string }): MemberRecord => ({
  lifecycle: 'active',
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

/** Raw seed builder: entryType is widened so note-entry seeds stay expressible. */
const entry = (overrides: Record<string, unknown> & { id: string; date: string }): MeetingEntryRecord =>
  ({
    memberId: 'm1',
    entryType: 'meeting',
    content: `content ${overrides.id}`,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }) as MeetingEntryRecord;

const entryDocPath = (id: string): string => `${entriesPath(TEST_CTX.uid, TEST_CTX.generationId)}/${id}`;

const storeWith = (entries: MeetingEntryRecord[]): ReturnType<typeof fakeStore> =>
  fakeStore({
    [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m1`]: member({ id: 'm1', name: 'Zed' }),
    ...Object.fromEntries(entries.map((e) => [entryDocPath(e.id), e])),
  });

const ids = (page: { entries: { id: string }[] }): string[] => page.entries.map((entry) => entry.id);

describe('list_person_entries', () => {
  it('returns only the person\'s meeting entries, newest first, with the exact output shape', async () => {
    const store = storeWith([
      entry({ id: 'e1', date: '2026-01-01' }),
      entry({ id: 'e3', date: '2026-01-03' }),
      entry({ id: 'e2', date: '2026-01-02' }),
      // Other member's entry and a note entry (page-id memberId, never a person) must not surface.
      entry({ id: 'e-other', date: '2026-01-05', memberId: 'm2' }),
      entry({ id: 'n1', date: '2026-01-06', entryType: 'note', memberId: 'page-abc' }),
    ]);
    const page = await listPersonEntries(store, TEST_CTX, { memberId: 'm1' });
    expect(ids(page)).toEqual(['e3', 'e2', 'e1']);
    expect(page.entries[0]).toEqual({ id: 'e3', date: '2026-01-03', entryType: 'meeting', content: 'content e3' });
    expect(page.hasMore).toBe(false);
    expect(page.oldestDateReturned).toBe('2026-01-01');
    expect(page.warning).toBeUndefined();
  });

  it('applies from/to as inclusive bounds and before as an exclusive upper bound', async () => {
    const store = storeWith([
      entry({ id: 'e1', date: '2026-01-01' }),
      entry({ id: 'e2', date: '2026-01-02' }),
      entry({ id: 'e3', date: '2026-01-03' }),
    ]);
    const windowed = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', from: '2026-01-01', to: '2026-01-02' });
    expect(ids(windowed)).toEqual(['e2', 'e1']);
    const beforeOnly = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', before: '2026-01-02' });
    expect(ids(beforeOnly)).toEqual(['e1']);
    const combined = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', from: '2026-01-02', to: '2026-01-03', before: '2026-01-03' });
    expect(ids(combined)).toEqual(['e2']);
  });

  it('paginates with limit + hasMore + before so continuation has no gaps or duplicates', async () => {
    const store = storeWith([
      entry({ id: 'e1', date: '2026-01-01' }),
      entry({ id: 'e2', date: '2026-01-02' }),
      entry({ id: 'e3', date: '2026-01-03' }),
      entry({ id: 'e4', date: '2026-01-04' }),
      entry({ id: 'e5', date: '2026-01-05' }),
    ]);
    const page1 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 2 });
    expect(ids(page1)).toEqual(['e5', 'e4']);
    expect(page1.hasMore).toBe(true);
    expect(page1.oldestDateReturned).toBe('2026-01-04');
    const page2 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 2, before: page1.oldestDateReturned! });
    expect(ids(page2)).toEqual(['e3', 'e2']);
    const page3 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 2, before: page2.oldestDateReturned! });
    expect(ids(page3)).toEqual(['e1']);
    expect(page3.hasMore).toBe(false);
    const all = [...page1.entries, ...page2.entries, ...page3.entries].map((entry) => entry.id);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toEqual(['e5', 'e4', 'e3', 'e2', 'e1']);
  });

  it('ends the page on a date-group boundary so same-date entries are neither skipped nor repeated', async () => {
    const store = storeWith([
      entry({ id: 'p1', date: '2026-01-03' }),
      entry({ id: 'q1', date: '2026-01-02' }),
      entry({ id: 'q2', date: '2026-01-02' }),
      entry({ id: 's1', date: '2026-01-01' }),
    ]);
    // The limit would split the 2026-01-02 group; the page shrinks to the previous boundary instead.
    const page1 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 2 });
    expect(ids(page1)).toEqual(['p1']);
    expect(page1.hasMore).toBe(true);
    expect(page1.oldestDateReturned).toBe('2026-01-03');
    const page2 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 2, before: page1.oldestDateReturned! });
    expect(ids(page2)).toEqual(['q1', 'q2']);
    const page3 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 2, before: page2.oldestDateReturned! });
    expect(ids(page3)).toEqual(['s1']);
    const all = [...page1.entries, ...page2.entries, ...page3.entries].map((entry) => entry.id);
    expect(all).toEqual(['p1', 'q1', 'q2', 's1']);
  });

  it('warns when the first date group alone exceeds the page; the id-refined cursor continues through the split date', async () => {
    const store = storeWith([
      entry({ id: 'x1', date: '2026-01-02' }),
      entry({ id: 'x2', date: '2026-01-02' }),
      entry({ id: 's1', date: '2026-01-01' }),
    ]);
    const split = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 1 });
    expect(ids(split)).toEqual(['x1']);
    expect(split.hasMore).toBe(true);
    expect(split.oldestDateReturned).toBe('2026-01-02');
    expect(split.oldestEntryId).toBe('x1');
    expect(split.warning).toContain('2026-01-02');
    expect(split.warning).toContain('beforeEntryId');
    // The id-refined cursor resumes exactly after the last returned entry: no gaps, no duplicates.
    const resumed = await listPersonEntries(store, TEST_CTX, {
      memberId: 'm1', limit: 1, before: split.oldestDateReturned!, beforeEntryId: split.oldestEntryId!,
    });
    expect(ids(resumed)).toEqual(['x2']);
    expect(resumed.hasMore).toBe(true);
    const tail = await listPersonEntries(store, TEST_CTX, {
      memberId: 'm1', limit: 1, before: resumed.oldestDateReturned!, beforeEntryId: resumed.oldestEntryId!,
    });
    expect(ids(tail)).toEqual(['s1']);
    expect(tail.hasMore).toBe(false);
    // The from/to recovery still reads the whole date when the group fits one page.
    const fullDate = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', from: '2026-01-02', to: '2026-01-02' });
    expect(ids(fullDate)).toEqual(['x1', 'x2']);
    expect(fullDate.hasMore).toBe(false);
    expect(fullDate.warning).toBeUndefined();
  });

  it('trims a budget cut inside a non-first date group back to the boundary and resumes through the split group', async () => {
    const big = 'a'.repeat(NOTEBOOK_TEXT_FIELD_MAX * 3);
    const store = storeWith([
      entry({ id: 'p1', date: '2026-01-03' }),
      entry({ id: 'q1', date: '2026-01-02', content: big }),
      entry({ id: 'q2', date: '2026-01-02', content: big }),
      entry({ id: 's1', date: '2026-01-01' }),
    ]);
    // The budget cut lands inside the 2026-01-02 group behind p1; the page ends on the p1 boundary.
    const page1 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1' });
    expect(ids(page1)).toEqual(['p1']);
    expect(page1.hasMore).toBe(true);
    expect(page1.warning).toBeUndefined();
    // Resuming on the split group cuts inside its FIRST group: warning + id-refined cursor.
    const page2 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', before: page1.oldestDateReturned! });
    expect(ids(page2)).toEqual(['q1']);
    expect(page2.hasMore).toBe(true);
    expect(page2.warning).toContain('beforeEntryId');
    const page3 = await listPersonEntries(store, TEST_CTX, {
      memberId: 'm1', before: page2.oldestDateReturned!, beforeEntryId: page2.oldestEntryId!,
    });
    expect(ids(page3)).toEqual(['q2', 's1']);
    expect(page3.hasMore).toBe(false);
    const all = [...page1.entries, ...page2.entries, ...page3.entries].map((entry) => entry.id);
    expect(all).toEqual(['p1', 'q1', 'q2', 's1']);
  });

  it('resumes with beforeEntryId inside a from/to window', async () => {
    const store = storeWith([
      entry({ id: 'x1', date: '2026-01-02' }),
      entry({ id: 'x2', date: '2026-01-02' }),
      entry({ id: 'x3', date: '2026-01-02' }),
      entry({ id: 's1', date: '2026-01-01' }),
    ]);
    const window = { memberId: 'm1', from: '2026-01-02', to: '2026-01-02' } as const;
    const page1 = await listPersonEntries(store, TEST_CTX, { ...window, limit: 1 });
    expect(ids(page1)).toEqual(['x1']);
    expect(page1.warning).toBeDefined();
    const page2 = await listPersonEntries(store, TEST_CTX, { ...window, limit: 1, before: page1.oldestDateReturned!, beforeEntryId: page1.oldestEntryId! });
    expect(ids(page2)).toEqual(['x2']);
    const page3 = await listPersonEntries(store, TEST_CTX, { ...window, limit: 1, before: page2.oldestDateReturned!, beforeEntryId: page2.oldestEntryId! });
    expect(ids(page3)).toEqual(['x3']);
    expect(page3.hasMore).toBe(false);
    // The window bounds keep the older date out of every page.
    const all = [...page1.entries, ...page2.entries, ...page3.entries].map((entry) => entry.id);
    expect(all).toEqual(['x1', 'x2', 'x3']);
  });

  it('treats timestamp-shaped stored dates as belonging to their day for from/to bounds', async () => {
    const store = storeWith([
      entry({ id: 'ts-before', date: '2026-11-29T18:30:00.000Z' }),
      entry({ id: 'ts-on-to-day', date: '2026-11-30T10:00:00.000Z' }),
      entry({ id: 'ts-after', date: '2026-12-01T09:00:00.000Z' }),
    ]);
    // The inclusive to boundary must include a timestamped entry ON the to day.
    const windowed = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', from: '2026-11-30', to: '2026-11-30' });
    expect(ids(windowed)).toEqual(['ts-on-to-day']);
    const upTo = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', to: '2026-11-30' });
    expect(ids(upTo)).toEqual(['ts-on-to-day', 'ts-before']);
    const bareBefore = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', before: '2026-11-30' });
    expect(ids(bareBefore)).toEqual(['ts-before']);
  });

  it('continues through timestamped pages with the verbatim cursor and resolves identical-timestamp collisions via beforeEntryId', async () => {
    const store = storeWith([
      entry({ id: 'x1', date: '2026-11-17T12:13:00.000Z' }),
      entry({ id: 'x2', date: '2026-11-17T12:13:00.000Z' }),
      entry({ id: 'ts-earlier', date: '2026-11-17T09:00:00.000Z' }),
      entry({ id: 's1', date: '2026-11-16' }),
    ]);
    // Distinct timestamps inside one day page gaplessly without a warning.
    const page1 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 2 });
    expect(ids(page1)).toEqual(['x1', 'x2']);
    expect(page1.hasMore).toBe(true);
    expect(page1.warning).toBeUndefined();
    expect(page1.oldestDateReturned).toBe('2026-11-17T12:13:00.000Z');
    const page2 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 2, before: page1.oldestDateReturned! });
    expect(ids(page2)).toEqual(['ts-earlier', 's1']);
    expect(page2.hasMore).toBe(false);
    // Identical timestamps are a raw collision: warning + id-refined resume.
    const head = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 1 });
    expect(ids(head)).toEqual(['x1']);
    expect(head.warning).toContain('beforeEntryId');
    const resumed = await listPersonEntries(store, TEST_CTX, {
      memberId: 'm1', limit: 1, before: head.oldestDateReturned!, beforeEntryId: head.oldestEntryId!,
    });
    expect(ids(resumed)).toEqual(['x2']);
    const tail = await listPersonEntries(store, TEST_CTX, {
      memberId: 'm1', limit: 2, before: resumed.oldestDateReturned!, beforeEntryId: resumed.oldestEntryId!,
    });
    expect(ids(tail)).toEqual(['ts-earlier', 's1']);
    const all = [...page1.entries, ...page2.entries].map((entry) => entry.id);
    expect(all).toEqual(['x1', 'x2', 'ts-earlier', 's1']);
  });

  it('rejects beforeEntryId without before', async () => {
    const store = storeWith([entry({ id: 'e1', date: '2026-01-01' })]);
    await expect(listPersonEntries(store, TEST_CTX, { memberId: 'm1', beforeEntryId: 'e1' })).rejects.toThrow('beforeEntryId requires before');
  });

  it('returns an entry larger than the whole response budget instead of stranding it behind an empty page', async () => {
    const huge = 'a'.repeat(NOTEBOOK_TEXT_FIELD_MAX * 4);
    const store = storeWith([
      entry({ id: 'big-1', date: '2026-01-02', content: huge }),
      entry({ id: 'e1', date: '2026-01-01' }),
    ]);
    const page1 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1' });
    expect(ids(page1)).toEqual(['big-1']);
    expect(page1.hasMore).toBe(true);
    expect(page1.oldestDateReturned).toBe('2026-01-02');
    const page2 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', before: page1.oldestDateReturned! });
    expect(ids(page2)).toEqual(['e1']);
    expect(page2.hasMore).toBe(false);
  });

  it('flags ink entries and returns them even with empty content', async () => {
    const store = storeWith([
      entry({ id: 'ink-1', date: '2026-01-02', ink: true, content: '' }),
      entry({ id: 'plain-1', date: '2026-01-01' }),
    ]);
    const page = await listPersonEntries(store, TEST_CTX, { memberId: 'm1' });
    expect(ids(page)).toEqual(['ink-1', 'plain-1']);
    expect(page.entries[0]?.ink).toBe(true);
    expect(page.entries[0]?.content).toBe('');
    expect('ink' in page.entries[1]!).toBe(false);
  });

  it('errors on unknown, non-person and purged member ids without leaking other data', async () => {
    await expect(listPersonEntries(fakeStore(), TEST_CTX, { memberId: 'nope' })).rejects.toBeInstanceOf(McpValidationError);
    await expect(listPersonEntries(fakeStore(), TEST_CTX, { memberId: 'nope' })).rejects.toThrow('no person found with id nope');
    // A notes-page id is never a person, so it resolves to the same typed error.
    const purgedStore = fakeStore({
      [`${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/m9`]: member({ id: 'm9', name: 'Ghost', lifecycle: 'purged' }),
    });
    await expect(listPersonEntries(purgedStore, TEST_CTX, { memberId: 'm9' })).rejects.toThrow('was deleted');
    await expect(listPersonEntries(fakeStore(), TEST_CTX, { memberId: 'm1/../other' })).rejects.toThrow('path separators');
  });

  it('enforces the limit cap and integer contract', async () => {
    const store = storeWith([entry({ id: 'e1', date: '2026-01-01' })]);
    await expect(listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 0 })).rejects.toBeInstanceOf(McpValidationError);
    await expect(listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: ENTRIES_MAX_LIMIT + 1 })).rejects.toThrow(`between 1 and ${ENTRIES_MAX_LIMIT}`);
    await expect(listPersonEntries(store, TEST_CTX, { memberId: 'm1', limit: 1.5 })).rejects.toBeInstanceOf(McpValidationError);
  });

  it('defaults the limit and caps the page at it', async () => {
    const entries = Array.from({ length: ENTRIES_DEFAULT_LIMIT + 2 }, (_, i) =>
      entry({ id: `e${i + 1}`, date: `2026-01-${String(i + 1).padStart(2, '0')}` }));
    const page = await listPersonEntries(storeWith(entries), TEST_CTX, { memberId: 'm1' });
    expect(page.entries).toHaveLength(ENTRIES_DEFAULT_LIMIT);
    expect(page.hasMore).toBe(true);
  });

  it('cuts the page at the response budget and continues without gaps', async () => {
    // Four rule-sized entries (content cap 20000): three fit under the budget, the fourth does not.
    const big = 'a'.repeat(NOTEBOOK_TEXT_FIELD_MAX);
    const store = storeWith([
      entry({ id: 'e1', date: '2026-01-01', content: big }),
      entry({ id: 'e2', date: '2026-01-02', content: big }),
      entry({ id: 'e3', date: '2026-01-03', content: big }),
      entry({ id: 'e4', date: '2026-01-04', content: big }),
    ]);
    const page1 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1' });
    expect(ids(page1)).toEqual(['e4', 'e3', 'e2']);
    expect(page1.hasMore).toBe(true);
    expect(page1.oldestDateReturned).toBe('2026-01-02');
    const page2 = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', before: page1.oldestDateReturned! });
    expect(ids(page2)).toEqual(['e1']);
    expect(page2.hasMore).toBe(false);
  });

  it('rejects invalid or contradictory date bounds', async () => {
    const store = storeWith([]);
    await expect(listPersonEntries(store, TEST_CTX, { memberId: 'm1', from: '2026-1-1' })).rejects.toThrow('ISO date');
    await expect(listPersonEntries(store, TEST_CTX, { memberId: 'm1', to: '20260101' })).rejects.toThrow('ISO date');
    await expect(listPersonEntries(store, TEST_CTX, { memberId: 'm1', before: '01-02' })).rejects.toThrow('ISO date');
    await expect(listPersonEntries(store, TEST_CTX, { memberId: 'm1', from: '2026-01-03', to: '2026-01-02' })).rejects.toThrow('from must not be after to');
  });

  it('returns an empty page without a cursor when nothing matches', async () => {
    const store = storeWith([entry({ id: 'e1', date: '2026-01-01' })]);
    const page = await listPersonEntries(store, TEST_CTX, { memberId: 'm1', from: '2027-01-01' });
    expect(page.entries).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.oldestDateReturned).toBe(null);
    expect(page.oldestEntryId).toBe(null);
    expect(page.warning).toBeUndefined();
  });
});
