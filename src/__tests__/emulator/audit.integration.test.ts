/** REQ-MCP-007: full rules-audit catalog against the Firestore emulator. See docs/requirements.md. */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
/**
 * SCN-MCP-007 integration leg: the FULL probe catalog runs against a real
 * Firestore emulator with functions/firestore.rules enforced, authenticated
 * as a real Auth-emulator user (same SessionHandle pattern as
 * firestore.integration.test.ts). Every probe must PASS: expected deny ==
 * actual deny, allow controls allow.
 *
 * KNOWN RULE GAP (REQ-MCP-007 audit finding, 2026-12-04): assignment question
 * snapshots are element-opaque to the rules (rules cannot iterate list
 * elements), so an assignment doc carrying a rating question with ratingMax 6
 * is ACCEPTED. schema_assignment_rating_bounds_write therefore reports
 * allow-against-expect-deny. The second test pins that finding as executable
 * evidence: when the rules are hardened, it flips red and the catalog's
 * all-pass assertion moves back into the first test. Never weaken the rules
 * or drop the probe to make it pass; close the gap instead.
 *
 * Run via `npm run test:emulator`; skips on plain `npm test`.
 */
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signOut,
  type Auth,
} from 'firebase/auth';
import { deleteApp, initializeApp } from 'firebase/app';
import { getFirestore, initializeFirestore, terminate } from 'firebase/firestore';
import { firestoreStore, resolveNotebookContext, type NotebookStore } from '../../loopcloser/store.js';
import { notebookDocPath } from '../../loopcloser/paths.js';
import { runProbes } from '../../audit/runner.js';
import { PROBE_CATALOG, PROBE_CATALOG_VERSION, type RuleProbe } from '../../audit/probes.js';
import type { SessionHandle } from '../../auth/firebaseSession.js';

const EMULATOR_FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const EMULATOR_AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '';
const RUN_EMULATOR_TESTS = EMULATOR_FIRESTORE_HOST.length > 0 && EMULATOR_AUTH_HOST.length > 0;

const EMULATOR_PROJECT_ID = 'loopcloser-mcp-emulator';
// getAuth() asserts an apiKey at app init even against the emulator, which
// never validates it; the parent repo's e2e fixtures use the same placeholder.
const EMULATOR_FAKE_API_KEY = 'fake-api-key';
const GENERATION_ID = 'gen-mcp-audit';
// Auth emulator requires passwords of at least 6 characters.
const TEST_USER_PASSWORD = 'mcp-audit-pass';
const TEST_EMAIL_DOMAIN = 'mcp-emulator.test';
// First run in a suite boots gRPC + Auth-emulator round trips; default 5s is tight.
const TEST_TIMEOUT_MS = 30_000;

/** The one probe currently finding a rule gap; see the file header. */
const KNOWN_RULE_GAP_PROBES: string[] = ['schema_assignment_rating_bounds_write'];

interface SessionBundle {
  session: SessionHandle;
  store: NotebookStore;
}

async function createEmulatorSession(emailLocalPart: string): Promise<SessionBundle> {
  const app = initializeApp(
    { projectId: EMULATOR_PROJECT_ID, apiKey: EMULATOR_FAKE_API_KEY },
    `mcp-audit-${emailLocalPart}`
  );
  // Explicit emulator settings: the Firestore JS SDK under Node does not
  // reliably honor FIRESTORE_EMULATOR_HOST for the default instance.
  initializeFirestore(app, { host: EMULATOR_FIRESTORE_HOST, ssl: false });
  const auth: Auth = getAuth(app);
  connectAuthEmulator(auth, `http://${EMULATOR_AUTH_HOST}`, { disableWarnings: true });
  const { user } = await createUserWithEmailAndPassword(auth, `${emailLocalPart}@${TEST_EMAIL_DOMAIN}`, TEST_USER_PASSWORD);
  await user.getIdToken();
  const session: SessionHandle = {
    app,
    auth,
    user,
    uid: user.uid,
    getIdToken: () => user.getIdToken(),
    close: async () => {
      await signOut(auth);
      await terminate(getFirestore(app));
      await deleteApp(app);
    },
  };
  return { session, store: firestoreStore(session) };
}

const maybeDescribe = RUN_EMULATOR_TESTS ? describe : describe.skip;
maybeDescribe('rules audit against the Firestore emulator (rules enforced)', () => {
  jest.setTimeout(TEST_TIMEOUT_MS);

  let owner: SessionBundle;
  let peer: SessionBundle | undefined;
  let verdict: Awaited<ReturnType<typeof runProbes>>;

  beforeAll(async () => {
    owner = await createEmulatorSession(`audit-owner-${Date.now()}`);
    // Rules: notebooks/{uid} create allows exactly these three keys.
    await owner.store.setDoc(notebookDocPath(owner.session.uid), {
      activeGenerationId: GENERATION_ID,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    // Second auth user: the cross-tenant probes run against a REAL other uid.
    peer = await createEmulatorSession(`audit-peer-${Date.now()}`);
    const ctx = await resolveNotebookContext(owner.store, owner.session);
    verdict = await runProbes({
      store: owner.store,
      ctx,
      // The catalog only ever writes synthetic 'audit-' docs; the mutations
      // opt-in exercises the write probes against the real rules.
      allowMutations: true,
      otherUserId: peer?.session.uid,
    });
  });

  afterAll(async () => {
    await owner?.session.close();
    await peer?.session.close();
  });

  it('runs the full catalog to completion (no skips, all results present)', () => {
    expect(verdict.catalogVersion).toBe(PROBE_CATALOG_VERSION);
    expect(verdict.results).toHaveLength(PROBE_CATALOG.length);
    expect(verdict.results.some((result) => result.skipped)).toBe(false);
  });

  it('every probe passes except the pinned rule-gap finding', () => {
    const unexplained = verdict.results.filter(
      (result: (typeof verdict.results)[number]) =>
        !result.pass && !KNOWN_RULE_GAP_PROBES.includes(result.name)
    );
    expect(unexplained).toEqual([]);
    const expectedPasses = PROBE_CATALOG.length - KNOWN_RULE_GAP_PROBES.length;
    expect(verdict.results.filter((result) => result.pass)).toHaveLength(expectedPasses);
  });

  it('KNOWN RULE GAP: assignment question ratingMax is not rules-validated (element-opaque lists)', () => {
    // Executable evidence, not a regression: if this goes RED the rules have
    // been hardened; move the probe out of KNOWN_RULE_GAP_PROBES and the
    // catalog becomes all-pass.
    const gapProbe: RuleProbe | undefined = PROBE_CATALOG.find(
      (probe) => probe.name === 'schema_assignment_rating_bounds_write'
    );
    const result = verdict.results.find((candidate) => candidate.name === gapProbe?.name);
    expect(gapProbe?.expected).toBe('deny');
    expect(result).toMatchObject({ expected: 'deny', actual: 'allow', pass: false });
  });
});

interface McpChild { child: ReturnType<typeof spawn>; request(id: number, method: string, params?: object): Promise<any>; close(): void }

function spawnMcp(entry: string, env: NodeJS.ProcessEnv): McpChild {
  const child = spawn('node', [entry], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  const pending = new Map<number, (message: any) => void>();
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line);
        if (message.id !== undefined && pending.has(message.id)) {
          pending.get(message.id)!(message);
          pending.delete(message.id);
        }
      } catch {
        // ignore non-JSON
      }
    }
  });
  child.stderr.on('data', () => {});
  return {
    child,
    request(id: number, method: string, params?: object): Promise<any> {
      return new Promise((resolve, reject) => {
        pending.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        setTimeout(() => reject(new Error(`no response for ${method}`)), TEST_TIMEOUT_MS).unref?.();
      });
    },
    close() {
      child.kill('SIGTERM');
    },
  };
}

// -- Entry-path smoke: the audit MCP server entry itself (finding: runProbes
//    coverage alone masked a dead emulator sign-in path inside the entry). --
const ENTRY_SMOKE = RUN_EMULATOR_TESTS && existsSync(join(process.cwd(), 'dist', 'audit-bin.js'));
maybeDescribe('audit entry smoke (dist/audit-bin.js through real stdio)', () => {
  jest.setTimeout(TEST_TIMEOUT_MS);

  it('completes the MCP handshake and passes the probe catalog via the entry (SCN-MCP-007 entry leg)', async () => {
    // Ensure the entry's email/password credential exists on the Auth emulator.
    const entryEmail = `audit-entry@${TEST_EMAIL_DOMAIN}`;
    const seed = await createEmulatorSession('audit-entry');
    // The audit entry resolves the caller's active notebook generation; the
    // entry credential needs its own (synthetic) notebook header. Probes only
    // touch audit- synthetic docs under it.
    await seed.store.setDoc(notebookDocPath(seed.session.uid), {
      activeGenerationId: 'audit-gen',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const mcp = spawnMcp('dist/audit-bin.js', {
      ...process.env,
      LOOPCLOSER_MCP_EMAIL: entryEmail,
      LOOPCLOSER_MCP_PASSWORD: TEST_USER_PASSWORD,
    });
    const timeout = setTimeout(() => mcp.close(), TEST_TIMEOUT_MS);
    try {
      const init = await mcp.request(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'audit-entry-smoke', version: '0.0.0' },
      });
      expect(init.result).toBeDefined();
      const list = await mcp.request(2, 'tools/list', {});
      const names = (list.result?.tools ?? []).map((tool: { name: string }) => tool.name);
      expect(names).toEqual(['audit_run_probes']);
      const call = await mcp.request(3, 'tools/call', { name: 'audit_run_probes', arguments: {} });
      const verdict = JSON.parse(call.result?.content?.[0]?.text ?? '{}');
      expect(verdict.targetProjectId).toBe('firestore-emulator');
      expect(verdict.passed).toBe(true);
      expect(verdict.results.length).toBeGreaterThan(0);
    } finally {
      clearTimeout(timeout);
      mcp.close();
    }
  }, TEST_TIMEOUT_MS);
});
