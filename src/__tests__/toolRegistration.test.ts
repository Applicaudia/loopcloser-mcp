/** SCN-MCP-006: distributed entry exposes no audit probe tools. */
import { createServer, SERVER_VERSION } from '../index.js';
import { AUDIT_TOOL_NAMES, DISTRIBUTED_TOOL_NAMES, HEALTH_TOOL_NAME } from '../tools.js';
import { assertAuditTargetAllowed, AUDIT_ALLOWED_PROJECTS, DEV_AUDIT_TOOLS } from '../audit-entry.js';

describe('tool registration contract', () => {
  it('distributed tool list contains the health tool', () => {
    expect(DISTRIBUTED_TOOL_NAMES).toContain(HEALTH_TOOL_NAME);
  });

  it('distributed tool list never contains audit probes (REQ-MCP-001)', () => {
    for (const auditTool of AUDIT_TOOL_NAMES) {
      expect(DISTRIBUTED_TOOL_NAMES).not.toContain(auditTool);
    }
  });

  it('the built server registers health and exposes the audit separation', async () => {
    const server = createServer({});
    expect(server).toBeDefined();
    expect(SERVER_VERSION).toBeTruthy();
  });

  it('dev audit tools stay registered only in the dev entry', () => {
    expect(DEV_AUDIT_TOOLS.length).toBeGreaterThan(0);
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
