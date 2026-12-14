# packages/agent/prompt/

Prompt 编排模块，保持稳定系统指令在前以配合 Provider Prompt Caching。

## 文件索引

| 文件 | 职责 |
|---|---|
| `index.ts` | 模块导出 |
| `segments.ts` | 7 段固定编码稳定段（`01_identity` ~ `07_output_style`），均标记 `cacheable: true` |
| `env-info.ts` | 动态环境信息（cwd、OS、Shell、日期）与 `AGENTS.md` 指令拼接（`cacheable: false`） |
| `mode-reminder.ts` | 模式提醒（`agent`/`ask`/`plan`）及会话长间隔提醒生成 |
| `prompt-builder.ts` | `PromptBuilder`：按「稳定段 -> 环境信息 -> 历史 -> 模式提醒」顺序组装请求 |

## 约束

- 严禁直接修改 `ConversationMemory` 中已存储的消息对象；尾部模式提醒仅追加到单次请求的浅拷贝上。
- 当历史以 `tool` 结果结尾（ReAct 工具调用中间轮）时，模式提醒退回追加到非缓存系统尾段，防止破坏 Anthropic/OpenAI 角色序列。
