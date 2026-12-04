# Contributing to loopcloser-mcp

Thanks for contributing. This repo is the LoopCloser MCP server: a local stdio server that lets AI agents work with your own LoopCloser data under the same Firestore security rules as the LoopCloser app itself.

## Setup

```bash
git clone https://github.com/Applicaudia/loopcloser-mcp
cd loopcloser-mcp
npm install        # also installs lefthook git hooks
npm test           # unit suite
npm run build      # typecheck + bundle + bundled-entry smoke test
```

Requires Node >= 22. There is no Firebase setup needed for development: the unit suite runs without any network, and `npm run test:emulator` (optional) additionally needs the Firebase CLI and Java, and expects THIS clone to sit inside a LoopCloser repository checkout as its `mcp/` directory: the script resolves the parent checkout (for its `firebase.json`, `functions/firestore.rules`, and emulator lock protocol) as this repo's immediate parent directory. A standalone clone elsewhere skips the emulator suite cleanly; the unit suite and build work anywhere.

## Pull requests

- Keep PRs small and focused; one behavior change per PR.
- `npm test`, `npm run lint`, and `npm run build` must pass. CI runs the same three.
- New behavior needs a test in the same PR. Tests are the contract: the tool surface is a thin, well-pinned layer over Firestore rules and the app's own validators, so regressions are cheap to catch and expensive to ship.
- Never add Firebase Admin SDK / service-account access: the security model depends on every Firestore call running as the signed-in user under the LoopCloser security rules.
- Never move audit tooling into the distributed entry (`src/index.ts` + `src/bin.ts`). The dev-only rules-audit server (`src/audit-entry.ts`) refuses production targets by design and must stay separate.
- No AI attribution trailers in commit messages (they are blocked by the commit hook).

## Architecture in one paragraph

`src/index.ts` registers the distributed tool set over a lazy, memoized Firebase Auth session (OAuth loopback, PKCE). Tool logic in `src/tools/*` is pure and store-injectable: `src/loopcloser/store.ts` is the only Firestore seam, and write tools validate through the ported validators in `src/loopcloser/validators.ts` before any write. The record types in `src/loopcloser/records.ts` deliberately mirror a narrow projection of the LoopCloser app's schema; the parent repo's drift-guard suite fails CI when that projection drifts. See `AGENTS.md` for the invariants agents must respect.

## Reporting security issues

Email the maintainers privately (see the GitHub repo's security advisories) rather than opening a public issue.
