# Arrow 补齐实施清单

> 依据：`docs/参考实现-全流程技术文档.md`（参考实现上游 `ca36afa`，2026-12-02）
> 被改造对象：`app/server.mjs`（5,709 行）+ `app/public/app.js`（3,868 行）
> 编写日期：2026-12-06
> 定位：这不是「参考实现有什么我们没什么」的罗列，而是**按参考实现的真实做法给出可落地的实现方案**

---

## 0. 阅读方式

每条任务包含五个字段：

| 字段 | 含义 |
|---|---|
| **参考实现怎么做** | 抄它的做法，附文档章节与源码位置 |
| **我们现状** | 当前代码位置与实际行为（已 grep 核实） |
| **怎么补** | 具体改哪个函数、加什么字段 |
| **验收** | 怎么验证改对了 |
| **成本** | 人时估算 |

任务按 **P0 → P3** 分级，P0 是不补就会出事故的。

---

## P0：数据安全与正确性（不补会丢数据 / 丢请求）

### P0-1　整包覆盖写入 → 加写入队列与版本号

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | `EventSink` 在**一个数据库事务**里提交「事件 + 投影 + 命令回执 + Outbox」（文档 §5.3）。SQLite 提供原子性与串行化。 |
| **我们现状** | `storage.mjs` 的 `save(doc)` 把整个 `db.json` 一条 JSON 覆盖写入 Supabase（`on_conflict=id`）。两个用户同时操作时，**后写者抹掉先写者**。 |
| **怎么补** | ① `storage.mjs` 加串行写入队列：`let chain = Promise.resolve()`，每次 `save` 排进 chain。② doc 里加 `version` 自增。③ Supabase 写入带 `If-Match` 语义（`?version=eq.N`），失败则重读重放。④ 本地文件模式写临时文件再 `rename`（原子替换）。 |
| **验收** | 两个浏览器同时改不同项目 → 两边数据都在；模拟写入失败 → 文件不损坏。 |
| **成本** | P0-1 全部 4 小时 |

---

### P0-2　多权限请求并发 → 槽位改队列

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | 文档 §6.5 明确：「**一轮里可能有多个权限请求**，不能只处理第一个」。参考实现用挂起 TurnItem 列表承载，每个请求独立 id、独立可拒绝。 |
| **我们现状** | `client.activeQuestionId` 是**单个字符串槽**。同一轮第二个权限请求进来时，会覆盖第一个，第一个的 `answerPermission` 失效。今天已修掉「写回时误清 answerPermission」的问题，但**多请求并发仍是坏的**。 |
| **怎么补** | 把 `client.activeQuestionId`（字符串）改为 `client.pendingQuestions = Map<id, {resolve, ex}>`。`answerPermission` 改为带 id 参数：`client.answerPermission(questionId, optionId)`。`applyAnswer` 从 `message.acpRequestId` 拿到 questionId 去 Map 里取。超时只清自己那一条。 |
| **验收** | 构造一轮触发两个权限请求的对话 → 两张卡都在、都能单独回答、都不超时。 |
| **成本** | 3 小时 |

---

### P0-3　密钥明文 → 至少不落云端明文

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | 独立 `secrets` 模块，**密钥只在服务端解析与注入，客户端不接触明文**（文档 §12 安全）。 |
| **我们现状** | `db.customModels[].apiKey` 明文存于 `db.json`，而 `db.json` 又整包推到 Supabase。`~/.workbuddy/models.json` 也是明文（那是 CLI 的格式，不改）。 |
| **怎么补** | ① 最小版：Supabase 存之前剔除 `apiKey` 字段，改写 `data/secrets.local.json`（gitignore），运行时合并。② 进阶：用 Node `crypto` 以机器指纹派生密钥做 AES-GCM 加密。③ 前端 `customModelView()` 已经只返回 `apiKeyMasked`，无需改。 |
| **验收** | Supabase 表里 `select doc` 搜不到 `sk-` 字符串；功能不受影响。 |
| **成本** | 2 小时 |

---

## P1：能看见 → 补齐可观测性与增量同步

### P1-1　整包广播 → 增量事件推送

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | `ws.ts` 的 `snapshotThenLive`（文档 §5.6）：先取**有界快照**（限行数/轮数），再从 `snapshotSequence` 读历史事件，最后接实时订阅；客户端按 `sequence` 去重重叠部分，支持 `afterSequence` 续传。 |
| **我们现状** | `broadcast()` 只推 `{type:"state"}` 一个信号，前端 `connectEvents` 收到后 `scheduleReload()` → `GET /api/state` **整包重拉**。消息越多越慢。 |
| **怎么补** | ① 每条 message 加自增 `seq`（全局单调）。② `broadcast()` 改为推 `{type:"events", seq, items:[新消息], ops:[改/删]}`，只推变化。③ 前端维护 `state.lastSeq`，收到增量后**追加**而非重拉；发现 `seq` 断层才整包拉。④ `/api/state` 支持 `?since=<seq>` 返回增量。 |
| **验收** | 连续发 20 条消息，Network 面板里 `/api/state` 只调 1 次，其余全是 SSE 增量。 |
| **成本** | 5 小时 |

---

### P1-2　看不懂的卡片 → 工具调用结构化

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | `session/update` 的 `tool_call` / `tool_call_update` 携带**工具名、kind、状态、rawInput/rawOutput、locations**，规范化为 `TurnItem` 后渲染成结构化工具卡（文档 §6.4）。 |
| **我们现状** | 只取了 `title / paths / status` 三个字段，`rawInput` / `rawOutput` 全丢。界面上只有一句「写文件 x.md」。 |
| **怎么补** | `client.onTool` 的载荷扩展为 `{toolId, name, kind, status, input, output, paths, duration}`。前端渲染成可折叠卡片：标题=动作白话，展开=输入参数 + 输出 + 耗时。与已有的 `explainCommand()` 复用。 |
| **验收** | 触发一次 `ls` → 卡片显示「列出目录」+ 可展开的参数与输出。 |
| **成本** | 4 小时 |

---

### P1-3　看不到改动 → Turn Diff 视图

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | 真源是 **Git + 隐藏 ref 检查点**，`getTurnDiff` / `getFullThreadDiff` 查询（文档 §8.3）。`checkpointCaptureIndex` 用 `git diff-tree` 生成更新列表。 |
| **我们现状** | Worktree 三件套（`agentWorktree` / `mergeAgentWorktree` / `discardAgentWorktree`）已有，**但合并前没有 diff 视图**，只能「合」或「扔」。 |
| **怎么补** | ① 每轮 run 结束后，对 Agent 的 worktree 执行 `git diff --stat` + `git diff`，存进 `run.diff`。② 合并前弹窗展示 diff（复用现有 modal）。③ 提供「查看完整 diff」跳转到文件对比。 |
| **验收** | Agent 改一个文件 → 运行卡上出现「改动 1 文件 +12 -3」，点开看到具体行。 |
| **成本** | 4 小时（不含前端 diff 高亮则 2.5 小时） |

---

### P1-4　`session/update` 类型覆盖不全

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | 处理 6 类：`agent_message_chunk`、`agent_thought_chunk`、`tool_call/update`、`session_info_update`、`available_commands_update`、`config_option_update`、`usage_update`（文档 §6.4）。 |
| **我们现状** | **只处理 2 类**：`agent_message_chunk`、`tool_call/tool_call_update`。思考流、用量、阶段信息全丢。 |
| **怎么补** | 逐类补分支：<br>· `agent_thought_chunk` → 折叠的「思考中」区块<br>· `usage_update` → 记到 `executions[runId].usage`，界面显示 token 数<br>· `session_info_update` → 更新 run 的阶段文案<br>· `available_commands_update` → 斜杠命令列表<br>· `config_option_update` → 刷新模型下拉 |
| **验收** | 对话时能看到「思考中」可展开；一轮结束后显示「本轮 1,234 tokens」。 |
| **成本** | 5 小时 |

---

## P2：协议能力补齐

### P2-1　MCP 全空 → 打通 MCP 注入

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | `session/new` 必须带 MCP servers 与 roots（文档 §6.3：「省略会清空 Agent 已存的根目录」）。`mcp/mcpApps` 模块负责注入，`mcpOverAcpBridge.ts` 桥接。 |
| **我们现状** | `mcpServers: []` 出现 4 处，**全是空数组**。每个 Agent 都是孤岛，接不上外部工具。 |
| **怎么补** | ① 项目配置里加 `mcp` 段（`CONFIG_SECTIONS` 目前有 5 项，加第 6 项）。② `openAcpSession` 里把项目配置的 MCP server 组装进 `session/new` 的 `mcpServers`。③ 同时发 `mcp/roots`，让 agent 知道工作区根。④ UI 加 MCP 配置表单（命令、参数、环境变量）。 |
| **验收** | 配一个 filesystem MCP → Agent 能列出工作区外的目录（受 roots 限制）。 |
| **成本** | 1 天 |

---

### P2-2　Terminal 能力缺失

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | `clientCapabilities.terminal` 声明后，实现 `terminal/create`、`terminal/output`、`terminal/wait_for_exit`、`terminal/kill`、`terminal/release`；有 `MAX_LIVE_TERMINALS` 并发上限与未释放上限（文档 §6.6）。 |
| **我们现状** | `clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } }`，**没有 terminal**。Agent 请求终端服务时落空。 |
| **怎么补** | ① `initialize` 加 `terminal: true`。② 实现 5 个方法（`node-pty` 或 `child_process`）。③ 加并发上限（建议 4 个活终端）。④ 输出走 P1-1 的增量推送。 |
| **验收** | Agent 请求起终端 → 界面出现终端面板，能看到实时输出。 |
| **成本** | 1 天 |

---

### P2-3　`session/load` 恢复不可靠

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | 文档 §6.3 点名这是坑：「**很多 Agent 可能永远不回 `session/load`**」，用「replay 静默」判定已加载，超时回落 `session/new`。 |
| **我们现状** | 有 `session/load`，失败回落 `session/new`，但**没有超时判定**——如果 agent 不回也不报错，会一直挂着。 |
| **怎么补** | ① `session/load` 加 5 秒超时。② 判定规则：收到任何 `session/update` 即认为加载成功。③ 超时后静默回落 `session/new`，并在 UI 提示「上下文未能恢复」。 |
| **验收** | 杀掉 agent 进程再发消息 → 5 秒内自动新建会话，不卡死。 |
| **成本** | 2 小时 |

---

### P2-4　`session/cancel` 无门槛

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | 文档 §6.3：「必须等 Provider 的 turn-started 信号再取消，避免早期 Stop 被忽略」。所有出站进同一 FIFO 队列，`session/cancel` 不可能越过 `session/prompt`。 |
| **我们现状** | `cancelActive()` 直接发 `session/cancel`，不判断 turn 是否已开始。用户手快点了停止，CLI 可能忽略。 |
| **怎么补** | ① 记录 `client.turnStarted`（收到首个 `session/update` 即置 true）。② `cancelActive` 时若未开始，改为「标记待取消」，在首个 update 后立即发。③ 出站消息统一走队列（`client.send` 已用 Promise 顺序，基本满足）。 |
| **验收** | 发消息后立刻点停止 → 能真正停下。 |
| **成本** | 2 小时 |

---

## P3：工程与产品

### P3-1　有界线程快照

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | `getThreadSnapshotWindow` 限制行数与用户轮数；历史分页；长输出只保留 tail（文档 §5.6、§12 性能）。 |
| **我们现状** | `project.messages` 上限硬编码 400 条（`postMessage` 里 `splice`），整包推送。 |
| **怎么补** | `/api/state` 支持 `?limit=50&before=<msgId>` 分页；UI 上滑加载更早消息；单条消息的 `output` 超过 64KB 截断并标记。 |
| **成本** | 4 小时 |

---

### P3-2　`fs/write_text_file` 代写无确认

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | 文档 §8.2：主路径是 **Agent 在自己 worktree 里直接写**，参考实现不替它写业务文件；代写只是协议能力。 |
| **我们现状** | `fs/write_text_file` 直接写进工作区并登记资产，**不问用户**。 |
| **怎么补** | ① 默认改为「拒绝代写」，让 Agent 自己写（更符合参考实现）。② 或保留代写但加一层确认（复用权限卡机制）。 |
| **成本** | 3 小时 |

---

### P3-3　用量统计

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | `usage_update` 事件 + `usage` 模块；额度错误归类为 `usage_limit` 并带重置时间（文档 §12）。 |
| **我们现状** | `grep usage` 无实际实现，不知道花了多少 token。 |
| **怎么补** | 依赖 P1-4 的 `usage_update` 处理，把每轮 token 累加到 `project.usage`，项目页显示。 |
| **成本** | 3 小时（依赖 P1-4） |

---

### P3-4　重启恢复：effect 退役而非重放

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | 文档 §8.5：`ProjectionRecovery`、`ProviderRuntimeRecoveryService`、`RestartContinuation`；**丢失 Provider 进程对应的 effect 退役而不是重放**。 |
| **我们现状** | 服务重启 → 所有 ACP 子进程消失 → 运行中的 run 卡片永久停在「进行中」（今天就清掉了 4 张僵尸卡）。 |
| **怎么补** | ① 启动时扫描 `executions`，把所有 `working/waiting` 的标记为 `stopped` 并附原因「服务重启，本轮中断」。② 不自动重发（避免重复副作用）。③ UI 提供「重发」按钮。 |
| **验收** | 重启服务 → 旧卡片变「已中断」，不再僵尸。 |
| **成本** | 2 小时 |

---

### P3-5　附件的路径穿越防护

| 项 | 内容 |
|---|---|
| **参考实现怎么做** | `attachmentPaths.ts` 拒绝空路径、`..`、NUL，确保解析结果仍在 `attachmentsDir` 下（文档 §9）。 |
| **我们现状** | `fs/read_text_file` / `fs/write_text_file` 有 `target.startsWith(root + sep)` 检查（3919 行），**已具备**。 |
| **结论** | ✅ 已实现，本条仅作记录，无需改动。 |

---

## 实施顺序建议

```
第一批（P0，一天内）     P0-1 写入队列 → P0-2 多权限队列 → P0-3 密钥
第二批（P1，两天）       P1-1 增量推送 → P1-3 Diff 视图 → P1-2 工具卡 → P1-4 update 补全
第三批（P2，三天）       P2-3 load 超时 → P2-4 cancel 门槛 → P2-1 MCP → P2-2 Terminal
第四批（P3，按需）       P3-4 重启恢复 → P3-1 分页 → P3-3 用量 → P3-2 代写确认
```

**依赖关系：**

- `P1-2 工具卡` 依赖 `P1-1 增量推送`（否则每次刷整包，卡片会闪）
- `P3-3 用量` 依赖 `P1-4 update 补全`
- `P2-2 Terminal` 依赖 `P1-1`（输出要走增量）

---

## 明确不做（记录决策）

| 项 | 参考实现有 | 不做的理由 |
|---|---|---|
| 事件溯源（Command/Event/Projection/Outbox） | ✅ 完整 | 需重构整个同步模型，1 周+；当前 `db.json` 规模（400 条消息）尚未到必须引入的临界点 |
| Checkpoint 隐藏 ref | ✅ | 依赖事件溯源；可先用 P1-3 的 Git diff 替代 80% 需求 |
| 回滚 | ✅ | 同上；worktree 丢弃已覆盖大部分场景 |
| 桌面端 / 移动端 | ✅ | 无明确需求；浏览器已够用 |
| SSH / Tailscale 远程 | ✅ | 局域网配对码已覆盖当前场景 |
| PR 同步 | ✅ | 团队尚未使用 GitHub PR 流程 |
| 定时任务 / 工作流脚本 | ✅ | 无需求 |

---

## 附：核实方式

本文所有「我们现状」均为代码实测，可复现：

```bash
# P0-1 整包覆盖
grep -n "JSON.stringify({ id: STATE_ID" app/storage.mjs

# P0-2 单槽位
grep -c "activeQuestionId" app/server.mjs     # 单变量，非 Map

# P0-3 明文 Key
grep -n "apiKey" app/server.mjs | head

# P1-1 只有信号
grep -n 'type: "state"' app/server.mjs
grep -n "scheduleReload" app/public/app.js

# P1-4 update 类型覆盖
grep -n "sessionUpdate ===" app/server.mjs

# P2-1 MCP 全空
grep -n "mcpServers" app/server.mjs

# P2-2 能力声明
grep -n "clientCapabilities" app/server.mjs

# P3-4 僵尸卡
curl -s http://127.0.0.1:4930/api/state | grep -o '"kind":"run","stopped":false'
```

关键文件索引：

| 主题 | 位置 |
|---|---|
| 存储层（需改 P0-1） | `app/storage.mjs` 全文 62 行 |
| 权限请求（需改 P0-2） | `app/server.mjs` ~1256–1400 |
| `session/update`（需改 P1-4） | `app/server.mjs` `case "session/update"` |
| SSE 广播（需改 P1-1） | `app/server.mjs` `broadcast()` ~4270 |
| 能力声明（需改 P2-2） | `app/server.mjs` ~3509 |
| 会话建立（需改 P2-1/P2-3） | `app/server.mjs` `openAcpSession()` ~3380 |
| Worktree（需改 P1-3） | `app/server.mjs` ~2692–2800 |
| 重启恢复（需改 P3-4） | `app/server.mjs` 启动段 ~565 |
