#!/usr/bin/env node
/**
 * DEV-ONLY rules-audit entry (REQ-MCP-007).
 *
 * Never imported by src/index.ts; never shipped in the distributed entry.
 * Targets are hard-allowlisted to the Firestore emulator and closedloop-qa:
 * closedloop-notes is refused outright before any probe runs.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { initializeFirestore } from 'firebase/firestore';
import { establishSession } from './auth/firebaseSession.js';
import { firestoreProjectId, resolveProject } from './config.js';
import { runProbes, AUDIT_MUTATIONS_FLAG } from './audit/runner.js';
import { AUDIT_TOOL_NAMES } from './tools.js';
import { firestoreStore, resolveNotebookContext } from './loopcloser/store.js';

export const AUDIT_ALLOWED_PROJECTS = ['closedloop-qa', 'firestore-emulator'] as const;

export function assertAuditTargetAllowed(projectId: string): void {
  if (!(AUDIT_ALLOWED_PROJECTS as readonly string[]).includes(projectId)) {
    throw new Error(`rules audit refused: ${projectId} is not an allowlisted audit target`);
  }
}

export const AUDIT_SERVER_NAME = 'loopcloser-mcp-audit';
/** Dev-only entry version; kept decoupled from the distributed entry's SERVER_VERSION. */
const AUDIT_SERVER_VERSION = '0.2.0';
/** Env var whose presence marks the Firestore emulator as the audit target. */
const EMULATOR_HOST_ENV = 'FIRESTORE_EMULATOR_HOST';
/** Allowlist entry standing in for whatever project the emulator serves. */
const EMULATOR_TARGET_PROJECT = 'firestore-emulator';

/** Resolve the audit target project id: the emulator when wired, else the deployment. */
export function resolveAuditTargetProjectId(env: NodeJS.ProcessEnv): string {
  const emulatorHost = env[EMULATOR_HOST_ENV];
  if (emulatorHost !== undefined && emulatorHost.length > 0) return EMULATOR_TARGET_PROJECT;
  return firestoreProjectId(resolveProject(env));
}

function jsonResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text' as const, text: message }], isError: true as const };
}

/**
 * Build the dev-only audit server: exactly one tool, audit_run_probes, which
 * allowlist-checks the target, establishes the signed-in session, and runs
 * the probe catalog. Mutation probes fire only when AUDIT_MUTATIONS_FLAG=1.
 *
 * Emulator mode REQUIRES wiring the Firestore client AND Auth to the emulator
 * hosts: allowlisting the target while any client leg still talks to
 * production would let probes run against closedloop-notes despite the hard
 * refusal, and would mix emulator session state into the prod token cache
 * (separate cacheKey 'emulator' prevents that).
 */
export function createAuditServer(env: NodeJS.ProcessEnv = process.env): McpServer {
  const server = new McpServer({ name: AUDIT_SERVER_NAME, version: AUDIT_SERVER_VERSION });
  const emulatorHost = env[EMULATOR_HOST_ENV];
  const emulatorMode = emulatorHost !== undefined && emulatorHost.length > 0;
  if (emulatorMode && !/^([a-zA-Z0-9.-]+):(\d{1,5})$/.test(emulatorHost!)) {
    throw new Error(`invalid ${EMULATOR_HOST_ENV}: expected host:port, got ${emulatorHost}`);
  }
  const targetProjectId = emulatorMode ? EMULATOR_TARGET_PROJECT : firestoreProjectId(resolveProject(env));
  const routing = emulatorMode ? { authEmulatorHost: emulatorHost!, cacheKey: EMULATOR_TARGET_PROJECT } : undefined;

  server.tool(AUDIT_TOOL_NAMES[0], 'Run the rules-audit probe catalog against the allowlisted target and return the verdict JSON (envelope field targetProjectId names the audited target)', async () => {
    try {
      assertAuditTargetAllowed(targetProjectId);
      const project = resolveProject(env);
      const session = await establishSession(project, { headless: true, routing });
      try {
        const store = emulatorMode
          ? firestoreStore(session, initializeFirestore(session.app, { host: emulatorHost!, ssl: false }))
          : firestoreStore(session);
        const ctx = await resolveNotebookContext(store, session);
        const verdict = await runProbes({
          store,
          ctx,
          allowMutations: env[AUDIT_MUTATIONS_FLAG] === '1',
        });
        return jsonResult({ targetProjectId, ...verdict });
      } finally {
        await session.close();
      }
    } catch (err) {
      return errorResult(err);
    }
  });

  return server;
}
