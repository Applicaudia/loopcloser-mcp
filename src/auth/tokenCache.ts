/**
 * Refresh-token cache under ~/.loopcloser-mcp/ (REQ-MCP-002).
 *
 * Directory mode 0700, file mode 0600, atomic rename writes. Cache entries
 * are keyed by deployment (REQ-MCP-003): a cached QA token is never
 * presented to the prod entry.
 */
import { join } from 'node:path';
import { homedir } from 'node:os';
import { mkdir, readFile, rename, rm, chmod, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import type { ProjectId } from '../config.js';

export const CACHE_DIR_MODE = 0o700;
export const CACHE_FILE_MODE = 0o600;

export const CACHE_DIR_NAME = '.loopcloser-mcp';
export const TOKEN_FILE_PREFIX = 'refresh-';

export function cacheDir(): string {
  return join(homedir(), CACHE_DIR_NAME);
}

/** Cache file for one deployment; ProjectId keys cannot contain separators. */
export function tokenCacheFile(project: ProjectId, dir: string = cacheDir()): string {
  return join(dir, `${TOKEN_FILE_PREFIX}${project}.json`);
}

export interface CachedTokens {
  refreshToken: string;
}

/** Persist the refresh token atomically with directory 0700 / file 0600. */
export async function saveTokenCache(
  project: ProjectId,
  tokens: CachedTokens,
  dir: string = cacheDir(),
): Promise<void> {
  await mkdir(dir, { recursive: true, mode: CACHE_DIR_MODE });
  await chmod(dir, CACHE_DIR_MODE);
  const target = tokenCacheFile(project, dir);
  // Atomic write via sibling temp file, so a crash or concurrent refresh can
  // never leave a truncated token file; chmod before rename to close the
  // window where an existing looser file would survive the update.
  const temp = join(dir, `${TOKEN_FILE_PREFIX}${randomBytes(8).toString('hex')}.tmp`);
  await writeFile(temp, JSON.stringify(tokens), { mode: CACHE_FILE_MODE });
  await chmod(temp, CACHE_FILE_MODE);
  await rename(temp, target);
}

export async function readTokenCache(project: ProjectId, dir: string = cacheDir()): Promise<CachedTokens | undefined> {
  try {
    const raw = await readFile(tokenCacheFile(project, dir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<CachedTokens>;
    if (typeof parsed.refreshToken !== 'string' || parsed.refreshToken.length === 0) return undefined;
    return { refreshToken: parsed.refreshToken };
  } catch {
    return undefined;
  }
}

/** Remove a stale/revoked cache entry (REQ-MCP-002 re-consent path). */
export async function clearTokenCache(project: ProjectId, dir: string = cacheDir()): Promise<void> {
  await rm(tokenCacheFile(project, dir), { force: true });
}
