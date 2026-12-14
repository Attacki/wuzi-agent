import type { McpServerConfig } from '../../types.ts';
import { McpClient, type McpCallToolResult, type McpToolDescriptor } from './client.ts';
import {
  HttpMcpTransport,
  StdioMcpTransport,
  type FetchLike,
  type McpTransport,
} from './transport.ts';

export type TransportFactory = (serverName: string, config: McpServerConfig) => McpTransport;

export interface DiscoveredServerTools {
  serverName: string;
  config: McpServerConfig;
  tools: McpToolDescriptor[];
}

export interface McpDiscoveryFailure {
  serverName: string;
  error: string;
}

/**
 * Multi-server MCP connection pool with lazy handshake per server.
 * Servers do not spawn or perform network handshakes until explicitly accessed.
 */
export class McpConnectionPool {
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly clients = new Map<string, McpClient>();
  private readonly transportFactory: TransportFactory;

  constructor(
    servers: Record<string, McpServerConfig> = {},
    options: { transportFactory?: TransportFactory; fetchFn?: FetchLike } = {},
  ) {
    this.transportFactory =
      options.transportFactory ??
      ((_name, config) =>
        config.transport === 'stdio'
          ? new StdioMcpTransport(config)
          : new HttpMcpTransport(config, options.fetchFn));

    for (const [name, config] of Object.entries(servers)) {
      if (config.enabled !== false) {
        this.configs.set(name, config);
      }
    }
  }

  listServerNames(): string[] {
    return Array.from(this.configs.keys());
  }

  getServerConfig(serverName: string): McpServerConfig | undefined {
    return this.configs.get(serverName);
  }

  isServerConnected(serverName: string): boolean {
    return this.clients.get(serverName)?.isConnected() ?? false;
  }

  /**
   * Returns (or lazily instantiates without handshaking) the client for `serverName`.
   */
  getClient(serverName: string): McpClient {
    let client = this.clients.get(serverName);
    if (client) {
      return client;
    }

    const config = this.configs.get(serverName);
    if (!config) {
      throw new Error(`MCP server "${serverName}" is not configured or is disabled`);
    }

    const transport = this.transportFactory(serverName, config);
    client = new McpClient({
      serverName,
      transport,
      requestTimeoutMs: config.timeout_ms,
    });
    this.clients.set(serverName, client);
    return client;
  }

  async ensureConnected(serverName: string): Promise<McpClient> {
    const client = this.getClient(serverName);
    await client.ensureConnected();
    return client;
  }

  async listServerTools(serverName: string): Promise<McpToolDescriptor[]> {
    const client = this.getClient(serverName);
    return client.listTools();
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpCallToolResult> {
    const client = this.getClient(serverName);
    return client.callTool(toolName, args);
  }

  /**
   * Connects configured servers concurrently (isolating per-server failures)
   * and returns discovered tools alongside any server connection errors.
   */
  async discoverAllTools(): Promise<{
    discovered: DiscoveredServerTools[];
    failures: McpDiscoveryFailure[];
  }> {
    const discovered: DiscoveredServerTools[] = [];
    const failures: McpDiscoveryFailure[] = [];

    await Promise.all(
      Array.from(this.configs.entries()).map(async ([serverName, config]) => {
        try {
          const tools = await this.listServerTools(serverName);
          discovered.push({ serverName, config, tools });
        } catch (err) {
          failures.push({
            serverName,
            error: (err as Error).message || String(err),
          });
        }
      }),
    );

    discovered.sort((a, b) => a.serverName.localeCompare(b.serverName));
    return { discovered, failures };
  }

  async closeServer(serverName: string): Promise<void> {
    const client = this.clients.get(serverName);
    if (client) {
      this.clients.delete(serverName);
      await client.close();
    }
  }

  async closeAll(): Promise<void> {
    const clients = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
  }
}
