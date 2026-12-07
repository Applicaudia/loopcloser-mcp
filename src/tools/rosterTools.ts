/** REQ-MCP-004: Roster tools. See docs/requirements.md. */
/**
 * Roster tools (REQ-MCP-004): list_roster, get_person, set_team,
 * create_team, create_person, set_participation.
 *
 * Pure store-backed logic; registration with the MCP server lives in
 * src/tools/register.ts. set_team ports the repository's teamIds mirror
 * invariant (multi-team membership, see shared schema) and verifies
 * referential integrity against the teams collection before writing.
 * Writes are narrow field updates so a concurrent app edit to other member
 * fields is never reverted. create_team is idempotent by name; create_person
 * refuses a second active person with the same email.
 */
import { randomUUID } from 'node:crypto';
import {
  McpValidationError,
  normalizeMemberTeamFields,
  requireSafeId,
  requires,
} from '../loopcloser/validators.js';
import { NOTEBOOK_SHORT_FIELD_MAX, type MemberRecord, type TeamRecord } from '../loopcloser/records.js';
import { deleteField, type NotebookStore, type NotebookContext } from '../loopcloser/store.js';
import { membersPath, teamsPath } from '../loopcloser/paths.js';

export interface PersonSummary {
  id: string;
  name: string;
  email?: string;
  role?: string;
  teamIds: string[];
  teamNames: string[];
  /** Participation flags with the absent-means-true default applied. */
  mayBeReviewee: boolean;
  mayBeReviewer: boolean;
  trackDevelopment: boolean;
  status?: MemberRecord['status'];
  lifecycle: MemberRecord['lifecycle'];
}

function effectiveTeamIds(member: MemberRecord): string[] {
  if (member.teamIds && member.teamIds.length > 0) return [...member.teamIds];
  return member.teamId ? [member.teamId] : [];
}

function toSummary(member: MemberRecord, teamNameById: Map<string, string>): PersonSummary {
  const teamIds = effectiveTeamIds(member);
  return {
    id: member.id,
    name: member.name,
    email: member.email,
    role: member.role,
    teamIds,
    teamNames: teamIds.map((id) => teamNameById.get(id) ?? id),
    mayBeReviewee: member.mayBeReviewee ?? true,
    mayBeReviewer: member.mayBeReviewer ?? true,
    trackDevelopment: member.trackDevelopment ?? true,
    status: member.status,
    lifecycle: member.lifecycle,
  };
}

export async function listRoster(store: NotebookStore, ctx: NotebookContext): Promise<{
  members: PersonSummary[];
  teams: { id: string; name: string }[];
}> {
  const [rawMembers, rawTeams] = await Promise.all([
    store.listDocs<MemberRecord>(membersPath(ctx.uid, ctx.generationId)),
    store.listDocs<TeamRecord>(teamsPath(ctx.uid, ctx.generationId)),
  ]);
  const teamNameById = new Map(rawTeams.map((team) => [team.id, team.name]));
  const members = rawMembers
    .filter((member) => member.lifecycle !== 'purged')
    .map((member) => toSummary(member, teamNameById))
    .sort((a, b) => a.name.localeCompare(b.name));
  const teams = rawTeams
    .map((team) => ({ id: team.id, name: team.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { members, teams };
}

export async function getPerson(store: NotebookStore, ctx: NotebookContext, memberId: string): Promise<PersonSummary> {
  requireSafeId(memberId, 'memberId');
  const [member, rawTeams] = await Promise.all([
    store.getDoc<MemberRecord>(`${membersPath(ctx.uid, ctx.generationId)}/${memberId}`),
    store.listDocs<TeamRecord>(teamsPath(ctx.uid, ctx.generationId)),
  ]);
  if (!member) throw new McpValidationError(`no person found with id ${memberId}`);
  if (member.lifecycle === 'purged') {
    throw new McpValidationError(`person ${memberId} was deleted`);
  }
  const teamNameById = new Map(rawTeams.map((team) => [team.id, team.name]));
  return toSummary(member, teamNameById);
}

/** Participation flags stored on the member (absent means true, see shared schema). */
export type ParticipationFlags = Pick<MemberRecord, 'mayBeReviewee' | 'mayBeReviewer' | 'trackDevelopment'>;

const PARTICIPATION_FLAG_KEYS = ['mayBeReviewee', 'mayBeReviewer', 'trackDevelopment'] as const;

/**
 * Set a person's participation flags. Narrow field update only: flags the
 * call does not mention keep their stored value; server-owned purged
 * tombstones are never mutated.
 */
export async function setParticipation(
  store: NotebookStore,
  ctx: NotebookContext,
  args: { memberId: string } & Partial<ParticipationFlags>,
): Promise<PersonSummary> {
  requireSafeId(args.memberId, 'memberId');
  const changes = Object.fromEntries(
    PARTICIPATION_FLAG_KEYS.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]),
  ) as Partial<ParticipationFlags>;
  requires(
    Object.keys(changes).length > 0,
    'nothing to update: pass mayBeReviewee, mayBeReviewer or trackDevelopment',
  );
  const memberPath = `${membersPath(ctx.uid, ctx.generationId)}/${args.memberId}`;
  const [member, teams] = await Promise.all([
    store.getDoc<MemberRecord>(memberPath),
    store.listDocs<TeamRecord>(teamsPath(ctx.uid, ctx.generationId)),
  ]);
  if (!member) throw new McpValidationError(`no person found with id ${args.memberId}`);
  if (member.lifecycle === 'purged') {
    throw new McpValidationError(`person ${args.memberId} is a deleted tombstone and cannot be edited`);
  }
  const now = Date.now();
  await store.updateFields(memberPath, { ...changes, updatedAt: now });
  const updated: MemberRecord = { ...member, ...changes, updatedAt: now };
  const teamNameById = new Map(teams.map((team) => [team.id, team.name]));
  return toSummary(updated, teamNameById);
}

/**
 * Replace a person's team membership. Narrow field update only; teamIds
 * normalized per the repository invariant; every id must reference an
 * existing team; server-owned purged tombstones are never mutated.
 */
export async function setTeam(
  store: NotebookStore,
  ctx: NotebookContext,
  args: { memberId: string; teamIds: string[] },
): Promise<PersonSummary> {
  requireSafeId(args.memberId, 'memberId');
  // Cheap shape validation (cap, duplicates, types) before any store traffic.
  const normalized = normalizeMemberTeamFields(args.teamIds);
  const now = Date.now();
  const teams = args.teamIds.length > 0
    ? await store.listDocs<TeamRecord>(teamsPath(ctx.uid, ctx.generationId))
    : [];
  const knownIds = new Set(teams.map((team) => team.id));
  for (const teamId of args.teamIds) {
    requires(knownIds.has(teamId), `unknown team id ${teamId}: set_team only accepts ids from list_roster`);
  }
  const memberPath = `${membersPath(ctx.uid, ctx.generationId)}/${args.memberId}`;
  const member = await store.getDoc<MemberRecord>(memberPath);
  if (!member) throw new McpValidationError(`no person found with id ${args.memberId}`);
  if (member.lifecycle === 'purged') {
    throw new McpValidationError(`person ${args.memberId} is a deleted tombstone and cannot be edited`);
  }
  await store.updateFields(memberPath, {
    teamId: normalized.teamId ?? deleteField(),
    teamIds: normalized.teamIds ?? deleteField(),
    updatedAt: now,
  });
  const updated: MemberRecord = { ...member, ...normalized, updatedAt: now };
  const teamNameById = new Map(teams.map((team) => [team.id, team.name]));
  return toSummary(updated, teamNameById);
}

/** Team id prefix mirrors the app's team ids; the rest is a random UUID. */
const TEAM_ID_PREFIX = 'team_';

/** Trimmed, case-folded comparison so 'Stakeholders' and 'stakeholders ' are one team. */
const nameKey = (name: string): string => name.trim().toLowerCase();

function requireOptionalText(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  requires(trimmed.length > 0, `${label} must be a non-empty string when given`);
  requires(trimmed.length <= NOTEBOOK_SHORT_FIELD_MAX, `${label} exceeds the short-field cap`);
  return trimmed;
}

function requireRequiredText(value: string, label: string): string {
  const trimmed = requireOptionalText(value, label);
  requires(trimmed !== undefined, `${label} is required`);
  return trimmed as string;
}

/**
 * Create a team. Idempotent by name within one call sequence: an existing
 * team with the same name (case-insensitive) is returned unchanged, so a
 * retried call never leaves a duplicate team behind. The check is
 * read-then-write (Firestore has no unique constraint and the app does not
 * enforce team-name uniqueness), so two simultaneous creates can still
 * produce two teams; the app itself allows duplicate names.
 */
export async function createTeam(
  store: NotebookStore,
  ctx: NotebookContext,
  args: { name: string },
): Promise<TeamRecord> {
  const name = requireRequiredText(args.name, 'name');
  const teams = await store.listDocs<TeamRecord>(teamsPath(ctx.uid, ctx.generationId));
  const existing = teams.find((team) => nameKey(team.name) === nameKey(name));
  if (existing) return existing;
  const now = Date.now();
  const record: TeamRecord = { id: `${TEAM_ID_PREFIX}${randomUUID()}`, name, createdAt: now, updatedAt: now };
  await store.setDoc(`${teamsPath(ctx.uid, ctx.generationId)}/${record.id}`, record);
  return record;
}

/**
 * Create an active person. Optional email and role; optional team
 * membership normalized per the repository invariant and checked against
 * the teams collection. A second person who is still on the roster with
 * the same email is refused (same name is allowed: different people can
 * share a name). Like create_team this is a read-then-write check, not an
 * atomic one.
 */
export async function createPerson(
  store: NotebookStore,
  ctx: NotebookContext,
  args: { name: string; email?: string; role?: string; teamIds?: string[] },
): Promise<PersonSummary> {
  const name = requireRequiredText(args.name, 'name');
  const email = requireOptionalText(args.email, 'email');
  const role = requireOptionalText(args.role, 'role');
  const requestedTeamIds = args.teamIds ?? [];
  const normalized = normalizeMemberTeamFields(requestedTeamIds);
  const teams = requestedTeamIds.length > 0
    ? await store.listDocs<TeamRecord>(teamsPath(ctx.uid, ctx.generationId))
    : [];
  const knownIds = new Set(teams.map((team) => team.id));
  for (const teamId of requestedTeamIds) {
    requires(knownIds.has(teamId), `unknown team id ${teamId}: team ids must come from list_roster`);
  }
  if (email !== undefined) {
    const members = await store.listDocs<MemberRecord>(membersPath(ctx.uid, ctx.generationId));
    // Still on the roster = not archived and not purged; a legacy record
    // without the field counts as active (the app reads it that way).
    const duplicate = members.find(
      (member) => member.lifecycle !== 'archived' && member.lifecycle !== 'purged'
        && member.email?.trim().toLowerCase() === email.toLowerCase(),
    );
    requires(
      duplicate === undefined,
      'a person with this email already exists; use set_team to change their teams',
    );
  }
  const now = Date.now();
  const record: MemberRecord = {
    id: randomUUID(),
    name,
    ...(email !== undefined ? { email } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(normalized.teamId !== undefined ? { teamId: normalized.teamId } : {}),
    ...(normalized.teamIds !== undefined ? { teamIds: normalized.teamIds } : {}),
    status: 'active',
    lifecycle: 'active',
    createdAt: now,
    updatedAt: now,
  };
  await store.setDoc(`${membersPath(ctx.uid, ctx.generationId)}/${record.id}`, record);
  const teamNameById = new Map(teams.map((team) => [team.id, team.name]));
  return toSummary(record, teamNameById);
}
