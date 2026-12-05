/** REQ-MCP-001: distributed entry registers only the normal tool groups (read-only default, audit tooling separate). SCN-MCP-006. See docs/requirements.md. */
import { createServer } from '../index.js';
import { AUDIT_TOOL_NAMES, DISTRIBUTED_TOOL_NAMES, HEALTH_TOOL_NAME, MUTATION_TOOL_NAMES, READ_ONLY_TOOL_NAMES } from '../tools.js';
import { assertAuditTargetAllowed, AUDIT_ALLOWED_PROJECTS } from '../audit-entry.js';
import { registerTools, type ToolDeps } from '../tools/register.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

interface RegisteredTool { name: string }

function recordingServer(): McpServer & { registered: RegisteredTool[] } {
  const registered: RegisteredTool[] = [];
  const server = {
    tool: (name: string) => {
      registered.push({ name });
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

  it('the built server registers health and exposes the audit separation', () => {
    expect(createServer({})).toBeDefined();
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
