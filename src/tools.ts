/**
 * Tool registry contract (REQ-MCP-001, REQ-MCP-007).
 *
 * The distributed server entry registers READ_ONLY_TOOL_NAMES always and
 * MUTATION_TOOL_NAMES only when LOOPCLOSER_MCP_ENABLE_WRITES=1. The
 * rules-audit catalog lives behind the dev-only entry point and must never
 * leak into the distributed registration.
 */
export const HEALTH_TOOL_NAME = 'health';

export const READ_ONLY_TOOL_NAMES = [
  HEALTH_TOOL_NAME,
  'list_roster',
  'get_person',
  'list_person_entries',
  'list_question_sets',
  'get_question_set',
] as const;

/** Registered only with LOOPCLOSER_MCP_ENABLE_WRITES=1 (REQ-MCP-001). */
export const MUTATION_TOOL_NAMES = [
  'set_team',
  'create_team',
  'create_person',
  'set_participation',
  'create_question_set',
  'update_question_set',
] as const;

export const DISTRIBUTED_TOOL_NAMES = [...READ_ONLY_TOOL_NAMES, ...MUTATION_TOOL_NAMES] as const;

/** Dev-only probe catalog names (REQ-MCP-007); never in DISTRIBUTED_TOOLS. */
export const AUDIT_TOOL_NAMES = ['audit_run_probes'] as const;
