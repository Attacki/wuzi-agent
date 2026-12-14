# packages/agent/modules/memory/

对话记忆、多层级 `AGENTS.md` 指令加载与崩溃安全会话持久化。

## 文件索引

| 文件 | 职责 |
|---|---|
| `index.ts` | 模块导出 |
| `conversation-memory.ts` | `ConversationMemory`：维护内存消息序列 |
| `instructions/loader.ts` | 加载 `~/.wuzi/AGENTS.md` 与 `{cwd}/AGENTS.md`，支持 `@include`（默认 3 层）、路径逃逸拦截与异常降级 |
| `session/session-store.ts` | `SessionStore`：JSONL 追加写 + `meta.json` 原子写；恢复时丢弃尾部残行、截断未配对 `tool_use`、超限压缩与长间隔提醒；启动清理 30 天前会话 |

## 约束

- 恢复历史必须保证 `tool_use` 与 `tool_result` 完整配对，避免切回 OpenAI/Anthropic 时因孤立调用导致 400 错误。
- `@include` 路径只能向对应层级根目录内部解析，禁止越界到上层目录。
