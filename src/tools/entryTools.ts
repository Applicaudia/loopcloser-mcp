/** REQ-MCP-009: Person 1:1 entry listing (list_person_entries). See docs/requirements.md. */
/**
 * list_person_entries (REQ-MCP-009): read-only listing of a person's 1:1
 * meeting entries, newest first, full content included. The store seam is
 * doc-based, so filtering, sorting and paging happen here over the caller's
 * own generation entries collection (the rule-visible read scope).
 *
 * Pagination: the primary cursor is the date-only `before` bound (exclusive),
 * and pages end on a date-group boundary so a date-only continuation neither
 * skips nor repeats same-date entries. When the FIRST date group alone
 * exceeds the page (limit or response budget), no date-only cursor can
 * continue within that date, so the result also carries `oldestEntryId` and
 * a warning: passing before=<oldestDateReturned> together with
 * beforeEntryId=<oldestEntryId> resumes exactly after the last returned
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
import { ENTRY_TYPE_MEETING, type MeetingEntryRecord, type MemberRecord } from '../loopcloser/records.js';
import { entriesPath, membersPath } from '../loopcloser/paths.js';
import { McpValidationError, requireSafeId, requires } from '../loopcloser/validators.js';
import type { NotebookContext, NotebookStore } from '../loopcloser/store.js';

/** Default page size: keeps ordinary pages small without a cursor. */
export const ENTRIES_DEFAULT_LIMIT = 20;
/** Hard input cap; the response budget below cuts earlier when content is large. */
export const ENTRIES_MAX_LIMIT = 100;

/** Stored dates are zero-padded ISO calendar dates (shared schema), so bounds and cursor are plain string comparisons. */
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * MCP text-content budget (64 KiB) with a reserve for the JSON envelope
 * (entries/hasMore/oldest* keys, array commas, escaping growth).
 */
const MCP_TEXT_BUDGET_BYTES = 64 * 1024;
const RESPONSE_ENVELOPE_RESERVE_BYTES = 1024;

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

function requireOptionalIsoDate(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  requires(ISO_DATE_PATTERN.test(value), `${label} must be an ISO date string (YYYY-MM-DD)`);
  return value;
}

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
  const from = requireOptionalIsoDate(args.from, 'from');
  const to = requireOptionalIsoDate(args.to, 'to');
  const before = requireOptionalIsoDate(args.before, 'before');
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
  // `before` is an exclusive date bound; with beforeEntryId, entries already
  // returned at that exact date (ids up to the last returned id) are
  // excluded too, so the cursor resumes mid-date without duplicates.
  const isAfterCursor = (entry: MeetingEntryRecord): boolean => {
    if (before === undefined) return false;
    if (entry.date > before) return true;
    if (entry.date < before) return false;
    // date === before: the exclusive bound excludes the whole date unless
    // the id-refined cursor resumes inside it (ids above the last returned id stay).
    return beforeEntryId === undefined || entry.id <= beforeEntryId;
  };
  const inBounds = (entry: MeetingEntryRecord): boolean =>
    entry.entryType === ENTRY_TYPE_MEETING
    && entry.memberId === args.memberId
    && (from === undefined || entry.date >= from)
    && (to === undefined || entry.date <= to)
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
