/** REQ-MCP-009: Person 1:1 entry listing (list_person_entries). See docs/requirements.md. */
/**
 * list_person_entries (REQ-MCP-009): read-only listing of a person's 1:1
 * meeting entries, newest first, full content included. The store seam is
 * doc-based, so filtering, sorting and paging happen here over the caller's
 * own generation entries collection (the rule-visible read scope).
 *
 * Pagination: the primary cursor is the date-only `before` bound (exclusive),
 * and pages end on a date-group boundary so a date-only continuation neither
 * skips nor repeats same-date entries. Stored entry dates come in both bare
 * YYYY-MM-DD and full ISO timestamp shapes (prod-verified), so day-granular
 * from/to bounds and bare-date before cursors compare the day prefix, while
 * the verbatim continuation cursor keeps raw timestamp precision. When the
 * FIRST date group alone exceeds the page (limit or response budget), no
 * date-only cursor can continue within that date, so the result also carries
 * `oldestEntryId` and a warning: passing before=<oldestDateReturned> together
 * with beforeEntryId=<oldestEntryId> resumes exactly after the last returned
 * entry, keeping every entry reachable.
 *
 * The response budget is a soft cap: the FIRST entry of a page is returned
 * even when it alone exceeds it, because an empty page with no cursor would
 * strand that entry and everything older behind it.
 *
 * Ink entries are flagged (ink: true) and returned even with empty content:
 * their history lives in ink pages, so an empty markdown body is not a
 * reason to drop the row. Nothing else is dropped either: an entry row
 * records that a 1:1 happened on that date even when the manager wrote
 * nothing.
 */
import { Buffer } from 'node:buffer';
import { ENTRY_TYPE_MEETING, NOTEBOOK_SHORT_FIELD_MAX, type MeetingEntryRecord, type MemberRecord } from '../loopcloser/records.js';
import { entriesPath, membersPath } from '../loopcloser/paths.js';
import { McpValidationError, requireSafeId, requires } from '../loopcloser/validators.js';
import type { NotebookContext, NotebookStore } from '../loopcloser/store.js';

/** Default page size: keeps ordinary pages small without a cursor. */
export const ENTRIES_DEFAULT_LIMIT = 20;
/** Hard input cap; the response budget below cuts earlier when content is large. */
export const ENTRIES_MAX_LIMIT = 100;

/** Bare YYYY-MM-DD shape for caller-supplied bounds and cursors (stored dates may also be full ISO timestamps). */
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/** Full ISO timestamp prefix (e.g. 2026-11-17T12:13:00.000Z): accepted for the verbatim continuation cursor. */
const ISO_TIMESTAMP_PREFIX_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/**
 * Caller-supplied date value. from/to bounds are day-granular (bare dates);
 * the before cursor additionally accepts the verbatim oldestDateReturned
 * shape, which in prod notebooks is a full ISO timestamp. The length cap
 * mirrors the rules cap on stored date strings.
 */
function requireOptionalDate(value: string | undefined, label: string, allowTimestamp: boolean): string | undefined {
  if (value === undefined) return undefined;
  const valid = ISO_DATE_PATTERN.test(value)
    || (allowTimestamp && value.length <= NOTEBOOK_SHORT_FIELD_MAX && ISO_TIMESTAMP_PREFIX_PATTERN.test(value));
  requires(valid, `${label} must be an ISO date string (YYYY-MM-DD) or the verbatim oldestDateReturned`);
  return value;
}

/**
 * MCP text-content budget (64 KiB) with a reserve for the JSON envelope
 * (entries/hasMore/oldest* keys, array commas, escaping growth).
 */
const MCP_TEXT_BUDGET_BYTES = 64 * 1024;
const RESPONSE_ENVELOPE_RESERVE_BYTES = 1024;

/**
 * Day prefix of a stored entry date. Prod notebooks store BOTH shapes (the
 * app schema documents bare YYYY-MM-DD, real records carry full ISO
 * timestamps like 2026-11-17T12:13:00.000Z), so day-granular bounds compare
 * the prefix while the continuation cursor keeps raw precision.
 */
const entryDay = (date: string): string => date.slice(0, 10);

/** Shown when the page had to split the FIRST date group: only the id-refined cursor can continue within one date. */
const SPLIT_DATE_GROUP_WARNING =
  'several entries share the date {date} and together exceed one page; a date-only before cursor would skip the rest of that date; to continue through it, call again with before "{date}" and beforeEntryId "{id}"';

export interface ListPersonEntriesArgs {
  memberId: string;
  /** Inclusive lower ISO-date bound. */
  from?: string;
  /** Inclusive upper ISO-date bound. */
  to?: string;
  limit?: number;
  /** Exclusive upper ISO-date bound (continuation cursor). */
  before?: string;
  /** Id of the last entry returned on the previous page; with `before`, resumes inside the before date. */
  beforeEntryId?: string;
}

export interface PersonEntrySummary {
  id: string;
  date: string;
  entryType: 'meeting';
  /** Present only when the entry has ink pages (read-model hint). */
  ink?: true;
  content: string;
}

export interface PersonEntryPage {
  entries: PersonEntrySummary[];
  hasMore: boolean;
  /** ISO date of the last returned entry, for use as `before`; null when nothing was returned. */
  oldestDateReturned: string | null;
  /** Id of the last returned entry, for use as `beforeEntryId`; null when nothing was returned. */
  oldestEntryId: string | null;
  /** Present only when the page had to split one date group (see SPLIT_DATE_GROUP_WARNING). */
  warning?: string;
}

/** Newest first; the id tiebreak keeps same-date pages deterministic across calls. */
const newestFirst = (a: MeetingEntryRecord, b: MeetingEntryRecord): number =>
  b.date.localeCompare(a.date) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Person guard with get_person semantics: unknown ids (which includes
 * non-person ids such as notes-page ids) and purged tombstones are typed
 * errors, never an empty page that an agent could mistake for real history.
 */
async function requireExistingPerson(store: NotebookStore, ctx: NotebookContext, memberId: string): Promise<void> {
  const member = await store.getDoc<MemberRecord>(`${membersPath(ctx.uid, ctx.generationId)}/${memberId}`);
  if (!member) throw new McpValidationError(`no person found with id ${memberId}`);
  if (member.lifecycle === 'purged') {
    throw new McpValidationError(`person ${memberId} was deleted`);
  }
}

function toSummary(entry: MeetingEntryRecord): PersonEntrySummary {
  return {
    id: entry.id,
    date: entry.date,
    entryType: entry.entryType,
    ...(entry.ink === true ? { ink: true as const } : {}),
    content: entry.content,
  };
}

/**
 * Trim the page back to a date-group boundary so a date-only continuation
 * with before=<oldestDateReturned> neither skips nor repeats same-date
 * entries. When the cut fell inside the FIRST date group there is no earlier
 * boundary to fall back to: the page keeps its split of that group and the
 * caller gets the split-group warning (the id-refined cursor continues).
 */
function cutToGroupBoundary(page: PersonEntrySummary[], matched: MeetingEntryRecord[]): PersonEntrySummary[] {
  if (page.length === 0) return page;
  const nextEntry = matched[page.length];
  const lastDate = page[page.length - 1]!.date;
  if (nextEntry === undefined || nextEntry.date !== lastDate) return page;
  const groupStart = page.findIndex((entry) => entry.date === lastDate);
  return groupStart > 0 ? page.slice(0, groupStart) : page;
}

export async function listPersonEntries(
  store: NotebookStore,
  ctx: NotebookContext,
  args: ListPersonEntriesArgs,
): Promise<PersonEntryPage> {
  requireSafeId(args.memberId, 'memberId');
  const from = requireOptionalDate(args.from, 'from', false);
  const to = requireOptionalDate(args.to, 'to', false);
  const before = requireOptionalDate(args.before, 'before', true);
  if (args.beforeEntryId !== undefined) {
    requireSafeId(args.beforeEntryId, 'beforeEntryId');
    requires(before !== undefined, 'beforeEntryId requires before');
  }
  const beforeEntryId = args.beforeEntryId;
  const limit = args.limit ?? ENTRIES_DEFAULT_LIMIT;
  requires(
    Number.isInteger(limit) && limit >= 1 && limit <= ENTRIES_MAX_LIMIT,
    `limit must be an integer between 1 and ${ENTRIES_MAX_LIMIT}`,
  );
  requires(from === undefined || to === undefined || from <= to, 'from must not be after to');

  await requireExistingPerson(store, ctx, args.memberId);
  const allEntries = await store.listDocs<MeetingEntryRecord>(entriesPath(ctx.uid, ctx.generationId));
  // `before` is an exclusive bound with two shapes: a bare YYYY-MM-DD
  // excludes the whole day (callers pass the day after their window), while
  // a verbatim continuation cursor (oldestDateReturned, possibly a full ISO
  // timestamp) compares raw strings, refined by beforeEntryId within the
  // exact same stored date string so the cursor resumes mid-date without
  // duplicates.
  const isAfterCursor = (entry: MeetingEntryRecord): boolean => {
    if (before === undefined) return false;
    if (beforeEntryId === undefined && ISO_DATE_PATTERN.test(before)) {
      return entryDay(entry.date) >= before;
    }
    if (entry.date > before) return true;
    if (entry.date < before) return false;
    // date === before: the exclusive bound excludes the whole date class
    // unless the id-refined cursor resumes inside it (ids above the last returned id stay).
    return beforeEntryId === undefined || entry.id <= beforeEntryId;
  };
  const inBounds = (entry: MeetingEntryRecord): boolean =>
    entry.entryType === ENTRY_TYPE_MEETING
    && entry.memberId === args.memberId
    // Day-granular inclusive bounds: a timestamped entry ON the from/to day
    // belongs to the window.
    && (from === undefined || entryDay(entry.date) >= from)
    && (to === undefined || entryDay(entry.date) <= to)
    && !isAfterCursor(entry);
  const matched = allEntries.filter(inBounds).sort(newestFirst);

  const budgetBytes = MCP_TEXT_BUDGET_BYTES - RESPONSE_ENVELOPE_RESERVE_BYTES;
  const page: PersonEntrySummary[] = [];
  let pageBytes = 0;
  for (const entry of matched) {
    if (page.length >= limit) break;
    const summary = toSummary(entry);
    // +1 for the JSON array separator between entries.
    const entryBytes = Buffer.byteLength(JSON.stringify(summary), 'utf8') + 1;
    if (page.length > 0 && pageBytes + entryBytes > budgetBytes) break;
    page.push(summary);
    pageBytes += entryBytes;
  }
  const entries = cutToGroupBoundary(page, matched);
  const hasMore = entries.length < matched.length;
  const lastEntry = entries.length > 0 ? entries[entries.length - 1]! : undefined;
  const splitFirstGroup = hasMore && lastEntry !== undefined
    && entries.length === page.length
    && matched[entries.length]!.date === lastEntry.date;
  return {
    entries,
    hasMore,
    oldestDateReturned: lastEntry?.date ?? null,
    oldestEntryId: lastEntry?.id ?? null,
    ...(splitFirstGroup
      ? { warning: SPLIT_DATE_GROUP_WARNING.replaceAll('{date}', lastEntry!.date).replace('{id}', lastEntry!.id) }
      : {}),
  };
}
