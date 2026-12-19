# 子 Agent 折叠展示 · Token 用量核算 · 按项目自动配置 Agent · 仓库对接

**实现方案 v1.0**　｜　评估日期：2026-12-19　｜　评估对象：`Arrow`（`app/` + `web/`）
**性质**：只做现状评估与实现方案，不改任何代码。

---

## 0. 结论摘要

这四件事**不是从零开始**，但当前能力都停在「能跑通」而不是「能看清、能算准、能配置、能对接」：

| 目标 | 现有基础 | 真实缺口 | 结论 |
|---|---|---|---|
| 派活时子 Agent 折叠 | 已有 `<dispatch>` 拆任务、`dispatchedBy` 标签、`AgentProcessModal` 单 Agent 进程视图 | **没有持久化的父子运行关系**；聊天流是平的；`parentRunId` 只在内存参数里传了一次，没落到消息上 | 数据模型缺一层 `dispatch`，UI 才谈得上折叠 |
| 点进去看详细工作进程 | ACP/Codex 都能收到文本、思考、工具、命令、文件事件；Codex 路径会把 `activities` 落到结果卡 | **事件只活在内存 `executions`（5 分钟）**；ACP 的思考、工具流、权限记录不落库；custom 路径的 activities 也不落库 | 需要「运行事件流」持久化 + 分页接口 |
| Token 消耗 | ACP `usage_update` 有 `used/size/cost`；`usage.mjs` 已有按项目/Agent/模型/天汇总 | **把「上下文占用」当成「计费 token」在用**；Codex、自定义 API、远端 Agent 三条路径基本没有 token；ACP 运行卡不写 `model` | 需要 v2 用量口径 + 分执行路径采集，明确「未上报」≠ 0 |
| 按项目内容自动配置子 Agent | 有全局 Agent 模板、项目 `assistants`、`config` 五类分区、MCP 注入、本机 Agent 探测/扫描、模型目录 | **没有项目内容分析、没有候选 Agent 方案、没有批量应用与校验**；创建项目只收一句话 | 新增 blueprint（方案）数据模型 + 规则引擎优先、LLM 可选增强 |
| 仓库对接 | 工作区自动 git、`repo/` 主仓、每 Agent worktree、合并/丢弃、检查点、diff | **只有本地仓**；无 origin、无 clone/fetch/pull/push、无 PR、无凭据管理、无远端状态 | 新增 `project.repo` 与 `lib/repos.mjs`，按 provider 适配扩展 |

**一句话判断**：先把「运行身份 + 事件流 + 用量口径」这三件底层事做对，折叠展示和 token 明细是自然结果；自动配置和仓库对接可以并行设计，但都要复用这套运行/用量底座。

---

## 1. 评估范围与方法

逐文件读过并核对到行号：

- 服务端：`app/server.mjs`（7,568 行，路由 / SSE / ACP 编排 / 权限 / 检查点 / worktree / 远端 Agent）、`app/remote-agents.mjs`、`app/storage.mjs`、`app/usage.mjs`、`app/blob-storage.mjs`
- `app/lib/`：`auth.mjs`、`config.mjs`、`git.mjs`、`leases.mjs`、`worktrees.mjs`
- `app/tools/`：`run-tests.mjs`、`usage-test.mjs`、`api-tests.mjs`、`worktrees-*-test.mjs`、`demo-agent.mjs`、`remote-agent.mjs`
- 前端：`web/src/lib/types.ts`、`delta.ts`、`store/app.ts`、`ChatView.tsx`、`MessageItem.tsx`、`cards/RunCard.tsx`、`cards/ResultCard.tsx`、`AgentProcessModal.tsx`、`UsageModal.tsx`、`AssistantModal.tsx`
- 既有设计文档：`Agent一键配置设计_v1.1.md`、`科研协作线_共同仓库与多人共编方案_v1.0.md`、`docs/工作区隔离_方案与任务分配.md`、`docs/Arrow功能对照与差距清单.md`（注意：该差距清单写于 2026-12-06，其中检查点、用量、增量推送、Terminal 等多数已落地，**以本文的源码核对为准**）

---

## 2. 现状评估

### 2.1 服务端骨架与路由地图

`server.mjs` 是单进程、零第三方运行时依赖的 Node ESM 服务，所有请求在一个大 handler 里按 `pathname` 分发（[server.mjs#L5393-L5405](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5393-L5405)）。与会话/编排相关的主要路由族：

| 路由族 | 位置 | 作用 |
|---|---|---|
| `GET /api/state`（快照 + `?since=` 增量） | [L5457-L5528](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5457-L5528) | 首屏快照；断线补拉 |
| `GET /api/events` | [L5705-L5725](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5705-L5725) | SSE：`hello` / `delta` / `state` / `notify` |
| `POST /api/projects` | [L5727-L5755](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5727-L5755) | 建项目（只收句子/目标） |
| `POST /api/projects/:id/messages` | [L6214-L6301](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L6214-L6301) | 发消息、@ 解析、派活分流 |
| `POST /api/projects/:id/handoff` | [L6305-L6362](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L6305-L6362) | 交接/复核 |
| `POST /api/projects/:id/assistants` | [L6575-L6607](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L6575-L6607) | 把全局 Agent 接进项目 |
| `POST/PATCH/DELETE /api/projects/:id/config` | [L6633-L6681](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L6633-L6681) | 项目配置五类分区 |
| `GET /api/projects/:id/agents/:aid/process` | [L5804-L5870](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5804-L5870) | 单 Agent 跨轮进程聚合 |
| `GET /api/usage`、`GET /api/projects/:id/usage` | [L5878-L5894](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5878-L5894) | 全站 / 单项目用量 |
| `GET/POST/DELETE /api/projects/:id/checkpoints...` | [L5897-L6007](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5897-L6007) | 检查点 / diff / 回滚 |
| `/api/projects/:id/worktrees...` | [L6046-L6131](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L6046-L6131) | 工作区看板 / 合并 / 丢弃 / env |
| `POST /api/projects/:id/runs/:mid/resume` | [L5758-L5801](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5758-L5801) | 中断后续跑 |
| `GET/POST /api/settings/agents`、`/api/agents/detect`、`/api/agents/scan` | [L7010-L7150](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7010-L7150) | Agent 模板、本机探测 |
| `/api/gateway/*` | [L7176-L7229](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7176-L7229) | 对外把 Arrow 当 Agent 调用 |

存储层：`app/storage.mjs` 默认 `data/db.json` 单文档，配了 Supabase 则整份 JSON 存一张表的 `id=main`；写入串行队列 + 原子替换（[storage.mjs#L19-L41](file:///workspace/Arrow-o2dsu2mm/app/storage.mjs#L19-L41)、[#L116-L143](file:///workspace/Arrow-o2dsu2mm/app/storage.mjs#L116-L143)）。这决定了**任何大块事件数据都不能直接塞进消息对象**。

### 2.2 派活与执行编排：链路是通的，关系没落库

当前主链路（以 ACP 为例）：

```text
POST /api/projects/:id/messages
  └─ parseMentions()                       解析 @ 人和 @ Agent
      ├─ 只 @ 主 Agent 且项目里还有别的 Agent
      │    → scheduleRealReply(dispatchPrompt(...), primary, {expectDispatch:true})
      │         └─ 主 Agent 输出 <dispatch>[{agent,task}]</dispatch>
      │              → extractDispatch()
      │              → 为每个 task 再 scheduleRealReply(..., {dispatchedBy, parentRunId})
      ├─ @ 了多个 Agent → 逐个 scheduleRealReply 并行
      ├─ @ 了单个 Agent → scheduleRealReply
      └─ 谁都没 @ → 主 Agent 兜底
  └─ 每个 schedule*Reply 内部
       acquireWorkspaceLease() → openAcpSession()/spawn Codex/custom
       postMessage(kind:"run") → 执行 → 同一 message.id 改成 kind:"result"
```

关键实现点：

- `<dispatch>` 提示词与解析：[dispatchPrompt L1414-L1432](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1414-L1432)、[extractDispatch L1395-L1412](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1395-L1412)
- 子任务并行调度：[L1849-L1884](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1849-L1884)，其中 `parentRunId: run.id` 只出现在调度参数里（[L1872](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1872)）
- Agent 之间 @ 接力：[dispatchAgentMentions L1056-L1078](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1056-L1078)，限 3 跳、链路去重（`handoffMeta` [L1047-L1054](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1047-L1054)）
- ACP 运行卡创建：[L1491-L1516](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1491-L1516)；结果卡改写：[L1800-L1826](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1800-L1826)
- Codex 运行卡：[L1974-L1987](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1974-L1987)
- 自定义 API 运行卡：[L2479-L2489](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2479-L2489)
- 远端 Agent 不本地起进程，事件投给 WebSocket 连接：[scheduleRemoteReply L7418-L7493](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7418-L7493)、[remote-agents.mjs#L100-L288](file:///workspace/Arrow-o2dsu2mm/app/remote-agents.mjs#L100-L288)

**关键事实**：

1. 每次执行就是一条消息，`message.id` 同时充当 runId；结束后原消息从 `kind:"run"` 改成 `kind:"result"`，**没有独立的 run 记录**。
2. 子任务消息上只有 `dispatchedBy`（人名字符串）、`handoffDepth`、`handoffChain`；**`parentRunId` 没有写入消息**，因此重启/刷新后无法可靠还原树。
3. `handoffMeta()` 在结果卡阶段才合并进去（[L1815](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1815)），运行中的卡片没有完整链路信息。
4. 群聊消息统一进 `project.messages`，前端按时间平铺（[ChatView.tsx#L213-L219](file:///workspace/Arrow-o2dsu2mm/web/src/components/ChatView.tsx#L213-L219)），只在结果卡上打一个「X 派发」标签（[MessageItem.tsx#L143](file:///workspace/Arrow-o2dsu2mm/web/src/components/MessageItem.tsx#L143)）。

### 2.3 事件与实时推送：内存态强、持久态弱

**推送结构**：

- `executions` 是内存 `Map`（[server.mjs#L3915](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L3915)），只保留「运行中/等待中/最近 5 分钟」的项（[activityExecutions L873-L877](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L873-L877)）。
- 每次 `broadcast()` 120ms 合并后 `flushDelta()`，把 `executions` 全量塞进每个 SSE 帧（[L923-L961](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L923-L961)）。
- 增量日志只保留 200 条（[L869-L870](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L869-L870)），断线补拉靠 `?since=` 合并消息（[L5478-L5528](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5478-L5528)）。
- 前端对未知 `type` 直接忽略（[store/app.ts#L180-L200](file:///workspace/Arrow-o2dsu2mm/web/src/store/app.ts#L180-L200)），这给新增 SSE 帧留了兼容空间。

**事件采集能力**：

| 事件 | ACP 路径 | Codex 路径 | 自定义 API 路径 | 远端路径 |
|---|---|---|---|---|
| 文本增量 | `agent_message_chunk` → `onText`（[L4588-L4590](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L4588-L4590)） | `agent_message`（[L2163-L2168](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2163-L2168)） | 一次性返回 | `message.delta` 累积（[L7316-L7319](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7316-L7319)） |
| 思考 | `agent_thought_chunk`，只存内存 `ex.thought`（截 4000） | `reasoning` 事件，落 `activities`（[L2212-L2218](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2212-L2218)） | 无 | 无 |
| 工具调用 | `tool_call/tool_call_update`，按 toolId 合并（[L1523-L1562](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1523-L1562)） | `command_execution` / `file_change`（[L2169-L2211](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2169-L2211)） | `onActivity` 只有标题（[L2526-L2533](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2526-L2533)） | 无 |
| 命令输出 | 终端卡片，截 4000（[L4692-L4705](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L4692-L4705)） | `aggregated_output` 截 800（[L2174-L2181](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2174-L2181)） | 无 | 无 |
| 权限请求/选择 | `session/request_permission`（[L4624-L4643](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L4624-L4643)） | 无 | 无 | 无 |
| 卡内持久化 | 只把 `run.tools` 留在运行卡（[L1559](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1559)），`activities`/`thought` 不落库 | 结果卡落 `activities` ≤40（[L2104-L2126](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2104-L2126)） | `finishCustomRun` 改写结果卡时**没有复制** `ex.activities`（[L2565-L2574](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2565-L2574)） | 不落库 |

**结论**：`executions` 是「实时面板」，不是「运行账本」。当前端关掉超过 5 分钟，或服务重启，ACP 的思考、工具调用过程、权限决策基本不可回看；`AgentProcessModal` 能看到的只是 `tools` 或 Codex 的 `activities`（[AgentProcessModal.tsx#L54-L231](file:///workspace/Arrow-o2dsu2mm/web/src/components/AgentProcessModal.tsx#L54-L231)）。

### 2.4 用量现状：口径混用是最大问题

**数据形状**（`usage.mjs` 注释与实现）：

```js
// message = { author, at, kind, model?, usage?: { used, size, cost?, at } }
// used / size = Agent 上报的「上下文占用 / 上下文窗口」
```

- `usage.mjs` 明确写了 `used` 不是账单 token，只是数量级参考（[usage.mjs#L8-L16](file:///workspace/Arrow-o2dsu2mm/app/usage.mjs#L8-L16)）。
- 但 `aggregateUsage` 仍把 `usage.used` 当作「这一轮消耗的 token」累加并乘单价（[usage.mjs#L161-L196](file:///workspace/Arrow-o2dsu2mm/app/usage.mjs#L161-L196)）。
- 价目表只有一个综合单价（默认 `deepseek-flash: 2`、`gpt: 20`、`claude: 25`、`default: 10`，单位元/百万 token，[L23-L28](file:///workspace/Arrow-o2dsu2mm/app/usage.mjs#L23-L28)），不区分输入/输出/缓存。
- 前端 UsageModal 已经把口径写清楚（「上下文」而不是「消耗」，[UsageModal.tsx#L42-L68](file:///workspace/Arrow-o2dsu2mm/web/src/components/UsageModal.tsx#L42-L68)），但汇总数字仍容易被误读为账单。

**四条执行路径的真实 token 能力**：

| 路径 | 上下文 used/size | 输入/输出 token | 供应商 cost | 模型名落库 |
|---|---|---|---|---|
| ACP（CodeBuddy/Trae/其他） | ✅ `usage_update`（[L4611-L4612](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L4611-L4612)） | ❌ 标准 `usage_update` 没有 | 可能带 `cost`（[L1573](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1573)） | ❌ ACP 运行卡没写 `model`（[L1491-L1502](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1491-L1502)） |
| Codex CLI `exec --json` | ❌ 不采集 | ⚠️ `turn.completed` 通常带 `usage`，当前直接 `finish(false)` 丢弃（[L2220](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2220)） | ❌ | ✅ 运行卡有 `model`（[L1978](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1978)） |
| 自定义 OpenAI 兼容 API | ❌ 不采集 | ⚠️ 响应 `usage` 未解析（[customChat L2403-L2451](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2403-L2451)） | ❌ | ✅ 运行卡有 `model`（[L2483](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2483)） |
| 远端 Agent | ❌ 不采集 | ⚠️ 只接受 `usage.tokens` 一个总数，且只写审计（[L7364](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7364)、[recordAudit L7398-L7403](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7398-L7403)） | ❌ | ❌ |

另外：

- 一轮结束只把**最后一次** `usage_update` 写到消息上（[L1747-L1757](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1747-L1757)），`project.usage` 每轮被覆盖，只累加 `turns`。
- 结果卡会保留 `usage`（`target.usage = turnUsage`），所以 `usage.mjs` 能按消息汇总；但**同一轮的中间增长过程丢失**。
- `/api/projects/:id/agents/:aid/process` 返回每轮 `usage` 和 `activities`（[L5814-L5846](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5814-L5846)），但只有 `used/size`，没有输入/输出。
- 现有回归 `usage-test.mjs` 全部建立在「used 当作消耗」的口径上，改动口径必须同步改测试（[usage-test.mjs#L43-L61](file:///workspace/Arrow-o2dsu2mm/app/tools/usage-test.mjs#L43-L61)）。

### 2.5 自动配置现状：有零件，没有装配线

已有零件：

| 能力 | 位置 | 说明 |
|---|---|---|
| 全局 Agent 模板 | `db.agents`（seed [L231-L248](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L231-L248)） | `{id,name,role,capability,artifactFolder,instanceId,model,color,primary}` |
| 新增/编辑/设主 Agent | [L7090-L7143](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7090-L7143) | 全局配置 |
| 项目内 Agent | [L6575-L6617](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L6575-L6617) | 从全局模板接入，按 `agentId` 去重 |
| 项目配置五类分区 | `lib/config.mjs#L3-L9` | `instructions / connectors / experts / skills / schedules / mcp` |
| 配置模板 | `lib/config.mjs#L11-L33` | 仅两个演示项目的硬编码模板 |
| 配置 CRUD | [L6633-L6681](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L6633-L6681) | 增删改启用状态 |
| MCP 注入 | [mcpServersFor L4389-L4398](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L4389-L4398) | 把启用的 MCP 启动命令注入 ACP `session/new` |
| 本机 Agent 探测 | [L7022-L7088](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7022-L7088) | `where/which` + `--version` |
| 一键扫描 | [L7145-L7150](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7145-L7150)、`buildScanResult L5225+` | 合并 `tools/agent-scan/oneclick.mjs` 输出 |
| 模型目录 | `app/model-catalog.json`、[L7017-L7019](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7017-L7019) | 只做下拉提示 |

缺口：

1. 建项目只收 `sentence/goal`（[L5729-L5750](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5729-L5750)），**不分析项目内容**，也不建议 Agent 组合。
2. 项目 `config` 只能手动一条条加，没有「根据目标/资料生成」的入口。
3. 没有「候选方案」这一层：不能先预览、逐条取舍、再应用；也没有应用后的幂等与回滚。
4. 没有校验「建议的实例/模型在本机是否可用」，容易生成一个接不上的 Agent。
5. 没有把「项目里已有哪些 Agent、谁主谁从、能力是否重叠」纳入决策。

### 2.6 仓库与工作区现状：本地三件套完整，远端为零

当前目录模型：

```text
<workspaceRoot>/<projectId>/                 ← workspaceFor()，自动 git init
├─ 项目说明.txt
├─ assets/<folder>/...                       ← 资料区
├─ repo/                                     ← ensureProjectRepo()，并行模式的主仓
└─ worktrees/<agentId>/                      ← agentWorktree()，分支 agent/<agentId>
```

- `workspaceFor()`：建目录、写 `项目说明.txt`、`ensureWorkspaceGit()`（[L3213-L3226](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L3213-L3226)）；`ensureWorkspaceGit()` 负责 `git init -b main` 与 `.gitignore`（[L3292-L3325](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L3292-L3325)）。
- 并行仓：`ensureProjectRepo()` 建 `repo/`（[L3826-L3841](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L3826-L3841)）；`agentWorktree()` 建 `worktrees/<agentId>` + `agent/<id>` 分支（[L3843-L3856](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L3843-L3856)）。
- 合并/丢弃：[L3877-L3905](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L3877-L3905)；看板/预检/回收在 `lib/worktrees.mjs`（[createWorktreeService L296](file:///workspace/Arrow-o2dsu2mm/app/lib/worktrees.mjs#L296)、[listWorktrees L347-L372](file:///workspace/Arrow-o2dsu2mm/app/lib/worktrees.mjs#L347-L372)、[previewMerge L386+](file:///workspace/Arrow-o2dsu2mm/app/lib/worktrees.mjs#L386)）。
- 检查点：`recordCheckpoint()` 用 `commit-tree` 拍快照，不建 ref（[L3329-L3348](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L3329-L3348)）；`lib/git.mjs` 提供 `gitInfo/workspaceRepo/snapshotGitTree/diffAgainstTree`（[git.mjs#L46-L130](file:///workspace/Arrow-o2dsu2mm/app/lib/git.mjs#L46-L130)）。
- 租约：同目录串行，`createLeaseRegistry()`（[leases.mjs#L26](file:///workspace/Arrow-o2dsu2mm/app/lib/leases.mjs#L26)），`acquireWorkspaceLease()` 带排队（[L3237-L3284](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L3237-L3284)）。

**没有**：`origin`、`clone`、`fetch/pull/push`、PR、凭据、远端分支策略、webhook/轮询。`gitSync` 统一 `GIT_TERMINAL_PROMPT=0`（[git.mjs#L18-L26](file:///workspace/Arrow-o2dsu2mm/app/lib/git.mjs#L18-L26)），所以远端认证必须显式注入，不能靠交互提示。

### 2.7 存储、鉴权、配置、租约的约束

| 模块 | 关键事实 | 对本方案的影响 |
|---|---|---|
| `storage.mjs` | 单文档整包写；串行队列；Supabase 版本条件更新（[L43-L114](file:///workspace/Arrow-o2dsu2mm/app/storage.mjs#L43-L114)） | 事件流不能无限进 db；需要上限或外置 |
| `lib/auth.mjs` | 签名 Cookie（[L25-L45](file:///workspace/Arrow-o2dsu2mm/app/lib/auth.mjs#L25-L45)），账号 Cookie 在 server（[L683-L716](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L683-L716)） | 新增接口沿用现有鉴权门（[L5393-L5405](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5393-L5405)） |
| `lib/config.mjs` | 固定五类分区；纯数据变换 | 自动配置只能往这五类里写，不能自造分区 |
| `lib/leases.mjs` | 内存租约，进程重启即清 | 仓库 fetch/pull 也要用租约，避免和 Agent 写冲突 |
| `remote-agents.mjs` | 自实现 WebSocket，`hello` 带能力/模型（[L195-L233](file:///workspace/Arrow-o2dsu2mm/app/remote-agents.mjs#L195-L233)） | 远端 usage 需要扩展协议字段 |
| `usage.mjs` | 纯函数、无 I/O | 新增 v2 口径可以继续走纯函数 + 单测 |

### 2.8 缺口清单（按目标归并）

| 编号 | 缺口 | 影响 | 优先级 |
|---|---|---|---|
| G1 | 子任务没有 `parentRunId/rootRunId/dispatchId` 落库 | 无法稳定折叠、无法按派活汇总 | P0 |
| G2 | 没有 dispatch 组对象 | 折叠卡没有状态/进度/总 token 的权威来源 | P0 |
| G3 | 运行事件只在内存，且各路径持久化不一致 | 「点进去看详细进程」不可回看 | P0 |
| G4 | `used/size` 与计费 token 混用 | 成本数字不可信；跨模型比较失真 | P0 |
| G5 | Codex / custom / remote 没有 token 采集 | 三条主路径用量空白 | P0 |
| G6 | ACP 运行卡不写 `model` | 按模型统计大面积落到「未标注」 | P1 |
| G7 | 没有按 run / dispatch 的用量维度 | 用户问「这次派活花了多少」答不上来 | P1 |
| G8 | 没有项目内容分析与 Agent 方案 | 自动配置无从谈起 | P1 |
| G9 | 没有 repo 元数据 / 远端同步 / PR | 仓库只能本地自娱自乐 | P1 |
| G10 | 没有事件保留策略与容量预算 | 加入事件流后 db.json 可能迅速膨胀 | P0（设计时就要定） |

---

## 3. 设计目标与原则

1. **先事实，后展示**：run 身份、事件、用量三张底表先正确；折叠/详情/图表都是读模型。
2. **不伪造 token**：供应商没上报就是 `unknown`，UI 显示「未上报」，绝不按 0 或按上下文估算冒充账单。
3. **上下文与消耗分栏**：`context {used,size}` 与 `tokens {input,output,cached,total}` 分开存、分开展。
4. **兼容旧数据**：老消息只有 `usage.used/size`，保留旧口径为 `legacy`，新统计默认以 `tokens` 为准。
5. **事件不进消息体**：消息只放摘要（状态、总 token、子任务数），事件流单独存、按需分页拉，避免 SSE 帧和 `db.json` 被撑爆。
6. **单文件定点修改**：`server.mjs` 只加钩子、路由与少量函数，不重构；新逻辑放 `app/lib/`，纯函数优先，便于回归。
7. **零依赖**：仓库对接用 `git`/`gh` 可执行文件或 HTTP，不引入 SDK；凭据只进 `data/secrets.local.json`。
8. **自动配置不自动执行**：先生成方案，人确认后再应用；默认不自动装包、不自动开危险权限。

---

## 4. 数据模型

### 4.1 Run（执行）身份与树

**原则**：不新增独立集合，先把 run 元数据补到现有运行卡消息上；老消息可缺字段，读取时回退推断。

消息新增字段（`kind:"run"` 创建时写入，结束后保留）：

```json
{
  "id": "m_ab12cd34",
  "runId": "m_ab12cd34",
  "kind": "run",
  "rootRunId": "m_root0001",
  "parentRunId": "m_root0001",
  "dispatchId": "dp_9f2c7a10",
  "dispatchIndex": 1,
  "agentId": "a_codex01",
  "agentName": "Codex",
  "instanceId": "codex",
  "model": "gpt-5.2",
  "transport": "acp|codex|custom|remote|demo",
  "startedAt": 1766100000000,
  "endedAt": 1766100060000,
  "status": "working|waiting|done|stopped|failed|interrupted",
  "usage": { "...": "见 4.4" },
  "worktree": "/abs/path",
  "branch": "agent/a_codex01",
  "dispatchedBy": "主 Agent",
  "handoffDepth": 1,
  "handoffChain": ["主 Agent"]
}
```

- 顶层派活：`rootRunId = parentRunId = 自己`，`dispatchId = null`。
- 子任务：`rootRunId` 继承、`parentRunId = 派活者 runId`、`dispatchId` 指向组。
- `status` 与现有 `stopped/interrupted/timedOut/incomplete` 并存，不替代；由它们派生，避免破坏老逻辑。
- 老数据回退：没有 `parentRunId` 时，按「`dispatchedBy` 等于上游 author + 时间落在上游 run 的 `[startedAt-5s, endedAt+10min]` + 同 channel」推断，标 `inferred: true`。

### 4.2 Dispatch（派活组）

存 `project.dispatches`（每项目最近 100 组，超出淘汰最老且已结束的）：

```json
{
  "id": "dp_9f2c7a10",
  "projectId": "p_x",
  "rootRunId": "m_root0001",
  "parentRunId": "m_root0001",
  "byAgentId": "a_main01",
  "byAgentName": "主 Agent",
  "source": "dispatch_block|mention|multi_mention|manual_handoff",
  "at": 1766100000000,
  "status": "running|partial|done|failed|stopped",
  "tasks": [
    {
      "index": 0,
      "agentId": "a_codex01",
      "agentName": "Codex",
      "task": "把三年水质数据清洗成趋势表",
      "childRunId": "m_child001",
      "status": "done",
      "tokens": { "input": 1200, "output": 800, "total": 2000 },
      "usageSource": "provider"
    }
  ],
  "summary": {
    "children": 3,
    "done": 2,
    "running": 1,
    "waiting": 0,
    "failed": 0,
    "tokens": { "input": 4200, "output": 2600, "total": 6800 },
    "contextUsed": 42311,
    "contextSize": 200000,
    "elapsedMs": 60000
  }
}
```

- `source` 覆盖：主 Agent `<dispatch>`、结果里 @ 接力、多 @ 并行、人工「交给别人/请人复核」。
- `status` 由 children 派生；只要有一个 `waiting`，组状态为 `partial` 且前端显示「等你确认」。
- 组只存**摘要**，详细事件在 run 事件流里；避免 `projectMeta` 每次推送过大。

### 4.3 RunEvent（运行事件）

统一事件形状（按 `seq` 单调递增）：

```json
{
  "seq": 12,
  "at": 1766100012345,
  "type": "run.start|status|text|thought|tool|command|file|usage|permission|artifact|run.end",
  "step": "跑命令：python clean.py",
  "text": "……",
  "toolId": "call_abc",
  "name": "执行命令",
  "status": "in_progress|completed|failed",
  "input": "python clean.py",
  "output": "……",
  "exitCode": 0,
  "paths": ["data/clean.csv"],
  "usage": { "context": { "used": 42311, "size": 200000 } },
  "truncated": false
}
```

存储策略（两阶段）：

**阶段 1（MVP，随本方案一起上）**：`db.runEvents[runId] = { runId, projectId, agentId, seq, startedAt, endedAt, usage, events: [...] }`

- 每 run 最多 **120 条**事件；单字段截断：`text/input/output ≤ 2KB`，`output ≤ 4KB`；`paths ≤ 20`。
- 全局最多保留 **300 个 run** 的事件；超出按「最早结束」淘汰，但**保留其 usage 摘要**在消息上。
- 事件只在 `run.end`、`tool/command` 完成、每 2 秒（有新增时）落库；运行中不全量 `save()`，减少整包写。

**阶段 2（数据量上来后）**：抽出 `app/lib/run-store.mjs` 接口：

```js
append(runId, event)         // 追加
load(runId, { afterSeq, limit })
finish(runId, usage)
prune({ keepRuns, keepDays })
```

- 文件后端：`data/runs/<projectId>/<runId>.jsonl`，读写流式，db 只留索引。
- Supabase 后端：写 Storage 对象 `runs/<projectId>/<runId>.jsonl`，db 留 `{runId, key, bytes, endedAt}`。
- **阶段 1 与阶段 2 的接口保持一致**，服务端只换实现；这是本方案唯一需要预留的「存储扩展点」。

容量预算：

| 项 | 预算 |
|---|---|
| 单 run 事件 | ≤ 120 条 / ≤ 300KB |
| 全库事件 | ≤ 300 run / ≤ 30MB（本地文件）；超过触发阶段 2 |
| 单条 SSE `delta` | 常规 ≤ 64KB；事件不进 delta |
| 单 run 详情接口 | ≤ 500KB；分页默认 50 条 |

### 4.4 Normalized Usage v2（用量口径）

```json
{
  "schema": 2,
  "provider": "acp:codebuddy|acp:codex|custom:openai|remote",
  "model": "deepseek-v4.1-flash",
  "context": { "used": 42311, "size": 200000, "at": 1766100060000 },
  "tokens": {
    "input": 1200,
    "output": 800,
    "cached": 0,
    "reasoning": 0,
    "total": 2000,
    "source": "provider|derived|unknown"
  },
  "cost": {
    "amount": 0.0123,
    "currency": "CNY",
    "estimated": true,
    "source": "price_table|provider"
  },
  "legacy": { "used": 42311, "size": 200000 },
  "at": 1766100060000
}
```

规则：

- `tokens.total` 只在供应商给出输入/输出（或总数）时存在；否则 `source:"unknown"`，所有字段为 `null`，**不写 0**。
- `context` 永远只用于「上下文占用/窗口」展示，不参与成本估算。
- `cost` 优先用供应商上报（ACP `cost`），否则按价目表算；价目表升级为分项：
  ```js
  { "gpt-5.2": { input: 15, output: 60, cached: 1.5 }, default: { input: 10, output: 30, cached: 1 } }
  ```
  兼容旧的一维数字（按综合单价处理），避免一次性推翻现有配置。
- 老消息没有 `schema:2`：`usage.mjs` 走 legacy 分支，成本标注 `estimatedFrom:"context"`，UI 单独提示「旧口径，仅供参考」。

### 4.5 AgentBlueprint（自动配置方案）

```json
{
  "id": "bp_7c1e",
  "at": 1766100000000,
  "source": "rule|llm|hybrid",
  "model": "deepseek-v4.1-flash",
  "status": "proposed|applied|dismissed|stale",
  "briefHash": "sha1:...",
  "brief": {
    "goal": "……",
    "name": "水质分析",
    "tasks": [{ "title": "整理三年数据", "state": "todo", "owner": "我" }],
    "members": [{ "name": "我", "role": "发起人" }],
    "files": [{ "name": "三年水质.csv", "ext": "csv", "folder": "数据", "size": 120000 }],
    "repo": { "mode": "clone", "languages": ["python"], "topDirs": ["src", "data"] },
    "agents": [{ "name": "主 Agent", "role": "统筹", "instanceId": "codex", "primary": true }],
    "config": { "instructions": 2, "skills": 3, "mcp": 0 },
    "recent": [{ "author": "主 Agent", "kind": "text", "text": "……" }]
  },
  "agents": [
    {
      "key": "data",
      "name": "数据 Agent",
      "role": "数据清洗与指标计算",
      "why": "项目资料里有 3 份 CSV，任务里两次出现「趋势表」",
      "instanceId": "codex",
      "model": "gpt-5.2",
      "capability": "读写 CSV、跑 Python 分析脚本",
      "artifactFolder": "数据产物",
      "primary": false,
      "skills": ["数据清洗", "指标计算"],
      "confidence": 0.86,
      "available": true,
      "conflict": ""
    }
  ],
  "config": {
    "instructions": [{ "key": "instructions:0", "label": "结论前先给数据来源", "detail": "……", "enabled": true }],
    "skills": [{ "key": "skills:0", "label": "趋势图", "detail": "……", "enabled": true }],
    "connectors": [],
    "experts": [],
    "schedules": [],
    "mcp": []
  },
  "selection": { "agents": ["primary", "data"], "config": ["instructions:0"] },
  "warnings": [],
  "analysisUsage": null,
  "llmError": ""
}
```

- 存 `project.agentBlueprint`（当前一份）+ `project.blueprintHistory`（最近 5 份，供回退对比）。
- `briefHash` 用于判断「项目内容变了，方案是否过期」；读取时由服务端返回 `stale:boolean`，不改写 `status`。
- 应用后 `status:"applied"`，记录 `appliedAt`、`createdAssistantIds`、`createdConfig`、`skipped`，并把 `briefHash` 刷新为应用后的项目状态，避免「一应用就过期」。
- `config` 只生成 `instructions/connectors/experts/skills/schedules`；`mcp` 不生成启动命令，校验时丢弃并写 warning。

### 4.6 ProjectRepo（仓库配置）

```json
{
  "mode": "none|local|clone|link",
  "provider": "github|gitlab|gitee|generic",
  "url": "git@github.com:org/repo.git",
  "baseBranch": "main",
  "branchPrefix": "arrow/",
  "dir": "repo",
  "credentialRef": "repo:p_x",
  "sync": "manual|interval",
  "intervalSec": 300,
  "lastFetchAt": 1766100000000,
  "head": "abc1234",
  "remoteHead": "def5678",
  "ahead": 0,
  "behind": 0,
  "pr": { "enabled": true, "provider": "gh|api" },
  "createdAt": 1766100000000
}
```

- 凭据只存 `secrets.local.json` 的 `repo:<projectId>`（或全局 `git:<provider>`），`credentialRef` 只是引用名；接口永不回传密钥。
- `mode:"local"` 保持现状；`clone/link` 才启用远端能力。

### 4.7 数据库版本与迁移

`migrateDb` 当前到 `version:9`（[server.mjs#L250-L378](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L250-L378)）。新增 `version:10`：

1. `raw.runEvents = raw.runEvents && typeof raw.runEvents === "object" ? raw.runEvents : {}`
2. `raw.runIndex = ...`
3. 每个 project：
   - `project.dispatches = Array.isArray(...) ? ... : []`
   - `project.repo = project.repo ?? { mode: project.parallel ? "local" : "none" }`（不改变现有行为）
   - `project.agentBlueprint = project.agentBlueprint ?? null`
4. 给存量 `kind:"run"|"result"` 消息补 `runId = message.id`、`startedAt = message.at`、`status` 派生；`parentRunId` 留空，读取时推断。
5. `raw.version = 10`。

迁移必须幂等、失败返回 `null`（沿用现有 try/catch 语义），并在 `api-tests` 加「v9 → v10 迁移」用例。

---

## 5. 执行事件与 Token 采集实现

### 5.1 统一采集入口

在 `server.mjs` 增加一个小模块并只做三件事（建议放 `app/lib/run-events.mjs`，纯逻辑）：

```js
createRunRecorder({ projectId, runId, parentRunId, rootRunId, dispatchId,
                    agentId, agentName, instanceId, model, transport })
  .event(type, payload)     // 归一化、截断、分配 seq
  .setUsage(usage)          // 合并 context/tokens/cost
  .finish({ status, error })// 写 run.end、汇总、触发落库
```

- `event()` 内部做字段白名单与截断，保证任何路径都不会把整份文件/超长 stdout 写进 db。
- 落库调用 `saveRunEvents(runId)`：**阶段 1** 写 `db.runEvents`；**阶段 2** 交给 `run-store`。
- `finish()` 同时更新：
  - 消息上的 `usage`、`endedAt`、`status`
  - `project.dispatches[dispatchId].summary`
  - `project.usage`（保留兼容，但不再作为统计来源）

### 5.2 ACP 路径（`scheduleRealReply` / `openAcpSession`）

在现有回调里加记录器，不改变行为：

| 现有钩子 | 记录事件 | 备注 |
|---|---|---|
| `client.onText`（[L1582-L1590](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1582-L1590)） | `text` | 按 500ms 合并，避免逐字一条事件 |
| `client.onThought`（[L1563-L1569](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1563-L1569)） | `thought` | 保留每个思考块，不覆盖；总长仍受 4KB/条限制 |
| `client.onTool`（[L1523-L1562](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1523-L1562)） | `tool` / `command` | 已有 toolId 合并逻辑；完成时补 `duration` |
| `client.onPermission`（[L1591-L1694](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1591-L1694)） | `permission` | 记「要什么 / 用户选了什么 / 是否自动批准」 |
| 终端卡片（[L4657-L4735](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L4657-L4735)） | `command` | 退出时带 `exitCode`；输出截断 |
| `fs/write_text_file`（[L4786-L4825](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L4786-L4825)） | `file` | 只记路径/大小/是否覆盖，不记内容 |
| `client.onUsage`（[L1570-L1575](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1570-L1575)） | `usage` + `setUsage` | 合并最后一次 context；支持扩展字段 |
| `session_info_update`（[L4613-L4614](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L4613-L4614)） | `status` | 标题/会话信息 |

**ACP token 扩展**：解析 `usage_update` 时，同时接受以下可选字段（不同适配器命名不一）：

```js
update.inputTokens / update.outputTokens / update.cachedInputTokens
update.promptTokens / update.completionTokens
update.usage?.{input_tokens, output_tokens, cached_input_tokens, total_tokens}
```

有就映射到 v2 `tokens`，没有就 `unknown`。**不要用 `used` 反推输入/输出**。

### 5.3 Codex 路径（`scheduleCodexReply`）

- 在 `handle(event)`（[L2155-L2221](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2155-L2221)）中：
  - `thread.started` → `run.start`，记录 `threadId`
  - `reasoning` → `thought`
  - `command_execution` → `command`（已有 `exitCode`/`aggregated_output`）
  - `file_change` → `file`
  - `agent_message` → `text`（按块记录，最终文本仍走 `finalText`）
  - `turn.completed` → **解析 `event.usage`**：
    ```js
    input = usage.input_tokens ?? usage.prompt_tokens
    cached = usage.cached_input_tokens ?? usage.cached_tokens ?? 0
    output = usage.output_tokens ?? usage.completion_tokens
    reasoning = usage.reasoning_output_tokens ?? 0
    total = usage.total_tokens ?? input + output
    ```
    写 `setUsage({ tokens, model, provider:"acp:codex" })`，再 `finish(false)`。
- 结果卡（[L2104-L2126](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2104-L2126)）追加 `usage/endedAt/status`；`activities` 保留，但事件流才是完整视图。

### 5.4 自定义 API 路径（`scheduleCustomReply` / `customChat`）

- `customChat` 目前返回 `lastText`（[L2447](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2447)）。改为返回 `{ text, usage, model }`（内部函数，调用点只有 `scheduleCustomReply` 与团队助手 [L2705](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2705)）：
  - Chat Completions：`data.usage.prompt_tokens/completion_tokens/total_tokens`
  - Responses API：`data.usage.input_tokens/output_tokens`
- 多轮工具调用（最多 4 轮）要**累加**每轮 usage，而不是只取最后一轮（[L2418-L2446](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2418-L2446)）。
- `finishCustomRun`（[L2543-L2590](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2543-L2590)）补：`usage`、`endedAt`、`status`、`activities`（当前漏了）、`model`。

### 5.5 远端 Agent 路径（`remote-agents.mjs` + `scheduleRemoteReply`）

- 现有 `task.done` 只接受 `message.usage.tokens`（[L7364](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7364)）。扩展为：
  ```json
  { "usage": { "input": 1200, "output": 800, "cached": 0, "total": 2000,
               "context": { "used": 42311, "size": 200000 },
               "model": "gpt-5.2", "cost": { "amount": 0.02, "currency": "USD" } } }
  ```
- 兼容旧客户端：只有 `tokens` 时映射到 `tokens.total`，`source:"provider"`。
- `message.delta` 累积的文本按块记 `text` 事件；`task.error` 记 `run.end`（失败）。
- `remote-agents.mjs` 的 `hello` 已带 `models/defaultModel`（[L211-L219](file:///workspace/Arrow-o2dsu2mm/app/remote-agents.mjs#L211-L219)），可再带 `usageCapabilities:["input","output"]`，供前端提前知道能否显示分项。

### 5.6 记录时机与性能

| 场景 | 策略 |
|---|---|
| 文本/思考 | 500ms 合并；单条 ≤2KB；最终文本仍以结果卡为准 |
| 工具 | 开始/完成各一条；完成时补 `duration`；同一 `toolId` 只更新不重复 |
| 命令输出 | 运行中每 400ms 合并（复用终端卡已有的节流思路，[L4692-L4695](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L4692-L4695)） |
| 落库 | 每 2 秒有脏数据才写；`run.end` 强制写；`beforeExit`/`gracefulShutdown` 兜底 |
| SSE | 事件**不进** `delta`；只在运行卡上更新 `usage`/`status`，由现有 `executions` 帧承担 |
| 详情 | 点开才拉 `/runs/:runId/events?after=0&limit=50`，滚动再拉 |

### 5.7 成本与价目

- 价目表升级为分项（`input/output/cached`），保留旧的一维数字兼容。
- 成本计算只对 `tokens.source === "provider"` 或可推导的 token 进行；`unknown` 返回 `null`。
- 供应商上报 `cost` 时优先使用，标注 `source:"provider"`、`estimated:false`；币种不混算（USD 和 CNY 分开显示）。
- `usage.mjs` 的 `COST_NOTE` 更新为：「成本为估算；上下文占用不等于计费 token；未上报的路径不计入成本。」

---

## 6. 接口与推送协议

### 6.1 新增 REST 接口

所有接口沿用现有鉴权门（[L5393-L5405](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5393-L5405)），返回 JSON，错误 `{ error, code? , lease? }`。

#### 运行与派活

| 方法 | 路径 | 请求 | 响应 | 说明 |
|---|---|---|---|---|
| GET | `/api/projects/:id/runs` | `?rootId=&parentId=&dispatchId=&limit=50&before=` | `{ runs:[RunSummary], hasMore }` | 运行列表；默认最近 50 |
| GET | `/api/projects/:id/runs/:runId` | — | `{ run, dispatch, children:[RunSummary], usage }` | 单 run 详情 |
| GET | `/api/projects/:id/runs/:runId/events` | `?afterSeq=0&limit=50` | `{ runId, events, nextSeq, hasMore, usage }` | 事件分页 |
| GET | `/api/projects/:id/dispatches` | `?limit=50&before=` | `{ dispatches:[DispatchSummary] }` | 派活组列表 |
| GET | `/api/projects/:id/dispatches/:dispatchId` | — | `{ dispatch, children:[RunDetail] }` | 折叠卡展开 |
| POST | `/api/projects/:id/runs/:runId/stop` | — | `{ ok }` | 复用 `stopRun`，支持子任务单独停 |

`RunSummary` 至少包含：`runId/parentRunId/rootRunId/dispatchId/agentName/agentId/status/title/startedAt/endedAt/usage/tokensTotal/childrenCount`。

#### 用量

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/projects/:id/usage?group=agent,model,dispatch,run&from=&to=` | 在现有返回上增加 `tokens`、`byDispatch`、`byRun`；旧的 `used/size/cost` 保留 |
| GET | `/api/projects/:id/usage/runs/:runId` | 单 run 用量明细（不含事件） |
| GET | `/api/usage?group=...` | 全站同上 |

#### 自动配置

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| POST | `/api/projects/:id/agents/blueprint` | `{ source?:"rule"|"auto"|"llm", useLLM?:boolean, includeDocText?:false }` | `{ blueprint, stale:false }`（生成并保存；`includeDocText` 当前不读取正文） |
| GET | `/api/projects/:id/agents/blueprint` | — | `{ blueprint|null, stale:boolean }`（成员可读） |
| PATCH | `/api/projects/:id/agents/blueprint` | `{ agentKeys?:[], configKeys?:[], status?:"dismissed", agents?:[] }` | `{ blueprint }`（仅调整勾选/状态，不创建） |
| POST | `/api/projects/:id/agents/blueprint/apply` | `{ agentKeys?:[], configKeys?:[], force?:true }` | `{ created:[], skipped:[], createdConfig:[], blueprint }`；过期返回 409 `{ stale:true }` |
| POST | `/api/projects/:id/config/apply` | `{ section, items:[] }` | `{ added:[], skipped:[] }`（批量，供方案应用；`mcp` 返回 400） |

生成与应用仅组长/管理员可用；`source` 默认 `rule`，`auto` 只有存在自定义模型且 `useLLM !== false` 才调用 LLM，`llm` 强制尝试、失败回退规则方案并写 `llmError`。

#### 仓库

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/projects/:id/repo` | 成员 | 状态：mode/url/base/head/ahead/behind/dirty/currentBranch/credentialReady/cloneTask |
| POST | `/api/projects/:id/repo/link` | 管理员 | 关联工作区内已有本地仓（拒 bare / 工作区外目录） |
| POST | `/api/projects/:id/repo/clone` | 管理员 | 克隆到 `repo/`；返回 `202 { taskId, repo }`，完成后回写状态 |
| POST | `/api/projects/:id/repo/fetch` | 成员 | 只读拉取远端引用，更新 `lastFetchAt` |
| POST | `/api/projects/:id/repo/pull` | 管理员 | 仅快进；有租约/脏工作区/分叉时 409 |
| POST | `/api/projects/:id/repo/push` | 管理员 | 只推 `arrow/*` 或 `agent/*`；先 dry-run 再真推 |
| POST | `/api/projects/:id/repo/pr` | 管理员 | `gh` 优先；缺失时走 provider REST，失败不抛 500 |
| GET | `/api/projects/:id/repo/branches` | 成员 | 本地/远端分支与当前分支 |
| POST | `/api/projects/:id/repo/credential` | 管理员 | 保存 HTTPS Token 到本机 secrets，不回传任何片段 |
| DELETE | `/api/projects/:id/repo/credential` | 管理员 | 清除本机凭据 |
| DELETE | `/api/projects/:id/repo`（或 `/repo/unlink`） | 管理员 | 解除关联，不删文件 |

错误码统一：

| code | HTTP | 含义 |
|---|---|---|
| `not_repo` | 409 | 未关联仓库 / 关联目录不可用 |
| `target_exists` | 409 | `repo/` 已存在，需显式 replace |
| `leased` | 409 | 有 Agent 正在该目录干活 |
| `dirty` | 409 | 工作区有未提交改动 |
| `not_fast_forward` | 409 | 无法快进合并 |
| `protected_branch` | 409 | 试图推送主分支 |
| `no_branch` | 409 | 本地没有该分支 |
| `auth` | 403 | 凭据缺失或认证失败 |
| `network` | 502 | 远端不可达 |
| `bad_url` | 400 | 地址格式或协议不允许 |
| `unavailable` | 200 | 没装 gh 且平台无 REST 适配（前端提示手动开 PR） |

### 6.2 现有接口扩展（不破坏）

| 接口 | 扩展 |
|---|---|
| `GET /api/state` | 项目 meta 增加 `dispatches` 摘要、`repo` 状态、`agentBlueprint.stale`；消息增加 `runId/parentRunId/dispatchId/status/usage` |
| `GET /api/state?since=` | 增量里 `executions` 增加 `runId/parentRunId/dispatchId/tokens`；不改结构 |
| `GET /api/projects/:id/agents/:aid/process` | 每轮增加 `tokens`、`model`、`dispatchId`；`totals` 增加 `tokens` |
| `GET /api/projects/:id/usage` | 增加 `tokens`、`byDispatch`、`byRun`、`coverage.tokensUnknown` |
| `POST /api/projects/:id/messages` | 返回里带 `dispatchId`（若触发了主 Agent 派活） |
| `GET /api/projects/:id` | 项目对象增加 repo/blueprint/dispatches（已由 meta 带出） |

### 6.3 SSE 帧

现有帧：`hello` / `delta` / `state` / `notify`（[server.mjs#L948-L959](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L948-L959)、[L5713](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5713)、[L977-L981](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L977-L981)）。

建议**只加一种**轻量帧，避免事件流进广播：

```json
{
  "type": "run",
  "at": 1766100012345,
  "projectId": "p_x",
  "runId": "m_child001",
  "dispatchId": "dp_9f2c7a10",
  "status": "working|waiting|done|failed|stopped",
  "step": "跑命令：python clean.py",
  "usage": { "context": { "used": 42311, "size": 200000 },
             "tokens": { "total": 2000, "source": "provider" } },
  "seq": 12
}
```

- 发送时机：run 开始/结束/状态变化/每 1 秒有用量变化；只发给当前项目有权限的在线客户端（现有多人共用同一 SSE，可先全量，量很小）。
- 前端：`store/app.ts` 增加分支，把 `run` 合并进 `executions` 或独立的 `runLive` map；旧客户端忽略未知类型（已确认）。
- 事件明细仍走 HTTP 分页，SSE 只负责「状态与摘要」，保证帧小、可断线。

### 6.4 兼容与灰度

- 所有新增字段可选；旧前端不读不报错。
- 迁移 `version:10` 前，`RunSummary` 对老消息做现场推导，不要求回填。
- 新旧口径并存：`usage.used/size` 保留，新增 `tokens`；`usage.mjs` 默认按 `tokens` 汇总，`legacy` 单列。

---

## 7. 前端交互方案

### 7.1 折叠卡的信息架构

派活后，主 Agent 的结果卡下面出现一张**派活组卡**，默认折叠：

```text
┌──────────────────────────────────────────────────────────────┐
│ ⚡ 主 Agent 派活 · 3 个子 Agent        2 完成 · 1 进行中      │
│    token 6.8k（输入 4.2k / 输出 2.6k） · 用时 1m12s   [展开 ▾] │
├──────────────────────────────────────────────────────────────┤
│  ● Codex    清洗水质数据        完成   2.0k tok   00:38      │
│  ◐ Claude   写报告初稿          进行中 上下文 42%  00:34      │
│  ⚠ Gemini   查同类报告          等你确认             —        │
└──────────────────────────────────────────────────────────────┘
```

- 折叠态只显示组摘要 + 子任务一行；**不重复展示子任务的运行卡/结果卡正文**。
- 展开后每行可再点开 `RunDetailModal`（或行内展开抽屉），看完整时间线。
- 子任务处于 `question/permission` 时：
  - 组卡自动展开；
  - 顶部出现「1 件等你确认」；
  - 兼容现有「等你」提示条（[ChatView.tsx#L244-L254](file:///workspace/Arrow-o2dsu2mm/web/src/components/ChatView.tsx#L244-L254)）。
- 提供「展开全部 / 收起全部」开关，并把选择记在 localStorage（按项目）。

### 7.2 RunDetailModal（点进去看详细进程）

Tab 结构：

| Tab | 内容 | 数据来源 |
|---|---|---|
| 时间线 | 思考 / 工具 / 命令 / 文件 / 权限，按 `seq` 排列 | `/runs/:id/events` |
| 工具 | 工具卡片列表（名称、输入、输出、耗时、状态） | 事件流（复用 `ToolCards`） |
| 改动 | 本轮 diff + 文件列表 + 检查点回滚入口 | 现有 `message.diff` / checkpoints |
| 用量 | 输入/输出/缓存/推理/总计、上下文占用条、模型、成本、数据来源 | `run.usage` |

交互细节：

- 事件分页 50 条，向上滚动加载更早；运行中每 1 秒轮询或等 `run` SSE 追加。
- 命令输出默认折叠，点开看完整（仍受后端截断）；提供「复制命令」。
- 权限事件显示「请求 → 你的选择 → 是否自动批准」，满足审计需求。
- 顶部固定：Agent 头像、模型、状态、开始/结束、工作区/分支、`token` 来源标记（`provider` / `unknown`）。
- 「上下文占用」用进度条；没有 `size` 时显示「窗口未知」，不画假进度。

### 7.3 用量展示规则（防止误导）

| 场景 | 展示 |
|---|---|
| 有 `tokens.total` | 显示 `token 2.0k（输入 1.2k / 输出 0.8k）` |
| 只有 context | 显示 `上下文 42.3k / 200k · 42%`，并标注「非计费 token」 |
| 两者都没有 | 显示「未上报用量」，灰字，不显示 0 |
| 成本可算 | `约 ¥0.01` + 「估算」 |
| 成本不可算 | 「无法估算」 |
| 旧数据 | 「旧口径（上下文估算）」标签 |

汇总页（`UsageModal`）增加：

- 顶部三个数字改为「执行轮数 / 计费 token / 估算成本」；上下文占用单独一行。
- 新增「按派活」表：派活组、子 Agent 数、token、成本。
- 覆盖率增加 `tokensUnknown`：「N 轮未上报计费 token，不计入成本」。
- 明确提示「Codex/自定义 API 的 token 来自供应商；ACP 适配器若只报上下文，则只显示上下文」。

### 7.4 组件与状态改动

| 文件 | 改动 |
|---|---|
| `web/src/lib/types.ts` | `Message` 增加 run 字段；新增 `DispatchSummary/RunSummary/RunEvent/RunUsage/Blueprint/RepoStatus`；扩展 `UsagePayload` |
| `web/src/store/app.ts` | 处理 `run` SSE；新增 `loadRunDetail/loadDispatch/loadRunEvents`；`openRunId` 状态 |
| `web/src/lib/delta.ts` | 合并 `project.dispatches` 与消息新字段（meta 已带，无需特殊处理） |
| 新增 `components/DispatchGroup.tsx` | 折叠组卡 |
| 新增 `components/RunDetailModal.tsx` | 运行详情（时间线/工具/改动/用量） |
| `components/ChatView.tsx` | 渲染分组：把子任务消息从主流中摘出，插入 `DispatchGroup`；保留「全部消息」开关 |
| `components/MessageItem.tsx` | 子任务不再单独渲染（由组卡接管）；运行卡/结果卡增加 token 摘要 |
| `components/cards/RunCard.tsx` | 用量从 `execution.usage` 扩展为 `tokens`；日志入口改为 `RunDetailModal` |
| `components/cards/ResultCard.tsx` | `usageLabel` 升级，显示 token 或上下文 |
| `components/AgentProcessModal.tsx` | 增加按派活分组与 token 合计；保留为「Agent 视角」 |
| `components/UsageModal.tsx` | 新维度与口径文案 |
| `components/Rail.tsx` / `HomeView.tsx` | 用量入口不变；项目卡可显示「最近派活 token」 |
| `components/AssistantModal.tsx` 或新增 `BlueprintModal.tsx` | 「按项目内容生成 Agent 方案」入口 |
| 新增 `components/RepoModal.tsx` | 仓库对接状态与操作 |

### 7.5 分组算法（前端读模型）

服务端已给 `project.dispatches` 时，前端只做映射：

```ts
const byParent = new Map<string, DispatchSummary>();
for (const d of project.dispatches ?? []) byParent.set(d.parentRunId, d);
const hidden = new Set<string>();
for (const d of project.dispatches ?? [])
  for (const t of d.tasks) if (t.childRunId) hidden.add(t.childRunId);
// 渲染时：消息 id 在 hidden 中 → 跳过；遇到 d.parentRunId → 渲染 DispatchGroup
```

老数据（无 dispatch）：先按 `dispatchedBy + 时间窗` 推断，前端用同一套结构渲染，并标「历史推断，可能不完整」。

### 7.6 性能与可访问性

- 折叠卡默认不请求事件；展开才拉。
- 事件列表虚拟化（超过 100 条时只渲染视口附近）。
- 折叠按钮 `aria-expanded`，键盘可达；状态变化用 `aria-live="polite"` 提示「子 Agent 完成/等待确认」。
- 移动端窄屏：子任务行只留「Agent / 状态 / token」，详细进详情页。

---

## 8. 按项目内容自动生成 Agent 配置

### 8.1 总体流程

```text
项目内容
  ├─ goal / 名称 / 任务清单 / 成员角色
  ├─ 资料区文件名、类型、大小、文件夹（不含正文，默认）
  ├─ 已有 Agent 与最近派活/结果（可选）
  └─ 仓库元数据：语言分布、顶层目录、README 摘要（可选，用户开启）
        ↓  buildProjectBrief()      纯函数，脱敏、限长
        ↓  ruleBlueprint()          规则引擎，默认路径，零网络
        ↓  llmRefine()              可选，仅当用户启用且有可用模型
   AgentBlueprint（proposed）
        ↓  人预览：逐条取舍、改模型、改名字
        ↓  apply：校验 → 创建项目 Agent → 写入 config → 审计
   项目 assistants / config 更新
```

**默认不自动应用、不自动安装、不读文件正文**。这是与「一键配置」文档一致的安全取向（`Agent一键配置设计_v1.1.md` 第七、八章）。

### 8.2 项目简报（brief）提取

`app/lib/blueprint.mjs` 中：

```js
buildProjectBrief(project, { files, repo, includeDocText = false }) -> {
  goal, name, tasks: [{title,state,owner}],
  members: [{name,role}],
  files: [{name, ext, folder, size}],          // 默认不含正文
  repo: {languages, topDirs, readmeExcerpt},   // 需用户开启
  agents: [{name,role,capability,primary}],
  config: {instructions: n, skills: n, mcp: n},
  recent: [{author, kind, text: 120字}]         // 最近 10 条，截断
}
```

限制：

- 总长度 ≤ 8KB；每项 ≤ 300 字；文件最多 50 个。
- 过滤 `data/secrets.local.json`、`.env`、`*.key`、`*.pem` 等名称。
- 正文读取仅在 `includeDocText:true` 且单文件 ≤ 200KB、总 ≤ 1MB 时进行，并在 UI 明确提示「会把资料内容发给模型」。
- 仓库只读元数据（`git ls-files` 扩展名统计、README 前 2KB），不读全仓。

### 8.3 规则引擎（默认路径）

**角色分类器**：按「项目类型信号」打分，选出 1 个主 Agent + 1~4 个执行 Agent。

| 信号 | 触发条件（示例） | 建议角色 |
|---|---|---|
| 数据 | 文件名含 csv/xlsx/json/parquet，或任务含「数据/统计/趋势/指标」 | 数据 Agent |
| 代码 | 仓库有 `.py/.ts/.js/.go/.java`，或目标含「开发/接口/页面/脚本」 | 开发 Agent（按语言再分前端/后端） |
| 文档 | 目标含「报告/论文/提纲/综述」，或资料含 docx/pdf/md | 写作 Agent |
| 调研 | 任务含「调研/对比/资料/访谈」 | 调研 Agent |
| 评审 | 目标含「评审/验收/合规/质量」 | 评审 Agent（默认不加，作为可选） |
| 测试 | 仓库有测试目录/框架，或目标含「测试/用例」 | 测试 Agent |
| 运维 | 含「部署/发布/监控」 | 运维 Agent |

规则：

1. 永远先有「主 Agent」（协调/派活），除非项目只有 1 个 Agent。
2. 角色上限 5，按得分取前 N；同类不重复。
3. 每个角色给 `why`（引用具体信号），`confidence`（0~1），便于人判断。
4. 能力/技能/指令建议：从模板库按角色取，例如「数据 Agent → 数据清洗/指标计算/缺失值说明」。
5. 不生成 MCP 启动命令；MCP 只作为「建议项」，必须人工填命令并确认。

**执行器选择**：

- 候选 = `localProviderInstances()` + `scanAgents()` 中 `status in {configured, ready}` + 自定义模型（`api:*`）。
- 模型 = 该实例的 `modelCatalogFor(instanceId)` 第一个，或用户现有配置；校验失败回落默认并标 `available:false`。
- 若本机没有任何可用执行器：只生成角色与能力建议，`instanceId` 留空，UI 引导去「设置 → Agent」。
- 不在规则引擎里硬编码模型名；以运行时目录为准。

### 8.4 LLM 增强（可选）

- 触发：用户在方案弹窗点「让模型再想想」，且已有可用自定义模型/ACP 实例。
- 输入：brief JSON（不含正文，除非用户勾选）。
- 输出：严格 JSON（与 `agents/config` 同构），**禁止工具调用**；超时 60s；失败回退规则结果。
- 提示词要点：
  - 只输出 JSON，不解释；
  - 只能从 `availableInstances` 里选 `instanceId/model`；
  - 角色 ≤5，必须给 `why`；
  - 不确定就少给，不要凑数。
- 校验：`validateBlueprint()` 过滤未知实例/模型、重复 key、超长字段；保留 `source:"llm"` 与原始 `model` 便于追溯。
- 成本：这次分析本身也走同一套 run/usage 记录（作为一次内部 run，`internal:true`，不计入项目用量，或单列「配置分析」）。

### 8.5 应用（apply）流程与事务性

`POST /agents/blueprint/apply`：

1. 重新校验：项目存在、管理员、方案未过期（`briefHash` 可选强制忽略）。
2. 逐条处理 `agentKeys`：
   - 若项目已有同名/同 `agentId` → `skipped`；
   - 校验 `instanceId` 仍可用、`model` 仍存在；
   - 创建 assistant（复用 `POST /assistants` 的字段与主 Agent 互斥逻辑，[L6584-L6603](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L6584-L6603)）；
   - 可选 `createGlobal:true` 时同步进 `db.agents`（默认 false，避免污染全局）。
3. 逐条处理 `configKeys`：
   - 只写 `instructions/skills/experts/connectors/schedules`；`mcp` 需单独确认命令；
   - 去重按 `label`，已存在则跳过；
   - 新增项 `enabled:true`（MCP 除外）。
4. 写 `agentBlueprint.status="applied"`、`appliedAt`、`createdAssistantIds`、`skipped`。
5. `recordAudit({ kind:"blueprint.apply", ... })`；`save()` + `broadcast()`。
6. 失败回滚：本请求内已创建的 assistant 在异常时删除（内存级回滚），已写入的 config 项按 id 删除；因为都在同一个同步段内，`save()` 只写一次。

**幂等**：同一 `blueprintId` 重复 apply 不重复创建；返回 `skipped` 原因。

### 8.6 UI 流程

```text
项目页 → Agent 区 / 空状态
  [按项目内容生成 Agent 方案]
        ↓
方案弹窗
  顶部：依据（目标、3 份数据、2 个任务、仓库 python）
  列表：每个角色一张卡
    ☑ 数据 Agent   建议 Codex / gpt-5.2   [换执行器] [换模型]
      为什么：资料里有 3 份 CSV，任务两次提到趋势表
    ☐ 写作 Agent   建议 Claude / sonnet
  配置建议：3 条指令、2 个技能（可勾选）
  底部：[重新生成] [让模型再想想] [应用到项目]
        ↓
应用结果：已创建 2 位，跳过 1 位（已存在）
```

空状态入口放在协作群空态（[ChatView.tsx#L173-L185](file:///workspace/Arrow-o2dsu2mm/web/src/components/ChatView.tsx#L173-L185)）与 `AssistantModal` 顶部，避免用户找不到。

### 8.7 安全与失败模式

| 风险 | 处理 |
|---|---|
| 模型编造不存在的执行器/模型 | 只接受运行时清单；不存在直接过滤并标灰 |
| 资料内容外发 | 默认只发元数据；正文需显式勾选并提示 |
| 自动写入危险 MCP | MCP 只建议，不自动启用；命令必须人工填 |
| 方案过期 | `briefHash` 变化 → `stale`，apply 前提示重新生成 |
| 重复创建 | 按 `agentId`/同名幂等 |
| LLM 超时/乱输出 | 60s 超时、严格 JSON 校验、失败回退规则 |
| 全局污染 | 默认只创建项目内 Agent，不写全局模板 |

---

## 9. 仓库对接

### 9.1 现状与冲突点

- 项目有两个 git 场景：工作区根（检查点/diff）与 `repo/`（并行 worktree 主仓）。非并行时 Agent 直接写工作区根，**不是** `repo/`。
- 因此「把远端仓库克隆进来」不能简单 `git clone` 到工作区根（根下已有 `项目说明.txt`、`assets/`，且已 `git init`）。
- 现有 `docs/工作区隔离_方案与任务分配.md` 明确「远端推送、PR 留到有远端仓库再说」（[§1 非目标](file:///workspace/Arrow-o2dsu2mm/docs/工作区隔离_方案与任务分配.md#L16-L20)），本方案就是「有远端仓库之后」的那一步。

### 9.2 目标目录模型

**已实施的「项目唯一仓库源」规则**：一个项目只认一个代码仓。

- `mode:"none"`（默认）：沿用旧行为，工作区根是 git 仓，Agent 非并行时直接写根目录。
- `mode:"clone"`：代码仓固定为 `<workspace>/repo`；Agent 一律使用 `<workspace>/worktrees/<agentId>`。
- `mode:"link"`：代码仓固定为用户关联的目录（须在工作区内，或显式 `ARROW_REPO_ALLOW_OUTSIDE=1`）；Agent 同样强制 worktree。
- `mode:"local"`：保留为本地初始化仓的兼容模式，行为与旧 `parallel` 一致。

| mode | `repoDir` | Agent 工作目录 | 说明 |
|---|---|---|---|
| `none`（默认） | 无（旧行为 `<workspace>/repo` 仅并行时初始化） | `parallel` ? worktree : `workspaceFor()` 根 | 保持现状，完全不变 |
| `local` | `<workspace>/repo` | `parallel` ? worktree : `repo/` | 兼容旧并行能力 |
| `clone` | `<workspace>/repo` | 强制 worktree（即使 UI 未开并行） | 克隆远端后每个 Agent 一个分支 |
| `link` | 用户指定且已校验的目录 | 强制 worktree | 关联已有本地仓，不复制历史 |

- 关联/克隆仓库后，`workspaceFor()` **不再给工作区根执行 `git init`**；根目录只放 `项目说明.txt`、`assets/`，避免「根仓库 + repo 仓库」两套历史互相打架。
- 新增 `agentWorkspace(project, assistant)` 统一三处执行入口（ACP / Codex / custom）与网关；`checkpointWorkspace()`、手动打点、diff 默认作用域也按同一规则选择 Agent worktree。
- `assets/` 留在工作区根；克隆仓的 `.gitignore` 由用户维护（本期不自动改用户仓库内容）。
- 检查点仍作用于 Agent 实际工作目录；`recordCheckpoint()` 按目录工作，语义不变。

### 9.3 克隆/关联流程

```text
POST /repo/clone { url, baseBranch, depth? }
  1. 管理员校验
  2. 目标目录必须为空或不存在（repo/ 已存在则拒绝，除非显式 replace）
  3. 凭据解析：credentialRef → secrets.local.json / env
  4. git clone --branch <base> --single-branch [--depth] <url> <workspace>/repo
  5. 校验：HEAD、默认分支、是否 bare、大小上限（默认 2GB，可配）
  6. 写 project.repo，recordAudit，broadcast
  7. 失败：清理半成品目录，返回人话原因
```

- 克隆是长任务：返回 `202 { taskId }`，进度写 `project.repo.cloneTask`（阶段/百分比/错误），前端轮询或等 `run` SSE。
- 只允许 `https/http/ssh/git` 协议；拒绝 `file://`（除非 `link`）和带用户名密码的 URL（凭据必须走 secret）。
- `--depth` 默认 0（完整历史，检查点需要父提交）；大仓可显式浅克隆，但要在 UI 说明「浅克隆可能影响回滚」。

### 9.4 认证与密钥

| 方式 | 存储 | 使用 |
|---|---|---|
| SSH | 依赖本机 `ssh-agent`；可选 `GIT_SSH_COMMAND` 指向固定 key | `BatchMode=yes`，禁止交互 |
| HTTPS PAT | `secrets.local.json` 的 `repo:<projectId>` | 通过 `git -c http.extraheader="Authorization: Basic ..."` 或临时 credential helper 注入；**不写 URL、不进日志** |
| GitHub App | 后续阶段 | 短期 token 由服务端换取，仍不落 db |

- `splitSecrets/mergeSecrets` 已有机制（[L546-L573](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L546-L573)），扩展 key 前缀即可。
- 所有 `git` 调用统一走 `gitRun`/新封装，强制 `GIT_TERMINAL_PROMPT=0`（[git.mjs#L18-L39](file:///workspace/Arrow-o2dsu2mm/app/lib/git.mjs#L18-L39)），错误信息里脱敏 URL 与 token。
- 返回给前端的 `GET /repo` 只给 `credentialReady: true/false`，不给任何密钥片段。

### 9.5 同步、分支、推送、PR

**分支策略**：

- 基线：`origin/<baseBranch>`。
- 每个 Agent：`<branchPrefix><agentId>`（默认 `arrow/<agentId>`），与现有 `agent/<id>` 并存；新仓用新前缀，老项目不改。
- 每次 run 可选择「复用分支」或「每次 run 新分支」；默认复用 Agent 分支，便于连续工作。

**fetch/pull**：

- `fetch`：只更新 `refs/remotes/origin/*`，不碰工作区；任何成员可触发。
- `pull`：要求
  1. 管理员；
  2. 目标目录无租约（`workspaceLeases.holder`）；
  3. 工作区干净；
  4. 只允许快进（`--ff-only`），否则返回 `not_fast_forward`，让人选择 merge/rebase（本期不自动）。
- 定时同步：`repo.sync="interval"` 时后台 `fetch`，只更新状态，不自动 pull。

**push**：

- 只允许推 `arrow/*` 或 `agent/*`；显式拒绝 `baseBranch`。
- 先 `git push --dry-run` 预检，再真推；返回远端 URL。
- 失败分类：`auth` / `network` / `non_fast_forward` / `protected_branch`。

**PR**：

- `gh` 存在时：`gh pr create --base <base> --head <branch> --title ... --body ... [--draft]`，解析输出 URL。
- 没有 `gh`：调用 provider REST（GitHub/GitLab/Gitee），token 从 secret 取；统一封装在 `lib/repos.mjs` 的 provider 适配器。
- PR 只创建，不自动合并；合并仍走现有 worktree merge 或远端页面。

### 9.6 Provider 适配扩展点

`app/lib/repos.mjs` 定义最小接口：

```js
export function createRepoService({ git, env, secrets, fetchImpl, now }) {
  return {
    status(project),                       // 读 repo 状态
    clone(project, opts),                  // 克隆
    link(project, opts),                   // 关联
    fetch(project),
    pull(project),
    push(project, branch),
    branches(project),
    createPullRequest(project, { branch, title, body, draft }),
    detectProvider(url),                   // github/gitlab/gitee/generic
    parseRemote(url),                      // host/owner/repo
  };
}
```

Provider 适配器只做三件事：

1. `authHeaders(secret)`；
2. `prEndpoint(owner, repo)`；
3. `parsePrResponse(json)`。

新增 GitLab/Gitee 只加一个对象，不改 server 路由。这与 `lib/worktrees.mjs` 的「适配器注入」风格一致（[createWorktreeService L296](file:///workspace/Arrow-o2dsu2mm/app/lib/worktrees.mjs#L296)）。

### 9.7 权限、审计、风险

- 读状态：项目成员；写操作（clone/link/pull/push/PR）：管理员（复用 `isAdmin`，[L216-L219](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L216-L219)）。
- 每次写操作 `recordAudit({ kind:"repo.*", projectId, by, url, branch, result })`，不记 token/密钥。
- 风险与缓解：

| 风险 | 缓解 |
|---|---|
| 密钥泄漏 | 只存 secrets 文件；日志脱敏；接口不回传 |
| 误推主分支 | 服务端白名单分支前缀 |
| pull 覆盖未提交改动 | 租约 + 干净检查 + `--ff-only` |
| 大仓克隆卡死 | 超时、大小上限、异步任务、可取消 |
| 浅克隆导致回滚失败 | UI 说明；检查点前检测 `shallow` |
| 远端不可达 | 返回 `network`，不阻塞本地工作 |
| 与现有 `repo/` 语义冲突 | `mode:"none"` 默认不变；仅 clone/link 启用新路径 |

---

## 10. 分阶段实施计划

> 原则：每个阶段都能独立上线、可回滚；先底层后 UI；每阶段结束跑 `node app/tools/run-tests.mjs` 与 `npm --prefix web run build`。

### 阶段 0：地基（数据模型 + 纯函数 + 迁移）

**范围**

- 新增 `app/lib/run-events.mjs`：事件归一化、截断、seq、ring buffer；纯函数，无 I/O。
- 新增 `app/lib/usage-ledger.mjs`：`normalizeUsage()`、`mergeUsage()`、`tokensTotal()`、`priceFor()`；纯函数。
- `app/usage.mjs` 增加 v2 分支（保留旧口径）。
- `migrateDb` 升到 `version:10`，补 run 字段、`dispatches/runEvents/agentBlueprint/repo` 默认值。
- `web/src/lib/types.ts` 加类型（不渲染）。

**改动文件**：`server.mjs`（仅 migrateDb 与 import）、`usage.mjs`、新增两个 lib、`types.ts`。

**验收**

- 单测：事件截断/seq 单调；usage 归一化（四种供应商形状）；旧数据 legacy；价格分项。
- 迁移测试：v9 db 读入 → v10，字段齐全，旧消息不丢。
- `run-tests` 全绿。

**风险**：低。纯函数 + 迁移，不改执行路径。

---

### 阶段 1：运行身份 + 事件采集 + token 采集（后端）

**范围**

1. `scheduleRealReply`：运行卡写 `runId/rootRunId/parentRunId/dispatchId/agentId/model/transport/startedAt/status`。
2. `<dispatch>` 解析后创建 `project.dispatches` 组，回填 `childRunId`；`dispatchAgentMentions`/多 @/handoff 也建组（`source` 区分）。
3. 四条执行路径接入 `RunRecorder`：
   - ACP：文本/思考/工具/终端/权限/usage；
   - Codex：`turn.completed.usage` + activities；
   - custom：解析响应 usage，累加多轮；
   - remote：扩展 `task.done.usage`。
4. 落库：`db.runEvents`（阶段 1 上限策略）；`finish` 时更新消息、dispatch summary、project.usage。
5. 新增接口：`/runs`、`/runs/:id`、`/runs/:id/events`、`/dispatches`、`/dispatches/:id`。
6. 扩展 `/agents/:aid/process` 与 `/usage`。

**改动文件**：`server.mjs`（定点：L1448/L1491/L1504/L1523-L1591/L1747/L1800-L1884/L1956/L1974/L2019/L2104/L2155/L2220/L2453-L2590/L5804/L5878/L6214/L6271-L6300/L6305/L7310-L7395/L7418-L7493）、`remote-agents.mjs`（可选能力字段）、新增 `run-events.mjs`。

**验收**

- 用 `api-tests` 的 stub Codex 发一条会触发 `<dispatch>` 的指令：
  - `GET /runs` 能拿到 1 个父 + 2 个子；
  - 子 run 的 `parentRunId/dispatchId` 正确；
  - `GET /runs/:child/events` 至少包含 `run.start/tool/command/text/run.end`；
  - stub 的 `turn.completed.usage` 被解析成 `tokens.input/output/total`。
- ACP 路径用 `demo-agent.mjs` 验证 `usage_update` 落库与 `context` 展示。
- 自定义模型用一个本地 mock HTTP 返回 usage，验证累加。
- 远端用 `tools/remote-agent.mjs` 扩展 `task.done.usage`，验证写入消息与审计。
- 容量：连续 300 轮后 `db.json` 增量 < 30MB；`delta` 帧 < 64KB（用测试脚本断言）。

**风险**：中。事件写入频率与 db 体积是主要风险；用节流 + 上限 + `run.end` 强制写控制。

---

### 阶段 2：折叠展示 + 运行详情（前端）

**范围**

- 新增 `DispatchGroup.tsx`、`RunDetailModal.tsx`。
- `ChatView` 分组渲染；`MessageItem` 让出子任务渲染。
- `RunCard/ResultCard` token 摘要；`UsageModal` 新维度。
- `store/app.ts` 处理 `run` SSE 与详情加载。
- 老数据推断分组，标「历史推断」。

**验收**

- 一条主 Agent 派 2 个子任务：
  - 主结果卡下只出现 1 张折叠组卡；
  - 组卡显示 2 个子任务、状态、token 合计；
  - 展开后点任一行打开详情，能看到时间线与用量；
  - 子任务等待权限时，组卡自动展开并显示「等你确认」；
  - 刷新页面后结构不变（不依赖内存）。
- 老项目（无 dispatch 数据）也能折叠，且标推断。
- 浏览器回归：`npm --prefix web run build` 后本地 4930 打开验证。

**风险**：中。消息顺序与滚动位置、待确认卡被隐藏是主要 UX 风险；用自动展开 + 「等你」提示条缓解。

---

### 阶段 3：按项目内容自动配置 Agent

> **状态：已实施（2026-12-19，服务端）**。实施记录见第 19 节；前端 P2/P3 已按本文类型契约完成。

**范围**

- 新增 `app/lib/blueprint.mjs`：`buildProjectBrief/ruleBlueprint/validateBlueprint/mergeBlueprint`。
- 新增接口：生成/读取/调整/应用 blueprint；批量 config apply。
- 规则引擎（默认）+ 可选 LLM 增强（用现有 custom/ACP 能力）。
- 前端 `BlueprintModal.tsx`、入口、应用结果。
- 审计 `blueprint.apply`。

**验收**

- 空项目（只有目标）→ 至少 1 个主 Agent + 1 个匹配角色；`why` 有依据。
- 带 3 份 CSV + 「趋势表」→ 出现数据 Agent，`confidence > 0.7`。
- 带 python 仓库 → 出现开发/测试角色；模型来自本机清单。
- 本机无可用执行器 → 只给角色建议，`instanceId` 为空，UI 引导设置。
- 应用：只创建勾选项；重复应用 `skipped`；主 Agent 唯一；配置去重。
- LLM 不可用/超时 → 自动回退规则结果，不报错。
- 隐私：默认 brief 不含文件正文（测试断言）。

**风险**：中。规则质量与「建议不准」是产品风险；用 `why/confidence` + 可编辑 + 不自动应用降低。

---

### 阶段 4：仓库对接

> **状态：服务端已实施（2026-12-19）**；前端 `RepoModal.tsx` 与项目卡状态待做。实施记录见第 20 节。

**范围**

- 新增 `app/lib/repos.mjs`（provider 适配 + git 封装）。
- `project.repo` 数据模型与 `agentWorkspace()` 替换三处执行入口。
- 接口：status/link/clone/fetch/pull/push/branches/pr/unlink/credential。
- 前端 `RepoModal.tsx` 与项目卡状态。
- 凭据：secrets 扩展；审计；错误码。

**验收**

- 本地 bare 仓 fixture：clone → 状态正确（head/ahead/behind）→ Agent worktree → 提交 → push → 远端分支存在。
- `pull` 在脏工作区/租约中返回 409；非快进返回 `not_fast_forward`。
- push 主分支被拒；推 `arrow/*` 成功。
- `gh` 不存在时 PR 返回 `unavailable`，不抛 500；mock provider 验证 REST 路径。
- 凭据不出现于任何接口响应与日志（测试断言）。
- `mode:"none"` 项目行为完全不变（回归）。

**风险**：高。网络、认证、大仓、与现有工作区语义冲突；用「默认 none + 显式 clone/link + 强制 worktree」隔离。

---

### 阶段 5：硬化与发布

- 事件外置（`run-store`，文件/Supabase 双后端）；容量告警。
- 性能：事件虚拟化、详情缓存、SSE 帧预算。
- 文档：`app/README.md` 接口章节、`docs/` 方案回写。
- 回归补齐：`run-events-test.mjs`、`usage-ledger-test.mjs`、`blueprint-test.mjs`、`repo-test.mjs`，注册进 `run-tests.mjs`（[run-tests.mjs#L7-L17](file:///workspace/Arrow-o2dsu2mm/app/tools/run-tests.mjs#L7-L17)）。
- 发布前：`scripts/check-release.mjs`、版本同步、安装包校验（沿用现有流程）。

---

## 11. 改动范围汇总

| 文件 | 改动 | 风险 |
|---|---|---|
| `app/server.mjs` | 定点加 run 字段、dispatch 组、事件钩子、用量钩子、新路由、`agentWorkspace()`、迁移 v10 | 高（单文件大，但均为局部） |
| `app/usage.mjs` | v2 口径、分项价目、legacy 兼容、byDispatch/byRun | 中 |
| `app/remote-agents.mjs` | `hello` 可选 usage 能力；`task.done.usage` 透传（主要解析在 server） | 低 |
| 新增 `app/lib/run-events.mjs` | 事件归一化/截断/记录器 | 低 |
| 新增 `app/lib/usage-ledger.mjs` | token/cost 归一化与合并 | 低 |
| 新增 `app/lib/blueprint.mjs` | brief/规则/校验/合并 | 中 |
| 新增 `app/lib/repos.mjs` | git 远端与 provider 适配 | 高 |
| 新增 `app/lib/run-store.mjs`（阶段 5） | 事件外置接口 | 中 |
| `app/storage.mjs` | 阶段 5 可能加辅助读写；阶段 1 不动 | 低→中 |
| `web/src/lib/types.ts` | 新类型 | 低 |
| `web/src/store/app.ts` | `run` SSE、详情加载 | 中 |
| 新增 `DispatchGroup.tsx` / `RunDetailModal.tsx` / `BlueprintModal.tsx` / `RepoModal.tsx` | 新 UI | 中 |
| `ChatView.tsx` / `MessageItem.tsx` / `RunCard.tsx` / `ResultCard.tsx` / `UsageModal.tsx` / `AgentProcessModal.tsx` | 分组与口径 | 中 |
| `app/tools/*-test.mjs` + `run-tests.mjs` | 新增回归 | 低 |

**不做**：不重构 `server.mjs`；不引入数据库/ORM；不改现有检查点、租约、worktree 的语义；不默认自动应用 blueprint；不默认自动 clone。

---

## 12. 测试与验收

### 12.1 测试分层

| 层 | 文件 | 覆盖 |
|---|---|---|
| 纯函数 | `run-events-test.mjs` | seq、截断、白名单、上限 |
| 纯函数 | `usage-ledger-test.mjs` | 四种 provider 形状、累加、unknown、分项成本 |
| 纯函数 | `blueprint-test.mjs` | 信号识别、角色上限、不可用实例过滤、幂等合并 |
| 纯函数 | `repo-test.mjs` | provider 识别、URL 解析、分支白名单、错误映射、PR 请求、服务编排 |
| 接口 | `repo-api-test.mjs` | clone/link/fetch/pull/push/PR/凭据/权限/唯一仓库源 |
| 接口 | `blueprint-api-test.mjs` | 生成/预览/过期判定/勾选调整/幂等应用/配置去重/LLM 回退/权限 |
| 接口 | `api-tests.mjs` 扩展 | runs/dispatches/events、usage v2、blueprint apply、repo status |
| E2E | `e2e-rules.mjs` / 新 `e2e-dispatch.mjs` | 主 Agent 派 2 子任务 → 折叠 → 详情 → token |
| 前端 | `npm --prefix web run build` + 手工/浏览器验收 | 折叠、展开、待确认、刷新保持 |

### 12.2 验收矩阵

| 能力 | 验收标准 | 证据 |
|---|---|---|
| 子 Agent 折叠 | 刷新后仍按派活组折叠；组内数量/状态/token 与子 run 一致 | 截图 + API 断言 |
| 详细进程 | 每个子 run 可拉到 ≥ 开始/工具/命令/文件/结束 事件；命令有 exitCode | `GET /runs/:id/events` |
| Token 消耗 | Codex/custom 有输入/输出；ACP 有上下文；无上报显示「未上报」 | 单测 + 页面 |
| 自动配置 | 依据可见；角色可勾选；不可用实例被过滤；重复应用幂等 | `blueprint-test` + API |
| 仓库对接 | clone/fetch/pull/push/PR 状态正确；密钥不外泄；主分支拒绝推送 | `repo-test` + 本地 bare 仓 |
| 兼容 | `mode:none` 项目行为不变；旧消息可读；旧前端忽略新字段 | 回归 + 手动 |

### 12.3 关键命令

```bash
node app/tools/run-tests.mjs
npm --prefix web run build
node app/tools/api-tests.mjs
```

### 12.4 性能预算

- 单次 `flushDelta` 序列化 ≤ 16ms（本地）；`delta` 帧 ≤ 64KB。
- `GET /runs/:id/events?limit=50` ≤ 200ms（本地）。
- 300 run 后 `db.json` 增量 ≤ 30MB；超过则启用 `run-store` 外置。
- 事件记录对一轮执行的总开销 ≤ 5%（以 token 生成时间为基准，主要成本是截断与 JSON）。

---

## 13. 风险登记表

| 风险 | 等级 | 影响 | 缓解 |
|---|---|---|---|
| ACP 适配器只报上下文、不报计费 token | 高 | 用户误以为成本准确 | 明确 `tokens.source`；上下文单独展示；不拿上下文算成本 |
| 事件写入撑大 `db.json` / Supabase 单文档 | 高 | 保存变慢、并发覆盖风险放大 | 上限 + 节流 + `run.end` 强制写 + 阶段 5 外置 |
| 父子关系推断错误（老数据） | 中 | 折叠错位 | 新数据权威字段；老数据标「推断」；提供「按时间查看」开关 |
| 子任务权限卡被折叠隐藏 | 高 | 任务卡死 | 等待态自动展开 + 组卡徽标 + 「等你」提示条 |
| 自动配置建议不准 | 中 | 用户不信任 | 给依据/置信度、可编辑、不自动应用、可回退 |
| LLM 编造执行器/模型 | 中 | 接入失败 | 运行时白名单校验；失败回落规则 |
| 仓库凭据泄漏 | 高 | 安全事故 | secrets 文件、日志脱敏、接口不回传、分支白名单 |
| pull/merge 覆盖 Agent 改动 | 高 | 数据丢失 | 租约 + 干净检查 + 仅快进 + 默认不自动 pull |
| 现有工作区语义被改坏 | 高 | 已发布功能回退 | `mode:none` 默认；三处执行入口统一走 `agentWorkspace`；回归覆盖 |
| 单文件继续膨胀 | 中 | 维护成本 | 新逻辑全部进 `lib/`，server 只留钩子与路由 |

---

## 14. 与 T3 Code 的对标（待同事报告复核）

公开资料能确认的 T3 Code 能力，与本方案的映射：

| T3 Code | Arrow 对应 | 本方案落点 |
|---|---|---|
| 统一编排 Claude Code / Codex / ACP Registry 等 | 已有 ACP + Codex + custom + remote 四路径 | 不改接入层，只补统一 run 记录 |
| 每个 thread 独立 git worktree/branch | 已有 per-agent worktree | 复用；repo 模式统一分支前缀 |
| 完成后一键开 PR | 无 | 阶段 4 `POST /repo/pr` |
| Usage 页面：token、缓存节省、按模型、API 等价成本估算 | 只有上下文估算 | 阶段 1/2 的 v2 口径与用量页 |
| 会话/线程视图 | 平铺消息 + 单 Agent 进程弹窗 | 阶段 2 折叠组 + run 详情 |
| 本地历史读取、多端 | 多人协作 + SSE 增量 | Arrow 的差异化：多人、角色、审批、产物 |

> 说明：T3 Code 的具体交互细节以同事的调研报告为准；本方案只借用「线程级 worktree、一键 PR、用量页」三个已被公开资料反复描述的模式，不假设其内部实现。

---

## 15. 待确认问题

1. **「子 Agent」的范围**：只折叠主 Agent `<dispatch>` 出来的任务，还是把 @ 接力、多 @ 并行、人工交接都算？本方案默认**全部算**，用 `dispatch.source` 区分。
2. **Token 口径**：是否接受「上下文占用」继续作为旧数据的参考值？本方案默认**新数据只认供应商 token，旧数据单列 legacy**。
3. **自动配置触发点**：建项目时自动生成、还是只在用户点按钮时生成？本方案默认**只点按钮生成，可预览后应用**。
4. **自动配置是否写全局 Agent 模板**：默认只写项目内；是否需要「保存为团队模板」？
5. **LLM 增强用哪个执行器**：自定义 API / Codex / ACP？是否允许把资料正文发给模型（默认不允许）？
6. **仓库优先支持哪个平台**：GitHub / GitLab / Gitee？认证优先 SSH 还是 PAT？PR 优先 `gh` 还是 REST？
7. **repo 模式是否强制 worktree**：本方案建议 clone/link 后强制每 Agent 一个 worktree；是否接受？
8. **事件保留策略**：按 run 数（300）还是按天（30 天）？云端是否接受把事件放 Supabase Storage？
9. **成本币种**：价目表是人民币，供应商 `cost` 可能是美元；UI 是否分币种显示，还是统一折算（需要汇率来源）？

---

## 16. 附录

### A. 关键代码索引

| 主题 | 位置 |
|---|---|
| 消息创建/截断/上限 | [server.mjs#L1219-L1244](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1219-L1244) |
| 派活提示词与解析 | [L1394-L1432](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1394-L1432) |
| ACP 主编排 | [L1434-L1914](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1434-L1914) |
| 用量写入 | [L1747-L1757](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1747-L1757) |
| 子任务调度 | [L1849-L1884](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1849-L1884) |
| Codex 编排 | [L1929-L2235](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L1929-L2235) |
| 自定义 API | [L2403-L2590](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L2403-L2590) |
| ACP 会话/事件 | [L4444-L4911](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L4444-L4911) |
| SSE 增量 | [L869-L971](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L869-L971) |
| `/api/state` | [L5457-L5528](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5457-L5528) |
| 进程/用量接口 | [L5804-L5894](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L5804-L5894) |
| 项目 REST | [L6162-L6690](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L6162-L6690) |
| Agent 设置/探测 | [L7010-L7150](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7010-L7150) |
| 远端 Agent 回调 | [L7310-L7395](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L7310-L7395) |
| 工作区/仓库/worktree | [L3213-L3348](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L3213-L3348)、[L3821-L3905](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L3821-L3905) |
| 迁移 | [L250-L378](file:///workspace/Arrow-o2dsu2mm/app/server.mjs#L250-L378) |
| 存储 | [storage.mjs#L13-L159](file:///workspace/Arrow-o2dsu2mm/app/storage.mjs#L13-L159) |
| 用量纯函数 | [usage.mjs#L16-L216](file:///workspace/Arrow-o2dsu2mm/app/usage.mjs#L16-L216) |
| 配置模板 | [config.mjs#L3-L33](file:///workspace/Arrow-o2dsu2mm/app/lib/config.mjs#L3-L33) |
| git 底座 | [git.mjs#L18-L130](file:///workspace/Arrow-o2dsu2mm/app/lib/git.mjs#L18-L130) |
| 租约 | [leases.mjs#L11-L112](file:///workspace/Arrow-o2dsu2mm/app/lib/leases.mjs#L11-L112) |
| worktree 服务 | [worktrees.mjs#L296-L520](file:///workspace/Arrow-o2dsu2mm/app/lib/worktrees.mjs#L296-L520) |
| 远端 WS | [remote-agents.mjs#L95-L288](file:///workspace/Arrow-o2dsu2mm/app/remote-agents.mjs#L95-L288) |
| 前端消息类型 | [types.ts#L83-L137](file:///workspace/Arrow-o2dsu2mm/web/src/lib/types.ts#L83-L137) |
| 前端增量合并 | [delta.ts#L12-L62](file:///workspace/Arrow-o2dsu2mm/web/src/lib/delta.ts#L12-L62) |
| 聊天平铺 | [ChatView.tsx#L213-L219](file:///workspace/Arrow-o2dsu2mm/web/src/components/ChatView.tsx#L213-L219) |
| 结果卡 usage 标签 | [ResultCard.tsx#L42](file:///workspace/Arrow-o2dsu2mm/web/src/components/cards/ResultCard.tsx#L42) |
| 运行卡日志 | [RunCard.tsx#L35-L113](file:///workspace/Arrow-o2dsu2mm/web/src/components/cards/RunCard.tsx#L35-L113) |
| Agent 进程弹窗 | [AgentProcessModal.tsx#L54-L231](file:///workspace/Arrow-o2dsu2mm/web/src/components/AgentProcessModal.tsx#L54-L231) |
| 用量弹窗 | [UsageModal.tsx#L20-L115](file:///workspace/Arrow-o2dsu2mm/web/src/components/UsageModal.tsx#L20-L115) |

### B. 现有相关接口清单（便于对照新增接口）

| 方法 | 路径 | 现状 |
|---|---|---|
| GET | `/api/state` | 快照/增量 |
| GET | `/api/events` | SSE |
| POST | `/api/projects` | 建项目 |
| GET | `/api/projects/:id` | 项目全量（含 messages） |
| POST | `/api/projects/:id/messages` | 发消息/派活 |
| POST | `/api/projects/:id/assistants` | 接入 Agent |
| POST/PATCH/DELETE | `/api/projects/:id/config` | 配置 |
| GET | `/api/projects/:id/agents/:aid/process` | 单 Agent 进程 |
| GET | `/api/projects/:id/usage` | 用量 |
| GET | `/api/usage` | 全站用量 |
| GET/POST | `/api/projects/:id/checkpoints...` | 检查点 |
| GET/POST | `/api/projects/:id/worktrees...` | 工作区 |
| POST | `/api/projects/:id/runs/:mid/resume` | 续跑 |
| POST | `/api/projects/:id/handoff` | 交接/复核 |
| GET | `/api/settings/agents`、`/api/agents/detect`、`/api/agents/scan` | Agent 发现 |

---

## 17. 阶段 0 已采用的默认口径（2026-12-19）

用户已确认按路线图顺序推进，第 15 节的待确认项先按以下默认值实施，后续可再调整：

| # | 待确认项 | 阶段 0 默认口径 | 影响 |
|---|---|---|---|
| 1 | 「子 Agent」范围 | **全部纳入**：`<dispatch>`、结果 @ 接力、多 @ 并行、人工交接；用 `dispatch.source` 区分 | 消息都带 `parentRunId/rootRunId/dispatchId` |
| 2 | Token 口径 | **新数据只认供应商 token**；旧数据走 legacy；上下文只展示，不参与成本 | `usage-ledger.mjs` 与 `usage.mjs` v2 分支 |
| 3 | 自动配置触发点 | **只在用户点按钮时生成**，预览后应用，不自动执行 | 阶段 3 实现；阶段 0 只留 `agentBlueprint` 字段 |
| 4 | 是否写全局模板 | **默认只写项目内 Agent**，不污染 `db.agents`；后续可加「保存为模板」 | 阶段 3 apply 默认 `createGlobal:false` |
| 5 | LLM 增强 | **默认关闭**；启用时优先自定义 API；默认不发送资料正文 | 阶段 3；brief 只含元数据 |
| 6 | 仓库平台与认证 | **优先 GitHub**；认证优先 SSH，其次 PAT；PR 优先 `gh`，缺失时走 provider REST | 阶段 4 |
| 7 | repo 模式与 worktree | `clone/link` 后**强制每 Agent 一个 worktree**；`mode:"none"` 保持现状 | 阶段 4 |
| 8 | 事件保留 | **300 个 run / 30 天**；超过阈值转 `run-store` 外置，云端可放 Supabase Storage | 阶段 5；阶段 0 先建 `runEvents` 容器 |
| 9 | 成本币种 | **分币种显示，不自动折算**；价目表估算为人民币，供应商 cost 保留原币种 | `usage-ledger` 保留 `currency` |

阶段 0 落地范围：数据模型字段、`run-events.mjs`、`usage-ledger.mjs`、`schema.mjs`、`version:10` 迁移、消息上的父子/派活关系、用量 v2 纯函数与回归；**不含**事件采集、接口、UI、自动配置应用、仓库 clone/push。

---

## 18. 阶段 1 实施记录（2026-12-19）

### 18.1 已落地范围

| 能力 | 实现 |
|---|---|
| 四条路径事件 | ACP（文本/思考/工具/终端/权限/usage/session）、Codex（reasoning/command/file/text/usage）、custom（工具活动 + usage）、remote（delta/task.done/task.error）、本地演示助手 |
| Token | ACP 可选分项字段、Codex `turn.completed.usage`、custom `data.usage`（多轮累加）、remote 新旧 usage 形状 |
| 落库 | `db.runEvents[runId]` 全量事件 + `db.runIndex[runId]` 轻量索引；2 秒节流，run.end 强制收尾 |
| 容量 | 单 run ≤120 条 / ≤300KB；全库 ≤300 run / 30 天；文本 500ms 合并；同 toolId 事件原地更新 |
| 派活组 | `project.dispatches` 生成组对象；`<dispatch>`、结果 @ 接力、多 @、人工交接四类 source |
| 老数据 | v10 迁移按 `dispatchedBy + 10 分钟时间窗` 推断父子，再按 2 分钟断点聚成组，标 `inferred:true` |
| 接口 | `/runs`、`/runs/:runId/events`、`/dispatches`，见下 |

### 18.2 接口契约

```text
GET /api/projects/:id/runs?rootId=&parentId=&dispatchId=&limit=50&before=
→ { runs:[{ runId,messageId,parentRunId,rootRunId,dispatchId,agentId,agentName,
            status,title,startedAt,endedAt,usage,tokensTotal,contextUsed,contextSize,
            childrenCount }], hasMore }

GET /api/projects/:id/runs/:runId/events?afterSeq=0&limit=50
→ { runId, events:[RunEvent], nextSeq, hasMore, usage }

GET /api/projects/:id/dispatches?limit=50&before=
→ { dispatches:[DispatchSummary], hasMore }
```

- `limit` 上限：runs 200、events 200、dispatches 100。
- `RunEvent.seq` 在单 run 内单调递增；`afterSeq` 分页不重复。
- 老 run 没有 `runEvents` 时，接口从结果卡 `activities` 现场合成事件，返回结构一致。
- `DispatchSummary` 的 `status` 由子任务派生：有 waiting → `partial`，有 working → `running`，全 done → `done`，否则 `failed/stopped`。

### 18.3 改动文件

- 新增：`app/lib/run-store.mjs`、`app/lib/dispatch.mjs`
- 修改：`app/server.mjs`、`app/lib/schema.mjs`、`app/lib/run-events.mjs`、`app/tools/run-tests.mjs`、`app/tools/migration-test.mjs`
- 新增回归：`app/tools/run-store-test.mjs`、`app/tools/runs-api-test.mjs`

### 18.4 阶段 1 遗留

- 事件只落 `db.json`，尚未外置为 JSONL/对象存储；30MB 预算到达前需要阶段 5。
- ACP 适配器若只上报 `used/size`，token 仍为 `unknown`，前端需按「只展示上下文」处理。
- remote/custom 的事件粒度受各自协议限制，暂无法记录细粒度命令输出。
- `runIndex` 与消息双写，极端崩溃窗口内可能出现索引有、消息无；读取侧已做兜底合并。

---

## 19. 阶段 3 实施记录（2026-12-19）

### 19.1 已落地范围

| 能力 | 实现 |
|---|---|
| 项目简报 | `buildProjectBrief()` 默认只含目标、任务、成员、资料文件名/扩展名/大小、语言与顶层目录、现有 Agent、配置计数、最近 10 条摘要；过滤 `.env`、`secrets.local.json`、`*.key/pem/p12/pfx`；总长 ≤8KB、资料 ≤50 份 |
| 仓库信号 | `scanWorkspaceSignals()` 只读工作区目录结构与扩展名（≤1500 文件、深度 3，跳过 `.git/node_modules/dist/build/...`），不读正文、不读 git URL |
| 规则引擎 | 8 类角色模板（主/数据/开发/测试/写作/调研/评审/运维）；按表格、代码、文档、测试目录与目标关键词打分；角色上限 5；无信号回退调研角色；每角色带 `why/confidence` |
| 执行器选择 | `availableExecutors()` 合并扫描缓存中 `configured/ready`、`localProviderInstances()`、自定义模型（`api:<id>`）；模型取 `modelCatalogFor()`/`defaultModelFor()`；无执行器时 `instanceId` 空、`available:false` 并给引导文案 |
| LLM 增强 | `source:"auto"|"llm"` 时用现有 `customChat`（`tools:false`，禁止工具调用）；严格 JSON 解析后 `mergeLlmBlueprint()` 并入规则方案；默认 60s 超时（`BLUEPRINT_LLM_TIMEOUT_MS` 可调），失败回退规则并写 `llmError` + warning |
| 预览与时效 | `briefHash = sha1:<稳定 JSON>`；`GET` 返回 `{ blueprint, stale }`；项目资料/任务/Agent/配置变化后判定过期 |
| 幂等应用 | `applyBlueprint()` 复用 `attachAssistant()`；按 `name`/`agentId`/`blueprintId+blueprintKey` 去重；主 Agent 互斥；配置按 `label` 去重；异常时内存级回滚；写 `status/appliedAt/createdAssistantIds/createdConfig/skipped` 与审计 `blueprint.apply` |
| 只建议不安装 | 生成只写 `project.agentBlueprint` 并把上一份压入 `blueprintHistory`（保留 5 份）；不写 `db.agents`、不安装 CLI、不创建助手；apply 也只创建项目内助手 |
| 应用后时效 | apply 结束时把 `briefHash` 刷新为应用后的项目状态，避免「一应用就过期」，保证重复应用返回 `skipped` 而不是 409 |
| 权限 | `GET` 成员可读；生成 / 调整 / 应用 / 批量配置仅组长或管理员 |

### 19.2 接口契约

```text
POST /api/projects/:id/agents/blueprint
  body { source?:"rule"|"auto"|"llm", useLLM?:boolean, includeDocText?:false }
  → { blueprint, stale:false }

GET /api/projects/:id/agents/blueprint
  → { blueprint|null, stale:boolean }

PATCH /api/projects/:id/agents/blueprint
  body { agentKeys?:[], configKeys?:[], status?:"dismissed", agents?:[] }
  → { blueprint }            // 只调整勾选/状态，不创建任何东西

POST /api/projects/:id/agents/blueprint/apply
  body { agentKeys?:[], configKeys?:[], force?:true }
  → { created:[Assistant], skipped:[{key,reason}], createdConfig:[{section,id,label}], blueprint }
  → 409 { error, stale:true }   // 方案过期且未 force

POST /api/projects/:id/config/apply
  body { section, items:[{label,detail?}] }
  → { added:[ConfigItem], skipped:[{label,reason}] }   // 非白名单分区 400
```

`AgentBlueprint` 主要字段：`id/at/source/model/status/briefHash/brief/agents/config/selection/warnings/analysisUsage/llmError/appliedAt/createdAssistantIds/createdConfig/skipped`。`agents[].key` 为角色键，`config[section][].key` 为 `section:index`，apply 与 PATCH 都用这两个键。

### 19.3 采用的默认口径

| 项 | 口径 |
|---|---|
| 触发方式 | 只在用户点按钮时生成，预览后手动应用；不自动创建、不自动安装 |
| 落点 | 默认只写项目内 `assistants` 与 `config`，不写全局 `db.agents` |
| LLM | 默认关闭（`source:"rule"`）；`auto` 需要已有自定义模型；brief 默认不含正文，`includeDocText` 当前只保留字段、不读取正文 |
| MCP | 不生成启动命令；`validateBlueprint()` 会丢弃 `mcp` 并写 warning |
| 过期 | 生成时记录 `briefHash`；apply 前校验，过期返回 409，需重新生成或显式 `force` |
| 应用后 | 刷新 `briefHash` 到应用后的项目状态；重复 apply 不重复创建，返回 `skipped` |

### 19.4 改动文件

- 新增：`app/lib/blueprint.mjs`、`app/tools/blueprint-test.mjs`、`app/tools/blueprint-api-test.mjs`
- 修改：`app/server.mjs`（brief/规则/执行器/LLM/应用 helper 与 5 条路由、`attachAssistant()` 抽取、`customChat` 支持 `tools:false`、`recordAudit` 支持延迟保存）、`app/tools/run-tests.mjs`、`web/src/lib/types.ts`

### 19.5 测试结果

- `node app/tools/blueprint-test.mjs`：31 项全通过（brief 隐私/8KB、空项目兜底、CSV 数据角色、Python 仓库、执行器与模型、上限/主 Agent 唯一/配置去重/mcp 丢弃、PATCH 与 LLM 合并）。
- `node app/tools/blueprint-api-test.mjs`：60 项全通过（生成、预览、过期、勾选、幂等应用、配置去重、LLM 回退、无方案 404、过期 409、权限 403）。
- `npm --prefix app test`：16 套回归全部通过；`npm --prefix web run build` 通过。

### 19.6 阶段 3 遗留

- LLM 增强目前只取 `customModelList()[0]`，尚未按团队模型设置或 ACP 实例路由；分析用量只记在 `analysisUsage`，未并入内部 run 账本。
- 无执行器时 apply 会跳过角色（只给建议），前端需明确提示「先去设置接入」；若后续希望「先建空实例助手」，需要单独开关。
- 工作区语言扫描按扩展名统计，混合语言仓库只取前 8 个；未解析依赖清单（`package.json/requirements.txt`）来区分前后端。
- `includeDocText` 字段保留但未实现正文读取，正文外发仍需单独设计与提示。
- blueprint 尚未接入 SSE 专用帧，前端依赖 `broadcast()` 后的项目快照刷新。

---

## 20. 阶段 4 实施记录（2026-12-19）

### 20.1 已落地范围

| 能力 | 实现 |
|---|---|
| 数据模型 | `project.repo` 统一由 `normalizeRepoConfig()` 归一化：mode/provider/url/baseBranch/branchPrefix/dir/credentialRef/sync/intervalSec/status/error/head/remoteHead/ahead/behind/lastFetchAt/cloneTask/pr |
| 唯一仓库源 | `clone/link` 后代码仓固定在 `<workspace>/repo` 或关联目录；`workspaceFor()` 不再给工作区根 `git init`；`agentWorkspace()` 统一 ACP / Codex / custom / 网关 / 检查点 / diff 的目录选择，`clone/link` 强制 Agent worktree |
| clone | 管理员；协议白名单（https/http/ssh/git；本地路径与 `file://` 仅 `ARROW_REPO_ALLOW_FILE=1`）；目标已存在需 `replace`；`--single-branch`，可选 `--depth`；返回 `202 { taskId }`，后台完成/失败写回并广播；失败清理半成品；服务重启把 `cloning` 标为失败 |
| link | 管理员；必须是工作区内（或 `ARROW_REPO_ALLOW_OUTSIDE=1`）的非 bare git 仓库；拒绝工作区根、非 git 目录；自动读取当前分支与 `origin` 地址 |
| fetch | 成员；`git fetch --prune origin`，只更新引用，写 `lastFetchAt`，不动工作区 |
| pull | 管理员；有租约 → `leased`、脏工作区 → `dirty`、只允许 `--ff-only`、分叉 → `not_fast_forward`；切换回基线分支再拉 |
| push | 管理员；只允许 `arrow/*` 与 `agent/*`，主分支/自定义基线一律拒绝；先 `--dry-run` 再真推；没装凭证时走 `auth` |
| PR | 管理员；`gh` 存在时用 `gh pr create` 解析 URL；缺失时走 provider REST（GitHub / GitLab / Gitee）；平台不支持或没 Token 返回 `{ ok:false, unavailable:true }`（HTTP 200，不抛 500）；不自动合并 |
| 凭据 | HTTPS Token 只写本机 `secrets.local.json` 的 `repo:<projectId>`；git 通过 `GIT_CONFIG_*` 注入 `Authorization: Basic`，不进 URL、不进命令行参数、不进 db；错误信息统一脱敏 token 与 URL 账号 |
| 权限与审计 | 状态/分支/成员可读，fetch 成员可触发，clone/link/pull/push/PR/凭据/解绑仅管理员；写操作记 `repo.clone/link/fetch/pull/push/pr/credential/unlink`，只记 URL/分支/结果 |
| 解绑 | `DELETE /repo` 与 `DELETE /repo/unlink` 等价；只清配置与本机凭据，不删任何文件 |

### 20.2 接口契约

```text
GET    /api/projects/:id/repo                     → RepoStatus
POST   /api/projects/:id/repo/clone               → 202 { ok, taskId, repo }
POST   /api/projects/:id/repo/link                → 200 { ok, repo }
POST   /api/projects/:id/repo/fetch               → 200 { ok, lastFetchAt, head, remoteHead, repo }
POST   /api/projects/:id/repo/pull                → 200 { ok, baseBranch, head, remoteHead, repo }
POST   /api/projects/:id/repo/push                → 200 { ok, branch, remoteUrl, head, repo }
POST   /api/projects/:id/repo/pr                  → 200 { ok, url, via } | { ok:false, unavailable:true, code, reason }
GET    /api/projects/:id/repo/branches            → { baseBranch, current, branches, remotes }
POST   /api/projects/:id/repo/credential          → 200 { ok, credentialReady:true }
DELETE /api/projects/:id/repo/credential          → 200 { ok, credentialReady:false }
DELETE /api/projects/:id/repo[/unlink]            → 200 { ok, repo }
```

`RepoStatus` 主要字段：`mode/provider/providerLabel/url/baseBranch/branchPrefix/dir/ready/head/remoteHead/currentBranch/ahead/behind/dirty/lastFetchAt/sync/intervalSec/status/error/cloneTask/credentialReady/pr`。接口不返回 Token、`credentialRef` 细节或任何密钥片段。

### 20.3 采用的默认口径

| 项 | 口径 |
|---|---|
| 唯一仓库源 | `clone/link` 后不再使用工作区根作为代码仓；Agent 一律 worktree，避免双仓库历史 |
| clone 形态 | HTTP 立即返回 `202 {taskId}`，实际克隆在后台跑（超时 300s）；进度/结果看 `GET /repo` 的 `cloneTask` |
| 本地路径 | 默认拒绝 `file://` 与绝对路径；测试/特殊部署显式设 `ARROW_REPO_ALLOW_FILE=1` |
| 工作区外关联 | 默认拒绝；显式设 `ARROW_REPO_ALLOW_OUTSIDE=1` 才允许 |
| SSH | 依赖本机 `ssh-agent` / 默认 ssh 配置，本期不提供私钥路径配置 |
| 分支 | 推送白名单固定 `arrow/*`、`agent/*`；不传 `branch` 且有 `agentId` 时默认 `agent/<agentId>` |
| PR | 只创建不合并；`gh` 优先，缺失走 REST；平台不支持返回 `unavailable` 而不是报错 |
| 凭据 | 只存本机 secrets；清除凭据不影响仓库配置；解绑会清凭据但不删文件 |

### 20.4 改动文件

- 新增：`app/lib/repos.mjs`、`app/tools/repo-test.mjs`、`app/tools/repo-api-test.mjs`
- 修改：`app/server.mjs`（仓库路由、`repoService` 注入、`agentWorkspace()`、唯一仓库源、`workspaceFor()`、检查点/diff 目录选择、重启清理克隆任务）、`app/tools/run-tests.mjs`、`web/src/lib/types.ts`

### 20.5 测试结果

- `node app/tools/repo-test.mjs`：90 项全通过（URL/协议、远端解析、provider、分支白名单、错误分类、脱敏、三家 PR 请求、link/fetch/pull/push/clone/PR/解绑服务编排）。
- `node app/tools/repo-api-test.mjs`：69 项全通过（本地 bare 仓 clone → 状态 → Agent worktree → 提交 → push → 远端分支；快进/脏工作区/分叉 pull；fetch；凭据只存本机且不入库/不回传/不进日志；gh 缺失 PR `unavailable`；link 边界；DELETE 解绑；普通成员 403）。
- `npm --prefix app test`：18 套回归全部通过；`npm --prefix web run build` 通过。

### 20.6 阶段 4 遗留

- 克隆任务不可取消；服务重启会标失败，但不会自动续传。
- Provider REST 只内置 GitHub / GitLab / Gitee 公有云地址；GitHub Enterprise / 自建 GitLab 的 host 适配留到后续。
- `sync:"interval"` 字段已存但还没有后台定时 fetch；本期只支持手动 fetch。
- SSH 只依赖本机 ssh 配置，尚未提供固定 key / `GIT_SSH_COMMAND` 配置项。
- 多个项目关联同一个外部仓库时，租约按目录内存登记，跨项目并发写同一主仓仍可能冲突；建议一个项目一个主仓。
- 关联仓库的 `.gitignore`、`assets/` 隔离未自动维护，需要用户自行忽略资料区。
- 前端 `RepoModal.tsx` 与项目卡状态展示未做，接口已按契约就绪。

---

## 21. 前后端合并联调记录（2026-12-19）

### 21.1 补丁与冲突

- 补丁 `frontend.patch`（sha256 `e5720724…023d`）已校验通过，以 `git apply -3` 合入，覆盖 `web/` 与 `docs/` 共 25 个文件。
- 唯一冲突：`web/src/lib/types.ts`。双方都扩了运行/用量/派发/仓库/自动配置类型，且字段名重叠但口径不同。解决方式：以服务端实际实现为准，保留 v2 用量与阶段 3/4 字段，同时吸收前端新增类型；重复的 `parentRunId/rootRunId/dispatchId/status` 去重。
- `web/src/components/WorktreesGcSection.tsx` 引用了 `freedBytes/note`，原 `WorktreeActionResult` 未声明；已在 `web/src/lib/worktrees.ts` 补可选字段（服务端回收接口尚未返回这两项，UI 会按空值展示）。

### 21.2 契约差异与调整（以服务端为准）

| 区域 | 前端补丁约定 | 服务端实际 | 处理 |
|---|---|---|---|
| Agent 方案生成 | `POST /agents/suggest` | `POST /agents/blueprint` | 客户端改调 blueprint，`normalizeSuggestPayload` 兼容 `{ blueprint, stale }` |
| Agent 方案应用 | `POST /agents/apply {suggestionIds}` | `POST /agents/blueprint/apply {agentKeys, configKeys}` | 客户端映射 `id → agentKeys`，配置项不自动应用 |
| 置信度 | `high/medium/low` | `0.45~0.95` 数值 | 客户端按 `≥0.75 high / ≥0.55 medium / 其余 low` 映射 |
| 方案来源 | `source: rule/model` | `rule/llm/hybrid` | `llm/hybrid` 映射为 `model`；每个 Agent 的 `why` 作为理由与证据 |
| 仓库连接 | `POST /repo/connect` + `/repo/jobs/:id` | `POST /repo/clone`（202 + `cloneTask`） | `repoApi.connect` 内部改调 clone；`repoApi.job` 轮询 `GET /repo` 并翻译为 job 步骤 |
| 连接目标 | `target=workspace/repo` | 统一克隆到 `<workspace>/repo` | 两个 target 都走 clone，仅 UI 文案不同（记录为差异，后续可拆 link 引导） |
| 仓库状态 | `remote/status/parallel/capabilities` | `mode/dir/head/dirty/ahead/behind` | `normalizeRepoStatus` 统一映射，组件层不变 |
| 推送 | `POST /repo/push` 无分支 | 只允许 `arrow/*`、`agent/*` | 客户端先查 branches，优先当前 Agent 分支再推送 |
| 仓库解绑 | `DELETE /repo` | `DELETE /repo` 或 `/repo/unlink` | 均支持 |
| 运行/派发 | `runs/dispatches/events` 宽松字段 | 阶段 1 契约 | 保留服务端字段，`RunEvent` 合并 `kind/detail/title/tool` 等前端读取字段 |

### 21.3 联调验证

- `npx tsc --noEmit`：通过。
- `npm --prefix web run build`：通过（`index-BVJN7l6b.js` / `index-Cn5VFD2N.css`）。
- `npm --prefix app test`：18 套全部通过。
- 本地启动冒烟（`PORT=4930`）：首页 200、静态资源 200；登录后 `GET /api/projects/:id/runs`、`/dispatches`、`/repo`、`/worktrees`、`/agents/blueprint` 均 200；`POST /agents/blueprint` 生成 `primary(0.9)+data(0.73)`；未关联仓库时 `/repo/branches` 按契约返回 409。
- 无头 Chrome 渲染验证：登录页正常渲染（`登录协作台`、表单、样式均出现），说明构建产物可被浏览器执行。

### 21.4 遗留

- 仓库 `target=workspace` 目前等价于克隆到 `repo/`；若要真正「关联现有工作区仓库」，需要前端补目录选择并调用 `POST /repo/link`。
- 仓库 GC 接口尚未返回 `freedBytes/note`，前端按空值展示。
- Agent 方案的配置项（instructions/skills 等）前端暂未提供勾选，apply 固定 `configKeys: []`。
- 本次只合并与联调，未提交、未推送。

---

## 22. 阶段 5 实施记录（事件外置与硬化）

### 22.1 事件外置

- 新增 `app/lib/run-event-log.mjs`：每个 run 一个 JSONL，目录 `DATA_DIR/run-events/`；临时文件加原子重命名；runId → base64url 文件名，超长用 SHA-1。
- `run-store` 增加 `eventLog` 注入：启动、节流刷新、结束与 `flush()` 时写文件；`db.runEvents` 只保留 `eventFile/eventBytes/eventCount` 摘要，`splitSecrets()` 落盘前剥掉 `events`。
- `runStore.get(runId)` 在重启后按需回读 JSONL；`start()` 对已存在的 run 先回读，避免续跑覆盖历史事件。
- `RUN_EVENTS_JSONL=0` 可回退到阶段 1 的“事件随 db 落盘”。

### 22.2 容量与性能硬限制

| 限制 | 默认 | 环境变量 |
|---|---|---|
| 单 run 事件条数 | 120 | `RUN_EVENT_MAX_EVENTS` |
| 单 run 字节 | 300KB | `RUN_EVENT_MAX_BYTES` |
| 单条事件字节 | 32KB | 内部常量，超出裁正文/降级 |
| 事件目录总字节 | 64MB | `RUN_EVENT_DISK_MAX` |
| 事件文件数 | 1000 | `RUN_EVENT_MAX_FILES` |
| 全库 run 数 | 300 | `RUN_STORE_MAX_RUNS` |
| 事件保留时长 | 30 天 | `RUN_STORE_MAX_AGE_MS` |
| 事件页响应字节 | 256KB | `RUN_EVENT_PAGE_BYTES` |
| JSON 请求体 | 1MB | `MAX_BODY_BYTES`，超出 413 |

- `/api/state` 新增 `runEventsStorage`（文件数、字节、上限、warning、run 数）。
- 事件接口返回 `bytes`；因字节预算截断时 `hasMore` 仍为 true。
- 事件目录超限时按 mtime 淘汰最老文件，并同步清理 `db.runEvents` / `runIndex`。

### 22.3 SSE 取舍

本期不新增逐事件 SSE 帧。事件详情继续走 `/runs/:id/events` 分页，SSE 增量帧只承载消息、执行摘要与状态；逐事件推送（`run.delta`，16KB/帧、200ms 合并）列为后续优化。

### 22.4 回归与结果

- 新增 `app/tools/run-event-log-test.mjs`：文件名可逆、损坏行、单条/单 run/目录上限、重启回读、淘汰清索引。
- `runs-api-test.mjs` 扩展：db 不再保存事件正文、`eventFile` 落库、JSONL 含 `run.end`、`/api/state` 容量字段、事件响应 `bytes`。
- `npm --prefix app test`：19 套全部通过；`npx tsc --noEmit` 与 `npm --prefix web run build` 通过。

### 22.5 遗留

- JSONL 为单进程同步写，未做跨进程锁；同一 DATA_DIR 多进程仍不受支持。
- 长 runId 的哈希文件名无法反解，目录淘汰依赖 `runIndex.eventFile`；当前 runId 均较短。
- 远端对象存储外置未实现，Supabase 模式仍为本地 JSONL + 云端 db 快照。

---

**文档结束**。阶段 0 / 1 / 3 / 4 / 5 与前后端联调记录见第 17、18、19、20、21、22 节。

### 参考来源（T3 Code 公开资料）

- [T3 Code 官网](https://t3.codes/)
- [T3 Code providers / ACP 文档](https://raw.githubusercontent.com/pingdotgg/t3code/main/docs/user/providers-acp.md)
- [T3 Code usage 文档](https://raw.githubusercontent.com/pingdotgg/t3code/main/docs/user/usage.md)
- [What is T3 Code?](https://continuumcode.ai/guides/what-is-t3-code/)
