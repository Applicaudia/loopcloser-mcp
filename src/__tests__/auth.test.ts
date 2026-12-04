/**
 * Scaffold-level auth cache contract (SCN-MCP-001, SCN-MCP-009).
 *
 * The OAuth loopback flow itself lands with the emulator-session milestone;
 * these pins cover the cache safety contract that must hold from day one.
 */
import { CACHE_DIR_MODE, CACHE_FILE_MODE, cacheDir, tokenCacheFile } from '../auth/tokenCache.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

describe('refresh-token cache contract', () => {
  it('uses directory mode 0700 and file mode 0600 (REQ-MCP-002)', () => {
    expect(CACHE_DIR_MODE).toBe(0o700);
    expect(CACHE_FILE_MODE).toBe(0o600);
  });

  it('caches under ~/.loopcloser-mcp/', () => {
    expect(cacheDir()).toBe(join(homedir(), '.loopcloser-mcp'));
  });

  it('keys cache files per project so QA tokens never reach the prod entry (REQ-MCP-003)', () => {
    const qa = tokenCacheFile('closedloop-qa');
    const prod = tokenCacheFile('closedloop-notes');
    expect(qa).not.toBe(prod);
    expect(qa).toContain('closedloop-qa');
  });
});
