# packages/agent/ (`@wuzi-agent/core`)

核心引擎包，提供模型无关的 ReAct 循环、会话状态管理、直连终端渲染与五大模块子系统。

## 文件索引

| 文件 / 目录 | 职责 |
|---|---|
| `index.ts` | `@wuzi-agent/core` 公共导出入口 |
| `types.ts` | 核心类型契约：`AgentMode`、`AgentMessage`、`ToolCall`、`SystemSegment`、`LLMProvider`、`WuziConfig` 等 |
| `agent.ts` | `Agent` 门面，组装一次用户输入与 `ReasoningLoop` 执行 |
| `reasoning-loop.ts` | `ReasoningLoop`：ReAct 多轮循环（默认上限 30 轮）、超时/外部 `AbortSignal` 取消、流式工具拼接与 1:1 回填 |
| `agent-session.ts` | `AgentSession`：会话生命周期、30 天清理、恢复修复、模式切换与斜杠命令处理 |
| `ui-pattern.ts` | `UIPattern`：直接写 stdout 的流式思考/文本/工具/拦截渲染、Spinner 与 CJK 列宽对齐 |
| `prompt/` | Prompt 编排（7 段稳定缓存前缀 + 环境信息 + 模式提醒） |
| `provider/` | 三层 YAML 配置、交互式引导、SSE 解析、OpenAI/Anthropic Provider 与工厂注册表 |
| `terminal/` | 终端 REPL 循环与 HITL 交互提示 |
| `modules/` | `context/`、`tools/`、`security/`、`mcp/`、`memory/` 五大功能模块 |
| `tests/` | 核心模块测试套件 |

## 使用约束

- `ui-pattern.ts` 直接写输出流，不引入事件总线或独立展示层契约。
- `ask` 与 `plan` 模式通过拦截 `access === 'write'` 工具保证只读，同时保留工具定义以维持 Prompt 前缀缓存命中。
