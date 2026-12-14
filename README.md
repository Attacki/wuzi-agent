# wuzi-agent

> 一个基于 TypeScript + Bun 的命令行编码智能体（Coding Agent）：模型无关、工具沙箱化、上下文可压缩、会话可恢复。

`wuzi-agent` 将一次模型调用包装为完整的 ReAct 智能体：它能在工作区内读写文件、执行命令、检索内容，通过多层级安全网关约束每次工具调用，并在长会话中自动压缩上下文、持久化会话以支持断点续跑。

## 特性

- **ReAct 推理循环**：多轮工具调用（默认上限 30 轮），支持回合超时、外部 `AbortSignal` 取消、流式工具参数拼接与 1:1 结果回填。
- **Provider 无关**：内置 OpenAI 兼容 `/chat/completions` 与 Anthropic `/v1/messages` 适配器，支持 Extended Thinking 与 Prompt Caching；新增 Provider 无需侵入主循环。
- **工具与 MCP**：6 个内置工作区工具；MCP 多服务端懒连接，支持 stdio / HTTP 传输，远端工具自动适配为本地工具定义。
- **五层安全网关**：黑名单 → 沙箱路径 → 规则 → 权限档位兜底 → HITL 人工确认，高危操作需显式授权。
- **上下文压缩**：CJK 感知的 token 估算与 EMA 校正，工具结果落盘、双层 offload、按轮次分区、结构化摘要与失败熔断。
- **会话与记忆**：JSONL 追加写 + 原子元数据写，崩溃安全恢复、未配对工具调用修复、30 天过期清理与长间隔提醒。
- **缓存友好的 Prompt**：7 段可缓存稳定前缀 + 动态环境信息 + 尾部模式提醒，最大化 Prompt Cache 命中率。
- **三种运行模式**：`agent`（读写）、`ask`（只读）、`plan`（只读规划），后两者通过拦截写工具保证只读。

## 技术栈

- 语言：[TypeScript](https://www.typescriptlang.org/)（ESM）
- 运行时：[Bun](https://bun.sh/)
- 架构：Bun workspaces 单体仓库（monorepo）

## 快速开始

### 环境要求

- Bun >= 1.0

### 安装与运行

```bash
bun install      # 安装依赖
bun start        # 启动交互式 CLI
bun dev          # 监听模式启动（热重载）
```

首次在交互终端启动时，若三层配置全部缺失，会自动进入配置引导向导。向导仅写入 `${ENV_NAME}` 形式的环境变量占位符，不会落盘明文密钥。

### 命令行选项

```
Usage: bun start [-- [options]]

  -p, --prompt <text>   单次提示词模式：执行后退出（非交互）
  -m, --mode <mode>     初始模式：agent | ask | plan
  -r, --resume <id>     恢复指定会话 ID
  -C, --cwd <dir>       设置工作区根目录
  -h, --help            显示帮助
```

示例：

```bash
bun start -- -p "解释这个仓库的结构"
bun start -- -C /path/to/project -m ask
bun start -- -r <session-id>
```

### 交互命令

进入终端后输入 `/` 开头的斜杠命令：

| 命令 | 说明 |
| --- | --- |
| `/agent` / `/ask` / `/plan` | 切换运行模式 |
| `/compact` | 强制压缩当前会话上下文 |
| `/clear` | 清空会话、熔断状态、已读记录与会话级规则 |
| `/help` | 显示帮助 |
| `/exit` | 退出 |

工具运行期间按 `Ctrl+C` 只中止当前 ReAct 回合，不会直接终止终端会话。

## 配置

配置采用三层 YAML，按以下顺序深度合并（后者覆盖前者）：

1. `~/.wuzi/config.yaml` —— 全局配置
2. `{cwd}/.wuzi/config.yaml` —— 项目配置
3. `{cwd}/.wuzi/user-config.yaml` —— 项目用户配置（个人覆盖）

配置中的 `${ENV_NAME}` 会在加载时从环境变量插值解析。若引用了未设置的环境变量，启动时会给出警告。

示例 `.wuzi/config.yaml`：

```yaml
provider:
  type: openai                       # openai | anthropic
  base_url: https://api.openai.com/v1
  model: gpt-4o
  api_key: ${OPENAI_API_KEY}         # 严禁写入明文密钥

# type: anthropic 时可启用 Extended Thinking
# provider:
#   type: anthropic
#   model: claude-sonnet-4-5
#   api_key: ${ANTHROPIC_API_KEY}
#   thinking:
#     enabled: true
#     budget_tokens: 4096

mode: agent                          # agent | ask | plan
max_turns: 30
turn_timeout_ms: 300000
tool_timeout_ms: 30000

security:
  tier: default                      # strict | default | permissive
  sandbox_roots: []                  # 额外允许的沙箱根目录
  blacklist_commands: []             # 追加高危命令黑名单
  blacklist_paths: []                # 追加敏感路径黑名单

context:
  max_tokens: 64000
  compact_threshold_ratio: 0.8
  keep_recent_turns: 4
  spill_char_threshold: 8000
  offload_total_char_budget: 32000

mcp_servers:
  # 本地 stdio 服务
  fs:
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
    read_only_tools: ["read_file"]
  # 远程 HTTP 服务
  remote:
    transport: http
    url: https://example.com/mcp
    headers:
      Authorization: Bearer ${MCP_TOKEN}
```

### 项目指令与规则

- **指令**：`~/.wuzi/AGENTS.md` 与 `{cwd}/AGENTS.md` 会作为项目/用户级指令注入 Prompt，支持 `@include`（默认最多 3 层）。
- **规则**：`~/.wuzi/rules.yaml`（全局）与 `{cwd}/.wuzi/rules.yaml`（项目）持久化工具授权规则，命中优先级为 `session > project > global`，同级内 `deny > ask > allow`。

规则条目示例：

```yaml
rules:
  - id: allow_ls
    tool: exec_command
    pattern: ls*
    action: allow
```

## 内置工具

| 工具 | 说明 |
| --- | --- |
| `read_file` | 按行范围读取文件，二进制检测，登记已读记录 |
| `write_file` | 自动创建父目录并写入文件 |
| `edit_file` | 唯一精确匹配替换，强制"先读后改" |
| `exec_command` | 在沙箱 cwd 中执行命令（Windows 优先 Git Bash，缺失回退 `cmd /c`） |
| `find_files` | 基于 glob 查找文件，默认跳过 `.git` / `node_modules` |
| `search_content` | 正则内容检索，跳过二进制与大文件 |

所有涉及工作区路径的工具参数都经 `safeResolve` 校验，防止路径逃逸与符号链接越界。

## 目录结构

```
.
├── app/                       # CLI 入口：参数解析与六步装配
├── packages/
│   ├── agent/                 # @wuzi-agent/core：核心引擎
│   │   ├── agent.ts / reasoning-loop.ts / agent-session.ts / ui-pattern.ts / types.ts
│   │   ├── prompt/            # 缓存友好的系统提示词编排
│   │   ├── provider/          # 三层配置、引导、SSE、OpenAI / Anthropic 适配器
│   │   ├── terminal/          # REPL 循环与 HITL 交互确认
│   │   ├── modules/
│   │   │   ├── context/       # 上下文压缩六件套
│   │   │   ├── mcp/           # MCP 客户端与连接池
│   │   │   ├── memory/        # 对话记忆、指令加载、会话持久化
│   │   │   ├── security/      # 五层安全网关
│   │   │   └── tools/         # 工具注册、参数拼接与执行引擎
│   │   └── tests/             # 核心模块测试
│   └── agent-tools/           # @wuzi-agent/tools：6 个内置工作区工具
│       ├── shared/            # 路径与结果辅助
│       └── tests/             # 路径防逃逸与工具测试
├── package.json               # workspace 定义与脚本
├── tsconfig.json
└── bun.lock
```

### 包映射

| 包名 | 目录 | 说明 |
| --- | --- | --- |
| `@wuzi-agent/agent` | `app/` | CLI 入口与装配启动 |
| `@wuzi-agent/core` | `packages/agent/` | 核心引擎（Provider、Agent、配置、记忆、安全、压缩） |
| `@wuzi-agent/tools` | `packages/agent-tools/` | 内置工作区工具 |

## 开发

```bash
bun test       # 运行全部测试
bun check      # 类型检查（tsc --noEmit）
```

各模块目录下的 `note.md` 记录了文件职责与关键约束，可作为深入阅读的入口。

## 安全说明

- 密钥一律通过环境变量注入，代码中与配置文件中禁止出现明文密钥。
- 工作区路径受沙箱与 `safeResolve` 双重约束，越界与符号链接逃逸会被拦截。
- 写操作与高危命令会经 HITL 人工确认；可通过规则授予 `once` / `session` / `permanent` 授权。
- `ask` 与 `plan` 模式拦截所有 `write` 类工具，同时保留其定义以维持 Prompt 缓存命中。
