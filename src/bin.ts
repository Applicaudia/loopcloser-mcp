#!/usr/bin/env node
/** Executable wrapper: bundles to dist/bin.js (see package.json bin). */
import { runStdioServer } from './index.js';

runStdioServer().catch((err: unknown) => {
  process.stderr.write(`loopcloser-mcp failed to start: ${String(err)}\n`);
  process.exit(1);
});
