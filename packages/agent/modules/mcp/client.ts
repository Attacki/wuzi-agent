import {
  createJsonRpcNotification,
  createJsonRpcRequest,
  isJsonRpcResponse,
  JsonRpcRemoteError,
  type JsonRpcId,
  type JsonRpcMessage,
} from './jsonrpc.ts';
import type { McpTransport } from './transport.ts';

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpCallToolResult {
  output: string;
  isError: boolean;
  raw?: unknown;
}

export interface McpClientOptions {
  serverName: string;
  transport: McpTransport;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * MCP protocol client supporting lazy handshake, paginated tool discovery, and tool calls.
 */
export class McpClient {
  readonly serverName: string;
  private readonly transport: McpTransport;
  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private nextId = 1;
  private connected = false;
  private connectPromise: Promise<void> | null = null;
  private lastDiagnosticError?: Error;

  constructor(options: McpClientOptions) {
    this.serverName = options.serverName;
    this.transport = options.transport;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;

    this.transport.onMessage((msg) => this.handleMessage(msg));
    this.transport.onError((err) => {
      this.lastDiagnosticError = err;
    });
    this.transport.onClose(() => {
      this.connected = false;
      this.connectPromise = null;
      this.rejectAllPending(new Error(`MCP server "${this.serverName}" disconnected`));
    });
  }

  isConnected(): boolean {
    return this.connected;
  }

  getLastDiagnosticError(): Error | undefined {
    return this.lastDiagnosticError;
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (!isJsonRpcResponse(msg) || msg.id === null) {
      return;
    }
    const waiter = this.pending.get(msg.id);
    if (!waiter) {
      return;
    }
    clearTimeout(waiter.timer);
    this.pending.delete(msg.id);

    if (msg.error) {
      waiter.reject(new JsonRpcRemoteError(msg.error));
    } else {
      waiter.resolve(msg.result);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
      this.pending.delete(id);
    }
  }

  private async sendRequest<T = unknown>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    const req = createJsonRpcRequest(id, method, params);

    const responsePromise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" to "${this.serverName}" timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
    });

    try {
      await this.transport.send(req);
    } catch (err) {
      const waiter = this.pending.get(id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pending.delete(id);
      }
      throw err;
    }

    return responsePromise;
  }

  private async sendNotification(method: string, params?: unknown): Promise<void> {
    await this.transport.send(createJsonRpcNotification(method, params));
  }

  /**
   * Performs lazy initialization handshake once; concurrent callers await the same promise.
   */
  async ensureConnected(): Promise<void> {
    if (this.connected) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      await this.transport.start();
      await this.sendRequest('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: {
          name: 'wuzi-agent',
          version: '0.1.0',
        },
      });
      await this.sendNotification('notifications/initialized', {});
      this.connected = true;
    })().catch(async (err) => {
      this.connected = false;
      this.connectPromise = null;
      await this.transport.close().catch(() => {});
      throw err;
    });

    return this.connectPromise;
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    await this.ensureConnected();
    const allTools: McpToolDescriptor[] = [];
    let cursor: string | undefined;

    do {
      const result = (await this.sendRequest<{
        tools?: McpToolDescriptor[];
        nextCursor?: string;
      }>('tools/list', cursor ? { cursor } : {})) ?? {};
      if (Array.isArray(result.tools)) {
        allTools.push(...result.tools);
      }
      cursor = result.nextCursor;
    } while (cursor);

    return allTools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallToolResult> {
    await this.ensureConnected();
    const result = (await this.sendRequest<{
      content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
      isError?: boolean;
    }>('tools/call', { name, arguments: args })) ?? {};

    const blocks = Array.isArray(result.content) ? result.content : [];
    const textParts = blocks.map((block) => {
      if (block.type === 'text' && typeof block.text === 'string') {
        return block.text;
      }
      return JSON.stringify(block);
    });

    return {
      output: textParts.join('\n') || '(empty MCP tool output)',
      isError: Boolean(result.isError),
      raw: result,
    };
  }

  async close(): Promise<void> {
    this.connected = false;
    this.connectPromise = null;
    this.rejectAllPending(new Error(`MCP client "${this.serverName}" closed`));
    await this.transport.close();
  }
}
