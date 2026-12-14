# packages/agent-tools/ (`@wuzi-agent/tools`)

内置工具包，提供 6 个核心工作区工具及最小路径/结果辅助函数。

## 文件索引

| 文件 | 职责 |
|---|---|
| `index.ts` | 包导出与 `createBuiltinTools()` 工厂 |
| `types.ts` | `ToolDefinition`、`ToolOutput`、`ToolExecutionContext`、`ReadTracker` 契约 |
| `shared/path.ts` | `safeResolve` 与 `PathEscapeError`（词法 + 最近存在祖先 realpath 校验，防符号链接逃逸） |
| `shared/result.ts` | `okResult`、`errResult`、行号格式化、超长输出截断与 `InMemoryReadTracker` |
| `read-file.ts` | `read_file`：支持行范围读取、二进制检测并登记 `ReadTracker` |
| `write-file.ts` | `write_file`：自动建父目录、写文件并登记 `ReadTracker` |
| `edit-file.ts` | `edit_file`：唯一精确匹配替换，强制先读后改 |
| `exec-command.ts` | `exec_command`：Windows 优先发现 Git Bash（避开 WSL `System32\bash.exe`），缺失时回退 `cmd /c` |
| `find-files.ts` | `find_files`：基于 `Bun.Glob` 查找文件，默认跳过 `.git`/`node_modules`，上限 200 条 |
| `search-content.ts` | `search_content`：正则内容检索，跳过二进制文件，上限 50 条 |
| `tests/` | 路径防逃逸与 6 个工具的单元测试 |

## 约束

- `edit_file` 禁止使用 `String.prototype.replace` 直接替换（防止 `$&` 等模式字符误解析），必须使用精确切片拼接。
- 涉及工作区路径的所有工具必须在工具侧经过 `safeResolve` 校验。
