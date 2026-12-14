# packages/agent/provider/

三层配置加载、交互式引导、Provider 注册表/工厂以及 OpenAI / Anthropic SSE 协议适配器。

## 文件索引

| 文件 | 职责 |
|---|---|
| `index.ts` | 模块导出 |
| `config.ts` | 三层 YAML 加载（`~/.wuzi/config.yaml` < `{cwd}/.wuzi/config.yaml` < `{cwd}/.wuzi/user-config.yaml`）、深度合并与 `${ENV_NAME}` 插值 |
| `onboarding.ts` | 配置全缺失时的交互式初始化向导，强制写入 `${ENV_NAME}` 环境变量占位符 |
| `sse.ts` | 增量 SSE 流解析器（兼容 UTF-8 多字节跨 chunk 切片与 `\r\n`） |
| `openai-provider.ts` | OpenAI 兼容 `/chat/completions` SSE Provider；配置 `thinking` 时告警并忽略 |
| `anthropic-provider.ts` | Anthropic `/v1/messages` SSE Provider，支持 Extended Thinking（保留 `signature`）与 `cache_control: { type: 'ephemeral' }` |
| `registry.ts` | `ProviderRegistry` 与默认注册表 |  
| `factory.ts` | `createProvider` 工厂函数，负责后端校验与非 Anthropic `thinking` 告警 |

## 约束

- 严禁在代码或默认配置中硬编码任何明文 `api_key`。
- Anthropic 开启 `thinking` 时自动省略 `temperature` 并确保 `max_tokens > budget_tokens`。
