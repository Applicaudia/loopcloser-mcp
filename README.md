# loopcloser-mcp

LoopCloser MCP server: gives AI agents (Claude Code, Claude Desktop) rule-respecting access to your own LoopCloser data: team roster, 360 review question sets, and review cycles. Every read and write runs as your own signed-in Firebase session, so Firestore security rules are enforced exactly as in the app. The server never uses elevated (Admin SDK) access.

MIT licensed. Install by cloning this repo (no npm publish):

```bash
git clone https://github.com/Applicaudia/loopcloser-mcp
cd loopcloser-mcp
npm install
npm run build
```

Register with Claude Code:

```bash
claude mcp add loopcloser -- node /path/to/loopcloser-mcp/dist/bin.js
```

On the first tool call your browser opens for Google sign-in (once; the refresh token is cached locally under `~/.loopcloser-mcp/`, directory 0700, files 0600, keyed per project).

## Tools

Read-only (always registered):

- `list_roster` / `get_person`: people with teams, roles, participation flags, plus the team id/name map
- `list_person_entries`: a person's 1:1 meeting entries, newest first, with full content (inclusive from/to date bounds, `limit`, continuation via `before` = `oldestDateReturned`, adding `beforeEntryId` = `oldestEntryId` when a warning reports a split date; ink entries are flagged with `ink: true` and returned even when their markdown body is empty)
- `list_question_sets` / `get_question_set`: 360 question sets with full question lists
- `list_cycles` / `get_cycle` / `list_assignments` / `get_cycle_progress`: review cycles, reviewer-reviewee assignments, derived progress (delivery/response tallies, per-reviewer bundle mirrors, recorded responses)

Mutations (only with `LOOPCLOSER_MCP_ENABLE_WRITES=1` in the registration env; draft cycles only where applicable):

- `set_team`: replace a person's team membership (max 5, first is primary; app-identical validation)
- `create_team`: create a team by name; an existing team with that name is returned unchanged (checked before the write, so two simultaneous calls can still create two teams)
- `set_participation`: set a person's reviewee, reviewer and development-tracking flags; flags not passed keep their stored value
- `create_person`: create an active person (optional email, role, and team ids from `list_roster`); refused when a person with the same name already exists (the app's own rule, archived included) or when someone still on the roster has the same email (same read-then-write caveat). Known gap: the app's free-tier headcount limit is enforced only in the app UI, so this tool does not apply it
- `create_question_set` / `update_question_set`: validate with the same rules the app applies; editing an approved set unapproves it unless you also pass `approve: true`
- `create_cycle` / `set_cycle_scope` / `assign_reviewers`: draft-cycle configuration and manual locked reviewer-reviewee pairs (the allocation solver stays in the LoopCloser app; locked manual pairs survive its re-solve)

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `LOOPCLOSER_MCP_PROJECT` | `prod` (closedloop-notes) | Set to `qa` for the closedloop-qa project |
| `LOOPCLOSER_MCP_ENABLE_WRITES` | unset | Set to `1` to register mutation tools |
| `LOOPCLOSER_MCP_EMAIL` / `LOOPCLOSER_MCP_PASSWORD` | unset | QA-only email/password fallback; refused on prod |

If a write returns a `warning` about an active-generation change (e.g. a backup restore published a new notebook generation mid-write), re-run the call.

## Security posture

- Google OAuth sign-in, PKCE, loopback callback on 127.0.0.1; identity scopes only (openid, email, profile)
- Targets production (closedloop-notes) by default; closedloop-qa only via explicit env var
- Read-only by default; mutation tools require the explicit flag
- A dev-only rules-audit entry exists for LoopCloser development; it is never part of the distributed server and refuses production outright
- No Admin SDK anywhere: the server holds a normal Firebase Auth session, so Firestore rules are the enforcement layer

## Development

```bash
npm test            # unit suite (CI-gated in the LoopCloser repo's testall.sh)
npm run test:emulator  # Firestore-emulator integration under the real rules (shared lock protocol)
npm run build       # typecheck + esbuild bundle + bundled-entry smoke test
```

Requires Node >= 22. The unit suite and build are fully self-contained in this repo.

`npm run test:emulator` additionally needs a checkout of the parent LoopCloser repository (for its `firebase.json` and `functions/firestore.rules`, which the emulator loads) plus the Firebase CLI (`firebase` on PATH) and Java (emulator runtime). The script acquires the shared emulator lock the LoopCloser repo uses and skips cleanly when a peer holds it.

