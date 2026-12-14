import {
  encodeJsonRpcLine,
  parseJsonRpcMessage,
  type JsonRpcMessage,
} from './jsonrpc.ts';
import type { McpHttpServerConfig, McpStdioServerConfig } from '../../types.ts';

export interface McpTransport {
  start(): Promise<void>;
  send(message: JsonRpcMessage): Promise<void>;
  onMessage(handler: (message: JsonRpcMessage) => void): void;
  onError(handler: (error: Error) => void): void;
  onClose(handler: () => void): void;
  close(): Promise<void>;
}

/**
 * Newline-delimited JSON-RPC 2.0 over stdio subprocesses.
 */
export class StdioMcpTransport implements McpTransport {
  private readonly config: McpStdioServerConfig;
  private proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | null = null;
  private messageHandler?: (message: JsonRpcMessage) => void;
  private errorHandler?: (error: Error) => void;
  private closeHandler?: () => void;
  private closed = false;

  constructor(config: McpStdioServerConfig) {
    this.config = config;
  }

  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.messageHandler = handler;
  }

  onError(handler: (error: Error) => void): void {
    this.errorHandler = handler;
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler;
  }

  async start(): Promise<void> {
    if (this.proc) {
      return;
    }

    const argv = [this.config.command, ...(this.config.args ?? [])];
    const mergedEnv = {
      ...process.env,
      ...(this.config.env ?? {}),
    };

    this.proc = Bun.spawn(argv, {
      cwd: this.config.cwd,
      env: mergedEnv,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });

    this.closed = false;
    void this.readStdoutLoop(this.proc.stdout);
    void this.readStderrLoop(this.proc.stderr);
    void this.proc.exited.then(() => {
      if (!this.closed) {
        this.closed = true;
        this.closeHandler?.();
      }
    });
  }

  private async readStdoutLoop(stdout: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stdout.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (!line) {
            continue;
          }
          try {
            const msg = parseJsonRpcMessage(line);
            this.messageHandler?.(msg);
          } catch (err) {
            this.errorHandler?.(
              new Error(`Failed to parse MCP stdio frame: ${(err as Error).message}`),
            );
          }
        }
      }

      const trailing = (buffer + decoder.decode()).trim();
      if (trailing) {
        try {
          this.messageHandler?.(parseJsonRpcMessage(trailing));
        } catch {
          // Ignore incomplete trailing bytes on EOF.
        }
      }
    } catch (err) {
      if (!this.closed) {
        this.errorHandler?.(err as Error);
      }
    } finally {
      reader.releaseLock();
    }
  }

  private async readStderrLoop(stderr: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stderr.getReader();
    const decoder = new TextDecoder('utf-8');
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        const text = decoder.decode(value, { stream: true }).trim();
        if (text && !this.closed) {
          // Surface stderr only as non-fatal diagnostic error callback if desired.
          this.errorHandler?.(new Error(`[MCP stderr] ${text}`));
        }
      }
    } catch {
      // Ignore stderr stream closure errors.
    } finally {
      reader.releaseLock();
    }
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (!this.proc || this.closed) {
      throw new Error('Stdio MCP transport is not connected');
    }
    const line = encodeJsonRpcLine(message);
    this.proc.stdin.write(line);
    await this.proc.stdin.flush();
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.proc) {
      try {
        this.proc.stdin.end();
      } catch {
        // Ignore
      }
      try {
        this.proc.kill();
      } catch {
        // Ignore
      }
      this.proc = null;
    }
    this.closeHandler?.();
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Streamable HTTP JSON-RPC 2.0 transport supporting both `application/json` and SSE responses.
 */
export class HttpMcpTransport implements McpTransport {
  private readonly config: McpHttpServerConfig;
  private readonly fetchFn: FetchLike;
  private sessionId?: string;
  private messageHandler?: (message: JsonRpcMessage) => void;
  private errorHandler?: (error: Error) => void;
  private closeHandler?: () => void;
  private closed = false;

  constructor(config: McpHttpServerConfig, fetchFn: FetchLike = fetch) {
    this.config = config;
    this.fetchFn = fetchFn;
  }

  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.messageHandler = handler;
  }

  onError(handler: (error: Error) => void): void {
    this.errorHandler = handler;
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler;
  }

  async start(): Promise<void> {
    this.closed = false;
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (this.closed) {
      throw new Error('HTTP MCP transport is closed');
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.config.headers ?? {}),
    };
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    const response = await this.fetchFn(this.config.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
    });

    const newSessionId = response.headers.get('Mcp-Session-Id') ?? response.headers.get('mcp-session-id');
    if (newSessionId) {
      this.sessionId = newSessionId;
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`HTTP MCP request failed (${response.status}): ${text}`);
    }

    // 202 Accepted or empty body for notifications
    if (response.status === 202 || response.status === 204) {
      return;
    }

    const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
    if (contentType.includes('text/event-stream') && response.body) {
      await this.consumeSseResponse(response.body);
      return;
    }

    const bodyText = (await response.text()).trim();
    if (!bodyText) {
      return;
    }

    try {
      const parsed = parseJsonRpcMessage(bodyText);
      this.messageHandler?.(parsed);
    } catch (err) {
      const error = new Error(`Invalid HTTP MCP JSON-RPC response: ${(err as Error).message}`);
      this.errorHandler?.(error);
      throw error;
    }
  }

  private async consumeSseResponse(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let dataLines: string[] = [];

    const flushEvent = () => {
      if (dataLines.length === 0) {
        return;
      }
      const data = dataLines.join('\n').trim();
      dataLines = [];
      if (!data || data === '[DONE]') {
        return;
      }
      try {
        const msg = parseJsonRpcMessage(data);
        this.messageHandler?.(msg);
      } catch (err) {
        this.errorHandler?.(new Error(`Invalid SSE MCP message: ${(err as Error).message}`));
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const rawLine = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          if (rawLine === '') {
            flushEvent();
          } else if (rawLine.startsWith('data:')) {
            dataLines.push(rawLine.slice(5).trimStart());
          }
        }
      }
      if (buffer.trim().startsWith('data:')) {
        dataLines.push(buffer.trim().slice(5).trimStart());
      }
      flushEvent();
    } finally {
      reader.releaseLock();
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeHandler?.();
  }
}
