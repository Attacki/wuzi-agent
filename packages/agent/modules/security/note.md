# packages/agent/modules/security/

五层安全网关：黑名单 -> 沙箱路径 -> 规则 -> 权限档位兜底 -> HITL 人工确认。

## 文件索引

| 文件 | 职责 |
|---|---|
| `index.ts` | 模块导出 |
| `blacklist.ts` | 第一层：高危命令正则与敏感系统/密钥路径硬黑名单 |
| `sandbox.ts` | 第二层：基于 `safeResolve` 的沙箱路径越界检查（默认 `cwd`） |
| `rules.ts` | 第三层：`RuleStore`，支持全局（`~/.wuzi/rules.yaml`）、项目（`{cwd}/.wuzi/rules.yaml`）持久化与会话临时规则 |
| `tiers.ts` | 第四层：`strict \| default \| permissive` 权限档位兜底映射 |
| `hitl.ts` | 第五层：HITL 提示契约（`once \| session \| permanent \| cancel`） |
| `gateway.ts` | `SecurityGateway`：串联五层决策链并落地 `session` / `permanent` 授权规则 |

## 约束

- 黑名单与沙箱越界拦截优先级始终高于任何 `allow` 规则与 `permissive` 档位。
- 规则优先级为：`session > project > global`，同级内 `deny > ask > allow`。
