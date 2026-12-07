/** Cycle tool logic (SCN-MCP-005 groundwork): reads + draft mutations. */
import { fakeStore, TEST_CTX } from './fakeStore.js';
import { assignReviewers, createCycle, getCycle, getCycleProgress, listAssignments, listCycles, setCycleScope } from '../tools/cycleTools.js';
import { McpValidationError } from '../loopcloser/validators.js';
import { REVIEW360_INTRO_MAX, REVIEWEE_QUESTION_SET_OVERRIDES_MAX_ENTRIES } from '../loopcloser/records.js';
import type { ReviewAssignmentRecord, ReviewCycleRecord, ReviewTemplateRecord } from '../loopcloser/records.js';
import { membersPath, reviewAssignmentsPath, reviewCyclesPath, reviewResponsesPath, reviewTemplatesPath, teamsPath } from '../loopcloser/paths.js';

const cycle = (overrides: Partial<ReviewCycleRecord> & { id: string }): ReviewCycleRecord => ({
  name: 'Cycle',
  state: 'draft',
  revieweeOverrides: [],
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const template = (id: string): ReviewTemplateRecord => ({
  id,
  name: 'Set',
  origin: 'base',
  questions: [{ id: 'q1', prompt: 'Impact?', kind: 'rating', ratingMax: 4 }],
  approvedAt: 1,
  createdAt: 1,
  updatedAt: 1,
});

const member = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: id,
  lifecycle: 'active',
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const memberSeed = () => {
  const base = membersPath(TEST_CTX.uid, TEST_CTX.generationId);
  return {
    [`${base}/r1`]: member('r1'),
    [`${base}/r2`]: member('r2'),
    [`${base}/e1`]: member('e1', { role: 'Engineer' }),
  };
};

describe('cycle reads', () => {
  it('lists cycles newest-id first and gets one by id', async () => {
    const base = reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId);
    const store = fakeStore({
      [`${base}/c2`]: cycle({ id: 'c2' }),
      [`${base}/c1`]: cycle({ id: 'c1', state: 'collecting', reviewerTarget: 3, reviewerIntro: 'Please be candid.' }),
    });
    const summaries = await listCycles(store, TEST_CTX);
    expect(summaries.map((c) => c.id)).toEqual(['c2', 'c1']);
    expect(summaries[0]!.reviewerIntro).toBeUndefined();
    expect(summaries[1]!.state).toBe('collecting');
    expect(summaries[1]!.reviewerIntro).toBe('Please be candid.');
    const full = await getCycle(store, TEST_CTX, 'c1');
    expect(full.reviewerTarget).toBe(3);
    expect(full.reviewerIntro).toBe('Please be candid.');
    await expect(getCycle(store, TEST_CTX, 'nope')).rejects.toBeInstanceOf(McpValidationError);
  });

  it('derives progress from assignments, bundle mirrors, and recorded responses (SCN-MCP-005)', async () => {
    const base = reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId);
    const assignments = reviewAssignmentsPath(TEST_CTX.uid, TEST_CTX.generationId, 'c1');
    const store = fakeStore({
      [`${base}/c1`]: cycle({ id: 'c1', state: 'collecting' }),
      [`${assignments}/a1`]: { id: 'a1', cycleId: 'c1', reviewerMemberId: 'r1', revieweeMemberId: 'e1', locked: false, delivery: 'sent', response: 'complete', questions: [{}], createdAt: 1, updatedAt: 1 },
      [`${assignments}/a2`]: { id: 'a2', cycleId: 'c1', reviewerMemberId: 'r2', revieweeMemberId: 'e1', locked: false, delivery: 'not-sent', response: 'not-started', questions: [{}], createdAt: 1, updatedAt: 1 },
      [`${base}/c1/bundles/r1`]: { reviewerMemberId: 'r1', emailStatus: 'sent', state: 'active' },
      [`${reviewResponsesPath(TEST_CTX.uid, TEST_CTX.generationId, 'c1')}/a1`]: { id: 'a1' },
    });
    const progress = await getCycleProgress(store, TEST_CTX, 'c1');
    expect(progress.assignments.total).toBe(2);
    expect(progress.assignments.byDelivery).toEqual({ sent: 1, 'not-sent': 1 });
    expect(progress.assignments.byResponse).toEqual({ complete: 1, 'not-started': 1 });
    expect(progress.bundles).toEqual([{ reviewerMemberId: 'r1', emailStatus: 'sent', state: 'active' }]);
    expect(progress.responsesRecorded).toBe(1);
  });

  it('lists assignments as summaries', async () => {
    const assignments = reviewAssignmentsPath(TEST_CTX.uid, TEST_CTX.generationId, 'c1');
    const store = fakeStore({
      [`${reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId)}/c1`]: cycle({ id: 'c1' }),
      [`${assignments}/a1`]: { id: 'a1', cycleId: 'c1', reviewerMemberId: 'r2', revieweeMemberId: 'e1', locked: true, origin: 'manual', delivery: 'not-sent', response: 'not-started', questions: [{}], createdAt: 1, updatedAt: 1 },
    });
    const list = await listAssignments(store, TEST_CTX, 'c1');
    expect(list).toEqual([{ id: 'a1', reviewerMemberId: 'r2', revieweeMemberId: 'e1', delivery: 'not-sent', response: 'not-started', locked: true, origin: 'manual' }]);
  });
});

describe('create_cycle', () => {
  it('creates a draft with entropy id and validates the default template', async () => {
    const base = reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId);
    const store = fakeStore({ [`${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/tpl_1`]: template('tpl_1') });
    const created = await createCycle(store, TEST_CTX, { name: 'Year-end 360', reviewerTarget: 3, defaultQuestionSetId: 'tpl_1' });
    expect(created.id).toMatch(/^cycle_\d+_[0-9a-f]+$/);
    expect(created.state).toBe('draft');
    expect(created.revieweeOverrides).toEqual([]);
    const written = (store.dump())[`${base}/${created.id}`] as ReviewCycleRecord;
    expect(written.reviewerTarget).toBe(3);
  });

  it('rejects an unknown default question set before writing', async () => {
    const store = fakeStore({});
    await expect(createCycle(store, TEST_CTX, { name: 'X', defaultQuestionSetId: 'ghost' })).rejects.toThrow('no question set found');
    expect(Object.keys(store.dump())).toHaveLength(0);
  });

  it('stores trimmed reviewerIntro, omits blank intro, and rejects over-cap intro', async () => {
    const base = reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId);
    const store = fakeStore({});
    const withIntro = await createCycle(store, TEST_CTX, { name: 'H1 360', reviewerIntro: '  Share specific examples.  ' });
    expect(withIntro.reviewerIntro).toBe('Share specific examples.');
    expect((store.dump()[`${base}/${withIntro.id}`] as ReviewCycleRecord).reviewerIntro).toBe('Share specific examples.');

    const withBlank = await createCycle(store, TEST_CTX, { name: 'H2 360', reviewerIntro: '   \n\t  ' });
    expect(withBlank.reviewerIntro).toBeUndefined();
    expect('reviewerIntro' in (store.dump()[`${base}/${withBlank.id}`] as ReviewCycleRecord)).toBe(false);

    await expect(
      createCycle(store, TEST_CTX, { name: 'Too Long', reviewerIntro: 'a'.repeat(REVIEW360_INTRO_MAX + 1) })
    ).rejects.toThrow(`exceeds the ${REVIEW360_INTRO_MAX}-character cap`);
    expect(Object.keys(store.dump())).toHaveLength(2);
  });
});

describe('set_cycle_scope', () => {
  it('patches scope fields on a draft cycle', async () => {
    const path = `${reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId)}/c1`;
    const teamBase = teamsPath(TEST_CTX.uid, TEST_CTX.generationId);
    const store = fakeStore({
      [path]: cycle({ id: 'c1' }),
      ...memberSeed(),
      [`${teamBase}/t1`]: { id: 't1', name: 'Platform', createdAt: 1, updatedAt: 1 },
      [`${teamBase}/t2`]: { id: 't2', name: 'Apps', createdAt: 1, updatedAt: 1 },
      [`${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/tpl_1`]: template('tpl_1'),
    });
    const updated = await setCycleScope(store, TEST_CTX, {
      cycleId: 'c1',
      reviewerTarget: 5,
      teamReviewerRules: { t1: ['t1', 't2'] },
      roleQuestionSetMappings: { engineering: 'tpl_1' },
      defaultQuestionSetId: 'tpl_1',
    });
    expect(updated.reviewerTarget).toBe(5);
    expect(updated.teamReviewerRules).toEqual({ t1: ['t1', 't2'] });
    const written = (store.dump())[path] as ReviewCycleRecord;
    expect(written.reviewerTarget).toBe(5);
  });

  it('refuses launched cycles', async () => {
    const path = `${reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId)}/c1`;
    const store = fakeStore({ [path]: cycle({ id: 'c1', state: 'launched' }) });
    await expect(setCycleScope(store, TEST_CTX, { cycleId: 'c1', reviewerTarget: 3 })).rejects.toThrow('draft cycles');
  });

  it('refuses unknown templates in mappings', async () => {
    const path = `${reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId)}/c1`;
    const store = fakeStore({ [path]: cycle({ id: 'c1' }) });
    await expect(setCycleScope(store, TEST_CTX, { cycleId: 'c1', roleQuestionSetMappings: { eng: 'ghost' } })).rejects.toThrow('no question set found');
  });

  it('patches per-reviewee question set overrides with approval checks (REQ-360-044 parity)', async () => {
    const path = `${reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId)}/c1`;
    const store = fakeStore({
      [path]: cycle({ id: 'c1' }),
      [`${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/tpl_1`]: template('tpl_1'),
    });
    const updated = await setCycleScope(store, TEST_CTX, {
      cycleId: 'c1',
      revieweeQuestionSetOverrides: { e1: ' tpl_1 ' },
    });
    expect(updated.revieweeQuestionSetOverrides).toEqual({ e1: 'tpl_1' });
    const written = (store.dump())[path] as ReviewCycleRecord;
    expect(written.revieweeQuestionSetOverrides).toEqual({ e1: 'tpl_1' });
  });

  it('refuses unapproved templates in per-reviewee overrides', async () => {
    const path = `${reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId)}/c1`;
    const store = fakeStore({
      [path]: cycle({ id: 'c1' }),
      [`${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/tpl_draft`]: { ...template('tpl_draft'), approvedAt: undefined },
    });
    await expect(setCycleScope(store, TEST_CTX, { cycleId: 'c1', revieweeQuestionSetOverrides: { e1: 'tpl_draft' } })).rejects.toThrow('not approved');
  });

  it('rejects per-reviewee overrides above the map-entry cap', async () => {
    const path = `${reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId)}/c1`;
    const store = fakeStore({ [path]: cycle({ id: 'c1' }) });
    const oversized: Record<string, string> = {};
    for (let i = 0; i < REVIEWEE_QUESTION_SET_OVERRIDES_MAX_ENTRIES + 1; i++) oversized[`m${i}`] = 'tpl_1';
    await expect(setCycleScope(store, TEST_CTX, { cycleId: 'c1', revieweeQuestionSetOverrides: oversized })).rejects.toThrow('capped at 200');
  });

  it('sets, preserves, clears (null or blank), and caps reviewerIntro', async () => {
    const path = `${reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId)}/c1`;
    const store = fakeStore({ [path]: cycle({ id: 'c1' }) });

    const setRes = await setCycleScope(store, TEST_CTX, { cycleId: 'c1', reviewerIntro: '  Focus on Q3 impact.  ' });
    expect(setRes.reviewerIntro).toBe('Focus on Q3 impact.');
    expect((store.dump()[path] as ReviewCycleRecord).reviewerIntro).toBe('Focus on Q3 impact.');

    // Omitting reviewerIntro preserves the existing value.
    const keepRes = await setCycleScope(store, TEST_CTX, { cycleId: 'c1', reviewerTarget: 4 });
    expect(keepRes.reviewerIntro).toBe('Focus on Q3 impact.');
    expect((store.dump()[path] as ReviewCycleRecord).reviewerIntro).toBe('Focus on Q3 impact.');

    // Passing null clears reviewerIntro.
    const clearNullRes = await setCycleScope(store, TEST_CTX, { cycleId: 'c1', reviewerIntro: null });
    expect(clearNullRes.reviewerIntro).toBeUndefined();
    expect('reviewerIntro' in (store.dump()[path] as ReviewCycleRecord)).toBe(false);

    // Passing whitespace-only also clears reviewerIntro.
    await setCycleScope(store, TEST_CTX, { cycleId: 'c1', reviewerIntro: 'Temporary intro' });
    const clearBlankRes = await setCycleScope(store, TEST_CTX, { cycleId: 'c1', reviewerIntro: '   ' });
    expect(clearBlankRes.reviewerIntro).toBeUndefined();
    expect('reviewerIntro' in (store.dump()[path] as ReviewCycleRecord)).toBe(false);

    // Over-cap string fails validation before writing.
    await expect(
      setCycleScope(store, TEST_CTX, { cycleId: 'c1', reviewerIntro: 'x'.repeat(REVIEW360_INTRO_MAX + 1) })
    ).rejects.toThrow(`exceeds the ${REVIEW360_INTRO_MAX}-character cap`);
  });
});

describe('assign_reviewers', () => {
  const setup = () => {
    const assignments = reviewAssignmentsPath(TEST_CTX.uid, TEST_CTX.generationId, 'c1');
    const store = fakeStore({
      [`${reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId)}/c1`]: cycle({ id: 'c1', defaultQuestionSetId: 'tpl_1' }),
      ...memberSeed(),
      [`${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/tpl_1`]: template('tpl_1'),
    });
    return { store, assignments };
  };

  it('creates locked manual assignments with a question snapshot', async () => {
    const { store, assignments } = setup();
    const result = await assignReviewers(store, TEST_CTX, {
      cycleId: 'c1',
      pairs: [{ reviewerMemberId: 'r1', revieweeMemberId: 'e1' }, { reviewerMemberId: 'r2', revieweeMemberId: 'e1' }],
    });
    expect(result.created).toHaveLength(2);
    expect(result.created[0]!.origin).toBe('manual');
    expect(result.created[0]!.locked).toBe(true);
    const written = Object.entries(store.dump())
      .filter(([key]) => key.startsWith(`${assignments}/`))
      .map(([, value]) => value as ReviewAssignmentRecord);
    expect(written).toHaveLength(2);
    expect(written[0]!.questions[0]!.prompt).toBe('Impact?');
    expect(written[0]!.cycleId).toBe('c1');
  });

  it('rejects a pair that already exists', async () => {
    const { store, assignments } = setup();
    await assignReviewers(store, TEST_CTX, { cycleId: 'c1', pairs: [{ reviewerMemberId: 'r1', revieweeMemberId: 'e1' }] });
    await expect(
      assignReviewers(store, TEST_CTX, { cycleId: 'c1', pairs: [{ reviewerMemberId: 'r1', revieweeMemberId: 'e1' }] })
    ).rejects.toThrow('already exists');
    expect(Object.keys(store.dump()).filter((key) => key.startsWith(`${assignments}/`))).toHaveLength(1);
  });

  it('refuses launched cycles', async () => {
    const base = reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId);
    const launched = fakeStore({ [`${base}/c1`]: cycle({ id: 'c1', state: 'launched' }) });
    await expect(
      assignReviewers(launched, TEST_CTX, { cycleId: 'c1', pairs: [{ reviewerMemberId: 'r1', revieweeMemberId: 'e1' }] })
    ).rejects.toThrow('draft cycles');
  });

  it('falls back to the base starter questions when no snapshot source exists (upstream parity)', async () => {
    const base = reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId);
    const assignments = reviewAssignmentsPath(TEST_CTX.uid, TEST_CTX.generationId, 'c1');
    const noSnapshot = fakeStore({ [`${base}/c1`]: cycle({ id: 'c1' }), ...memberSeed() });
    const result = await assignReviewers(noSnapshot, TEST_CTX, { cycleId: 'c1', pairs: [{ reviewerMemberId: 'r1', revieweeMemberId: 'e1' }] });
    const written = (noSnapshot.dump())[`${assignments}/${result.created[0]!.id}`] as ReviewAssignmentRecord;
    expect(written.questions.map((question) => question.id)).toEqual(['base-strengths', 'base-growth', 'base-collaboration', 'base-context']);
  });

  it('refuses path-traversal member ids in pairs', async () => {
    const { store } = setup();
    await expect(
      assignReviewers(store, TEST_CTX, { cycleId: 'c1', pairs: [{ reviewerMemberId: 'r1/x', revieweeMemberId: 'e1' }] })
    ).rejects.toThrow('path separators');
  });

  it('refuses self-reviews, unknown members, and flag-ineligible members', async () => {
    const { store } = setup();
    await expect(
      assignReviewers(store, TEST_CTX, { cycleId: 'c1', pairs: [{ reviewerMemberId: 'e1', revieweeMemberId: 'e1' }] })
    ).rejects.toThrow('self-review refused');
    await expect(
      assignReviewers(store, TEST_CTX, { cycleId: 'c1', pairs: [{ reviewerMemberId: 'ghost', revieweeMemberId: 'e1' }] })
    ).rejects.toThrow('no person found');
    const base = membersPath(TEST_CTX.uid, TEST_CTX.generationId);
    await store.setDoc(`${base}/r3`, member('r3', { mayBeReviewer: false }));
    await expect(
      assignReviewers(store, TEST_CTX, { cycleId: 'c1', pairs: [{ reviewerMemberId: 'r3', revieweeMemberId: 'e1' }] })
    ).rejects.toThrow('not eligible');
  });

  it('resolves the snapshot from roleQuestionSetMappings by reviewee role', async () => {
    const { store, assignments } = setup();
    const base = reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId);
    await store.setDoc(`${base}/c1`, cycle({ id: 'c1', roleQuestionSetMappings: { engineer: 'tpl_1' } }));
    const result = await assignReviewers(store, TEST_CTX, { cycleId: 'c1', pairs: [{ reviewerMemberId: 'r1', revieweeMemberId: 'e1' }] });
    expect(result.created).toHaveLength(1);
    const written = (store.dump())[`${assignments}/${result.created[0]!.id}`] as ReviewAssignmentRecord;
    expect(written.questions[0]!.id).toBe('q1');
  });

  it('refuses an unapproved snapshot template', async () => {
    const base = reviewCyclesPath(TEST_CTX.uid, TEST_CTX.generationId);
    const templates = reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId);
    const unapproved = { ...template('tpl_2'), approvedAt: undefined };
    const store = fakeStore({
      [`${base}/c1`]: cycle({ id: 'c1', defaultQuestionSetId: 'tpl_2' }),
      ...memberSeed(),
      [`${templates}/tpl_2`]: unapproved,
    });
    await expect(
      assignReviewers(store, TEST_CTX, { cycleId: 'c1', pairs: [{ reviewerMemberId: 'r1', revieweeMemberId: 'e1' }] })
    ).rejects.toThrow('not approved yet');
  });
});
