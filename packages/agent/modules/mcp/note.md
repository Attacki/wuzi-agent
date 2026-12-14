# packages/agent/modules/mcp/

MCP（Model Context Protocol）多服务端支持模块。

## 文件索引

| 文件 | 职责 |
|---|---|
| `index.ts` | 模块导出 |
| `jsonrpc.ts` | JSON-RPC 2.0 请求/通知/响应编解码与 `JsonRpcRemoteError` |
| `transport.ts` | `StdioMcpTransport`（子进程行分隔 JSON）与 `HttpMcpTransport`（POST JSON + SSE 响应 + `Mcp-Session-Id`） |
| `client.ts` | `McpClient`：懒握手初始化、`tools/list` 分页发现与 `tools/call` 执行 |
| `pool.ts` | `McpConnectionPool`：多 server 懒连接池、错误隔离发现与统一关闭 |
| `adapter.ts` | 将 MCP 工具适配为 `mcp__<server>__<tool>` 本地工具定义（默认标为 `write`，`readOnlyHint` 标为 `read`） |

## 约束

- 连接池构造时不预先连接或拉起子进程；仅在调用 `ensureConnected`/`discoverAllTools`/`callTool` 时懒握手。
- 工具名强制规范化为 `[a-zA-Z0-9_-]` 且不超过 64 字符，以同时兼容 OpenAI 与 Anthropic 工具命名规范。
