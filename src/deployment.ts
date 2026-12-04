/**
 * Per-deployment public web config and OAuth client ids.
 *
 * Firebase web configs and Desktop OAuth client IDs are public values
 * (same data class as the in-app plist/json and any installed app's client
 * id); no secret is stored here. Sources: the LoopCloser repo's
 * src/sharedSrc/controllers/src/firebase/config.{qa,prod}.ts and the
 * "LoopCloser MCP (desktop)" OAuth client in Cloud Console.
 */
import { PROJECT_QA, PROJECT_PROD, type ProjectId } from './config.js';

export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
}

export const FIREBASE_WEB_CONFIGS: Record<ProjectId, FirebaseWebConfig> = {
  [PROJECT_QA]: {
    apiKey: 'AIzaSyCtALUPIIvWpPvVNAFSTCGWq9KEyZtt0y8',
    authDomain: 'closedloop-qa.firebaseapp.com',
    projectId: 'closedloop-qa',
    storageBucket: 'closedloop-qa.firebasestorage.app',
    messagingSenderId: '103771286748',
    appId: '1:103771286748:web:f371ae544a8c0da9bb9819',
  },
  [PROJECT_PROD]: {
    apiKey: 'AIzaSyCEOS7HomVfce0MFZ7wjm4dekBhPHPMsJE',
    authDomain: 'closedloop-notes.firebaseapp.com',
    projectId: 'closedloop-notes',
    storageBucket: 'closedloop-notes.firebasestorage.app',
    messagingSenderId: '1082541687185',
    appId: '1:1082541687185:web:fa0ec0c542b002abdcda30',
  },
};

/**
 * Google Desktop-type OAuth client ids per deployment. QA has none yet:
 * QA sign-in uses the email/password fallback until its client is created.
 */
export const OAUTH_CLIENT_IDS: Partial<Record<ProjectId, string>> = {
  [PROJECT_PROD]: '1082541687185-nhhj8iqaf2nnb48du7j24k3v7omjsssj.apps.googleusercontent.com',
};

/**
 * Desktop-app client secrets. Google's token endpoint REQUIRES the secret on
 * this client (live-verified 2026-12-04: secret-less exchange 400s with
 * invalid_request "client_secret is missing"). Per Google's installed-app
 * model the secret is not a confidentiality boundary (PKCE + the user's own
 * consent are), so shipping it beside the client id is the standard
 * installed-app practice.
 */
export const OAUTH_CLIENT_SECRETS: Partial<Record<ProjectId, string>> = {
  [PROJECT_PROD]: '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',
};

/** Identity scopes only, matching the product's Google sign-in policy. */
export const OAUTH_SCOPES = ['openid', 'email', 'profile'] as const;
