/**
 * Tool registration for the distributed MCP entry (REQ-MCP-001).
 *
 * Read-only tools always register; mutation tools only when
 * LOOPCLOSER_MCP_ENABLE_WRITES=1. The Firebase session is established
 * lazily on the first tool call and memoized per server instance, so a
 * server started without credentials never opens a browser during MCP
 * discovery and later calls reuse the signed-in session (the SDK refreshes
 * id tokens on demand).
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { establishSession, type SessionHandle } from '../auth/firebaseSession.js';
import type { ProjectId } from '../config.js';
import { MEMBER_TEAM_IDS_MAX, NOTEBOOK_SHORT_FIELD_MAX, NOTEBOOK_TEXT_FIELD_MAX, REVIEW360_INTRO_MAX, REVIEW_RATING_MAX, REVIEW_RATING_MIN_FLOOR, REVIEW_TARGET_MAX, REVIEWER_TARGET_MIN, REVIEW_TEMPLATE_QUESTIONS_MAX } from '../loopcloser/records.js';
import { notebookDocPath } from '../loopcloser/paths.js';
import { firestoreStore, resolveNotebookContext, type NotebookContext, type NotebookStore } from '../loopcloser/store.js';
import { createPerson, createTeam, getPerson, listRoster, setParticipation, setTeam } from './rosterTools.js';
import { ENTRIES_DEFAULT_LIMIT, ENTRIES_MAX_LIMIT, listPersonEntries } from './entryTools.js';
import { createQuestionSet, getQuestionSet, listQuestionSets, updateQuestionSet } from './questionSetTools.js';
import { assignReviewers, createCycle, getCycle, getCycleProgress, listAssignments, listCycles, setCycleScope } from './cycleTools.js';

export interface ToolDeps {
  project: ProjectId;
  mutationsEnabled: boolean;
  headless?: boolean;
  /** Test seam: overrides session + store construction. */
  buildStore?: () => Promise<{ store: NotebookStore; ctx: NotebookContext }>;
}

export function createDefaultBuildStore(project: ProjectId, headless?: boolean) {
  let sessionPromise: Promise<SessionHandle> | undefined;
  return async (): Promise<{ store: NotebookStore; ctx: NotebookContext }> => {
    // Memoize the session promise: one sign-in per server instance; a
    // rejected attempt is forgotten so the next call can retry.
    if (!sessionPromise) {
      sessionPromise = establishSession(project, { headless }).catch((err) => {
        sessionPromise = undefined;
        throw err;
      });
    }
    const session = await sessionPromise;
    const store = firestoreStore(session);
    const ctx = await resolveNotebookContext(store, session);
    return { store, ctx };
  };
}

function jsonResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text' as const, text: message }], isError: true as const };
}

/** Shown when the active generation changed between call start and write. */
const GENERATION_CHANGED_WARNING = 'the active notebook generation changed to {id} during this write; re-run the call to apply it to the current generation (re-resolve any team or question-set ids from list_roster / list_question_sets first, ids differ per generation)';
/**
 * Shown when the post-write generation check itself failed. The call has
 * already completed (written, or returned an existing record), so this must
 * surface as a warning, never as an error: an agent that retries a "failed"
 * create writes a second copy.
 */
const GENERATION_CHECK_FAILED_WARNING = 'the call completed, but the active notebook generation could not be re-checked afterwards; do not retry blindly: confirm the result with the matching list or get tool before retrying this call';

/**
 * Mutations run against the generation resolved at call start; if a backup
 * restore or another device publishes a new active generation meanwhile,
 * the write would land in a superseded generation. Re-check the header
 * afterwards and surface a warning so the agent can re-run the call. The
 * check runs after the write, so its own failure is downgraded to a
 * warning on the successful result.
 */
async function withStoreForMutation<T extends object>(
  getStore: () => Promise<{ store: NotebookStore; ctx: NotebookContext }>,
  fn: (store: NotebookStore, ctx: NotebookContext) => Promise<T>,
): Promise<T & { warning?: string }> {
  const { store, ctx } = await getStore();
  const result = await fn(store, ctx);
  const warning = await store.getDoc<{ activeGenerationId?: string }>(notebookDocPath(ctx.uid))
    .then((header) => (header?.activeGenerationId && header.activeGenerationId !== ctx.generationId
      ? GENERATION_CHANGED_WARNING.replace('{id}', header.activeGenerationId)
      : undefined))
    .catch(() => GENERATION_CHECK_FAILED_WARNING);
  return warning === undefined ? result : { ...result, warning };
}

const memberId = z.string().min(1);
const templateId = z.string().min(1);
const questionSchema = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1).max(NOTEBOOK_TEXT_FIELD_MAX),
  kind: z.enum(['free-text', 'rating']),
  ratingMax: z.number().int().min(2).max(REVIEW_RATING_MAX).optional(),
  ratingMin: z.number().int().min(REVIEW_RATING_MIN_FLOOR).optional(),
  clarificationRequired: z.boolean().optional(),
});

export function registerTools(server: McpServer, deps: ToolDeps): void {
  const getStore = deps.buildStore ?? createDefaultBuildStore(deps.project, deps.headless);

  server.tool('list_roster', 'List the team roster: people with teams, roles, and participation flags, plus the team id/name map', () =>
    getStore().then(({ store, ctx }) => listRoster(store, ctx)).then(jsonResult).catch(errorResult)
  );

  server.tool('get_person', 'Get one person by id: teams, role, participation flags', { memberId }, (args) =>
    getStore().then(({ store, ctx }) => getPerson(store, ctx, args.memberId)).then(jsonResult).catch(errorResult)
  );

  server.tool(
    'list_person_entries',
    `List a person's 1:1 meeting entries, newest first, with full content (optional inclusive from/to ISO dates, limit default ${ENTRIES_DEFAULT_LIMIT} max ${ENTRIES_MAX_LIMIT}); continue with before=oldestDateReturned, adding beforeEntryId=oldestEntryId when a warning reports a split date`,
    {
      memberId,
      from: z.string().min(1).optional(),
      to: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(ENTRIES_MAX_LIMIT).optional(),
      before: z.string().min(1).optional(),
      beforeEntryId: z.string().min(1).optional(),
    },
    (args) =>
      getStore().then(({ store, ctx }) => listPersonEntries(store, ctx, args)).then(jsonResult).catch(errorResult)
  );

  server.tool('list_question_sets', 'List 360 review question sets with id, name, origin, question count, approval', () =>
    getStore().then(({ store, ctx }) => listQuestionSets(store, ctx)).then(jsonResult).catch(errorResult)
  );

  server.tool('get_question_set', 'Get one 360 question set by id, including every question', { templateId }, (args) =>
    getStore().then(({ store, ctx }) => getQuestionSet(store, ctx, args.templateId)).then(jsonResult).catch(errorResult)
  );

  server.tool('list_cycles', 'List 360 review cycles with id, name, state, reviewer target', () =>
    getStore().then(({ store, ctx }) => listCycles(store, ctx)).then(jsonResult).catch(errorResult)
  );

  server.tool('get_cycle', 'Get one 360 review cycle: scope (reviewer target, team reviewer rules, question set mappings), reviewer intro, state, overrides', { cycleId: z.string().min(1) }, (args) =>
    getStore().then(({ store, ctx }) => getCycle(store, ctx, args.cycleId)).then(jsonResult).catch(errorResult)
  );

  server.tool('list_assignments', "List a 360 cycle's reviewer->reviewee assignments with delivery and response state", { cycleId: z.string().min(1) }, (args) =>
    getStore().then(({ store, ctx }) => listAssignments(store, ctx, args.cycleId)).then(jsonResult).catch(errorResult)
  );

  server.tool('get_cycle_progress', 'Derived 360 cycle progress: assignment delivery/response tallies, per-reviewer bundle mirrors, recorded responses', { cycleId: z.string().min(1) }, (args) =>
    getStore().then(({ store, ctx }) => getCycleProgress(store, ctx, args.cycleId)).then(jsonResult).catch(errorResult)
  );

  if (!deps.mutationsEnabled) return;

  server.tool(
    'set_team',
    `Replace a person's team membership with the given team ids (max ${MEMBER_TEAM_IDS_MAX}, first is primary); ids must come from list_roster`,
    { memberId, teamIds: z.array(z.string().min(1)).max(MEMBER_TEAM_IDS_MAX) },
    (args) =>
      withStoreForMutation(getStore, (store, ctx) => setTeam(store, ctx, args)).then(jsonResult).catch(errorResult)
  );

  server.tool(
    'create_team',
    'Create a team by name; if a team with that name already exists it is returned unchanged',
    { name: z.string().min(1).max(NOTEBOOK_SHORT_FIELD_MAX) },
    (args) =>
      withStoreForMutation(getStore, (store, ctx) => createTeam(store, ctx, args)).then(jsonResult).catch(errorResult)
  );

  server.tool(
    'create_person',
    `Create an active person (optional email, role, and team ids from list_roster; max ${MEMBER_TEAM_IDS_MAX} teams, first is primary)`,
    {
      name: z.string().min(1).max(NOTEBOOK_SHORT_FIELD_MAX),
      email: z.string().min(1).max(NOTEBOOK_SHORT_FIELD_MAX).optional(),
      role: z.string().min(1).max(NOTEBOOK_SHORT_FIELD_MAX).optional(),
      teamIds: z.array(z.string().min(1)).max(MEMBER_TEAM_IDS_MAX).optional(),
    },
    (args) =>
      withStoreForMutation(getStore, (store, ctx) => createPerson(store, ctx, args)).then(jsonResult).catch(errorResult)
  );

  server.tool(
    'set_participation',
    "Set a person's participation flags (reviewee, reviewer, development tracking); flags not passed keep their stored value",
    {
      memberId,
      mayBeReviewee: z.boolean().optional(),
      mayBeReviewer: z.boolean().optional(),
      trackDevelopment: z.boolean().optional(),
    },
    (args) =>
      withStoreForMutation(getStore, (store, ctx) => setParticipation(store, ctx, args)).then(jsonResult).catch(errorResult)
  );

  server.tool(
    'create_question_set',
    `Create a 360 review question set (max ${REVIEW_TEMPLATE_QUESTIONS_MAX} questions; rating questions need ratingMax 2..${REVIEW_RATING_MAX}); approve=true makes it reusable`,
    {
      name: z.string().min(1).max(NOTEBOOK_SHORT_FIELD_MAX),
      questions: z.array(questionSchema).min(1).max(REVIEW_TEMPLATE_QUESTIONS_MAX),
      approve: z.boolean().optional(),
    },
    (args) =>
      withStoreForMutation(getStore, (store, ctx) => createQuestionSet(store, ctx, args)).then(jsonResult).catch(errorResult)
  );

  server.tool(
    'create_cycle',
    'Create a 360 review cycle in draft state (name required; optional reviewer target, default question set id, and reviewer intro)',
    {
      name: z.string().min(1).max(NOTEBOOK_SHORT_FIELD_MAX),
      reviewerTarget: z.number().int().min(REVIEWER_TARGET_MIN).max(REVIEW_TARGET_MAX).optional(),
      defaultQuestionSetId: z.string().min(1).optional(),
      reviewerIntro: z.string().max(REVIEW360_INTRO_MAX).optional(),
    },
    (args) =>
      withStoreForMutation(getStore, (store, ctx) => createCycle(store, ctx, args)).then(jsonResult).catch(errorResult)
  );

  server.tool(
    'set_cycle_scope',
    'Set 360 draft-cycle scope: reviewer target, team-to-team reviewer rules, role question set mappings, per-reviewee question set overrides, default question set, reviewer intro (null or blank clears); draft cycles only',
    {
      cycleId: z.string().min(1),
      reviewerTarget: z.number().int().min(REVIEWER_TARGET_MIN).max(REVIEW_TARGET_MAX).optional(),
      teamReviewerRules: z.record(z.string().min(1), z.array(z.string().min(1))).optional(),
      roleQuestionSetMappings: z.record(z.string().min(1), z.string().min(1)).optional(),
      revieweeQuestionSetOverrides: z.record(z.string().min(1), z.string().min(1)).optional(),
      defaultQuestionSetId: z.string().min(1).optional(),
      reviewerIntro: z.string().max(REVIEW360_INTRO_MAX).nullable().optional(),
    },
    (args) =>
      withStoreForMutation(getStore, (store, ctx) => setCycleScope(store, ctx, args)).then(jsonResult).catch(errorResult)
  );

  server.tool(
    'assign_reviewers',
    'Write manual locked reviewer->reviewee pairs on a 360 DRAFT cycle (they survive the app re-solve; the solver itself stays in the app). Question snapshot comes from templateId or the cycle default',
    {
      cycleId: z.string().min(1),
      pairs: z.array(z.object({ reviewerMemberId: z.string().min(1), revieweeMemberId: z.string().min(1) })).min(1).max(400),
      templateId: z.string().min(1).optional(),
    },
    (args) =>
      withStoreForMutation(getStore, (store, ctx) => assignReviewers(store, ctx, args)).then(jsonResult).catch(errorResult)
  );

  server.tool(
    'update_question_set',
    'Update a 360 question set: rename, replace questions, or approve; unchanged fields stay as-is',
    {
      templateId,
      name: z.string().min(1).max(NOTEBOOK_SHORT_FIELD_MAX).optional(),
      questions: z.array(questionSchema).min(1).max(REVIEW_TEMPLATE_QUESTIONS_MAX).optional(),
      approve: z.boolean().optional(),
    },
    (args) =>
      withStoreForMutation(getStore, (store, ctx) => updateQuestionSet(store, ctx, args)).then(jsonResult).catch(errorResult)
  );
}
