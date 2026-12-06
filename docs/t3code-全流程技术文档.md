# T3 Code 全流程与技术原理

> 分析对象：`d:\多agent联调应用\t3code-fork`（T3 Code 的本地 fork）
> 上游基线：`ca36afaeb1d1045806910c549291b2e51b24cc88`（2026-12-02，浅克隆）
> 当前工作分支：`feature/workbuddy-adapter`
> 依据：仓库源码 + `docs/internals/*` + `docs/fork/*` + `FORK_BASE.md`

---

## 0. 一句话概括

T3 Code 是一个「自带订阅（bring-your-own-subscription）」的编码 Agent 图形客户端：一个 Node WebSocket 服务端把 Codex、Claude Code、CodeBuddy、Cursor 等 CLI/Agent 包在 Provider 适配器后面，Web / 桌面（Electron）/ 移动端（React Native）通过带类型的 RPC 控制它。**服务端拥有工作区、进程、Git、检查点和持久状态，客户端只是视图与控制面。**

---

## 1. 仓库结构与技术栈

| 层 | 位置 | 职责 |
|---|---|---|
| 服务端 | `apps/server` | WebSocket/RPC、事件溯源编排、Provider 进程、终端、Git、检查点、持久化 |
| Web | `apps/web` | React + Vite 界面 |
| 桌面 | `apps/desktop` | Electron 壳，可内置服务端，也可远程连接 |
| 移动端 | `apps/mobile` | React Native，远程控制任意 T3 服务端 |
| 线协议 | `packages/contracts` | Effect/Schema 定义的 RPC 方法、事件、领域结构 |
| 客户端运行时 | `packages/client-runtime` | 连接监督、缓存、订阅、重连，web/mobile 共用 |
| ACP 协议 | `packages/effect-acp` | ACP（Agent Client Protocol）的严格 JSON-RPC over stdio 实现 |
| Codex 协议 | `packages/effect-codex-app-server` | Codex app-server 协议适配 |
| Provider | `packages/provider-*` | 各 Agent 的适配器（ACP 通用、Codex、Cursor、Kiro 等） |
| 源码托管 | `packages/source-control-*` | GitHub / GitLab / Bitbucket / Azure DevOps 等 |
| 密钥 | `packages/secret-provider-*` | 1Password 等密钥来源 |
| 远程 | `packages/ssh`、`packages/tailscale` | SSH、Tailscale 接入 |

技术特征：

- pnpm workspace monorepo，TypeScript + **Effect-TS**（服务层、错误、并发、流）。
- 服务端不是「一把梭的 Express」，而是 **事件溯源 + 投影 + Outbox 副作用** 的编排模型。
- 客户端与服务器之间是 **有版本边界的类型化 RPC**，不是随手 JSON。
- fork 规则见 `FORK_BASE.md`：`main` 只跟踪上游，改动只在 `feature/*`；高风险文件是 `packages/contracts`、`apps/server/src/orchestration-v2/`、`provider/builtInDrivers.ts`、客户端 UI。

---

## 2. 五条不可破坏的架构边界

这五条来自 `docs/internals/01_architecture.md` 与 `03_providers.md`，是理解全流程的前提。

1. **执行只发生在拥有工作区的环境里。**
   远程客户端不得用自己的文件系统、Provider 凭据或机器状态替代服务端。桌面端虽然内置服务端，渲染进程也遵守同一边界。

2. **命令只做决策，不做 I/O。**
   `Orchestrator` 串行处理命令，从当前状态决定「产生哪些事件」，不碰数据库副作用；
   `EventSink` 在**一个数据库事务**里提交：事件 + 投影 + 命令回执 + Outbox 副作用；
   `EffectWorker` 在提交后执行副作用（启动 Provider turn、捕获检查点等），结果再作为新命令回流。
   所以「命令确认」只代表意图已提交，不代表 Agent 干完了。

3. **Provider 差异止于适配器。**
   编排层和客户端只读 capability，不判断「这是 Codex 还是 Claude」。会话状态、模型目录、凭据都属于 **Provider 实例**，不是 Provider 类型；同一驱动的两个账号不能共享可变状态。

4. **能力必须诚实。**
   不支持 fork / rollback / steering / 子代理，就把能力关掉让编排降级；绝不通过「自动替用户点同意」伪造一个权限模式。原生审批与提问的 option id 必须原样透传，并且每个请求都必须可拒绝。

5. **检查点用隐藏 Git ref，回滚先确认对话可回滚。**
   工作区快照不往用户分支写提交；如果 Provider 不能回滚自己的对话，就在动文件系统之前拒绝这次回滚。

---

## 3. 领域模型

来自 `docs/internals/00_glossary.md` 与 `packages/contracts/src/orchestrationV2.ts`。

| 概念 | 含义 |
|---|---|
| Environment | 一个运行中的服务端，以及它拥有的机器、凭据、工作区访问与状态 |
| Client | 连到某个 Environment 的 Web/桌面/移动 UI；桌面端也可充当宿主 |
| Project | 环境内以某个目录为根的工作区记录 |
| Workspace root | 项目在服务端上的基础目录 |
| Worktree | 线程可使用的独立 Git 检出，替代项目主检出 |
| Thread | 持久的对话与工作历史；Provider 进程退出也不丢 |
| Turn | 一次「用户 → Agent」的循环（一次 run） |
| TurnItem | Turn 内可渲染的条目：消息、工具调用、审批卡、命令输出等 |
| Run | 一次执行实例，状态 `queued / running / completed / failed` |
| Provider | T3 控制的 Agent 运行时（Codex、Claude Code…） |
| Provider instance | 一份具体配置（命令、参数、凭据、模型），同驱动可多实例 |
| Session | 挂在 Thread 上的 Provider 运行时；可停止、恢复，不删除 Thread |
| Checkpoint | 用隐藏 Git ref 保存的工作区快照，用于 diff 与恢复 |
| Command | 改变领域状态的请求；接受 ≠ 副作用完成 |
| Event | 命令产生的持久事实 |
| Projection | 与事件同事务提交的读模型，应用后即为真源 |
| Command receipt | 命令结果的持久记录，用于重试幂等 |
| Outbox effect | 与事件同事务提交的副作用意图（起 turn、抓检查点…） |
| Effect worker | 提交后执行 outbox 的 worker，结果以命令回流 |

关键约束（`01_architecture.md` L45-58）：

- 事件日志只保留**有界重放窗口**，投影不能只靠日志从头重建。
- **Provider turn 结束** 与 **后续工作结算**（检查点、diff、PR 同步）是两个里程碑。
- run 在 Provider turn 结束时标记 `completed`，但 turn-end 检查点是在之后作为 Outbox 副作用捕获的；捕获提交前，读者把缺失检查点视为 pending，命令决策仍把 run 视为 `waiting`，因此 steer、排队 turn、回滚、恢复都会排在捕获之后。

---

## 4. 服务端启动与传输层

### 4.1 启动

入口链：`apps/server/src/bin.ts` → `binMain.ts` → `entrypoint.ts` → `bootstrap.ts` / `server.ts`。
`serverActivation.ts`、`serverOwnership.ts`、`serviceLauncher.ts` 处理「谁拥有这个服务端实例」、端口占用、单实例与拉起；`launcherWatch.ts` 负责监视与重启。

### 4.2 HTTP 与 WebSocket

- `http.ts`：HTTP 路由、静态资源、上传、OAuth 回调等。
- `ws.ts`：WebSocket RPC 主通道，线程订阅与流式事件都在这里。
- `eventStreamResponse.ts`：事件流响应封装。
- RPC 方法以 `orchestration.*` 命名，例如：
  - `orchestration.dispatchCommand`（所有状态变更命令的统一入口）
  - `orchestration.launchThread`（新建线程并可选带首条消息）
  - `orchestration.subscribeThread`（线程快照 + 历史 + 实时）
  - `orchestration.subscribeCommandOutput`（长命令输出的 replace/append 流）
  - `orchestration.subscribePromptSuggestion`（下一条提示建议）
  - `orchestration.getTurnDiff` / `getFullThreadDiff`
  - `orchestration.forceStopThread`、`getThreadProjection`、`getArchivedShellSnapshot` 等
  - 定义位置：`packages/contracts/src/orchestrationV2.ts` 的 `ORCHESTRATION_V2_WS_METHODS`。

### 4.3 认证

- **Socket 升级时鉴权**；HTTP 请求每次从授权服务取当前凭据。
- 一条 socket 认证通过，不代表它有权调用所有方法；方法级授权由 `CLIENT_GUARDED_RPC_SCOPES` 等机制约束。
- 凭据快过期时在**同一条会话上原地续期**，不打断进行中的对话；HTTP 刷新失败不应拆掉健康的 socket。
- 详见 `docs/internals/04_environment-auth.md`、`09_connection-runtime.md`。

### 4.4 客户端连接运行时

`packages/client-runtime/src/connection/supervisor.ts` 是**唯一的重试者**：

- 端点解析与 RPC 会话建立只尝试一次；瞬时失败走带抖动的指数退避，只有连接稳定后才重置。
- 离线/认证失败等待显式唤醒，不盲目重连。
- 按 Environment 分域（`registry.ts`）：非自愿断线保留注册与缓存；显式删除才清空凭据、缓存和草稿。
- 传输健康 ≠ 数据新鲜：socket 开着不代表 shell/thread 订阅已同步，二者各自维护 sync 状态。
- 缓存投影离线可读，但不得暗示「在线」，也不得在重连时覆盖更新的实时数据。

---

## 5. Agent 消息全链路（核心）

以「用户在一个 Thread 里发一句话」为例：

```
Client UI
  │  1. RPC: orchestration.dispatchCommand / launchThread
  ▼
apps/server/src/ws.ts  (RPC handler)
  │  2. 组装命令
  ▼
orchestration-v2/Orchestrator.ts
  │  3. 串行决策：从投影读状态 → 决定事件（不 I/O）
  ▼
orchestration-v2/EventSink.ts
  │  4. 单事务：事件 + 投影 + 命令回执 + Outbox
  ▼
orchestration-v2/EffectWorker.ts
  │  5. 执行 Outbox：启动 Provider turn / 捕获检查点 / 同步 diff
  ▼
provider/* 适配器（ACP 或 Codex app-server）
  │  6. 起子进程、session/new、session/prompt
  │  7. 子进程回 session/update（文本、思考、工具调用、权限请求）
  ▼
ProviderEventIngestor → EventSink（规范化、持久化）
  │  8. 提交新事件，通知订阅者
  ▼
ws.ts subscribeThread → 快照 + 历史事件 + 实时 tail
  │  9. 客户端按 sequence 去重、coalesce、渲染
  ▼
Client UI（流式文本、工具卡、审批卡、diff）
```

### 5.1 命令从哪进

- 首条消息：`orchestration.launchThread`，输入包含 `projectId / title / modelSelection / runtimeMode / interactionMode / workspaceStrategy / initialMessage`（见 `contracts/orchestrationV2.ts` L4356 起）。
- 后续消息、审批回答、停止、回滚等：统一走 `orchestration.dispatchCommand`，由命令类型区分。

### 5.2 Orchestrator 决策

`Orchestrator.ts` 内部用 `makeEvent/emit` 生成事件，统一分配 `id / threadId / commandId`（约 L1876-1900）。它保持**纯决策**：不启动进程、不写文件、不碰网络。

### 5.3 EventSink 提交

`EventSink.ts` 的契约包括 `consumeProviderEvents`、`withProviderBatch`、`write` 等（L93-124），把 Provider 事件规范化后与投影、回执、Outbox 一起提交。

### 5.4 EffectWorker 执行副作用

提交后才启动 Provider turn、捕获检查点、同步 PR 等。副作用结果不直接改状态，而是作为新命令回流，保证「决策」与「执行」解耦。

### 5.5 Provider 适配

- 路由按 **Provider 实例**，不是驱动类型；会剥离实例未配置的环境凭据。
- Codex 走 `effect-codex-app-server`；通用 Agent 走 `provider-acp` + `effect-acp`。
- 启动阶段（startupPhase）只来自真实信号：Provider 的通知或一个含义明确的等待请求，绝不用定时器猜。
- 陷阱：`"Default"` 是哨兵不是模型 id；早期 Stop 可能被忽略；turn 结束后后台任务/子代理仍可能上报，需要按子代理路由；每个终止路径都要结算未完成的工具调用、子代理和挂起请求。

### 5.6 流式事件如何到界面

`ws.ts` 的 `snapshotThenLive`（约 L985-1078）：

1. 先取线程快照：`getThreadSnapshot` 或**有界快照** `getThreadSnapshotWindow`（限制行数、用户轮数）。
2. 快照项按需投影为 wire 结构，并做 body 去重、id 压缩。
3. 从 `snapshotSequence` 开始读历史事件，转成 `threadStreamEventItem`，经 `coalesceThreadLiveStream` 合并。
4. 再接实时订阅；客户端按 sequence 去重重叠部分。
5. 支持带 `afterSequence` 的续传；订阅先于读历史建立，避免漏掉并发发布。

额外订阅：

- `subscribeCommandOutput`：长命令输出用 `replace / append / running` 帧，带截断标记，客户端用终端输出累加器保留光标与转义。
- `subscribePromptSuggestion`：只属于产生它的 run 的「下一句建议」，未持久化。

### 5.7  Turn 完成 ≠ 全部完成

- run 状态：`queued / running / completed / failed`（contracts L1039）。
- Provider session 状态：`starting / ready / running / waiting / stopped / error`（L1188）。
- Provider turn 结束后，检查点/差异/PR 同步在 thread 的 effect lane 上继续；期间读方看到 run 仍是 `waiting`，相关操作排队。
- Thread settlement 由服务端拥有，客户端只渲染持久结算状态，不用本地时钟或 PR 缓存推导。

---

## 6. ACP 协议层（`packages/effect-acp` + `provider-acp`）

### 6.1 传输

- **严格 NDJSON**：自己按行切分，每一行都过严格 codec；格式错误的行会终止会话，而不是静默跳过（`protocol.ts` L201-247）。
- 批量 JSON-RPC 行：其中每条消息都按整行长度计费，避免绕过缓冲预算。
- 通知缓冲有界：最多 32 条、16 MB JSON 字符；超限丢最旧的，永远保留最新（L279-280、L525-538）。
- 三条通道：
  - `clientProtocol`：T3 作为客户端发请求；
  - `serverProtocol`：T3 同时作为「服务端」，处理 Agent 发来的请求（fs、terminal、permission、elicitation）；
  - `incoming`：通知流（`session/update`、扩展通知）。

### 6.2 请求与顺序

- `request(method, payload)`：带自增 id，支持扩展方法；`notify` 发无 id 通知。
- 所有出站消息进同一 FIFO 队列：`session/cancel` 不可能越过 `session/prompt`（L1092-1094）。
- 请求 id 从 `2^30` 起，避开扩展请求 id 的区间，兼容把 id 当 Int 的 SDK（L306）。
- JSON-RPC 标准 error 会被归一化；Effect RPC 的 `Cause` 包装转回标准 error 对象（L256-274、L311-334）。

### 6.3 会话生命周期

- `initialize`：声明 `clientCapabilities`（fs 读写、可选 terminal、elicitation、session 扩展）。
- `session/new`：创建会话，返回 sessionId、可用模型、configOptions。
- `session/load`：恢复历史。**很多 Agent 可能永远不回 `session/load`**，`AcpSessionRuntime` 用「replay 静默」判定已加载，并在超时后回落到 `session/new`（约 L118、L2126-2239、L2496-2508）。
- `session/resume` / `session/fork`：按 Agent 能力启用。
- 每次 new/load/resume/fork 都要发 MCP roots；省略会清空 Agent 已存的根目录（L144）。
- `session/prompt`：提交一轮用户输入。
- `session/cancel`：通知式取消；必须等 Provider 的 turn-started 信号再取消，避免早期 Stop 被忽略。

### 6.4 `session/update` 事件

Agent 通过通知上报：

- `agent_message_chunk`：正文增量；
- `agent_thought_chunk`：思考增量（UI 可折叠）；
- `tool_call` / `tool_call_update`：工具名、kind、状态、rawInput/rawOutput、locations；
- `session_info_update`：阶段、标题、用量等元信息；
- `available_commands_update`、`config_option_update`、`usage_update` 等。

服务端在 `AcpSessionRuntime` / `ProviderEventIngestor` 里把它们规范化成 TurnItem 与事件。

### 6.5 权限请求

Agent → 客户端：

```json
{
  "jsonrpc": "2.0",
  "id": 0,
  "method": "session/request_permission",
  "params": {
    "sessionId": "...",
    "toolCall": {
      "toolCallId": "...",
      "rawInput": { "command": "...", "description": "..." },
      "_meta": { "codebuddy.ai/toolName": "Bash" }
    },
    "options": [
      { "kind": "allow_always", "name": "Always Allow", "optionId": "allow_always" },
      { "kind": "allow_once", "name": "Allow", "optionId": "allow" },
      { "kind": "reject_once", "name": "Reject", "optionId": "reject" }
    ]
  }
}
```

客户端必须回：

```json
{ "outcome": { "outcome": "selected", "optionId": "allow" } }
```

或：

```json
{ "outcome": { "outcome": "cancelled" } }
```

要点：

- **一轮里可能有多个权限请求**，不能只处理第一个。
- `toolCall` 里经常没有 `title` / `kind`；工具名可能在 `_meta`，命令与说明在 `rawInput`。
- option id 必须原样回传，不允许改写或伪造。

### 6.6 客户端能力：fs 与 terminal

- `clientCapabilities.fs`：声明 `readTextFile` / `writeTextFile` 后，Agent 可以请求客户端代读/代写文件。
- `clientCapabilities.terminal`：声明后才应使用 `terminal/create`、`terminal/output`、`terminal/wait_for_exit`、`terminal/kill`、`terminal/release`。
- `provider-acp/src/server/clientTerminals.ts` 实现了终端能力，并有并发上限（`MAX_LIVE_TERMINALS`）与未释放上限（`MAX_UNRELEASED_TERMINALS`）；adapter 可按策略直接拒绝 `terminal/create`（adapter.ts 约 L8652）。
- `elicitation/create` 表单由 `elicitationForm.ts` 处理；MCP over ACP 由 `mcpOverAcpBridge.ts` 桥接。

---

## 7. 权限与用户输入

- **Runtime mode**（权限策略，如 Supervised / Full access）与 **Interaction mode**（如 Plan）是两件事。
- 只暴露 Provider 原生支持的模式；不支持的存储模式回落 Supervised，不伪造。
- `ApprovalCapabilities` 明确声明：命令审批、文件读审批、文件改审批、apply patch 审批（contracts L410-419）。
- 审批卡从产生到关闭：
  1. Provider 发 `session/request_permission`；
  2. 适配器把它变成挂起的 TurnItem / 事件；
  3. 客户端渲染审批卡；
  4. 用户选择 → `orchestration.dispatchCommand`（回答审批）；
  5. Orchestrator 决策，EventSink 在同一次提交里关闭卡片并写入唤醒信息（contracts L4266-4277）；
  6. Adapter 用**原生 optionId** 回传结果。
- 每个请求都必须可拒绝；「允许一次 / 总是允许 / 拒绝」等语义由 Provider 定义。

---

## 8. 工作区、文件写入与检查点（重点）

### 8.1 工作区归属

- Project 有一个 workspace root；Thread 可选择独立 **worktree**（`workspaceStrategy`）。
- `workspace/workspaceLease.ts`：按 `cwd` 维护 semaphore，控制同一工作区的并发访问。
- **restore 会重写工作区文件**，因此必须与 Provider 启动、turn 启动、checkpoint restore 互斥（L9-30、L72-114 的 reservation 机制）。

### 8.2 文件是谁写的

- 主路径：**Agent CLI 在自己的 cwd / worktree 里直接读写文件**。T3 不替 Agent 写业务文件。
- ACP 场景下，如果客户端声明了 `fs/write_text_file`，Agent 也可能请求 T3 代写；这是协议能力，不是主路径。
- 终端命令同理：声明 `terminal` 后由 T3 代理执行，并受命令策略与并发上限约束。
- 因此「文件写入」在 T3 里不是「服务端保存编辑器内容」，而是「Agent 在受控工作区里操作，服务端负责隔离、快照、差异和回滚」。

### 8.3 变更如何被看见

- 真源是 **Git + 检查点**，不是逐文件 watcher。
- `checkpointCaptureIndex.ts` 用 `git diff-tree` 生成更新列表，处理 ignored paths、嵌套仓库、blob 存在性，最后 `update-index` 保存检查点索引；索引指纹会考虑 Git 转换配置与 `.gitattributes`（约 L126-354）。
- 差异查询：`orchestration.getTurnDiff` / `getFullThreadDiff`（contracts L4287-4288）。

### 8.4 Checkpoint 捕获

`CheckpointCaptureService.ts`：

- 已结算运行、回滚中的状态直接跳过（L82-93）。
- 收集 thread 可达的 repository scopes，计算 nested / excluded paths。
- 按 scope / run / node / ordinal 调用 `checkpoints.capture`，只记录有内容的 capture（L125-199）。

Checkpoint 用**隐藏 Git ref**保存，不向用户分支添加提交。

### 8.5 回滚与恢复

- 回滚前先确认 Provider 能回滚自己的对话；不能则拒绝，避免「文件回去了、对话没回去」的撕裂状态。
- `CheckpointRollbackService` / `CheckpointRestoreSafety` 负责恢复路径；restore 与 turn 启动通过 reservation 协调。
- 服务重启后的恢复：`ProjectionRecovery`、`ProviderRuntimeRecoveryService`、`RestartContinuation`。丢失 Provider 进程对应的 effect **退役而不是重放**。

---

## 9. 附件与产物

- 附件**永不复制进项目工作区**（`03_providers.md` L73-74），避免绕过 Provider 的沙箱/审批规则。
- `attachmentPaths.ts`：规范化相对路径，拒绝空路径、`..`、NUL，确保解析结果仍位于 `attachmentsDir` 下（L4-27）。
- `attachmentStore.ts`：按附件类型生成相对路径并安全解析（L149-178）。
- 用户首条消息可带 `attachments`（contracts L3481-3493）。
- 产物：Agent 写入 worktree 的文件，通过检查点与 diff 展示；T3 没有「上传到资料区」这一层。
  - 这是 T3 与「Arrow 协作台」这类产品的关键差异：Arrow 有 assets/资料区与云端 blob，T3 更偏「代码工作区 + Git 差异」。

---

## 10. 终端与长命令

- `ShellStream.ts`、`terminal/`、`process/` 管理 pty/子进程与输出。
- `subscribeCommandOutput` 用 `{ kind: "replace" | "append", text, truncated, running }` 帧推长命令输出；客户端用 `appendTerminalOutput` 保持光标与样式转义。
- `CommandPolicy.ts` 决定命令是否放行；`CommandOutputHub.ts` 汇聚输出。
- 输出始终是有界 tail，避免大输出撑爆 WebSocket。

---

## 11. 其余功能全图（服务端目录）

| 目录 | 作用 |
|---|---|
| `assets` | 资产/静态资源服务 |
| `auth` | 认证、登录、凭据 |
| `background` | 后台任务与后台工作生命周期 |
| `checkpointing` | 检查点查询与差异 |
| `cli` | `t3` 命令行入口 |
| `cloud` | 云端账号与云端能力 |
| `desktopUpdate` | 桌面端更新 |
| `device` | 设备注册与配对 |
| `diagnostics` | 诊断信息 |
| `environment` | 环境（服务端实例）元数据 |
| `feedback` | 用户反馈 |
| `git` | Git 操作与仓库状态 |
| `guest` | 访客/只读分享链接 |
| `htmlRender` | HTML 渲染与预览 |
| `issue` | 问题单集成 |
| `mcp` | MCP 服务端与工具注入 |
| `mcpApps` | MCP 应用 |
| `milestones` | 里程碑 |
| `observability` | 观测、日志、追踪 |
| `orchestration-v2` | 编排核心：命令、事件、投影、Outbox、run/turn 服务 |
| `peer` | 点对点/对等连接 |
| `persistence` | SQLite/事件存储与迁移 |
| `policy` | 权限与运行策略 |
| `preview` | 应用预览 |
| `process` | 子进程与进程树管理 |
| `project` | 项目与工作区记录 |
| `provider` | Provider 适配器、注册表、安装、认证、模型目录 |
| `pullRequest` | PR 关联与同步 |
| `relay` | 远程中继（T3 Connect） |
| `resourceTelemetry` | 资源遥测 |
| `review` | 代码审查 |
| `scheduledTasks` | 定时任务 |
| `scheduling` | 调度 |
| `secrets` | 密钥存储与注入 |
| `sourceControl` | 多平台源码托管 |
| `speech` | 语音输入/输出 |
| `telemetry` | 产品遥测 |
| `terminal` | 终端会话 |
| `textGeneration` | 标题生成、提示建议等小模型任务 |
| `triage` | 问题分诊 |
| `usage` | 用量与额度 |
| `vcs` | 版本控制、检查点索引 |
| `workflows` | 工作流脚本与运行 |
| `workspace` | 工作区租约、恢复协调 |

客户端侧：

- `packages/client-runtime`：连接监督、环境注册表、线程订阅与缓存。
- web / desktop / mobile 三端共享领域状态，平台代码只提供存储、凭据、网络信号与生命周期。
- 远程能力：直连局域网、Tailscale、T3 Connect 中继；配对码/访客链接；多设备同时观看同一线程（ThreadViewers）。

---

## 12. 可靠性、恢复与性能

**可靠性**

- 投影是持久真源；事件日志仅保留有界窗口，升级后仍需可解码。
- Provider 进程丢失：相关 effect 退役，不重放。
- 终止路径必须结算：完成、Stop、Provider 错误、进程退出，都要收尾未完成的工具调用、子代理和挂起请求。
- 使用额度错误归类为 `usage_limit` 并带重置时间，不与普通失败混淆。
- 服务端更新与崩溃恢复由 `serverOwnership` / 启动器 / `RestartContinuation` 处理。

**性能**

- 有界线程快照（行数、用户轮数上限）+ 历史分页 + live 合并。
- 客户端按 sequence 去重，避免重连/续传重复渲染。
- 长输出只保留 tail；大文件不整段上 wire。
- 禁止持续重绘动画，避免高刷屏 GPU 飙升。
- 仓库有 wire 预算与性能回归文档（`docs/internals/16_performance-regressions.md`）。

**安全**

- socket 升级鉴权 ≠ 方法授权；方法级 scope 校验。
- 密钥只在服务端解析与注入，客户端不接触明文。
- 附件在项目工作区之外；路径穿越防护。
- 安装/更新只走「能证明归属」的安装器；歧义安装（如 Nix）只允许手动更新。

---

## 13. fork 相对上游的差异

来自 `FORK_BASE.md` 与 `git log`：

| 提交 | 内容 |
|---|---|
| `ca36afae` | 上游基线 |
| `c22d6160` | 记录基线与本地 Git 工作流 |
| `df7483fd` | 本地 ACP 配置模板与探测脚本 |
| `3d68b301` | CodeBuddy Code 注册表配置模板 |
| `6440e00d` | CodeBuddy ACP 探测结果与 clean-env 修复文档 |
| `c0c41ca3` | encoding agent 实现骨架 |
| `167d447c` | 一键 ACP Agent 安装 + 环境隔离 wrapper |
| `101679ad` | 一键安装的登录探测 |
| `986cbcad` / `f61e4e33` | 在 `/collab` 嵌入协作工作区（已回滚） |

`docs/fork/` 下有 `config` 模板与 `ENCODING-AGENTS.md`；本地 ACP wrapper（如 `~/.t3/agents/codebuddy-acp-wrapper.mjs`）会清理 `CODEBUDDY_*` / `CLAUDE_*` 环境变量，避免 ambient 凭据污染，并补充 `--acp` 参数。

---

## 14. 与 Arrow 协作台（本仓库 `app/`）的映射

| T3 Code | Arrow（`app/server.mjs`） |
|---|---|
| Environment | 本机 Node 服务（默认 4930） |
| Project / Workspace | `projects` + `data/workspaces/<projectId>` |
| Thread | 项目内对话 + ACP 会话 |
| Turn / Run | `run` 消息 + `executions` |
| EventSink / Projection | `db.json`/Supabase + `broadcast()` / SSE |
| EffectWorker | `scheduleRealReply` / `scheduleCustomReply` / `scheduleCodexReply` |
| Provider adapter | `providerKind()` + ACP 子进程 |
| `session/request_permission` | `question` 卡片 + `/answers` |
| Checkpoint | 无（只有 worktree 与 diff 概念） |
| 附件 | 资料区 assets + 可选 Supabase blob |
| 长命令输出 | 「看日志」弹窗（步骤 + 输出） |

差距与可借鉴点：

1. **事件化**：Arrow 目前是「状态 + 直接广播」，没有事件日志与投影；断线重连只能整包拉 `/api/state`。
2. **多权限请求**：T3 的适配器天然支持一轮多个 approval；Arrow 需要保留 `onPermission`（已修）。
3. **文件写入**：T3 让 Agent 直接写 worktree，靠 Git 检查点兜底；Arrow 通过 `fs/write_text_file` 代写并登记资产，需要在「代写」与「确认上传」之间加一层用户决策。
4. **能力声明**：T3 明确声明 fs/terminal/approval 能力；Arrow 的 `clientCapabilities` 目前只声明 fs，terminal 相关请求会落空。
5. **超时与取消**：T3 的取消要以 Provider 的 turn-started 为门槛；Arrow 的 2 分钟权限超时是产品选择，应显式提示并允许重发。

---

## 15. 关键文件索引

| 主题 | 文件 |
|---|---|
| 架构总则 | `docs/internals/01_architecture.md` |
| 术语表 | `docs/internals/00_glossary.md` |
| Provider 规范 | `docs/internals/03_providers.md` |
| 连接运行时 | `docs/internals/09_connection-runtime.md` |
| RPC 方法表 | `packages/contracts/src/orchestrationV2.ts`（`ORCHESTRATION_V2_WS_METHODS`） |
| 编排决策 | `apps/server/src/orchestration-v2/Orchestrator.ts` |
| 事件提交 | `apps/server/src/orchestration-v2/EventSink.ts` |
| 副作用执行 | `apps/server/src/orchestration-v2/EffectWorker.ts` |
| 线程快照/流 | `apps/server/src/ws.ts`、`ThreadStream.ts` |
| 检查点捕获 | `apps/server/src/orchestration-v2/CheckpointCaptureService.ts` |
| 检查点索引 | `apps/server/src/vcs/checkpointCaptureIndex.ts` |
| 工作区租约 | `apps/server/src/workspace/workspaceLease.ts` |
| 附件安全 | `apps/server/src/attachmentPaths.ts`、`attachmentStore.ts` |
| ACP 传输 | `packages/effect-acp/src/protocol.ts` |
| ACP 权限请求 | `packages/effect-acp/src/agent.ts` |
| ACP 会话运行时 | `packages/provider-acp/src/server/AcpSessionRuntime.ts` |
| ACP 终端能力 | `packages/provider-acp/src/server/clientTerminals.ts` |
| fork 规则 | `FORK_BASE.md`、`docs/fork/` |

---

## 16. 一页速记

- **谁拥有**：服务端拥有文件、进程、Git、检查点；客户端只是控制面。
- **怎么变**：命令 → 事件 → 投影/回执/Outbox（一个事务）→ EffectWorker 执行 → 结果再回流。
- **怎么回**：Provider 适配器把 `session/update` 规范化成事件，订阅端「快照 + 历史 + 实时」三段式推送，按 sequence 去重。
- **怎么写文件**：Agent 在自己的 worktree 里直接写；服务端用隐藏 Git ref 做检查点、diff 和回滚。
- **怎么审批**：`session/request_permission` 冒泡成审批卡，用户回答以原生 optionId 回传；一轮可多次，全部可拒绝。
- **怎么恢复**：投影是真源，事件窗口有界；Provider 进程丢了就退役 effect，重启用 continuation 接上。
