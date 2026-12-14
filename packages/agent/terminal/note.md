# packages/agent/terminal/

终端交互 REPL 与 HITL 确认提示集成。

## 文件索引

| 文件 | 职责 |
|---|---|
| `index.ts` | 模块导出 |
| `cli.ts` | `TerminalLoop`：管理 `readline` 行输入、单次/连续 `SIGINT` 中断处理以及与 Spinner 协同的 HITL 提示 |

## 约束

- HITL 交互确认必须通过 `TerminalLoop.createHitlPrompter()` 共享同一 `readline` 实例，并先暂停 `UIPattern` Spinner。
- 工具运行期间按 Ctrl+C（`SIGINT`）仅中止当前 ReAct 回合的 `AbortController`，不直接杀死终端会话。
