/** REQ-MCP-002: Rule-respecting Firebase session via OAuth loopback. See docs/requirements.md. */
/**
 * Auth cache + guard contract (SCN-MCP-001, SCN-MCP-002, SCN-MCP-009).
 *
 * The full OAuth loopback + emulator session flow lands with the next
 * milestone; these pins cover the safety contract that must hold from day
 * one: cache permissions, per-project keying, prod refusals, revocation
 * clearing.
 */
import { mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CACHE_DIR_MODE,
  CACHE_FILE_MODE,
  cacheDir,
  clearTokenCache,
  readTokenCache,
  saveTokenCache,
  tokenCacheFile,
} from '../auth/tokenCache.js';
import { homedir } from 'node:os';
import { PROJECT_PROD, PROJECT_QA } from '../config.js';
import { EmailPasswordRefusedError, OAuthClientMissingError, signInWithEmailPassword } from '../auth/firebaseSession.js';
import { OAUTH_CLIENT_IDS } from '../deployment.js';

describe('refresh-token cache contract', () => {
  it('uses directory mode 0700 and file mode 0600 (REQ-MCP-002)', () => {
    expect(CACHE_DIR_MODE).toBe(0o700);
    expect(CACHE_FILE_MODE).toBe(0o600);
  });

  it('caches under ~/.loopcloser-mcp/', () => {
    expect(cacheDir()).toBe(join(homedir(), '.loopcloser-mcp'));
  });

  it('keys cache files per project so QA tokens never reach the prod entry (REQ-MCP-003)', () => {
    const qa = tokenCacheFile(PROJECT_QA);
    const prod = tokenCacheFile(PROJECT_PROD);
    expect(qa).not.toBe(prod);
    expect(qa).toContain('refresh-qa.json');
  });

  it('persists with tight file mode and round-trips (SCN-MCP-001 cache leg)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lcmcp-cache-'));
    try {
      await saveTokenCache(PROJECT_QA, { refreshToken: 'tok-1' }, dir);
      const fileStat = await stat(tokenCacheFile(PROJECT_QA, dir));
      // Only the owner bits matter for the pin; umask may clear group bits.
      expect(fileStat.mode & 0o077).toBe(0);
      expect(await readTokenCache(PROJECT_QA, dir)).toEqual({ refreshToken: 'tok-1' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('treats malformed cache content as absent (revoked entry)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lcmcp-cache-'));
    try {
      await writeFile(tokenCacheFile(PROJECT_QA, dir), '{broken', { mode: 0o600 });
      expect(await readTokenCache(PROJECT_QA, dir)).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('clears a revoked entry so the next call re-consents (SCN-MCP-009)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lcmcp-cache-'));
    try {
      await saveTokenCache(PROJECT_QA, { refreshToken: 'dead' }, dir);
      await clearTokenCache(PROJECT_QA, dir);
      expect(await readTokenCache(PROJECT_QA, dir)).toBeUndefined();
      await expect(readFile(tokenCacheFile(PROJECT_QA, dir))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('sign-in guards', () => {
  it('refuses email/password on prod outright (REQ-MCP-002)', async () => {
    await expect(signInWithEmailPassword(PROJECT_PROD, {
      LOOPCLOSER_MCP_EMAIL: 'x@example.com',
      LOOPCLOSER_MCP_PASSWORD: 'pw',
    })).rejects.toBeInstanceOf(EmailPasswordRefusedError);
  });


  it('requires env credentials for the QA fallback', async () => {
    await expect(signInWithEmailPassword(PROJECT_QA, {})).rejects.toThrow('must be set');
  });

  it('has no QA OAuth client yet, so the OAuth path errors honestly (REQ-MCP-002 fallback note)', () => {
    expect(OAUTH_CLIENT_IDS[PROJECT_QA]).toBeUndefined();
    expect(new OAuthClientMissingError(PROJECT_QA).message).toContain('closedloop-qa');
  });

  it('keeps the prod OAuth client id configured', () => {
    expect(OAUTH_CLIENT_IDS[PROJECT_PROD]).toContain('apps.googleusercontent.com');
  });
});
