# packages/agent/modules/context/

上下文压缩六件套。

## 文件索引

| 文件 | 职责 |
|---|---|
| `index.ts` | 模块导出 |
| `token-counter.ts` | CJK 感知字符估算 + 基于 Provider 真实 `usage` 的 EMA 校正因子 |
| `tool-result-spill.ts` | 超长工具结果落盘保存并生成头尾预览与路径指引 |
| `offload-manager.ts` | 单条超限 + 合计预算双层 offload 管理器 |
| `turn-partitioner.ts` | 按逻辑轮次（`user` 为界）分区历史，默认完整保留最近 4 轮且不拆散 `tool_use`/`tool_result` |
| `summarizer.ts` | 调用模型生成结构化摘要，模型异常时降级为确定性兜底摘要 |
| `compaction-orchestrator.ts` | 总编排器：编排 offload -> 分区 -> 摘要，并包含连续失败熔断器 |

## 约束

- 分区与替换不得切断 `assistant(toolCalls)` 与其对应 `tool` 结果的配对。
- 熔断器触发（`isCircuitOpen() === true`）后自动跳过非强制压缩，直到 `/clear` 或调用 `resetCircuitBreaker()`。
