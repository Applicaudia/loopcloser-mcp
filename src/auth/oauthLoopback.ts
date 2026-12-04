/**
 * Google OAuth loopback flow (RFC 8252) for a Firebase Auth session.
 *
 * REQ-MCP-002: PKCE + state on a 127.0.0.1 loopback listener with a random
 * port, full-tab browser consent, no client secret (Desktop-type client),
 * identity scopes only. The browser opens once per launch when the cached
 * refresh token is missing or revoked; the code exchange yields tokens that
 * src/auth/firebaseSession.ts feeds to Firebase signInWithCredential.
 */
import { createServer, type Server } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';

export const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

export const OAUTH_CONSENT_TIMEOUT_MS = 5 * 60 * 1000;

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export interface GoogleTokens {
  accessToken: string;
  idToken: string;
  refreshToken?: string;
}

export function createPkcePair(): PkcePair {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildAuthorizeUrl(args: {
  clientId: string;
  redirectUri: string;
  state: string;
  pkce: PkcePair;
  scopes: readonly string[];
}): string {
  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set('client_id', args.clientId);
  url.searchParams.set('redirect_uri', args.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', args.scopes.join(' '));
  url.searchParams.set('state', args.state);
  url.searchParams.set('code_challenge', args.pkce.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  // Request offline access: without it Google returns no refresh token at
  // all. Force account reselection so a stale browser session cannot
  // silently sign the server into the wrong Google account.
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

export interface LoopbackResult {
  code: string;
}

interface PendingResult {
  server: Server;
  port: number;
  result: Promise<LoopbackResult>;
  close(): Promise<void>;
}

const CLOSE_PAGE = '<html><body><p>LoopCloser sign-in complete. You can close this tab.</p></body></html>';
const FAIL_PAGE = '<html><body><p>LoopCloser sign-in failed. You can close this tab.</p></body></html>';

/**
 * Start a one-shot loopback listener bound to 127.0.0.1 on an OS-chosen
 * port. The returned result promise resolves with the auth code once Google
 * redirects back with a matching state, and rejects on state mismatch,
 * remote error, or consent-window timeout. Stray requests (port probes,
 * prefetches) are answered but never settle the promise: only a request
 * carrying an auth code or an OAuth error can.
 */
export function waitForLoopbackCode(expectedState: string, timeoutMs = OAUTH_CONSENT_TIMEOUT_MS): Promise<PendingResult> {
  let resolveResult: (r: LoopbackResult) => void;
  let rejectResult: (e: Error) => void;
  let settled = false;
  let timeoutHandle: NodeJS.Timeout | undefined;
  const result = new Promise<LoopbackResult>((resolve, reject) => {
    resolveResult = (r) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      resolve(r);
    };
    rejectResult = (e) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      reject(e);
    };
  });
  const server = createServer((req, res) => {
    // Keep-alive sockets would stall server.close(); every response ends the connection.
    res.setHeader('Connection', 'close');
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (req.method !== 'GET' || url.pathname !== '/') {
      res.writeHead(404).end();
      return;
    }
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state') ?? '';
    if (state !== expectedState) {
      // Mismatched state (CSRF, probe, or prefetched noise): never settle
      // the pending sign-in and never show a success page. Google error
      // redirects carry the state too (RFC 6749 4.1.2.1), so the check
      // guards the error branch before its message is trusted.
      res.writeHead(404).end();
      return;
    }
    if (error) {
      res.writeHead(400, { 'Content-Type': 'text/html' });
      res.end(FAIL_PAGE);
      rejectResult(new Error(`OAuth error: ${error}`));
      return;
    }
    if (!code) {
      // Stray hit (prefetch, probe): never settle the pending sign-in.
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(CLOSE_PAGE);
    resolveResult({ code });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('loopback listener failed to bind'));
        return;
      }
      timeoutHandle = setTimeout(
        () => rejectResult(new Error('OAuth consent window timed out')),
        timeoutMs,
      );
      // A timeout must never keep the process alive on its own.
      timeoutHandle.unref();
      resolve({
        server,
        port: address.port,
        result,
        close: () => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          return new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          });
        },
      });
    });
  });
}

/** Provider rejected the grant as dead (revoked/expired). Cache must be dropped. */
export class GrantRejectedError extends Error {
  constructor() {
    super('Google rejected the grant (invalid_grant)');
    this.name = 'GrantRejectedError';
  }
}

async function tokenRequest(body: URLSearchParams, fetchImpl: typeof fetch): Promise<GoogleTokens> {
  let res: Response;
  try {
    res = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  } catch (err) {
    // Network-level failure is transient: callers must keep any cached token.
    throw new Error(`Google token endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    // Only the RFC 6749 error enum is read (never the raw body or the
    // description: they can carry account hints). invalid_grant means the
    // refresh token is dead; every other failure is treated as transient.
    const errorCode = await res
      .json()
      .then((json) => (typeof (json as { error?: unknown }).error === 'string' ? (json as { error: string }).error : undefined))
      .catch(() => undefined);
    if (res.status === 401 || errorCode === 'invalid_grant') {
      throw new GrantRejectedError();
    }
    throw new Error(`Google token endpoint returned ${res.status}${errorCode ? ` (${errorCode})` : ''}`);
  }
  const json = (await res.json()) as {
    access_token?: string;
    id_token?: string;
    refresh_token?: string;
  };
  if (!json.access_token || !json.id_token) {
    throw new Error('Google token response missing access/id token');
  }
  return {
    accessToken: json.access_token,
    idToken: json.id_token,
    refreshToken: json.refresh_token,
  };
}

/**
 * Exchange an auth code for tokens. clientSecret is required: Google's token
 * endpoint rejects secret-less exchanges on Desktop clients (live-verified
 * 2026-12-04, invalid_request "client_secret is missing"). PKCE remains the
 * actual security control; per Google's installed-app model the secret is
 * not confidential.
 */
export async function exchangeCodeForTokens(args: {
  clientId: string;
  clientSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): Promise<GoogleTokens> {
  const fetchImpl = args.fetchImpl ?? fetch;
  return tokenRequest(new URLSearchParams({
    client_id: args.clientId,
    client_secret: args.clientSecret,
    code: args.code,
    code_verifier: args.codeVerifier,
    redirect_uri: args.redirectUri,
    grant_type: 'authorization_code',
  }), fetchImpl);
}

/** Rotate a refresh token into fresh tokens for the silent re-auth path. */
export async function refreshTokens(args: {
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}): Promise<GoogleTokens> {
  const fetchImpl = args.fetchImpl ?? fetch;
  return tokenRequest(new URLSearchParams({
    client_id: args.clientId,
    ...(args.clientSecret ? { client_secret: args.clientSecret } : {}),
    refresh_token: args.refreshToken,
    grant_type: 'refresh_token',
  }), fetchImpl);
}
