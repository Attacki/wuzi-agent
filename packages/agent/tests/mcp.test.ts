import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HttpMcpTransport,
  JsonRpcRemoteError,
  McpConnectionPool,
  adaptMcpServerTools,
  createJsonRpcRequest,
  encodeJsonRpcLine,
  formatMcpToolName,
  parseJsonRpcMessage,
} from '../index.ts';

let tempDir: string;
let mockServerPath: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wuzi-mcp-test-'));
  mockServerPath = path.join(tempDir, 'mock-mcp-server.ts');

  await fs.writeFile(
    mockServerPath,
    `
const decoder = new TextDecoder();
let buf = '';
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '1.0' } }
      }) + '\\n');
    } else if (msg.method === 'tools/list') {
      if (!msg.params?.cursor) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [{ name: 'read_info', description: 'Read info', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }],
            nextCursor: 'page2'
          }
        }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [{ name: 'mutate_state', description: 'Mutate', inputSchema: { type: 'object' } }]
          }
        }) + '\\n');
      }
    } else if (msg.method === 'tools/call') {
      if (msg.params?.name === 'fail_rpc') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: 'Invalid params' }
        }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'mcp-ok:' + JSON.stringify(msg.params?.arguments ?? {}) }], isError: false }
        }) + '\\n');
      }
    }
  }
}
`,
    'utf-8',
  );
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('JSON-RPC 2.0 & MCP pool/transports/adapter', () => {
  test('encodes and decodes JSON-RPC 2.0 messages', () => {
    const req = createJsonRpcRequest(1, 'tools/list', { cursor: 'p2' });
    const encoded = encodeJsonRpcLine(req);
    expect(encoded.endsWith('\n')).toBe(true);
    const parsed = parseJsonRpcMessage(encoded.trim());
    expect(parsed).toEqual(req);
  });

  test('Stdio MCP pool uses lazy handshake, paginated tools/list, and adapts tools', async () => {
    const pool = new McpConnectionPool({
      local: {
        transport: 'stdio',
        command: process.execPath,
        args: ['run', mockServerPath],
      },
      broken: {
        transport: 'stdio',
        command: 'nonexistent-binary-wuzi-xyz',
      },
    });

    // Pool construction must be lazy: neither server connected yet.
    expect(pool.isServerConnected('local')).toBe(false);
    expect(pool.isServerConnected('broken')).toBe(false);

    // Discover isolates per-server failure while connecting healthy servers.
    const { discovered, failures } = await pool.discoverAllTools();
    expect(failures).toHaveLength(1);
    expect(failures[0]!.serverName).toBe('broken');
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.tools.map((t) => t.name)).toEqual(['read_info', 'mutate_state']);
    expect(pool.isServerConnected('local')).toBe(true);

    // Adapter generates safe tool names and respects readOnlyHint vs default write.
    const adapted = adaptMcpServerTools(pool, 'local', discovered[0]!.tools, discovered[0]!.config);
    expect(adapted[0]!.name).toBe(formatMcpToolName('local', 'read_info'));
    expect(adapted[0]!.access).toBe('read');
    expect(adapted[1]!.access).toBe('write');

    const callRes = await adapted[0]!.execute({ q: 42 }, { cwd: tempDir });
    expect(callRes.success).toBe(true);
    expect(callRes.output).toBe('mcp-ok:{"q":42}');

    let caughtErr: unknown;
    try {
      await pool.callTool('local', 'fail_rpc', {});
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(JsonRpcRemoteError);
    expect((caughtErr as JsonRpcRemoteError).code).toBe(-32602);

    await pool.closeAll();
    expect(pool.isServerConnected('local')).toBe(false);
  });

  test('HttpMcpTransport supports JSON and SSE responses plus Mcp-Session-Id header', async () => {
    const seenSessionHeaders: Array<string | null> = [];
    const encoder = new TextEncoder();

    const transport = new HttpMcpTransport(
      { transport: 'http', url: 'https://mcp.example.com/rpc' },
      async (_url, init) => {
        const headers = new Headers(init?.headers);
        seenSessionHeaders.push(headers.get('Mcp-Session-Id'));
        const body = JSON.parse(String(init?.body)) as { id?: number; method: string };

        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05' } }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'Mcp-Session-Id': 'sess-99',
              },
            },
          );
        }

        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }

        // Return SSE stream for tools/list
        const sseStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  result: { tools: [{ name: 'http_tool', inputSchema: { type: 'object' } }] },
                })}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return new Response(sseStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    );

    const pool = new McpConnectionPool(
      { remote: { transport: 'http', url: 'https://mcp.example.com/rpc' } },
      { transportFactory: () => transport },
    );

    const tools = await pool.listServerTools('remote');
    expect(tools).toHaveLength(1);
    expect(tools[0]!.name).toBe('http_tool');
    expect(seenSessionHeaders).toEqual([null, 'sess-99', 'sess-99']);
    await pool.closeAll();
  });
});
