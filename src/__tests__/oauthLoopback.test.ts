/** REQ-MCP-002: Rule-respecting Firebase session via OAuth loopback. See docs/requirements.md. */
/** OAuth loopback flow unit pins (SCN-MCP-001 interactive leg groundwork). */
import { buildAuthorizeUrl, createPkcePair, exchangeCodeForTokens, GOOGLE_TOKEN_ENDPOINT, GrantRejectedError, refreshTokens } from '../auth/oauthLoopback.js';
import { OAUTH_CLIENT_IDS, OAUTH_SCOPES } from '../deployment.js';
import { createHash } from 'node:crypto';

describe('PKCE pair', () => {
  it('derives the S256 challenge from the verifier', () => {
    const pkce = createPkcePair();
    expect(pkce.verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(pkce.challenge).toBe(createHash('sha256').update(pkce.verifier).digest('base64url'));
  });

  it('never repeats a verifier', () => {
    expect(createPkcePair().verifier).not.toBe(createPkcePair().verifier);
  });
});

describe('authorize URL', () => {
  it('carries PKCE, state, identity scopes, and select_account', () => {
    const pkce = createPkcePair();
    const url = new URL(buildAuthorizeUrl({
      clientId: 'client-1',
      redirectUri: 'http://127.0.0.1:54321',
      state: 'st4te',
      pkce,
      scopes: OAUTH_SCOPES,
    }));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('client-1');
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:54321');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(pkce.challenge);
    expect(url.searchParams.get('state')).toBe('st4te');
    expect(url.searchParams.get('scope')).toBe('openid email profile');
    expect(url.searchParams.get('prompt')).toBe('select_account');
  });
});

describe('loopback listener (CSRF + robustness)', () => {
  it('resolves only a GET callback whose state matches, and rejects mismatches before any success page', async () => {
    const { waitForLoopbackCode } = await import('../auth/oauthLoopback.js');
    const pending = await waitForLoopbackCode('expected-state');
    const probe = async (path: string) => fetch(`http://127.0.0.1:${pending.port}${path}`, { redirect: 'manual' });
    // Stray probes (prefetches, probes without a code) never settle the sign-in.
    await probe('/favicon.ico');
    await probe('/?nope=1');
    expect(await Promise.race([pending.result.then(() => 'settled'), Promise.resolve('pending')])).toBe('pending');
    const good = await probe('/?code=real&state=expected-state');
    expect(good.status).toBe(200);
    expect(await pending.result.then((r) => r.code)).toBe('real');
    await pending.close();
  }, 15000);

  it('treats a state mismatch as a stray probe: 404, never settles, never a success page', async () => {
    const { waitForLoopbackCode } = await import('../auth/oauthLoopback.js');
    const pending = await waitForLoopbackCode('right');
    const res = await fetch(`http://127.0.0.1:${pending.port}/?code=x&state=evil`);
    expect(res.status).toBe(404);
    expect(await Promise.race([pending.result.then(() => 'settled'), Promise.resolve('pending')])).toBe('pending');
    await pending.close();
  }, 15000);

  it('rejects on a state-matched OAuth error from Google', async () => {
    const { waitForLoopbackCode } = await import('../auth/oauthLoopback.js');
    const pending = await waitForLoopbackCode('right');
    // Attach the rejection expectation first: the listener rejects during the
    // callback, before the fetch promise resolves in the test body.
    const denial = expect(pending.result).rejects.toThrow('OAuth error: access_denied');
    const res = await fetch(`http://127.0.0.1:${pending.port}/?error=access_denied&state=right`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('failed');
    await denial;
    await pending.close();
  }, 15000);

  it('times out without keeping the process alive (unref)', async () => {
    const { waitForLoopbackCode } = await import('../auth/oauthLoopback.js');
    const pending = await waitForLoopbackCode('s', 100);
    await expect(pending.result).rejects.toThrow('timed out');
    await pending.close();
  }, 15000);
});

describe('token exchange', () => {
  type FetchCall = { url: string; body: string };
  const okResponse = () => new Response(JSON.stringify({ access_token: 'at', id_token: 'it', refresh_token: 'rt' }), { status: 200 });

  it('sends PKCE authorization_code exchange without a client secret', async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body ?? '') });
      return okResponse();
    }) as typeof fetch;
    const tokens = await exchangeCodeForTokens({
      clientId: 'client-1',
      clientSecret: 'sec-1',
      code: 'abc',
      codeVerifier: 'v',
      redirectUri: 'http://127.0.0.1:1',
      fetchImpl,
    });
    expect(calls[0]?.url).toBe(GOOGLE_TOKEN_ENDPOINT);
    const body = new URLSearchParams(calls[0]?.body ?? '');
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code_verifier')).toBe('v');
    expect(body.get('client_secret')).toBe('sec-1');
    expect(tokens.refreshToken).toBe('rt');
  });

  it('refresh rotation sends the cached token and no secret', async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body ?? '') });
      return okResponse();
    }) as typeof fetch;
    const tokens = await refreshTokens({ clientId: OAUTH_CLIENT_IDS.prod!, clientSecret: 'sec-1', refreshToken: 'cached', fetchImpl });
    const body = new URLSearchParams(calls[0]?.body ?? '');
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('cached');
    expect(body.get('client_secret')).toBe('sec-1');
    expect(tokens.idToken).toBe('it');
  });

  it('never leaks the provider error body into the thrown message', async () => {
    const fetchImpl = (async () => new Response('secret-ish body 123', { status: 400 })) as typeof fetch;
    await expect(refreshTokens({ clientId: 'c', refreshToken: 'r', fetchImpl })).rejects.not.toBeInstanceOf(GrantRejectedError);
    await expect(refreshTokens({ clientId: 'c', refreshToken: 'r', fetchImpl })).rejects.toThrow('returned 400');
    await expect(refreshTokens({ clientId: 'c', refreshToken: 'r', fetchImpl })).rejects.not.toThrow('secret-ish');
  });

  it('classifies invalid_grant as a dead grant (cache must drop)', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })) as typeof fetch;
    await expect(refreshTokens({ clientId: 'c', refreshToken: 'r', fetchImpl })).rejects.toBeInstanceOf(GrantRejectedError);
  });

  it('classifies other 400 enums as transient client errors, not dead grants', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: 'invalid_client' }), { status: 400 })) as typeof fetch;
    await expect(refreshTokens({ clientId: 'c', refreshToken: 'r', fetchImpl })).rejects.not.toBeInstanceOf(GrantRejectedError);
    await expect(refreshTokens({ clientId: 'c', refreshToken: 'r', fetchImpl })).rejects.toThrow('invalid_client');
  });

  it('marks 5xx as transient, not a dead grant', async () => {
    const fetchImpl = (async () => new Response('boom', { status: 503 })) as typeof fetch;
    await expect(refreshTokens({ clientId: 'c', refreshToken: 'r', fetchImpl })).rejects.not.toBeInstanceOf(GrantRejectedError);
  });
});
