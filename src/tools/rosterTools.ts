/** REQ-MCP-004: Roster tools. See docs/requirements.md. */
/**
 * Roster tools (REQ-MCP-004): list_roster, get_person, set_team.
 *
 * Pure store-backed logic; registration with the MCP server lives in
 * src/tools/register.ts. set_team ports the repository's teamIds mirror
 * invariant (multi-team membership, see shared schema) and verifies
 * referential integrity against the teams collection before writing.
 * Writes are narrow field updates so a concurrent app edit to other member
 * fields is never reverted.
 */
import { McpValidationError, normalizeMemberTeamFields, requireSafeId, requires } from '../loopcloser/validators.js';
import type { MemberRecord, TeamRecord } from '../loopcloser/records.js';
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
