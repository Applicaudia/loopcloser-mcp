/**
 * Refresh-token cache under ~/.loopcloser-mcp/ (REQ-MCP-002).
 *
 * Directory mode 0700, file mode 0600. Cache entries are keyed per project
 * (REQ-MCP-003): a cached QA token is never presented to the prod entry.
 */
import { join } from 'node:path';
import { homedir } from 'node:os';

export const CACHE_DIR_MODE = 0o700;
export const CACHE_FILE_MODE = 0o600;

export const CACHE_DIR_NAME = '.loopcloser-mcp';
export const TOKEN_FILE_PREFIX = 'refresh-';

export function cacheDir(): string {
  return join(homedir(), CACHE_DIR_NAME);
}

/** Cache file for one deployment; keys never collide across projects. */
export function tokenCacheFile(project: string): string {
  return join(cacheDir(), `${TOKEN_FILE_PREFIX}${project}.json`);
}
