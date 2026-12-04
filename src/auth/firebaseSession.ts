/**
 * Firebase Auth session establishment (REQ-MCP-002).
 *
 * The server holds a real Firebase Auth user session (client SDK), so every
 * Firestore read/write is enforced by functions/firestore.rules exactly as
 * in the app. Admin SDK / service-account access is never used.
 *
 * Primary path: cached Google refresh token, rotated silently. Interactive
 * path: browser OAuth loopback. QA-only fallback: email/password via
 * EmailAuthProvider credential, refused outright when the target is prod.
 */
import {
  connectAuthEmulator,
  getAuth,
  GoogleAuthProvider,
  EmailAuthProvider,
  signInWithCredential,
  type Auth,
  type AuthCredential,
  type User,
} from 'firebase/auth';
import { initializeApp, deleteApp, getApps, type FirebaseApp } from 'firebase/app';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { FIRESTORE_PROJECT_IDS, PROJECT_PROD, type ProjectId } from '../config.js';
import { FIREBASE_WEB_CONFIGS, OAUTH_CLIENT_IDS, OAUTH_CLIENT_SECRETS, OAUTH_SCOPES } from '../deployment.js';
import {
  buildAuthorizeUrl,
  createPkcePair,
  exchangeCodeForTokens,
  GrantRejectedError,
  refreshTokens,
  waitForLoopbackCode,
  type GoogleTokens,
} from './oauthLoopback.js';
import { clearTokenCache, readTokenCache, saveTokenCache } from './tokenCache.js';

const run = promisify(execFile);

export const EMAIL_PASSWORD_ENV_EMAIL = 'LOOPCLOSER_MCP_EMAIL';
export const EMAIL_PASSWORD_ENV_PASSWORD = 'LOOPCLOSER_MCP_PASSWORD';

export class ReauthRequiredError extends Error {
  constructor(cause?: unknown) {
    super('re-auth required: cached token missing or revoked');
    this.name = 'ReauthRequiredError';
    this.cause = cause;
  }
}

export class OAuthClientMissingError extends Error {
  constructor(project: ProjectId) {
    super(`no Desktop OAuth client configured for ${FIRESTORE_PROJECT_IDS[project]}; sign in is unavailable`);
    this.name = 'OAuthClientMissingError';
  }
}

export class OAuthSecretMissingError extends Error {
  constructor(project: ProjectId) {
    super(`no OAuth client secret configured for ${FIRESTORE_PROJECT_IDS[project]}; Google's token endpoint requires it (Cloud Console > Credentials > the Desktop client)`);
    this.name = 'OAuthSecretMissingError';
  }
}

function clientCredentialsFor(project: ProjectId): { clientId: string; clientSecret: string } {
  const clientId = OAUTH_CLIENT_IDS[project];
  if (!clientId) throw new OAuthClientMissingError(project);
  const clientSecret = OAUTH_CLIENT_SECRETS[project];
  if (!clientSecret || clientSecret.startsWith('PLACEHOLDER')) throw new OAuthSecretMissingError(project);
  return { clientId, clientSecret };
}

export class EmailPasswordRefusedError extends Error {
  constructor(project: ProjectId) {
    super(`email/password sign-in is refused for ${FIRESTORE_PROJECT_IDS[project]}: QA fallback only`);
    this.name = 'EmailPasswordRefusedError';
  }
}

export interface SessionHandle {
  app: FirebaseApp;
  auth: Auth;
  user: User;
  /** Firestore-ready id token; call again after token expiry. */
  getIdToken(): Promise<string>;
  uid: string;
  close(): Promise<void>;
}

/** Open the consent URL in the default browser; fall back to printing it. */
async function launchBrowser(authorizeUrl: string): Promise<void> {
  // execFile only: URL query strings must never pass through a shell
  // (cmd.exe treats & as chaining).
  try {
    if (process.platform === 'darwin') {
      await run('open', [authorizeUrl]);
    } else if (process.platform === 'win32') {
      await run('rundll32', ['url.dll,FileProtocolHandler', authorizeUrl]);
    } else {
      await run('xdg-open', [authorizeUrl]);
    }
  } catch {
    process.stderr.write(`Open this URL in a browser to sign in:\n${authorizeUrl}\n`);
  }
}

export interface SessionRouting {
  /** Wire Auth to a Firebase Auth emulator instead of production identitytoolkit. */
  authEmulatorHost?: string;
  /** Token-cache key override (e.g. 'firestore-emulator'): never mixes with prod cache entries. */
  cacheKey?: string;
  /** App projectId override: single-project-mode emulators serve exactly one project. */
  projectIdOverride?: string;
}

/** Create the SDK app+auth pair for a deployment (idempotent per project). */
function ensureApp(project: ProjectId, routing: SessionRouting = {}): { app: FirebaseApp; auth: Auth } {
  const appName = routing.authEmulatorHost ? `${project}-emulator` : project;
  const existing = getApps().find((app) => app.name === appName);
  const appConfig = { ...FIREBASE_WEB_CONFIGS[project], ...(routing.projectIdOverride ? { projectId: routing.projectIdOverride } : {}) };
  const app = existing ?? initializeApp(appConfig, appName);
  const auth = getAuth(app);
  if (routing.authEmulatorHost) {
    // Idempotent: connected emulators reject a second connect with the same host.
    connectAuthEmulator(auth, `http://${routing.authEmulatorHost}`, { disableWarnings: true });
  }
  return { app, auth };
}

async function credentialSignIn(project: ProjectId, credential: AuthCredential, routing: SessionRouting = {}): Promise<SessionHandle> {
  const { app, auth } = ensureApp(project, routing);
  const userCred = await signInWithCredential(auth, credential);
  const user = userCred.user;
  return {
    app,
    auth,
    user,
    uid: user.uid,
    getIdToken: () => user.getIdToken(),
    close: () => deleteApp(app),
  };
}

function googleCredential(tokens: GoogleTokens) {
  return GoogleAuthProvider.credential(tokens.idToken);
}

/** Rotate the cached refresh token; throws ReauthRequiredError on dead grants. */
async function signInFromCache(project: ProjectId, routing: SessionRouting = {}): Promise<SessionHandle> {
  const cached = await readTokenCache(routing.cacheKey ?? project);
  if (!cached) throw new ReauthRequiredError();
  const { clientId, clientSecret } = clientCredentialsFor(project);
  let tokens: GoogleTokens;
  try {
    tokens = await refreshTokens({ clientId, clientSecret, refreshToken: cached.refreshToken });
  } catch (err) {
    // Only a dead grant justifies dropping the cache; transient failures
    // (network outage, 5xx, client misconfig) keep it so the next launch
    // recovers silently.
    if (err instanceof GrantRejectedError) {
      await clearTokenCache(routing.cacheKey ?? project);
      throw new ReauthRequiredError(err);
    }
    throw err;
  }
  if (tokens.refreshToken && tokens.refreshToken !== cached.refreshToken) {
    await saveTokenCache(routing.cacheKey ?? project, { refreshToken: tokens.refreshToken });
  }
  return credentialSignIn(project, googleCredential(tokens), routing);
}

/**
 * Interactive browser consent (full-tab, PKCE, state-checked by the
 * loopback listener before any success page renders). Persists the cache.
 */
export async function interactiveSignIn(project: ProjectId, routing: SessionRouting = {}): Promise<SessionHandle> {
  const { clientId, clientSecret } = clientCredentialsFor(project);
  const pkce = createPkcePair();
  const state = randomState();
  const pending = await waitForLoopbackCode(state);
  const redirectUri = `http://127.0.0.1:${pending.port}`;
  const authorizeUrl = buildAuthorizeUrl({ clientId, redirectUri, state, pkce, scopes: OAUTH_SCOPES });
  // Always echo the consent URL: on headless or automation setups the
  // launched browser may not be the one the user is watching.
  process.stderr.write(`LoopCloser sign-in: if no browser opened, open this URL:\n${authorizeUrl}\n`);
  void launchBrowser(authorizeUrl);
  try {
    const { code } = await pending.result;
    const tokens = await exchangeCodeForTokens({
      clientId,
      clientSecret,
      code,
      codeVerifier: pkce.verifier,
      redirectUri,
    });
    if (!tokens.refreshToken && !(await readTokenCache(project))) {
      throw new Error('Google returned no refresh token; cannot cache a session (re-run sign-in to consent again)');
    }
    if (tokens.refreshToken) {
      await saveTokenCache(routing.cacheKey ?? project, { refreshToken: tokens.refreshToken });
    }
    return await credentialSignIn(project, googleCredential(tokens), routing);
  } finally {
    await pending.close();
  }
}

function randomState(): string {
  return randomBytes(16).toString('base64url');
}

/**
 * QA-only email/password fallback via env credentials. Refused outright on
 * prod (REQ-MCP-002: production does not present a password UI and the MCP
 * server must not widen that surface).
 */
export async function signInWithEmailPassword(
  project: ProjectId,
  env: NodeJS.ProcessEnv = process.env,
  routing: SessionRouting = {},
): Promise<SessionHandle> {
  // The refusal guards prod identitytoolkit + prod data. Emulator-routed
  // sessions touch neither (Auth emulator + emulator cache key), so the QA
  // password credential is exactly right there.
  if (project === PROJECT_PROD && !routing.authEmulatorHost) throw new EmailPasswordRefusedError(project);
  const email = env[EMAIL_PASSWORD_ENV_EMAIL];
  const password = env[EMAIL_PASSWORD_ENV_PASSWORD];
  if (!email || !password) {
    throw new Error(`${EMAIL_PASSWORD_ENV_EMAIL} and ${EMAIL_PASSWORD_ENV_PASSWORD} must be set for QA email/password sign-in`);
  }
  return credentialSignIn(project, EmailAuthProvider.credential(email, password), routing);
}



/**
 * Establish a session: silent cache path first, interactive consent only on
 * a missing or revoked cache entry (ReauthRequiredError). Transient errors
 * (network outage, 5xx) propagate: the cache was deliberately preserved and
 * the next call recovers without a browser.
 */
export async function establishSession(
  project: ProjectId,
  opts: { headless?: boolean; routing?: SessionRouting } = {},
): Promise<SessionHandle> {
  try {
    return await signInFromCache(project, opts.routing);
  } catch (err) {
    if (!(err instanceof ReauthRequiredError)) throw err;
    if (opts.headless) throw err;
    return interactiveSignIn(project, opts.routing);
  }
}
