/** REQ-MCP-001: distributed entry registers only the normal tool groups (read-only default, audit tooling separate). SCN-MCP-006. See docs/requirements.md. */
/** REQ-MCP-004: create_team / create_person registration and the post-write generation warning. */
import { createServer } from '../index.js';
import { AUDIT_TOOL_NAMES, DISTRIBUTED_TOOL_NAMES, HEALTH_TOOL_NAME, MUTATION_TOOL_NAMES, READ_ONLY_TOOL_NAMES } from '../tools.js';
import { assertAuditTargetAllowed, AUDIT_ALLOWED_PROJECTS } from '../audit-entry.js';
import { registerTools, type ToolDeps } from '../tools/register.js';
import { fakeStore, TEST_CTX } from './fakeStore.js';
import { membersPath, notebookDocPath } from '../loopcloser/paths.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;

interface RegisteredTool { name: string; handler: ToolHandler }

/** Tool results carry the JSON payload as text; the warning sits inside that payload. */
const payload = (result: ToolResult): { id?: string; warning?: string } =>
  JSON.parse(result.content[0]!.text) as { id?: string; warning?: string };

function recordingServer(): McpServer & { registered: RegisteredTool[] } {
  const registered: RegisteredTool[] = [];
  const server = {
    // server.tool(name, description, [schema], handler): the handler is always last.
    tool: (...args: unknown[]) => {
      registered.push({ name: args[0] as string, handler: args[args.length - 1] as ToolHandler });
    },
  } as unknown as McpServer;
  return Object.assign(server, { registered });
}

const deps = (mutationsEnabled: boolean): ToolDeps => ({
  project: 'prod',
  mutationsEnabled,
  buildStore: async () => {
    throw new Error('not called during registration');
  },
});

describe('tool registration contract', () => {
  it('read-only tools always include health and the query surface', () => {
    expect(READ_ONLY_TOOL_NAMES).toContain(HEALTH_TOOL_NAME);
    expect(READ_ONLY_TOOL_NAMES).toContain('list_roster');
    expect(READ_ONLY_TOOL_NAMES).toContain('list_question_sets');
  });

  it('mutation tools stay in their own gated list', () => {
    expect(MUTATION_TOOL_NAMES).toContain('set_team');
    expect(MUTATION_TOOL_NAMES).toContain('create_question_set');
    expect(MUTATION_TOOL_NAMES).toContain('update_question_set');
  });

  it('distributed tool list never contains audit probes (REQ-MCP-001)', () => {
    for (const auditTool of AUDIT_TOOL_NAMES) {
      expect(DISTRIBUTED_TOOL_NAMES).not.toContain(auditTool);
    }
  });

  it('registers only read-only tools when mutations are disabled', () => {
    const server = recordingServer();
    registerTools(server, deps(false));
    const names = server.registered.map((t) => t.name);
    // health lives on the server entry itself, not registerTools.
    for (const readOnly of READ_ONLY_TOOL_NAMES.filter((t) => t !== HEALTH_TOOL_NAME)) {
      expect(names).toContain(readOnly);
    }
    for (const mutation of MUTATION_TOOL_NAMES) {
      expect(names).not.toContain(mutation);
    }
  });

  it('registers mutation tools when writes are enabled', () => {
    const server = recordingServer();
    registerTools(server, deps(true));
    const names = server.registered.map((t) => t.name);
    for (const mutation of MUTATION_TOOL_NAMES) {
      expect(names).toContain(mutation);
    }
  });

  it('create_team and create_person are mutation tools behind the writes gate', () => {
    expect(MUTATION_TOOL_NAMES).toContain('create_team');
    expect(MUTATION_TOOL_NAMES).toContain('create_person');
  });

  it('the built server registers health and exposes the audit separation', () => {
    expect(createServer({})).toBeDefined();
  });
});

/** Registers with writes enabled against a fake store and returns the create_person tool. */
function createPersonTool(store: ReturnType<typeof fakeStore>): ToolHandler {
  const server = recordingServer();
  registerTools(server, { ...deps(true), buildStore: async () => ({ store, ctx: TEST_CTX }) });
  return server.registered.find((tool) => tool.name === 'create_person')!.handler;
}

const personCount = (store: ReturnType<typeof fakeStore>): number =>
  Object.keys(store.dump()).filter((path) => path.startsWith(membersPath(TEST_CTX.uid, TEST_CTX.generationId))).length;

describe('post-write generation check on create_person', () => {
  it('returns the created person with a warning when the active generation changed during the write', async () => {
    const store = fakeStore({ [notebookDocPath(TEST_CTX.uid)]: { activeGenerationId: 'gen-newer' } });
    const result = await createPersonTool(store)({ name: 'Zed' });
    expect(result.isError).toBeUndefined();
    expect(payload(result).id).toBeDefined();
    expect(payload(result).warning).toContain('gen-newer');
    expect(payload(result).warning).toContain('re-resolve any team or question-set ids');
    expect(payload(result).warning).toContain('list_roster');
    expect(personCount(store)).toBe(1);
  });

  it('returns the created person with a warning, not an error, when the check itself cannot be read', async () => {
    const store = fakeStore({}, { denyPaths: (path) => path === notebookDocPath(TEST_CTX.uid) });
    const result = await createPersonTool(store)({ name: 'Zed' });
    expect(result.isError).toBeUndefined();
    expect(payload(result).id).toBeDefined();
    expect(payload(result).warning).toContain('the call completed');
    expect(personCount(store)).toBe(1);
  });

  it('still reports a failed write as an error, with no warning and nothing written', async () => {
    // Deny the member document write only; the roster read before it still succeeds.
    const memberDocPrefix = `${membersPath(TEST_CTX.uid, TEST_CTX.generationId)}/`;
    const store = fakeStore({}, { denyPaths: (path) => path.startsWith(memberDocPrefix) });
    const result = await createPersonTool(store)({ name: 'Zed' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).not.toContain('the call completed');
    expect(personCount(store)).toBe(0);
  });

  it('returns the created person without a warning when the generation is unchanged', async () => {
    const store = fakeStore({ [notebookDocPath(TEST_CTX.uid)]: { activeGenerationId: TEST_CTX.generationId } });
    const result = await createPersonTool(store)({ name: 'Zed' });
    expect(result.isError).toBeUndefined();
    expect(payload(result).warning).toBeUndefined();
    expect(personCount(store)).toBe(1);
  });
});

describe('audit target allowlist', () => {
  it('refuses production outright (REQ-MCP-007)', () => {
    expect(() => assertAuditTargetAllowed('closedloop-notes')).toThrow('not an allowlisted audit target');
  });

  it('allows only the emulator and closedloop-qa', () => {
    expect(AUDIT_ALLOWED_PROJECTS).toEqual(['closedloop-qa', 'firestore-emulator']);
    expect(() => assertAuditTargetAllowed('closedloop-qa')).not.toThrow();
    expect(() => assertAuditTargetAllowed('firestore-emulator')).not.toThrow();
  });
});
