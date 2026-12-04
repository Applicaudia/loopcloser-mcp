/** REQ-MCP-005: Question set tools. See docs/requirements.md. */
/** Question-set tool logic (SCN-MCP-004): validation before any write. */
import { fakeStore, TEST_CTX } from './fakeStore.js';
import { createQuestionSet, getQuestionSet, listQuestionSets, updateQuestionSet } from '../tools/questionSetTools.js';
import { McpValidationError } from '../loopcloser/validators.js';
import type { ReviewTemplateRecord } from '../loopcloser/records.js';
import { reviewTemplatesPath } from '../loopcloser/paths.js';

const freeText = (id: string, prompt: string) => ({ id, prompt, kind: 'free-text' as const });
const rating = (id: string, prompt: string, ratingMax: number) => ({ id, prompt, kind: 'rating' as const, ratingMax });
const existing = (): ReviewTemplateRecord => ({
  id: 'tpl_1',
  name: 'Old',
  origin: 'base',
  questions: [freeText('q1', 'old prompt')],
  createdAt: 1,
  updatedAt: 1,
});

describe('create_question_set (SCN-MCP-004)', () => {
  it('persists a valid set with app-matching id and origin', async () => {
    const store = fakeStore({});
    const created = await createQuestionSet(store, TEST_CTX, {
      name: 'Year-end',
      questions: [freeText('q1', 'What went well?'), rating('q2', 'Collaboration', 5)],
    });
    expect(created.id).toMatch(/^tpl_\d+_[0-9a-f]+$/);
    expect(created.origin).toBe('base');
    expect(created.approvedAt).toBeUndefined();
    const written = (store.dump())[`${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/${created.id}`] as ReviewTemplateRecord;
    expect(written.questions).toHaveLength(2);
    expect(written.questions[1]!.ratingMax).toBe(5);
  });

  it('approves when asked', async () => {
    const store = fakeStore({});
    const created = await createQuestionSet(store, TEST_CTX, { name: 'X', questions: [freeText('q1', 'p')], approve: true });
    expect(created.approvedAt).toBeDefined();
  });

  it('rejects an invalid rating question locally with no write', async () => {
    const store = fakeStore({});
    await expect(
      createQuestionSet(store, TEST_CTX, { name: 'Bad', questions: [{ id: 'q', prompt: 'p', kind: 'rating' }] })
    ).rejects.toBeInstanceOf(McpValidationError);
    expect(Object.keys(store.dump())).toHaveLength(0);
  });

  it('rejects ratingMax above the cap', async () => {
    const store = fakeStore({});
    await expect(
      createQuestionSet(store, TEST_CTX, { name: 'Bad', questions: [rating('q', 'p', 6)] })
    ).rejects.toThrow('between 2 and 5');
    expect(Object.keys(store.dump())).toHaveLength(0);
  });

  it('rejects free-text questions carrying rating fields', async () => {
    const store = fakeStore({});
    await expect(
      createQuestionSet(store, TEST_CTX, { name: 'Bad', questions: [{ id: 'q', prompt: 'p', kind: 'free-text', ratingMax: 3 }] })
    ).rejects.toThrow('must not carry ratingMax');
  });
});

describe('update_question_set', () => {


  it('replaces questions and renames; unchanged fields stay as read', async () => {
    const store = fakeStore({ [`${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/tpl_1`]: existing() });
    const updated = await updateQuestionSet(store, TEST_CTX, {
      templateId: 'tpl_1',
      name: 'New',
      questions: [rating('q1', 'impact', 4)],
    });
    expect(updated.name).toBe('New');
    expect(updated.questions[0]!.kind).toBe('rating');
    expect(updated.origin).toBe('base');
    expect(updated.createdAt).toBe(1);
  });

  it('approves exactly once (idempotent approval)', async () => {
    const path = `${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/tpl_1`;
    const approved = { ...existing(), approvedAt: 100 };
    const store = fakeStore({ [path]: approved });
    const updated = await updateQuestionSet(store, TEST_CTX, { templateId: 'tpl_1', approve: true });
    expect(updated.approvedAt).toBe(100);
  });

  it('unapproves an approved set when its content changes without approve (REQ-360-036 semantics)', async () => {
    const path = `${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/tpl_1`;
    const store = fakeStore({ [path]: { ...existing(), approvedAt: 100 } });
    const updated = await updateQuestionSet(store, TEST_CTX, { templateId: 'tpl_1', questions: [rating('q9', 'new', 4)] });
    expect(updated.approvedAt).toBeUndefined();
    const written = (store.dump())[path] as ReviewTemplateRecord & Record<string, unknown>;
    expect('approvedAt' in written).toBe(false);
    expect(written.questions[0]!.id).toBe('q9');
  });

  it('re-approves revised content in the same write when approve=true', async () => {
    const path = `${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/tpl_1`;
    const store = fakeStore({ [path]: { ...existing(), approvedAt: 100 } });
    const updated = await updateQuestionSet(store, TEST_CTX, { templateId: 'tpl_1', name: 'Revised', approve: true });
    expect(updated.approvedAt).toBeGreaterThan(100);
    const written = (store.dump())[path] as ReviewTemplateRecord;
    expect(written.name).toBe('Revised');
    expect(typeof written.approvedAt).toBe('number');
  });

  it('never rejects duplicate prompts silently: dedupe keeps the first', async () => {
    const store = fakeStore({});
    const created = await createQuestionSet(store, TEST_CTX, {
      name: 'Dupes',
      questions: [freeText('q1', 'Same prompt'), freeText('q2', 'Same prompt')],
    });
    expect(created.questions).toHaveLength(1);
  });

  it('tolerates duplicate question ids exactly like the app validator (upstream parity)', async () => {
    const store = fakeStore({});
    const created = await createQuestionSet(store, TEST_CTX, { name: 'Parity', questions: [freeText('q1', 'A'), freeText('q1', 'B')] });
    expect(created.questions.map((q) => q.id)).toEqual(['q1', 'q1']);
  });

  it('rejects no-op updates on an existing set', async () => {
    const path = `${reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId)}/tpl_1`;
    const store = fakeStore({ [path]: existing() });
    await expect(updateQuestionSet(store, TEST_CTX, { templateId: 'tpl_1' })).rejects.toThrow('nothing to update');
  });
});

describe('list/get', () => {
  it('lists summaries sorted by name and gets full sets', async () => {
    const base = reviewTemplatesPath(TEST_CTX.uid, TEST_CTX.generationId);
    const store = fakeStore({
      [`${base}/a`]: { ...existing(), id: 'a', name: 'Beta' },
      [`${base}/b`]: { ...existing(), id: 'b', name: 'Alpha' },
    });
    const summaries = await listQuestionSets(store, TEST_CTX);
    expect(summaries.map((s) => s.name)).toEqual(['Alpha', 'Beta']);
    expect(summaries[0]!.questionCount).toBe(1);
    const full = await getQuestionSet(store, TEST_CTX, 'b');
    expect(full.questions).toHaveLength(1);
    await expect(getQuestionSet(store, TEST_CTX, 'nope')).rejects.toBeInstanceOf(McpValidationError);
  });
});
