/**
 * LoopCloser MCP server: distributed stdio entry point.
 *
 * REQ-MCP-001: registers the distributed tool set (read-only by default;
 * mutation tools gated by LOOPCLOSER_MCP_ENABLE_WRITES). The dev-only
 * rules-audit entry lives in src/audit-entry.ts and is never reachable from
 * this file.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { resolveProject, writesEnabled } from './config.js';
import { DISTRIBUTED_TOOL_NAMES, HEALTH_TOOL_NAME, READ_ONLY_TOOL_NAMES } from './tools.js';
import { registerTools } from './tools/register.js';

export const SERVER_VERSION = '0.2.0';

export function createServer(env: NodeJS.ProcessEnv = process.env): McpServer {
  const server = new McpServer(
    { name: 'loopcloser-mcp', version: SERVER_VERSION },
  );

  const project = resolveProject(env);
  const mutations = writesEnabled(env);

  server.tool(HEALTH_TOOL_NAME, 'Server health and deployment info', () => ({
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: true,
        version: SERVER_VERSION,
        project,
        mutationsEnabled: mutations,
        tools: mutations ? [...DISTRIBUTED_TOOL_NAMES] : [...READ_ONLY_TOOL_NAMES],
      }),
    }],
  }));

  registerTools(server, { project, mutationsEnabled: mutations });

  return server;
}

export async function runStdioServer(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}
