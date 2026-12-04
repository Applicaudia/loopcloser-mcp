# loopcloser-mcp

LoopCloser MCP server: gives AI agents (Claude Code, Claude Desktop) rule-respecting access to your own LoopCloser data: team roster, 360 review question sets, and review cycles. Every read and write runs as your own signed-in Firebase session, so Firestore security rules are enforced exactly as in the app. The server never uses elevated (Admin SDK) access.

**Status: scaffold (early development).** Tool surface, OAuth sign-in, and setup docs land milestone by milestone; see the LoopCloser repo `docs/plan-for-mcp-server.md` for the epic plan.

## Security posture

- Auth: browser OAuth sign-in (Google), PKCE, loopback callback on 127.0.0.1. Your refresh token is cached locally under `~/.loopcloser-mcp/` (directory 0700, files 0600), keyed per project.
- Targets production (closedloop-notes) by default; closedloop-qa only via `LOOPCLOSER_MCP_PROJECT=qa`.
- Read-only by default; mutation tools require `LOOPCLOSER_MCP_ENABLE_WRITES=1`.
- A dev-only rules-audit entry exists for LoopCloser development; it is never part of the distributed server and refuses production outright.

## Development

```bash
npm install
npm test
npm run build
```

Requires Node >= 22.
