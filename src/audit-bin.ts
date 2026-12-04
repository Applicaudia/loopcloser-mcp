#!/usr/bin/env node
/** Dev-only rules-audit executable wrapper (never bundled into dist/bin.js). */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createAuditServer } from './audit-entry.js';

async function main(): Promise<void> {
  const server = createAuditServer();
  await server.connect(new StdioServerTransport());
}

main().catch((err: unknown) => {
  process.stderr.write(`loopcloser-mcp audit failed to start: ${String(err)}\n`);
  process.exit(1);
});
