/**
 * Tool registry contract (REQ-MCP-001, REQ-MCP-007).
 *
 * The distributed server entry registers only DISTRIBUTED_TOOLS. The
 * rules-audit catalog lives behind the dev-only entry point and must never
 * leak into the distributed registration.
 */
export const HEALTH_TOOL_NAME = 'health';

export const DISTRIBUTED_TOOL_NAMES = [HEALTH_TOOL_NAME] as const;

/** Dev-only probe catalog names (REQ-MCP-007); never in DISTRIBUTED_TOOLS. */
export const AUDIT_TOOL_NAMES = ['audit_run_probes'] as const;
