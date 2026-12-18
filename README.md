# sug-mcp

纯本地 TypeScript MCP stdio Server：用确定性文件/符号索引维护事实层，用带证据的共享痕迹维护认知层。运行期间无网络请求、不执行证据中的命令，无向量库或模型依赖。

## 安装与验证

需要 Node >= 22.5.0（内置 `node:sqlite`）；本次验证使用 Node 22.24.0，SQLite 的实验性提示只出现在 stderr。

```sh
npm ci
npm run build
npm run verify
```

`verify` 在 `/tmp/sug-e2e-*` 隔离仓运行，结束自动清理；覆盖全量/增量、非法证据、互补痕迹、新会话预算检索、STALE 调用者级联、复核/替代/推翻与真实 MCP stdio。另检验整批回滚、同名函数唯一绑定/解绑、冲突排序和失败请求后进程继续工作。

## 客户端配置

以下配置模板可用于 Claude Code 项目的 `.mcp.json`，或 Cursor 项目的 `.cursor/mcp.json`（不要放到本仓默认配置中，除非确实希望索引本仓）。将 `SUG_REPO_PATH` 替换为待索引仓库的绝对路径。将服务入口替换为本机的绝对路径；若客户端找不到 Node，请将 `command` 替换为 Node 可执行文件的绝对路径。

```json
{
  "mcpServers": {
    "sug-mcp": {
      "command": "node",
      "args": [
        "/absolute/path/to/sug-mcp/dist/index.js"
      ],
      "env": {
        "SUG_REPO_PATH": "/absolute/path/to/target-repository"
      }
    }
  }
}
```

先调用 `sug_sync_repo`，再通过 `sug_get_context` 的 `symbols[].id` 取得符号 ID。每个工具也支持 `repo_path` 覆盖环境变量；否则采用进程工作目录。每次调用独立打开/关闭同仓数据库，跨进程共享 `.sug/graph.db`，WAL、外键与 5000ms busy timeout 均开启。

配置格式参考 [Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)、[Cursor MCP 文档](https://cursor.com/docs/context/mcp)；stdio 使用 [官方 SDK v1 接口](https://ts.sdk.modelcontextprotocol.io/server)，按任务要求保留 `@modelcontextprotocol/sdk` 包。

## 五个工具

| 工具                         | 主要参数                                                            | 行为                                                                                  |
| ---------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `sug_sync_repo`              | `repo_path?`                                                        | 哈希所有可扫描文件，仅重解析新增/变化文件，返回 Merkle root 和增量计数                |
| `sug_get_context`            | `query`, `entry_symbols?`, `max_tokens?`                            | 词法/符号关联召回，状态、触发类型、置信度与半衰期排序，密度贪心装包                   |
| `sug_record_trace_batch`     | `traces`, `agent_id`, `anchor_commit?`                              | 单事务留痕；任意一项失败则整批回滚                                                    |
| `sug_verify_or_refute_trace` | `trace_id`, `verdict`, `evidence`, `agent_id`, `replacement_trace?` | `confirm` 加 0.15 并激活；`refute` 推翻；`supersede` 原子创建新痕迹、推翻旧痕迹并关联 |
| `sug_suggest_next`           | `focus_symbol?`, `limit?`                                           | 冲突 > 失效 > ACTIVE 未闭环盲区                                                       |

`entry_symbols` 和 `focus_symbol` 接受精确符号 ID 或名称。`max_tokens` 默认 4000，MCP 参数范围 100–1,000,000；预算不足以放入一条完整痕迹时，返回空数组。`limit` 默认 10，范围 1–100。MCP 返回文本内容中的 JSON；错误使用 `isError: true`，不会终止服务。

留痕示例（把 `<symbol-id>` 换成查询结果）：

```json
{
  "agent_id": "agent-a",
  "traces": [
    {
      "trigger_type": "invariant",
      "before_state": "尚不确定 add 的输入边界",
      "pivoting_evidence": [{ "kind": "symbol", "ref": "<symbol-id>" }],
      "updated_conclusion": "add 接受负数输入",
      "remaining_uncertainty": "溢出边界尚待验证",
      "confidence": 0.7
    }
  ]
}
```

`pivoting_evidence` 必须非空，`kind` 为 symbol/file/commit/test/command，`ref` trim 后非空。symbol/file 证据会自动建立 ANNOTATES 并验证目标存在。commit/test/command 是调用方提供的证据标识，不代表服务已运行测试或验证提交内容。额外关系通过 `links: [{to_id,to_kind,link_type}]` 传入，目标必须存在。`contradicts_trace_ids` 可明确指定冲突。

## 实现约定与限制

- Merkle 叶包含相对路径和 SHA-256，内部节点逐层组合。无变更同步不重新解析。文件删除通过外键清理事实层；认知链接保留以说明历史失效来源。
- TS/JS 使用 TypeScript AST 提取文件、类、函数、方法、接口、类型及调用名。语法异常、不支持格式、二进制和超过 2 MiB 的文件安全降级为文件节点。符号 ID 来自路径/种类/限定名称；重命名视为删除再新增。同名重载合并。Python 为正则骨架，包含行号，行号移动可能产生保守失效。
- 调用目标仅在全仓短名称唯一时绑定。尚无 import/export、接收者类型、动态调用或跨语言语义解析，因此唯一名称是结构启发式，不能证明真实运行时调用。后续可用 `SymbolIndexer` 接入 SCIP/LSP，并增强模块解析。
- 变更前采集旧的精确调用者，直接 ANNOTATES 与一跳调用者 ACTIVE 痕迹失效；文件证据在文件变化时也失效。CONFLICT/REFUTED 不自动改为 STALE。
- 互补的 gotcha/invariant 不自动冲突。明确替代措辞只与同符号现存 ACTIVE/CONFLICT 痕迹建立冲突，或使用显式矛盾 ID。自然语言否定检测只是低成本启发式，建议优先显式关系。
- 时间衰减半衰期 30 天，地板 0.25，以创建或最后复核时间为基准；只影响检索排序，不修改持久化置信度。确认/推翻追加证据并保留原创建 agent，尚无独立的复核者事件审计表。
- `estimateTokens` 保守按 UTF-8 字节计数（中文、emoji 与代码标点均计入），统一用于排序、预算和完整 JSON 响应的 `used_tokens`（含 warnings/envelope，不含 MCP JSON-RPC 包装）。它是启发式估算，不是特定模型 tokenizer；后续可替换为模型分词器。符号 JSON 最多占总预算 35%；小预算可能不返回任何条目。
- 扫描跳过符号链接和配置列出的目录，目前不解释 `.gitignore`，会读取/哈希其余文件，包括未跟踪文件。扫描同步执行并保留内容快照，超大仓库可进一步采用流式哈希/持久 Merkle 节点。扫描期间应避免并发编辑；文件读取失败会报告错误并保留原数据库，不会把不可读文件当成已删除。
- SQLite 事务保证单批写入原子性；未实现并发编辑版本锁、完整历史审计或语义矛盾判定。下一步建议增加复核事件表、文件证据版本锚点、SCIP/LSP 与可替换 tokenizer。
