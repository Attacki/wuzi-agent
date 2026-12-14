# packages/agent/modules/tools/

本地工具注册、流式参数拼接与读写分组执行引擎。

## 文件索引

| 文件 | 职责 |
|---|---|
| `index.ts` | 模块导出 |
| `registry.ts` | `ToolRegistry`：注册/注销本地与 MCP 工具并导出模型 Schema |
| `tool-call-accumulator.ts` | `ToolCallAccumulator`：拼接流式 `tool_call` 分片，JSON 解析失败时保留 `parseError` 确保不丢调用 |
| `executor.ts` | `ToolExecutor`：只读模式拦截、五层安全门控、相邻读工具并发 + 写工具串行、超时与异常归一化 |

## 约束

- `executeBatch` 必须保证输入 `ToolCall[]` 与输出 `ExecutedToolResult[]` 一一对应，无论发生参数解析错误、模式拦截、安全拒绝、超时还是中止。
- 相邻读工具并发前先串行执行安全/HITL 评估，避免多个交互确认同时竞争终端输入。
