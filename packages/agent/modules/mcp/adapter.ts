import { errResult, okResult } from '@wuzi-agent/tools';
import type { McpServerConfig, RegisteredTool } from '../../types.ts';
import type { McpToolDescriptor } from './client.ts';
import type { McpConnectionPool } from './pool.ts';

function sanitizeIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Formats an Anthropic/OpenAI-safe tool name (`^[a-zA-Z0-9_-]{1,64}$`) for an MCP tool.
 */
export function formatMcpToolName(serverName: string, toolName: string): string {
  const full = `mcp__${sanitizeIdentifier(serverName)}__${sanitizeIdentifier(toolName)}`;
  return full.length > 64 ? full.slice(0, 64) : full;
}

/**
 * Adapts a remote MCP tool descriptor into a local `RegisteredTool` bound to `McpConnectionPool`.
 * Defaults to `'write'` access unless explicitly annotated `readOnlyHint: true` or listed in `read_only_tools`.
 */
export function adaptMcpTool(
  pool: McpConnectionPool,
  serverName: string,
  descriptor: McpToolDescriptor,
  serverConfig?: McpServerConfig,
): RegisteredTool {
  const localName = formatMcpToolName(serverName, descriptor.name);
  const isReadOnly =
    descriptor.annotations?.readOnlyHint === true ||
    (serverConfig?.read_only_tools?.includes(descriptor.name) ?? false);

  return {
    name: localName,
    description: `[MCP:${serverName}] ${descriptor.description ?? descriptor.name}`,
    parameters: descriptor.inputSchema ?? {
      type: 'object',
      properties: {},
      additionalProperties: true,
    },
    access: isReadOnly ? 'read' : 'write',
    source: 'mcp',
    async execute(args) {
      const result = await pool.callTool(serverName, descriptor.name, args);
      if (result.isError) {
        return errResult(result.output, {
          mcpServer: serverName,
          mcpTool: descriptor.name,
        });
      }
      return okResult(result.output, {
        mcpServer: serverName,
        mcpTool: descriptor.name,
      });
    },
  };
}

export function adaptMcpServerTools(
  pool: McpConnectionPool,
  serverName: string,
  descriptors: McpToolDescriptor[],
  serverConfig?: McpServerConfig,
): RegisteredTool[] {
  return descriptors.map((desc) => adaptMcpTool(pool, serverName, desc, serverConfig));
}
