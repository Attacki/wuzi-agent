# app/ (`@wuzi-agent/agent`)

CLI 入口包，负责 6 步装配全部核心组件并启动终端循环。

## 文件索引

| 文件 | 职责 |
|---|---|
| `index.ts` | CLI 参数解析（`-p/--prompt`、`-m/--mode`、`-r/--resume`、`-C/--cwd`）与 6 步装配启动入口 |
| `package.json` | 工作区包定义（依赖 `@wuzi-agent/core`、`@wuzi-agent/tools`） |

## 装配顺序与约束

1. **配置与指令**：加载三层 YAML 配置（全缺失且 TTY 时触发 `runConfigOnboarding`），随后加载用户级/项目级 `AGENTS.md`。
2. **Provider 与计数**：根据配置通过 `createProvider` 构建模型实例与 `TokenCounter`。
3. **工具与 MCP**：注册 6 个内置工具，构建 `McpConnectionPool` 并适配远端工具进 `ToolRegistry`。
4. **安全与压缩**：初始化五层 `SecurityGateway`、`ToolExecutor` 与上下文压缩 `CompactionOrchestrator`。
5. **会话与引擎**：初始化 `SessionStore`（启动清理 30 天前过期会话）、`Agent` 与 `AgentSession`。
6. **交互运行**：单次 `--prompt` 模式或启动 `TerminalLoop` 并绑定 HITL 交互确认。
