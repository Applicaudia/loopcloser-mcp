#!/usr/bin/env node
/**
 * DEV-ONLY rules-audit entry (REQ-MCP-007).
 *
 * Never imported by src/index.ts; never shipped in the distributed entry.
 * Targets are hard-allowlisted to the Firestore emulator and closedloop-qa:
 * closedloop-notes is refused outright before any probe runs.
 */
import { AUDIT_TOOL_NAMES } from './tools.js';

export const AUDIT_ALLOWED_PROJECTS = ['closedloop-qa', 'firestore-emulator'] as const;

export function assertAuditTargetAllowed(projectId: string): void {
  if (!(AUDIT_ALLOWED_PROJECTS as readonly string[]).includes(projectId)) {
    throw new Error(`rules audit refused: ${projectId} is not an allowlisted audit target`);
  }
}

export const DEV_AUDIT_TOOLS = AUDIT_TOOL_NAMES;
