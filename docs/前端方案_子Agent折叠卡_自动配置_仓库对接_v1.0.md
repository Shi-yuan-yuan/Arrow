# 前端实现方案：子 Agent 折叠卡片 · 项目自适应 Agent 配置 · 仓库对接

> 基线：Arrow v1.5.0，前端为 `web/`（React 19 + Zustand 5 + Vite 7 + Tailwind 4 + TypeScript strict）。
> 范围：本文件同时记录方案与实施状态。P0（契约与类型）与 P1（纯前端折叠卡）已实施；涉及服务端的能力仍统一标为“契约请求”，由服务端角色确认与实现。
> 参考截图：用户上传的两张图，分别对应「对话流中的折叠派活卡」和「子 Agent 工作详情页」。
> 实施状态（2026-12-19）：P0 ✅；P1 ✅；P2 ✅（代码层）；P3 ✅（代码层）；P5 ✅（代码层）；P6 ✅（代码层，防御性适配）；P7 ✅（代码层）；P8 ✅（代码层，防御性适配）；P4 ⬜ 下一步。实际改动、验证结果与遗留风险见 8.1、8.2、8.3、9.1。

---

## 0. 摘要：六条结论

1. **折叠卡本身不需要新消息类型**。现有运行卡/结果卡已经带 `dispatchedBy`、`agentId`、`prompt`、`tools`、`diff`，足以在协作群中识别“子 Agent 的活”并折叠展示。第一版可以完全前端实现。
2. **稳定归组需要服务端补一个字段**。现在子任务只在调度参数里带 `parentRunId`，没有落到消息上；前端只能按 `dispatchedBy` 名字 + 时间推断父子关系。要支持“主卡下面挂 N 张子卡”“父任务汇总子任务 token”，需要持久化 `parentRunId` / `dispatchId`。
3. **实时进度目前是“半实时”**。工具调用、权限请求会触发 `broadcast()`；文本流、思考、`usage_update` 只改内存里的 `executions`，**没有广播**。所以详情页要做到截图 2 那种持续跳动的进度，需要服务端按节流广播，并把 `executions` 做精简投影，避免每 120ms 推整包大字段。
4. **token 口径必须说清楚**。当前 `usage.used/size` 是“上下文占用 / 上下文窗口”，不是账单 token；`usage.mjs` 也把它当数量级估算。界面要分三层展示：上下文占用、输入/输出 token（后端能拿到才显示）、估算成本；拿不到就写“未上报”，不能显示 0。
5. **自动配置先做“建议”，不做“自动接入”**。第一阶段用项目目标、资料名、任务/计划做前端启发式推荐；第二阶段再接服务端模型建议。任何阶段都只生成建议，必须用户点“接入”才写入项目，符合现有 Agent 一键配置设计里“不自动安装、不替用户决定”的原则。
6. **仓库对接目前没有远端能力**。项目工作区是本地 git 仓库（`ensureWorkspaceGit`），并行模式另建 `workspace/repo/` 与 `workspace/worktrees/<agentId>`。要接远端仓库，先要服务端解决“工作区根仓库”和“并行 repo/”两个仓库源的问题，前端不能自行假定一个。

---

## 1. 参考截图拆解与目标交互

### 1.1 截图 1：对话流里的折叠派活卡

截图里的关键元素：

| 元素 | 参考表现 | Arrow 对应字段 |
| --- | --- | --- |
| 卡片形态 | 圆角胶囊/细边框，单行，默认折叠 | `Message.kind === "run" / "result"` + `dispatchedBy` |
| 左侧图标 | 小机器人/Agent 头像 | `<Avatar>` 或新增 Agent 图标 |
| 标题 | `服务端工程师：梳理运行模式与协议` | `author` + `title` |
| 状态 | 运行中转圈、完成打勾、异常琥珀点 | `message.stopped/interrupted/timedOut/incomplete` + `execution.status` |
| 辅助信息 | 耗时、token/进度 | `message.minutes`、`execution.usage`、`execution.step` |
| 周围消息 | 上方是主 Agent 的说明，下方是普通回话 | 现有 `MessageItem` 文本卡 |

结论：**折叠卡是“子 Agent 的运行卡/结果卡的紧凑变体”**，不是新的聊天消息。展开后仍是同一张卡，只是从单行变成详情面板。

### 1.2 截图 2：子 Agent 工作详情页

| 区域 | 参考表现 | 可复用/需新增 |
| --- | --- | --- |
| 顶部标题栏 | 任务标题 + 共享 + 大纲/列表 | 新增 `RunDetailView` 头部 |
| 派发关系 | `团队助理 → 服务端工程师` | `dispatchedBy → author`；Arrow 里通常是「主 Agent → 子 Agent」 |
| 原始任务 | 一段完整任务描述气泡 | 运行卡已有 `prompt` 字段 |
| Agent 身份 | 产品 Logo + 名称 | `<Avatar>` + `assistant.name/role` |
| 初始化环境 | `已初始化环境 >` 折叠行 | 可由第一条 `step/tool` 记录映射，不伪造 |
| 过程叙述 | “我先来查看仓库结构……” | `execution.output` / `message.text` |
| 过程摘要 | “已读取 38 个文件，搜索 1 次文件，执行 12 条命令 >” | `tools` / `activities` 统计；服务端最好补 `stats` |
| 底部工具条 | 手动终止输出、复制、更多、由 AI 生成 | 现有 stop 接口 + 复制 |
| 进度 | 29% 环形进度 | 优先 `progress.percent`；没有就用上下文占用百分比并明确标注 |

### 1.3 设计原则

- **默认折叠**：群里不被子 Agent 的细节刷屏；折叠行必须能回答“谁、在做什么、到哪一步、花了多少”。
- **展开不跳**：展开/收起时保持用户阅读位置，不把正在看的内容顶走。
- **真实数据**：没有的字段显示“未上报”，不计算假进度、不把上下文占用说成消耗。
- **可中断**：运行中随时能停，停止结果要如实反映在卡片上。
- **层级克制**：支持“主卡 + 子卡”两层即可；更深的链路按平铺卡片 + 来源标签处理，不做无限缩进。

---

## 2. 现有前端实现梳理

### 2.1 启动、布局与“路由”

现有前端没有 react-router，页面切换靠 Zustand 状态：

- [App.tsx](file:///workspace/Arrow-7jligo0f/web/src/App.tsx#L46-L77)：`bootstrap()` 拉 `/api/state`，按 `phase/needsLogin` 渲染 Splash、登录页或 `Workspace`。
- [Workspace.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/Workspace.tsx#L70-L109)：`Sidebar + Topbar + stage + Rail + ModalHost`；`stage` 按 `view` 切换 `ChatView / ActivityView / PlanView / TasksView / RelatedView / AssetsView`。
- [Topbar.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/Topbar.tsx#L7-L15)：七个页签 `collab/team/activity/plan/tasks/related/assets`。
- [Sidebar.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/Sidebar.tsx#L23-L108)：项目列表、待处理计数、账号与设置入口。
- [ui.ts](file:///workspace/Arrow-7jligo0f/web/src/store/ui.ts#L3-L15)：全局弹窗 `agents | executions | parallel | login | settings`。
- [ModalHost.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/ModalHost.tsx#L9-L19)：按 overlay 渲染全局 Modal。
- [Rail.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/Rail.tsx#L105-L194)：右栏“项目配置”卡片区；[同文件 L332-L346](file:///workspace/Arrow-7jligo0f/web/src/components/Rail.tsx#L332-L346) 挂载各类项目级 Modal。

**结论**：新增功能的入口优先放右栏 `config-card` 与现有 ModalHost，避免为了两个功能改 URL 路由；需要分享/深链时再补最小 hash 路由（见 6.4）。

### 2.2 Zustand 状态

[app.ts](file:///workspace/Arrow-7jligo0f/web/src/store/app.ts#L83-L230) 是唯一的数据 Store：

| 字段/动作 | 作用 | 对本功能的意义 |
| --- | --- | --- |
| `data: Snapshot` | `/api/state` 快照，含 `projects/executions/agents/teamAssistant` | 卡片流、实时执行态的唯一来源 |
| `lastSeq` | SSE 序号，防重复/陈旧帧 | 进度帧也必须遵守 |
| `activeId / view` | 当前项目与页签 | 新增入口需要扩展 `ViewId` 或 overlay |
| `drafts / targetAgent` | 输入框草稿与“派给” | 自动配置后可刷新候选 |
| `bootstrap / reload / catchUp` | 首屏、整包重拉、断线补拉 | 详情页/仓库页共用 |
| `applyDelta` | 合并增量 | 子卡实时更新依赖它 |
| `connect / disconnect` | EventSource 生命周期 | 详情页不另开 SSE |
| `sendMessage / answerQuestion / messageAction` | 写入与停止/撤销/重发 | 子卡“停止”“续跑”直接复用 |
| `attachAssistant / removeAssistant` | 项目内 Agent 增删 | 自动配置“采纳”复用 |
| `setAskBeforeRun` | 跑前先问开关 | 子卡权限等待相关 |

[ui.ts](file:///workspace/Arrow-7jligo0f/web/src/store/ui.ts) 只管理弹窗，不存业务数据；新增的展开状态、详情焦点、仓库状态要明确放哪一层（见第 6 节）。

### 2.3 SSE 增量帧

现有链路：

```text
EventSource /api/events
  ├─ type: "delta"  → applyDelta → mergeDelta
  ├─ type: "state"  → 260ms 防抖后 reload 整包
  ├─ type: "hello"  → 比对 seq，落后则 GET /api/state?since= 补拉
  └─ type: "notify" → 右下角提示（@ / 派活提醒）
```

- [app.ts L166-L213](file:///workspace/Arrow-7jligo0f/web/src/store/app.ts#L166-L213)：连接、重连、补拉。
- [app.ts L150-L164](file:///workspace/Arrow-7jligo0f/web/src/store/app.ts#L150-L164)：`applyDelta` 丢弃 `seq <= lastSeq` 的帧。
- [delta.ts L12-L61](file:///workspace/Arrow-7jligo0f/web/src/lib/delta.ts#L12-L61)：按 `removedProjects → meta → upserts → removed → order` 合并；`order` 是服务端整项目顺序，能保证父子卡顺序稳定。
- 服务端帧结构见 [server.mjs L923-L960](file:///workspace/Arrow-7jligo0f/app/server.mjs#L923-L960)：每个 delta 都带 `executions`、`devices`、`online`，即使项目消息没变也会发一帧。
- 断线补拉见 [server.mjs L5478-L5527](file:///workspace/Arrow-7jligo0f/app/server.mjs#L5478-L5527)：按项目合并增量并补 `order`。

**对本功能的关键含义**：

1. `executions` 已经是“实时执行态”的公共通道，适合放进度、token、当前步骤；不需要新开 EventSource。
2. 但 `executions` 在每次 delta 都会被整体替换，所有订阅它的卡片都会重渲染；需要做 Map 投影与 `memo`。
3. `executions` 只保留“活跃或 5 分钟内更新”的执行（[server.mjs L872-L877](file:///workspace/Arrow-7jligo0f/app/server.mjs#L872-L877)），历史详情必须回落到消息字段或 `/process`。

### 2.4 卡片流

| 组件 | 位置 | 职责 | 与本功能关系 |
| --- | --- | --- | --- |
| `ChatView` | [ChatView.tsx L66-L71](file:///workspace/Arrow-7jligo0f/web/src/components/ChatView.tsx#L66-L71) | 按 `channel` 过滤消息，渲染列表、输入状态、滚动 | 子卡分组与渲染入口 |
| `MessageItem` | [MessageItem.tsx L43-L159](file:///workspace/Arrow-7jligo0f/web/src/components/MessageItem.tsx#L43-L159) | 按 `kind` 分派到问答/运行/结果卡；Agent 名字可打开工作进程 | 需要让子消息走 `SubAgentCard` |
| `RunCard` | [RunCard.tsx L23-L116](file:///workspace/Arrow-7jligo0f/web/src/components/cards/RunCard.tsx#L23-L116) | 运行中卡片：步骤、工具、日志、停止、续跑 | 紧凑版可直接复用其数据逻辑 |
| `ResultCard` | [ResultCard.tsx L17-L113](file:///workspace/Arrow-7jligo0f/web/src/components/cards/ResultCard.tsx#L17-L113) | 结果卡：摘要、过程、文件、diff、撤销、续跑 | 子 Agent 完成后也走这里 |
| `ToolCards` | [ToolCards.tsx L12-L69](file:///workspace/Arrow-7jligo0f/web/src/components/cards/ToolCards.tsx#L12-L69) | 工具调用折叠卡；终端类运行中展开 | 详情页时间线复用 |
| `AgentProcessModal` | [AgentProcessModal.tsx L55-L231](file:///workspace/Arrow-7jligo0f/web/src/components/AgentProcessModal.tsx#L55-L231) | 按 Agent 聚合最近 20 轮，展示命令/思考/文件/上下文 | “看完整进程”复用 |
| `UsageModal` | [UsageModal.tsx L18-L124](file:///workspace/Arrow-7jligo0f/web/src/components/UsageModal.tsx#L18-L124) | 项目用量：轮数、上下文、估算成本、覆盖率 | token 口径参考 |
| `ExecutionsModal` | [ExecutionsModal.tsx L14-L78](file:///workspace/Arrow-7jligo0f/web/src/components/ExecutionsModal.tsx#L14-L78) | 全站“谁在干活”，2.5s 轮询 | 可加“子任务”标识与跳转 |
| `ParallelModal` | [ParallelModal.tsx L16-L193](file:///workspace/Arrow-7jligo0f/web/src/components/ParallelModal.tsx#L16-L193) | 并行 worktree 列表、合并、丢弃、看过程 | 仓库对接的状态参考 |

### 2.5 可复用清单

| 能力 | 现有实现 | 复用方式 |
| --- | --- | --- |
| 卡片外壳/标题/状态 | `.card`、`.card-head`、`.chip`、`.check-dot`（[index.css L1658-L1722](file:///workspace/Arrow-7jligo0f/web/src/index.css#L1658-L1722)） | 折叠行用 `.subagent-card` 继承色板；展开沿用 `.card` 风格 |
| 工具/终端折叠 | `.tool-card`、`.term-cmd`、`.term-out`（[index.css L1967-L2062](file:///workspace/Arrow-7jligo0f/web/src/index.css#L1967-L2062)） | 详情时间线直接复用 |
| 工作进程排版 | `.proc-*`（[index.css L2081-L2230](file:///workspace/Arrow-7jligo0f/web/src/index.css#L2081-L2230)） | 详情页复用 `proc-run/proc-chip/proc-bar/proc-files` |
| 运行状态点 | `.exec-dot` 系列（[index.css L2862-L2888](file:///workspace/Arrow-7jligo0f/web/src/index.css#L2862-L2888)） | 折叠行状态点 |
| 文件 chips / diff | `file-chips`、`DiffPanel` | 子卡文件与“看改动” |
| 停止/续跑/回滚 | `messageAction`、`ResumeRunButton`、`RestoreTurnButton` | 子卡动作直接调用 |
| Agent 接入 | `AssistantModal` + `attachAssistant` | 自动配置的落地接口 |
| Agent 扫描/模型 | `AgentSettingsModal` 的 `/api/agents/scan`、`/api/settings/models` | 自动配置只允许选“可用”的执行器 |
| 本地 git/worktree | `lib/worktrees.ts`、`/api/projects/:id/worktrees` | 仓库页只读状态先复用 |

### 2.6 现有协议缺口（必须先认清）

| 缺口 | 现状 | 影响 | 建议归属 |
| --- | --- | --- | --- |
| 父子关系未落库 | `parentRunId` 只传给 `scheduleRealReply` 的 options（[server.mjs L1869-L1873](file:///workspace/Arrow-7jligo0f/app/server.mjs#L1869-L1873)），运行卡上没有 | 只能按 `dispatchedBy` 名字+时间猜父子；重名/多级派发会错 | 服务端补字段 |
| 派发清单是纯文本 | [server.mjs L1859-L1867](file:///workspace/Arrow-7jligo0f/app/server.mjs#L1859-L1867) 发一条系统文本 | 无法稳定折叠/统计子任务数 | 服务端改为 `kind:"dispatch"` 或父卡带 `dispatch` 元数据 |
| 文本/思考/用量不广播 | [server.mjs L1563-L1590](file:///workspace/Arrow-7jligo0f/app/server.mjs#L1563-L1590) 只改 `executions`，没有 `broadcast()` | 详情页看不到连续文本与 token 变化 | 服务端节流广播 |
| `executions` 字段过重 | `output` 3k、`thought` 4k、30 个工具、每个工具 input 3k/output 4k | 每次 delta 重复推，多任务时帧很大 | 服务端提供精简投影 |
| 没有真实 token 计数 | ACP 只上报 `used/size`；自定义接口未解析 `prompt_tokens/completion_tokens` | 无法显示“输入/输出 token 消耗” | 服务端扩展适配器与 `usage` 字段 |
| 没有结构化进度 | `execution.step` 是字符串 | 无法画“3/5 步” | 服务端补 `progress/stats` |
| 没有单轮详情接口 | `/process` 按 Agent 聚合 20 轮（[server.mjs L5804-L5870](file:///workspace/Arrow-7jligo0f/app/server.mjs#L5804-L5870)） | 深链打开早于快照窗口的单轮会缺数据 | 服务端补 `/runs/:runId` 或前端翻页兜底 |
| 没有仓库远端 API | 只有 worktree 路由（[server.mjs L6046-L6129](file:///workspace/Arrow-7jligo0f/app/server.mjs#L6046-L6129)） | 无法展示/连接 remote | 服务端新增 repo 路由 |
| 没有 Agent 建议接口 | 只有全局 Agent 配置与扫描 | 自动配置只能前端规则 | 先前端，后服务端 |
| 格式化函数重复 | `fmtTokens` 在 `AgentProcessModal` 与 `UsageModal` 各写一份 | 三处展示口径容易漂移 | 前端抽取到 `lib/format.ts` |

---

## 3. 功能一：派活子 Agent 折叠卡片

### 3.1 组件树

```text
ChatView
└─ MessageStream（新增，负责分组与顺序）
   ├─ MessageItem（主 Agent / 真人消息，保持现状）
   │  └─ ResultCard / RunCard
   ├─ SubAgentCard（新增，子 Agent 折叠卡，L1）
   │  ├─ SubAgentRow（单行：头像、名字、任务、状态、token、chevron）
   │  └─ SubAgentPanel（展开后，L2）
   │     ├─ RunProvenance（主 Agent → 子 Agent）
   │     ├─ RunPrompt（原任务，默认折叠 4 行）
   │     ├─ RunTimelineSummary（已读/搜索/命令/文件计数）
   │     ├─ RunTimeline（reasoning / command / file / tool）
   │     ├─ TokenMeter（上下文 + 输入输出 + 成本）
   │     └─ RunActions（停止 / 看完整进程 / 看改动 / 续跑）
   └─ DispatchDivider（可选，把“拆成 N 条派下去”的系统文本收成一条分隔）
```

### 3.2 识别“子 Agent 的活”

第一版（不改后端）判断条件：

```ts
const isSubAgentRun =
  (message.kind === "run" || message.kind === "result") &&
  Boolean(message.dispatchedBy) &&
  message.channel === "collab";
```

原因：主 Agent 自己跑的轮次没有 `dispatchedBy`；子任务由主 Agent 通过 `<dispatch>` 拆出，服务端会带上 `dispatchedBy`（[server.mjs L1858-L1874](file:///workspace/Arrow-7jligo0f/app/server.mjs#L1858-L1874)）。

第二阶段（推荐）以结构化字段为准：

```ts
message.parentRunId?: string;   // 父运行卡 id
message.dispatchId?: string;    // 同一批派发共享
message.dispatchedBy?: string;  // 保留兼容
```

归组优先级：

1. `parentRunId` 指向当前消息窗口中存在的运行卡 → 挂到该父卡下。
2. 否则 `dispatchId` 相同的一组 → 找到组内最早的父卡；找不到就作为“独立派发组”。
3. 否则回落到 `dispatchedBy`：在**同频道**、`at` 早于子卡、作者等于 `dispatchedBy` 的 `run/result` 中取最近一条作为父卡；限制时间窗（例如 30 分钟）避免把历史同名派发串起来。
4. 仍找不到 → 子卡平铺渲染，头部显示“来自「某某」的派发”，不伪造父卡。

> 注意：回落规则只是过渡。多级派发、主 Agent 重名、历史消息窗口截断都会让回落出错；第二阶段应把 `parentRunId/dispatchId` 作为硬依赖。

### 3.3 L1 折叠行规格

| 区域 | 内容 | 数据 |
| --- | --- | --- |
| 左 | Agent 头像/图标（小） | `author` + `assistant.color` |
| 中 | `Agent 名` + `：` + `任务标题`，单行省略 | `author`、`title`（无 title 用 `prompt` 前 20 字） |
| 状态 | 转圈 / 勾 / 琥珀点 / 灰点 | 见 3.3.1 状态映射 |
| 辅助 | `已跑 3m`、`上下文 29%`、`1.2k token` | `minutes`、`usage`、`progress` |
| 右 | chevron，展开时旋转 90° | `aria-expanded` |
| 例外 | 等待确认时整行琥珀描边 + “等你确认” | `execution.status === "waiting"` 或同 `runId` 有未答 `question` |

#### 3.3.1 状态映射（优先级从高到低）

| 条件 | 文案 | 视觉 | 可否停止 |
| --- | --- | --- | --- |
| `message.reverted` | 已撤销 | 灰 | 否 |
| `message.timedOut` | 超时 | 琥珀 | 否（可续跑） |
| `message.interrupted` | 已中断 | 琥珀 | 否（可续跑） |
| `message.stopped` | 已停止 | 灰 | 否（可续跑） |
| `message.incomplete` | 没动手 | 琥珀 | 否（可续跑） |
| `execution.status === "waiting"` | 等你确认 | 琥珀 + 跳转 | 是 |
| `execution.status === "working"` | 运行中 + 当前步骤 | 转圈 | 是 |
| `message.kind === "run"` 且无 execution | 进行中（历史） | 转圈/灰 | 是（可能 409） |
| `message.kind === "result"` | 完成 | 绿勾 | 否 |

状态文案不要只靠颜色；颜色 + 图标 + 文案三者同时给。

### 3.4 L2 展开面板

展开后的信息顺序按截图 2 的阅读路径：

1. **派发关系**：`dispatchedBy → author`，右侧时间；没有 `dispatchedBy` 时显示“主 Agent 直接执行”。
2. **原任务**：`message.prompt`，默认最多 4 行，超出显示“展开原话”；用 `Prose` 渲染。
3. **当前步骤**：`execution.step || message.lines?.at(-1)`；运行中显示转圈。
4. **过程摘要**：`已读取 N 个文件 · 搜索 M 次 · 执行 K 条命令 · 改过 X 个文件`。计数规则见 3.5.2；没有数据就写“过程记录暂未上报”，不写 0。
5. **时间线**：最近 20 条 `activities`（或 `tools` 映射），按时间正序；思考折叠、命令用终端样式、文件用 chips、其他工具折叠。默认只展开最后一条运行中的命令。
6. **token 面板**：上下文进度条 + 输入/输出/合计 + 估算成本；见 3.6。
7. **动作条**：
   - 运行中：`停止运行`（调用 `messageAction(projectId, message.id, "stop")`，二次确认可配置）
   - 异常：`续跑`（复用 `ResumeRunButton`）
   - 完成：`看改动`（`DiffPanel`，仅 `message.diff` 有内容时可用）
   - 始终：`看完整进程`（打开 `AgentProcessModal`）、`复制摘要`
8. **底部提示**：`由 AI 生成 · 数据来自 Agent 上报`，避免把估算当事实。

尺寸与滚动：

- 展开面板 `max-height: min(60vh, 520px)`，内部滚动；折叠行不占高。
- 展开/收起用 `grid-template-rows: 0fr → 1fr` 或 `max-height` 过渡，避免布局跳动；`prefers-reduced-motion` 时关闭动画。
- 展开时若用户原本在底部，保持贴底；否则记录 `scrollTop` 差值，展开后恢复锚点（`ChatView` 已有 `stickBottom`，需要把展开回调接进去）。

### 3.5 实时进度流

#### 3.5.1 数据来源

> P2 实际落地：服务端没有 SSE run 帧，改为 `GET /runs` 做运行索引、`GET /runs/:runId/events` 按 `afterSeq/nextSeq` 增量拉取；下表保留原设计对照。

| 数据 | 来源 | 刷新方式 |
| --- | --- | --- |
| 最终状态、usage、files、diff | `message` | SSE `upserts` |
| 当前步骤、输出、思考、工具、实时 usage | `snapshot.executions` | SSE `executions` |
| 历史轮次聚合 | `GET /api/projects/:id/agents/:agentId/process` | 打开弹窗时 |
| 单轮完整记录（建议新增） | `GET /api/projects/:id/runs/:runId` | 打开详情/深链时 |

`RunCard` 现在已经这样取实时态（[RunCard.tsx L26-L35](file:///workspace/Arrow-7jligo0f/web/src/components/cards/RunCard.tsx#L26-L35)），子卡沿用同一模式即可。

#### 3.5.2 进度与统计口径

- **进度百分比**：
  - 若后端给 `progress.percent`（0-100）→ 用它，文案“进度 42%”。
  - 否则若 `usage.used/size` 都有 → 计算 `used/size`，文案必须写“上下文 29%”，**不能写“进度 29%”**。
  - 两者都没有 → 不画环形进度，只显示当前步骤文本。
- **步骤计数**：只有后端给 `progress.done/total` 才显示 `3/5 步`；前端不要用命令条数猜总步数。
- **过程统计**：
  - 优先用后端 `stats: { filesRead, searches, commands, filesChanged }`。
  - 过渡期从 `activities` 按 `kind` 统计，从 `tools` 按名称/类型匹配 `read/search/terminal`；匹配不到就不计入，并显示“统计口径有限”。
  - 所有计数去重（同一文件多次读只算一次“文件”）。

#### 3.5.3 帧频率与性能

现状：`broadcast()` 有 120ms 防抖（[server.mjs L963-L971](file:///workspace/Arrow-7jligo0f/app/server.mjs#L963-L971)），但文本/思考/用量不触发广播。建议服务端：

- `onText / onThought / onUsage` 调用一个 `broadcastProgress(runId)`，同一 run 最快 300~500ms 一次；不要每个 token 一帧。
- delta 中的 `executions` 使用**精简投影**：`outputTail`（最后 600 字）、`thoughtTail`（最后 800 字）、`activities` 最近 20 条、工具只留 `id/name/kind/status/duration`，完整输入输出走详情接口。
- 帧体积上限建议：单帧 `executions` 序列化后不超过 ~64KB；超出时只保留活跃 run 的摘要。

前端侧：

- `ChatView` 订阅一次 `executions`，`useMemo` 构建 `Map<runId, Execution>`，通过 props 传给 `SubAgentCard`；卡片 `React.memo`，回调用 `useCallback` 稳定。
- 折叠行只读 Map 中的 `step/status/usage`；展开行才渲染完整时间线。
- 不要在每张卡里写 `useApp(s => s.data.executions.find(...))`，否则一次 delta 会让所有卡片各自重算。

### 3.6 token 展示口径

分三层，界面必须让用户一眼分清：

| 层级 | 字段 | 展示 | 缺失时 |
| --- | --- | --- | --- |
| 上下文占用 | `usage.used` / `usage.size` | `上下文 18.4k / 64k · 29%` + 进度条 | “未上报窗口大小” |
| 本轮 token | `usage.input` / `usage.output` / `usage.total` | `输入 1.2k · 输出 3.4k · 合计 4.6k` | “Agent 未上报 token” |
| 估算成本 | `usage.cost` 或 `/usage` 汇总 | `约 ¥0.02（估算）` | “无法估算” |

补充规则：

- 折叠行只显示一个最有用数字：有 `total` 显示 `4.6k token`；否则有上下文百分比显示 `上下文 29%`；都没有显示 `·` 占位，不显示 `0`。
- 子 Agent 合计：只有每个子卡都有 `input+output` 时才求和，并写“子任务合计”；否则写“合计不可用”，不要拿上下文占用相加冒充消耗。
- 成本计算只在服务端/`usage.mjs` 做；前端不复制价目表，不猜单价。
- 统一格式化：把 `fmtTokens/fmtCost` 抽到 [format.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/format.ts)，替换 `AgentProcessModal` 与 `UsageModal` 里的重复实现；格式保持 `1.2k / 3.4M`。
- 结果卡现有的 `usageLabel()`（[format.ts L17-L21](file:///workspace/Arrow-7jligo0f/web/src/lib/format.ts#L17-L21)）只输出“上下文 x/y”，新增字段不要改变它的语义，避免老结果卡漂移。

### 3.7 L3 完整详情与分享

截图 2 是完整页面，不只是展开面板。建议分两级：

- **L2 展开**：在群里就地看，满足“点开展示详细工作进程与 token”。
- **L3 详情**：点“全屏/共享”进入独立视图，顶部标题、派发链、共享、大纲；底部固定动作条与进度环。

实现方式（按成本从低到高）：

1. **MVP**：复用 `Modal`（`wide`）渲染 `RunDetailModal`，内部滚动；共享按钮复制 `location.origin + "/#run=" + runId`。
2. **推荐**：新增 `ViewId = "run"` 与 `activeRunId`，`Workspace` 渲染 `RunDetailView`；顶部“返回协作群”回到 `collab`。
3. **深链**：最小 hash 路由，见 6.4。没有路由时，刷新会回到协作群，分享链接不可用。

分享注意：

- 只在同一工作区/同一登录态下有效；链接不带 token、不带权限。
- 目标 run 不在当前 80 条消息窗口时，`RunDetailView` 需要 `GET /runs/:runId` 或 `loadOlder` 兜底；找不到显示“这条运行记录不在当前窗口/已被清理”，不要白屏。

### 3.8 异常与空状态

| 场景 | 表现 | 处理 |
| --- | --- | --- |
| 没有子任务 | 不渲染 `SubAgentCard` | 父卡正常显示“没有派出去”的系统消息 |
| 父卡不在窗口 | 子卡平铺 | 头部“来自某某的派发”，可点“找父任务”滚动 |
| 子卡运行中但无 `execution` | 显示 `message.lines` 最后一步 | 文案“实时数据未到”，不转假进度 |
| SSE 断开 | 折叠行右上角“重连中” | 保留最后数据；恢复后由 `catchUp` 合并 |
| 停止失败（409/租约） | Toast 显示服务端错误 | 卡片不乐观改成“已停止”，等下一帧 |
| 权限等待 | 琥珀状态 + “去确认”按钮 | 滚动到对应 `question` 消息；不要藏在折叠里 |
| Agent 被移出项目 | 卡片仍按消息显示 | `assistant` 找不到时用 `author` 与默认色 |
| `/process` 404 | 弹窗显示原因 | 提供“只看这一轮”兜底 |
| usage 缺失 | “未上报” | 不显示 0、不算成本 |
| 输出过长 | 折叠行截断；详情 `pre` 限高滚动 | 已有 `truncNote` 逻辑复用 |
| 远程 Agent 离线 | 状态“离线” | 显示最后在线时间；禁用停止？保留但提示可能失败 |
| 历史记录被清理 | 详情空态 | “这一轮的完整过程已不可用，只保留结果摘要” |

### 3.9 可访问性与性能

- 折叠行用 `<button aria-expanded aria-controls>`；展开面板 `id` 对应；支持 Enter/Space。
- 状态不只靠颜色；`aria-live="polite"` 只在“等你确认/失败”时提示，避免每帧播报。
- 键盘：Esc 收起最外层；焦点回到触发按钮。
- 性能：
  - `RunTimeline` 默认最多 20 条，超出“显示更多”。
  - 折叠卡不挂 `ResizeObserver`；展开才测量高度。
  - `executions` Map 只在 `ChatView` 层构建；子卡 `memo`。
  - 长列表不做虚拟滚动（现有消息流也没有），但详情内的时间线必须限高。

---

## 4. 功能二：根据项目内容自动配置子 Agent

### 4.1 入口设计

| 入口 | 位置 | 触发条件 | 目的 |
| --- | --- | --- | --- |
| 新建项目后 | `HomeView` 创建成功 → 协作群空态 | `assistants.length === 0` | 首次配置最快路径 |
| 协作群空态 | `ChatView` 的 `empty`（[L162-L186](file:///workspace/Arrow-7jligo0f/web/src/components/ChatView.tsx#L162-L186)） | 无 Agent | “按项目内容配一位” |
| 右栏“Agent 阵容” | `Rail` 新增 `config-card` | 始终 | 查看现有/建议，二次调整 |
| 接入 Agent 弹窗顶部 | `AssistantModal` 顶部 banner | 有建议缓存或项目可分析 | 从已有入口自然分流 |

新增 overlay：`agentSuggest`（见 6.2），由 `ModalHost` 渲染 `AgentAutoSetupModal`。

### 4.2 交互流程

```text
打开「按项目内容配置 Agent」
  ↓
读取基础信息：项目目标、资料文件名/文件夹、任务/计划、现有 Agent
  ↓
生成 3~5 条建议（角色 / 能力 / 理由 / 证据 / 可用执行器 / 模型）
  ↓
用户勾选、改执行器/模型、可编辑名称与能力
  ↓
点「接入选中 N 位」
  ↓
逐条调用现有 /assistants；成功的进项目，失败的留在列表并说明原因
  ↓
SSE 刷新右栏与协作群；提示“已接入 N 位，M 位失败”
```

关键约束：

- **绝不自动接入**、不自动创建全局 Agent、不自动安装 CLI。
- 建议只使用 `/api/agents/scan` 中 `status === "configured"` 的执行器；不可用的显示原因，不让选。
- 模型只使用 `/api/settings/models` 返回的清单；没有就“跟随默认”。
- 所有建议可编辑；编辑后走现有 `AgentSettingsModal` 的表单逻辑（预填），不新造一套写接口。

### 4.3 建议的数据结构（前端类型）

```ts
export interface AgentSuggestion {
  id: string;
  name: string;
  role: string;
  capability: string;
  reason: string;          // 为什么建议这个角色
  evidence: string[];      // 例如「资料含 6 份访谈记录」「任务含『核数据』」
  confidence: "high" | "medium" | "low";
  source: "rule" | "model";
  instanceId?: string;     // 只能来自 scan 可用项
  model?: string;          // 只能来自 /settings/models
  primary?: boolean;
  assignTo?: string;       // 可选：建议负责的项目成员（默认空）
  matchedAgentId?: string; // 全局已有 Agent，直接复用
}

export interface SuggestPayload {
  basis: {
    goal: string;
    files: number;
    tasks: number;
    assistants: number;
    signature: string;     // 前端/后端计算，用于判断建议是否过期
  };
  suggestions: AgentSuggestion[];
  generatedAt: number;
  note?: string;           // 数据不足、分析降级等说明
}
```

### 4.4 第一阶段：前端启发式（无需后端新接口）

输入信号与角色映射：

| 项目信号 | 推断 | 建议角色示例 |
| --- | --- | --- |
| 目标/名称含“代码、仓库、前端、后端、接口、部署” | 工程类 | 前端工程师、服务端工程师 |
| 资料扩展名 `.ts/.tsx/.vue/.css` | 前端 | 前端工程师 |
| 资料扩展名 `.mjs/.js/.py/.go/.java/.sql` | 服务端/数据 | 服务端工程师、数据工程师 |
| 资料含 `.csv/.xlsx/.json` 或目标含“统计、分析、口径” | 数据类 | 数据分析师 |
| 资料含 `.docx/.pdf/.md` 或目标含“整理、研读、报告” | 研究/资料类 | 资料研究员、报告撰写 |
| 任务/计划含“评审、验收、排期、跟进” | 协调类 | 项目协调 |
| 现有全局 Agent 的 `role/capability` 已覆盖 | 复用 | 直接推荐 `matchedAgentId` |

生成规则：

1. 先按信号打分，取前 3 个角色；每个角色必须有至少 2 条证据，否则降为 `low` 或不展示。
2. 去重：同名、同角色、同能力只留一条。
3. 已有全局 Agent 匹配角色 → 建议“接入已有”，不新建。
4. 没有匹配 → 名称/身份/能力给可编辑的默认值，执行器默认选扫描到的第一个可用项。
5. 项目内容不足（只有名称）→ 只给通用“协作助手”，并提示“补充目标或资料后重新分析”。

界面表现：

- 每张建议卡：角色名、能力、理由、证据 chips、执行器/模型下拉、置信度标签。
- 顶部“分析依据”：目标摘要、资料数、任务数、现有 Agent 数；提供“重新分析”。
- 底部：`接入选中 N 位`、`手动配置`、`稍后再说`。
- 空态：没有可用执行器 → “这台机器没有可用 Agent，先去 Agent 设置”；提供跳转。
- 错误：分析失败 → 显示原因 + “重试” + “手动配置”，不阻断用户。

### 4.5 采纳与写入

- 复用 `attachAssistant(projectId, agent)`（[app.ts L291-L294](file:///workspace/Arrow-7jligo0f/web/src/store/app.ts#L291-L294)）。
- 顺序执行，避免并发写 `db` 造成冲突；每条结果单独记录。
- 已有 `agentId` 在项目里 → 跳过并标记“已在项目”。
- 名称重复但 `agentId` 不同 → 允许（现有平台按 id 区分），但提示可能混淆。
- 主 Agent：最多一个；若已有主 Agent，建议卡里禁用 “设为主”，或提示“会替换现有主 Agent”（需服务端确认替换语义）。
- 成功后 `reload()` 或等 SSE；失败保留弹窗并逐条显示服务端错误。

### 4.6 第二阶段：服务端建议接口（契约请求）

```http
POST /api/projects/:id/agents/suggest
Content-Type: application/json

{ "refresh": true }
```

响应：

```json
{
  "basis": { "goal": "...", "files": 12, "tasks": 5, "assistants": 2, "signature": "..." },
  "suggestions": [
    {
      "id": "s1",
      "name": "资料研究员",
      "role": "资料研究",
      "capability": "读资料、列缺口、出提纲",
      "reason": "项目目标与资料都偏调研",
      "evidence": ["目标含“调研”", "资料含 6 份访谈记录"],
      "confidence": "high",
      "source": "model",
      "instanceId": "codebuddy",
      "model": "deepseek-v4.1-flash",
      "primary": true
    }
  ],
  "generatedAt": 1760000000000,
  "note": ""
}
```

前端约定：

- 8 秒超时（沿用 `AgentSettingsModal` 的扫描超时思路）；超时降级到前端启发式，并提示“模型分析超时，已用本地规则”。
- `signature` 由项目目标/资料数/任务数/assistant 数生成；签名变化才自动重算，避免每次打开都请求模型。
- 建议缓存放内存或 `sessionStorage`，不写项目数据；关闭弹窗可保留，刷新丢失可接受。
- 服务端只返回建议，不写项目；写入仍走 `/assistants`。

### 4.7 “界面自适应”部分

“根据项目内容自动配置子 Agent 的界面”可以落成两层：

1. **配置界面自适应**：建议角色排序、默认执行器/模型、主 Agent 推荐、空态文案随项目类型变化。
2. **卡片界面自适应**：`deriveProjectProfile(project)` 得到 `coding | research | data | ops | mixed`，给 `SubAgentCard` 加 `data-profile`：
   - `coding`：折叠行优先显示“改 N 文件 / 执行 N 命令”，展开后文件与 diff 靠前。
   - `research`：优先显示“读 N 份资料 / 搜索 N 次”，展开后引用与文件 chips 靠前。
   - `data`：优先显示“处理 N 个表 / 输出 N 文件”，展开后产物文件靠前。
   - `ops`：优先显示任务状态与截止，弱化代码细节。
   - 判断只用于排序和文案，不隐藏功能；没有证据时用 `mixed`，不要硬猜。

### 4.8 异常与空状态

| 场景 | 表现 |
| --- | --- |
| 项目没有目标/资料/任务 | “信息不足，先写一句目标或上传资料”；仍可手动配置 |
| 没有全局 Agent | CTA 打开 `AgentSettingsModal`；说明“先配 Agent，再接入项目” |
| 扫描全部不可用 | 列出 `needs_login/needs_install/not_acp` 原因；禁用“接入” |
| 模型清单为空 | 执行器可选，模型“跟随默认”；不伪造模型 |
| 建议重复 | 去重；已有 Agent 显示“已在项目” |
| 部分接入失败 | 弹窗保留，逐条错误；成功项已刷新 |
| 建议过期 | 顶部“项目内容已变化，建议可能过期”，提供“重新分析” |
| 权限不足 | 非管理员不能签发接入码 / 不能改全局 Agent；按钮置灰并说明 |

---

## 5. 功能三：仓库对接界面

### 5.1 现状与关键事实

- 每个项目有独立工作区 `data/workspaces/<projectId>/`，`workspaceFor()` 会自动 `git init`（[server.mjs L3213-L3226](file:///workspace/Arrow-7jligo0f/app/server.mjs#L3213-L3226)、[L3292-L3323](file:///workspace/Arrow-7jligo0f/app/server.mjs#L3292-L3323)）。
- 并行模式另建 `workspace/repo/` 作为主仓库，并在 `workspace/worktrees/<agentId>` 建 worktree，分支 `agent/<id>`（[server.mjs L3826-L3856](file:///workspace/Arrow-7jligo0f/app/server.mjs#L3826-L3856)）。
- 现有 `/worktrees` 只管理并行仓库与 worktree；没有 `remote`、`clone`、`fetch/pull/push/PR`。
- 非并行 Agent 在 `workspace/` 根目录干活；并行 Agent 在 `workspace/worktrees/<id>` 干活。**这是两个不同的 git 仓库**。

> 这是仓库对接最大的架构风险：远端到底绑在 `workspace/` 还是 `workspace/repo/`，必须先由服务端定一个“项目唯一仓库源”。前端不能同时展示两套“已连接”状态。

### 5.2 入口与布局

优先入口：`Rail` 新增 `config-card`「代码仓库」：

```text
[仓库图标] 代码仓库
           已连接 · main · 领先 2 / 落后 0
           [状态徽标] 已连接 / 仅本地 / 未连接
```

点击打开 `RepoModal`（或 `RepoView`）。如果后续内容变多（提交历史、分支、PR），再升级为 `ViewId = "repo"` 页签；第一版用 Modal 足够。

`ParallelModal` 顶部加一条联动提示：

- `project.parallel === true` 且仓库已连接 → 显示“并行工作区使用独立 repo/，合并后需再推送”。
- 若后端尚未统一仓库源 → 显示“当前版本仓库对接仅覆盖主工作区”，并禁用推送，避免误导。

### 5.3 连接流程

```text
打开「代码仓库」
  ├─ 已连接 → 状态页 + 拉取/推送/断开
  ├─ 仅本地 → 显示本地路径/分支/是否 git 仓库 + 「连接远端」
  └─ 未连接/不是 git → 选择：
       A. 关联现有工作区（只加 remote，不移动文件）
       B. 克隆远端仓库（需要空目录/子目录，明确目标位置）
       C. 仅使用本地仓库（不连接远端）
  ↓
填写地址、分支、认证方式
  ↓
确认（显示将执行的步骤与影响）
  ↓
进度：校验地址 → 鉴权 → 克隆/关联 → 检出分支 → 初始化/校验 worktree
  ↓
成功：显示分支、远端、最新提交、同步状态
```

表单字段：

| 字段 | 说明 | 校验 |
| --- | --- | --- |
| 仓库地址 | HTTPS 或 SSH | 只接受 `https://`、`http://`（内网）、`git@host:path`、`ssh://`；拒绝本地路径/未知协议 |
| 分支 | 默认 `main`，可填 | 非空；克隆时可留空用远端默认 |
| 目标 | 关联工作区 / 克隆到子目录 | 克隆到非空目录必须二次确认 |
| 认证方式 | HTTPS Token / SSH Key / 复用已有凭据 | Token 只提交一次，前端不保存 |
| 记住凭据 | 默认关 | 勾选后由服务端写入 `secrets.local.json`，前端只显示“已保存” |

安全规则：

- Token **不进入** Zustand、`localStorage`、URL、日志；输入框 `type=password`，关闭弹窗清空。
- 连接/断开/推送仅 `project.isAdmin` 可操作；普通成员只读状态。
- 推送必须显式点击，不做自动 push；拉取前若有未提交改动，先提示风险。
- 显示远端 URL 时，如果含用户名/Token，服务端应返回脱敏版本（`https://***@host/...`）。

### 5.4 接口契约（需服务端实现）

```http
GET /api/projects/:id/repo
```

```json
{
  "mode": "none | local | connected",
  "path": "D:/Arrow/data/workspaces/p_xxx",
  "root": "D:/Arrow/data/workspaces/p_xxx",
  "isGitRepo": true,
  "branch": "main",
  "remote": {
    "name": "origin",
    "url": "https://github.com/org/repo.git",
    "displayUrl": "https://github.com/org/repo",
    "provider": "github",
    "hasCredential": true
  },
  "status": {
    "clean": false,
    "changed": 3,
    "ahead": 2,
    "behind": 0,
    "lastCommit": { "sha": "abc1234", "message": "feat: ...", "at": 1760000000000, "author": "..." }
  },
  "parallel": { "enabled": true, "repoPath": ".../repo", "worktrees": 2 },
  "capabilities": {
    "canConnect": true,
    "canFetch": true,
    "canPull": true,
    "canPush": true,
    "canClone": true,
    "canDisconnect": true
  },
  "error": ""
}
```

```http
POST /api/projects/:id/repo/connect
{ "url": "...", "branch": "main", "target": "workspace | repo", "auth": { "kind": "https | ssh", "credentialId": "..." } }
→ 202 { "jobId": "repojob_x" }   // 克隆等耗时操作
→ 200 { "ok": true, "repo": { ... } } // 关联等同步操作
```

```http
GET  /api/projects/:id/repo/jobs/:jobId
→ { "status": "running | done | error", "steps": [{ "key": "auth", "label": "校验权限", "status": "done", "detail": "", "at": 0 }], "error": "" }

POST /api/projects/:id/repo/fetch   → { "ok": true, "ahead": 0, "behind": 0 }
POST /api/projects/:id/repo/pull    → { "ok": true, "changed": 0, "conflict": [] }
POST /api/projects/:id/repo/push    → { "ok": true, "pushed": 2 }
DELETE /api/projects/:id/repo       → { "ok": true }  // 只断开 remote，不删本地文件
```

可选：

```http
GET /api/projects/:id/repo/branches → { "branches": [{ "name": "main", "current": true }] }
```

前端封装建议仿照 [worktrees.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/worktrees.ts) 新建 `web/src/lib/repo.ts`，类型集中在 `types.ts` 或 `repo.ts`，避免组件里散落字符串。

### 5.5 状态页与同步动作

状态页分区：

1. **仓库头**：图标、`provider owner/repo`（没有远端就显示本地目录名）、分支 chip、同步状态、复制地址、打开网页。
2. **同步状态**：干净/有改动、领先/落后、最后提交（短 sha、消息、时间、作者）。
3. **操作**：
   - `获取`（fetch）：轻量，随时可用。
   - `拉取`（pull）：有未提交改动时二次确认；显示冲突文件列表。
   - `推送`（push）：有领先提交才可用；失败显示权限/网络原因。
   - `断开连接`：二次确认；只删 remote，不删文件。
4. **并行工作区**：显示 worktree 数量、链接到「工作区看板」；明确“合并到 main 后仍需推送”。
5. **危险区**（可选）：重新克隆/切换远端；必须二次确认 + 明确“会保留/覆盖哪些文件”。

交互细节：

- 动作进行中：按钮 spinner + 禁用其他写操作；进度步骤可见；可取消（克隆）。
- 动作完成：局部刷新 `GET /repo` + `reload()`；不要整页刷新。
- 冲突：显示文件列表 + “去看改动”（`DiffPanel` scope=`working`）；不自动解决。
- 错误：保留现状，不清空表单；提供“重试/换认证方式/查看帮助”。
- 轮询：`jobId` 存在时 800~1200ms 轮询；弹窗关闭停止；SSE 恢复后以 `GET /repo` 为准。

### 5.6 错误映射

| 后端/网络错误 | 界面文案 | 下一步 |
| --- | --- | --- |
| 401 / 403 | 没有这个仓库的权限，或 Token 已过期 | 重新填写凭据 |
| 404 | 仓库地址不对，或私有仓库未授权 | 检查地址/权限 |
| `not a git repository` | 当前工作区不是独立 git 仓库，可能嵌在父仓库里 | 先关联/初始化 |
| 目标目录非空 | 目标目录里已有文件，不能直接克隆 | 换子目录或选“关联现有” |
| 分支不存在 | 远端没有这个分支 | 换分支/留空用默认 |
| 网络超时 | 连接超时，网络或代理有问题 | 重试 |
| 合并冲突 | 拉取有冲突，未自动合并 | 看改动/手动处理 |
| 认证方式不支持 | 当前环境不支持 SSH/Token | 换一种方式 |
| 推送被拒绝 | 远端有新提交，先拉取 | 先 fetch/pull |
| 磁盘空间不足 | 空间不足，克隆中止 | 清理/换目录 |

### 5.7 空状态与边界

| 场景 | 表现 |
| --- | --- |
| 从未连接 | “这个项目还没有连接代码仓库”，给“连接远端/仅用本地” |
| 仅本地 | 显示本地路径、分支、改动数；提供“连接远端” |
| 非 git 工作区 | “这个目录不是独立仓库”，说明可能嵌在父仓库；提供初始化/关联 |
| 无权限 | 只读状态 + “只有管理员能连接/推送” |
| 并行开启但仓库源未统一 | 黄色提示“仓库对接当前只覆盖主工作区，并行 worktree 尚未联动” |
| 工作区有未提交改动 | 拉取/切换前提示先提交或看改动 |
| 远端为空仓库 | 允许首次推送，显示“将创建 main 分支” |
| 断网 | 显示上次状态 + 时间；操作按钮禁用或重试 |

---

## 6. 路由入口与状态改造

### 6.1 现有入口保持不变

不为了新功能重排七个页签。原因：`Topbar` 已经比较满，仓库/自动配置属于项目级设置，放右栏 `config-card` 更符合现有信息架构（参照“检查点/用量/并行工作区/改动对比/工作区看板”）。

### 6.2 需要新增的 overlay / view

```ts
// web/src/store/ui.ts
export type Overlay =
  | "agents" | "executions" | "parallel" | "login" | "settings"
  | "agentSuggest"   // 按项目内容配置 Agent
  | "repo"           // 仓库对接
  | "runDetail";     // 完整运行详情（可选，MVP 可用本地状态）

interface UiStore {
  overlay: Overlay | null;
  payload: { runId?: string; projectId?: string } | null;
  open: (overlay: Overlay, payload?: UiStore["payload"]) => void;
  close: () => void;
}
```

`ModalHost` 增加三个分支；`runDetail` 需要 `payload.runId`，没有就回退关闭。

### 6.3 状态放置建议

| 状态 | 放置 | 理由 |
| --- | --- | --- |
| 折叠行展开集合 | `ChatView` 本地 `useState<Set<string>>` + `sessionStorage`（按 projectId） | 纯 UI，不需要全局；刷新保留体验 |
| 完整详情 `runId` | `useUi.payload` 或 `app.activeRunId` | 需要从多入口打开；不污染项目数据 |
| 自动配置弹窗数据 | 组件本地 state + 模块级缓存 | 一次性分析结果，进项目 store 没必要 |
| 仓库状态 | 组件本地 state（打开时 `GET /repo`） | 服务端是唯一事实源；避免缓存过期 |
| 子卡实时执行态 | 从 `data.executions` 派生，不另存 | 避免双份状态不同步 |
| 项目 profile | `useMemo(project)` | 纯派生 |

### 6.4 可选的最小 hash 路由

如果要做“共享运行详情”：

- 新增 `web/src/lib/route.ts`，解析：
  - `#/p/<projectId>/<view>` → `setActive + setView`
  - `#/run/<projectId>/<runId>` → 打开 `runDetail`
- `App` 启动后读取一次 hash；监听 `hashchange`；`setActive/setView` 时同步写 hash（`replaceState` 避免历史爆炸）。
- 未登录/项目不存在/无权限 → 清理 hash，回到项目列表并提示。
- 这只是轻量方案，不引入 react-router；后续要真正的多页再迁移。

### 6.5 文件改动清单

| 文件 | 类型 | 改动 |
| --- | --- | --- |
| `web/src/lib/types.ts` | 改 | `Message` 增 `parentRunId/dispatchId/usage.input/output/total/progress/stats`；`Execution` 增同名字段；`ViewId` 视需要增 `repo` |
| `web/src/lib/format.ts` | 改 | 提取 `formatTokens/formatCost`；保留 `usageLabel` 语义 |
| `web/src/lib/run.ts` | 新增 | 归组、状态映射、统计、实时态派生 |
| `web/src/lib/projectProfile.ts` | 新增 | 项目类型推断与建议排序 |
| `web/src/lib/repo.ts` | 新增 | 仓库 API 封装与类型 |
| `web/src/components/cards/SubAgentCard.tsx` | 新增 | L1 + L2 |
| `web/src/components/cards/RunTimeline.tsx` | 新增 | 过程时间线/摘要 |
| `web/src/components/cards/TokenMeter.tsx` | 新增 | 上下文条 + token 数字 + 成本 |
| `web/src/components/RunDetailModal.tsx` | 新增 | L3 详情/分享 |
| `web/src/components/AgentAutoSetupModal.tsx` | 新增 | 自动配置建议与采纳 |
| `web/src/components/RepoModal.tsx` | 新增 | 仓库状态/连接/同步 |
| `web/src/components/ChatView.tsx` | 改 | 构建 `executions` Map、分组渲染、展开滚动保持 |
| `web/src/components/MessageItem.tsx` | 改 | 子消息分流到 `SubAgentCard`；可传 `children` |
| `web/src/components/Rail.tsx` | 改 | 新增“Agent 阵容”“代码仓库”卡片与 Modal |
| `web/src/components/ModalHost.tsx` | 改 | 新增 overlay |
| `web/src/store/ui.ts` | 改 | overlay 联合类型与 payload |
| `web/src/index.css` | 改 | `.subagent-*`、`.run-*`、`.repo-*`、`.agent-suggest-*` 样式；复用现有令牌 |

> `RunCard.tsx` / `ResultCard.tsx` 第一版**不改内部结构**，只在 `MessageItem` 层把“带 `dispatchedBy` 的子消息”分流给 `SubAgentCard`。这样回归面最小；等子卡稳定后再考虑抽公共子组件。

---

## 7. 与后端的接口/推送帧约定

### 7.1 复用现有接口

| 接口 | 用途 | 前端调用点 |
| --- | --- | --- |
| `GET /api/state` | 首屏/重载 | `bootstrap/reload` |
| `GET /api/state?since=` | 断线补拉 | `catchUp` |
| `GET /api/events` | SSE | `connect` |
| `POST /api/projects/:id/messages` | 发消息/派活 | `sendMessage` |
| `POST /api/projects/:id/messages/:mid/stop|revert|resend` | 子卡动作 | `messageAction` |
| `POST /api/projects/:id/runs/:mid/resume` | 续跑 | `ResumeRunButton` |
| `GET /api/projects/:id/agents/:aid/process` | 工作进程 | `AgentProcessModal` |
| `GET /api/projects/:id/usage` | 用量 | `UsageModal` |
| `POST /api/projects/:id/assistants` | 自动配置采纳 | `attachAssistant` |
| `GET /api/agents/scan` | 可用执行器 | 自动配置/设置 |
| `GET /api/settings/models` | 模型清单 | 自动配置/设置 |
| `GET /api/projects/:id/worktrees` | 并行状态 | 仓库页参考 |
| `GET /api/projects/:id/diff` | 工作区改动 | 仓库页/子卡 |

### 7.2 新增接口（契约请求，由服务端实现）

| 方法 | 路径 | 用途 | 前端降级 |
| --- | --- | --- | --- |
| `GET` | `/api/projects/:id/runs/:runId` | 单轮完整详情（含 prompt、activities、usage、parentRunId） | 从快照消息 + `/process` 兜底；找不到显示空态 |
| `POST` | `/api/projects/:id/agents/suggest` | 基于项目内容生成 Agent 建议 | 前端启发式 |
| `POST` | `/api/projects/:id/agents/apply` | 按蓝图幂等应用候选（服务端阶段 3） | 404/405 回退逐条 `POST /assistants` |
| `GET` | `/api/projects/:id/repo` | 仓库状态 | 隐藏仓库入口或只显示 worktree 状态 |
| `POST` | `/api/projects/:id/repo/connect` | 关联/克隆 | 按钮置灰“待后端支持” |
| `GET` | `/api/projects/:id/repo/jobs/:jobId` | 连接进度 | 轮询/不确定进度 |
| `POST` | `/api/projects/:id/repo/fetch|pull|push` | 同步 | 禁用 |
| `DELETE` | `/api/projects/:id/repo` | 断开 remote | 禁用 |

### 7.3 增量帧扩展

> 实施说明：服务端阶段 1 选择了三个显式 HTTP 接口，而不是新增 SSE run 帧。前端 P2 已按接口落地（`runs.ts` + `useRuns.ts`）；本节保留原 SSE 设计，作为后续降低轮询频率的备选。

保持 `type: "delta"` 不变，新增/扩展字段都做成可选，老前端忽略即可：

```jsonc
{
  "type": "delta",
  "seq": 123,
  "at": 1760000000000,
  "online": 3,
  "devices": [],
  "executions": [
    {
      "runId": "m_xxx",
      "projectId": "p_xxx",
      "agentName": "服务端工程师",
      "status": "working",
      "step": "执行 12 条命令",
      "startedAt": 1760000000000,
      "updatedAt": 1760000000000,
      "parentRunId": "m_parent",      // 新增
      "agentId": "a_xxx",             // 新增
      "progress": { "percent": 42, "done": 3, "total": 5 }, // 新增
      "stats": { "filesRead": 38, "searches": 1, "commands": 12, "filesChanged": 4 }, // 新增
      "usage": { "used": 18400, "size": 64000, "input": 1200, "output": 3400, "total": 4600, "cost": 0.02, "at": 1760000000000 },
      "outputTail": "最后 600 字",      // 新增，替代大 output
      "thoughtTail": "最后 800 字",     // 新增，替代大 thought
      "activities": []                 // 精简到最近 20 条
    }
  ],
  "projects": [
    {
      "id": "p_xxx",
      "meta": { "...": "..." },
      "upserts": [
        {
          "id": "m_child",
          "kind": "run",
          "parentRunId": "m_parent",
          "dispatchId": "d_xxx",
          "dispatchedBy": "主 Agent",
          "usage": { "used": 18400, "size": 64000, "input": 1200, "output": 3400 },
          "prompt": "原任务",
          "tools": []
        }
      ],
      "removed": [],
      "order": []
    }
  ]
}
```

约定：

1. `seq` 单调递增；进度帧也走 `flushDelta`，保证 `catchUp` 能合并。
2. 消息仍然整条 upsert；前端按 `id` 替换，不做字段级 patch。
3. `parentRunId` / `dispatchId` 一旦写入不再变化；结果卡转换（run → result）保持同一 `id`，避免卡片重挂载。
4. `usage` 扩展字段全部可选；`used/size` 保持原语义。
5. `executions` 只放摘要，完整日志走单轮详情或 `/process`；避免帧膨胀。
6. 服务端节流：同一 run 的文本/思考/用量更新最多 300~500ms 广播一次；工具/权限仍立即触发（已有 120ms 防抖）。
7. 兼容老前端：新增字段不影响现有 `mergeDelta`；老前端只是看不到。

### 7.4 子任务消息的推荐写法

服务端在派发时：

```js
const dispatchId = uid("d");
// 父结果卡
Object.assign(parentResult, {
  dispatch: {
    id: dispatchId,
    children: deliveries.map((d) => ({ agentId: d.to.id, name: d.to.name, task: d.task })),
  },
});
// 子运行卡
postMessage(project, {
  kind: "run",
  parentRunId: parentRun.id,
  dispatchId,
  dispatchedBy: parent.name,
  agentId: child.id,
  prompt: task,
  // ...
});
```

前端只依赖 `parentRunId` / `dispatchId` / `dispatchedBy`；`dispatch.children` 用于父卡汇总（没有也不影响子卡）。

### 7.5 兼容矩阵

| 服务端版本 | 前端行为 |
| --- | --- |
| 只有 `dispatchedBy` | 子卡正常折叠；父子按名字+时间回落；token 只显示上下文 |
| 有 `parentRunId` | 精确挂到父卡；父卡可汇总子任务数/状态 |
| 有 `parentRunId` + 实时广播 | 折叠行/详情实时跳步骤与百分比 |
| 有 `usage.input/output` | 显示真实 token 与合计；否则显示“未上报” |
| 有 `/repo` | 仓库入口可用；否则隐藏或只读 worktree |
| 有 `/agents/suggest` | 使用模型建议；否则前端规则 |

---

## 8. 分阶段实现方案

| 阶段 | 内容 | 后端依赖 | 验收标准 | 回退方式 |
| --- | --- | --- | --- | --- |
| **P0 契约与类型** ✅ 已完成 | 扩展 `Message/Execution` 的子 Agent 契约（`parentRunId/dispatchId/dispatch/usage/progress/stats`）；新增 `lib/run.ts`；`format.ts` 的 `usageLabel` 兼容 `RunUsage`。`formatTokens/formatCost` 抽取留给 P2 | 无（字段全部可选） | 新增字段可编译；本次改动文件无 TS 错误；`npm run build` 通过 | 纯新增类型与纯函数，无行为变化 |
| **P1 折叠卡 L1/L2** ✅ 已完成 | `dispatchedBy` 识别子卡；`SubAgentCard` 默认折叠单行；展开显示派发来源、原任务、步骤、工具、活动、文件与动作；`MessageItem` 在消息层分流；现有 `RunCard/ResultCard` 未改 | 无 | 子任务消息显示为折叠卡；点击展开/收起；停止/续跑/回滚/看改动/看完整进程入口可用；主 Agent 卡片保持不变 | `MessageItem` 去掉分流分支即回退到原 RunCard/ResultCard |
| **P2 实时与 token** ✅ 已完成（代码层） | 前端 `executions`/`runs` 索引 + `TokenMeter/RunEvents`；展开时按 `afterSeq/nextSeq` 增量拉事件；折叠行显示实时步骤、token/上下文；`usage` 区分上下文与真实 token；服务端接口按契约接入 | 服务端已就绪：`GET /runs`、`GET /runs/:runId/events`、字段 `parentRunId/rootRunId/dispatchId/status/usage/tokensTotal/contextUsed/contextSize/childrenCount/nextSeq` | 运行中子卡能显示步骤变化；有 `tokensTotal` 显示 token，只有 `used/size` 时显示“上下文”；无数据显示“未上报”；事件按增量追加不重复 | 关闭事件轮询，回退只读消息快照 |
| **P3 父子归组与汇总** ✅ 已完成（代码层） | `MessageStream` + `buildRunTree`；按 `parentRunId → rootRunId → dispatchId→/dispatches` 归组；父卡汇总子任务状态/token/上下文；孤儿卡保留主流程；`childrenCount` 提示窗口外子任务 | 服务端字段与 `/dispatches` 接口已就绪；消息仍带 `parentRunId/rootRunId/dispatchId` | 主卡下挂 N 张子卡；父卡汇总“1 运行中 · 1 完成 · tokens 合计 2.7k”；找不到父卡时子卡独立展示；旧数据回退 `dispatchedBy` 平铺 | 关闭树形归组，回退 P1 平铺 |
| **P4 完整详情与分享** | `RunDetailView/Modal`；标题、派发链、大纲、共享、底部动作条；hash 深链可选 | 单轮详情接口（可选） | 从卡片进入详情；刷新/分享链接能打开同一条；找不到时有空态 | 回退到 L2 展开 |
| **P5 自动配置（前端规则）** ✅ 已完成（代码层） | `AgentAutoSetupModal`；`projectProfile` 项目信号分析与 3 条候选；扫描结果/依据展示；勾选、编辑、执行器/模型选择；复用 `attachAssistant` 逐条接入；空/错态 | 无 | 新建项目后可一键分析并接入；只推荐可用执行器；失败逐条提示；不自动接入 | 隐藏入口，保留手动接入 |
| **P6 自动配置（服务端建议）** ✅ 已完成（代码层，防御性适配） | `agentSetup` 接入 `suggest`/蓝图契约；8 秒超时、签名缓存、字段归一；蓝图预览与幂等应用优先，404/405 回退逐条 `/assistants`；项目 profile 自适应展示 | `POST /agents/suggest`、蓝图 `id`；`POST /agents/apply`（未就绪时回退） | 服务端建议返回结构正确；超时降级到规则；签名变化才重算；采纳结果与手动接入一致 | 关闭服务端建议，使用 P5 |
| **P7 仓库只读状态** ✅ 已完成（代码层） | `lib/repo.ts` 适配 `/repo`；`RepoModal` 展示唯一仓库源、模式、远端、分支、同步状态、最后提交、并行 repo 警告；未连接/仅本地/接口未就绪空态 | `GET /repo`，字段 `mode/path/branch/remote/status/parallel/capabilities/error` | 右栏能看到“已连接/仅本地/未连接”；未连接有空态；并行工作区有“仍需再推送”提示 | 隐藏仓库入口，保留本地 worktree |
| **P8 仓库连接与同步** ✅ 已完成（代码层，防御性适配） | 连接/切换表单（关联工作区/克隆 repo）、HTTPS/SSH、clone job 轮询、fetch/pull/push、冲突列表、DiffPanel、PR compare 入口、凭据引导、断开、权限禁用 | `POST /repo/connect`、`GET /repo/jobs/:id`、`POST /repo/fetch|pull|push`、`DELETE /repo`；未就绪 404/405 显示降级提示 | 连接成功右栏显示已连接；clone 有步骤；冲突可看文件；push rejected 有提示；非管理员只读 | 关闭写操作，仅展示 P7 状态 |
| **P9 硬化** | 可访问性、暗色/亮色、窄屏、性能、回归 | 无 | 键盘可操作；`prefers-reduced-motion` 生效；长列表不卡；`npm --prefix web run build` 通过；现有运行卡/结果卡/用量/并行无回退 | 按功能开关逐项关闭 |

### 8.1 P0-P3 实施记录（2026-12-19）

#### 8.1.1 阶段状态

| 阶段 | 状态 | 说明 |
| --- | --- | --- |
| P0 契约与类型 | ✅ 已完成 | 类型全部为可选字段；`lib/run.ts` 为纯函数；未改动服务端 |
| P1 折叠卡 L1/L2 | ✅ 已完成（代码层） | 默认折叠、展开详情、动作入口已接 |
| P2 实时与 token | ✅ 已完成（代码层） | 新增 `runs/events` 轮询、`TokenMeter`、`RunEvents`；未接 SSE run 帧，改为显式增量拉取 |
| P3 父子归组与汇总 | ✅ 已完成（代码层） | 新增 `MessageStream` + `buildRunTree`；按 `parentRunId/rootRunId/dispatchId` 精确归组；保留 `dispatchedBy` 兼容回退 |
| P4 完整详情与分享 | ⬜ 下一步 | 复用当前事件/用量数据，补独立详情、深链与分享 |

#### 8.1.2 实际改动文件

| 文件 | 类型 | 实际改动 |
| --- | --- | --- |
| [types.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/types.ts) | 改 | 新增 `RunUsage / RunProgress / RunStats / DispatchMeta / RunRecord / RunEvent / RunsPayload / RunEventsPayload / DispatchRecord`；`Message` 增加 `parentRunId / rootRunId / dispatchId / dispatch / agentId / childrenCount / tokensTotal / contextUsed / contextSize / status / progress / stats`；`Execution` 增加同名可选字段；`usage` 统一为 `RunUsage` |
| [run.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/run.ts) | 改 | 结构化识别（`parentRunId/rootRunId` 优先，`dispatchedBy` 仅兼容回退）；`buildRunTree()` 精确归组；`summarizeRunNodes()` 汇总状态/token/上下文；状态映射接入 `runs.status` |
| [runs.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/runs.ts) | 新增 | `fetchRuns/fetchRunEvents/fetchDispatches`；响应数组防御性提取；`normalizeUsage()` 统一上下文与 token 口径；`nextEventSeq()`、`isRunActiveStatus()`、`runStatusLabel()` |
| [useRuns.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/useRuns.ts) | 新增 | `useRunIndex()` 运行索引轮询；`useDispatches()` 派发批次索引；`useRunStream()` 按 `afterSeq/nextSeq` 增量拉事件；隐藏页暂停轮询 |
| [TokenMeter.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/cards/TokenMeter.tsx) | 新增 | 上下文占用条 + 输入/输出/合计 token + 估算成本；只有 `used/size` 时明确“没有 token 消耗数据” |
| [RunEvents.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/cards/RunEvents.tsx) | 新增 | 过程事件时间线：思考、命令/终端、文件、文本、状态；最多展示最近 40 条 |
| [MessageStream.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/MessageStream.tsx) | 新增 | `buildRunTree` 结果渲染；父卡 + `SubAgentGroup`；孤儿卡保留主流程；保留子卡 `msg-<runId>` 锚点；`childrenCount` 提示窗口外子任务 |
| [SubAgentCard.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/cards/SubAgentCard.tsx) | 改 | 折叠行接入 runs 索引的实时状态/步骤/用量；展开接入 `useRunStream` + `RunEvents` + `TokenMeter`；支持嵌套子卡与组汇总 |
| [MessageItem.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/MessageItem.tsx) | 改 | 子 Agent 消息分流到 `SubAgentCard`；主 Agent 的运行/结果卡仍走原 `RunCard/ResultCard` |
| [ChatView.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/ChatView.tsx) | 改 | 用 `MessageStream` 替换逐条消息渲染，按项目 key 重置运行索引 |
| [index.css](file:///workspace/Arrow-7jligo0f/web/src/index.css) | 改 | 新增 `.run-group-* / .subagent-stack / .token-* / .run-event*` 等样式；窄屏隐藏实时步骤；支持 `prefers-reduced-motion` |
| [format.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/format.ts) | 改 | `usageLabel()` 兼容 `RunUsage`；新增 `formatTokens()`、`formatCost()` |
| [api.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/api.ts) | 改 | `apiGet()` 支持 `RequestInit`（轮询 `AbortSignal`）；主动取消不再伪装成“连不上服务” |
| `app/server.mjs` 等服务端文件 | 未改 | 服务端阶段 1 由服务端角色交付；前端只按契约调用 |

#### 8.1.3 构建与类型检查结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 依赖安装 | `cd web && npm install --no-audit --no-fund` | 通过，安装 85 个包；`node_modules` 未入库 |
| 类型检查 | `cd web && npx tsc --noEmit` | 本次新增/修改文件无错误；仍有 2 个**未改动基线文件**的错误：[WorktreesGcSection.tsx L73](file:///workspace/Arrow-7jligo0f/web/src/components/WorktreesGcSection.tsx#L73) 读取了 `WorktreeActionResult` 未声明的 `note` |
| 生产构建 | `cd web && npm run build` | **通过**，94 modules；CSS 84.90 kB、JS 431.76 kB；产物输出 `app/public` |
| 渲染冒烟 | 用 esbuild + `react-dom/server` 渲染 `MessageStream / TokenMeter / RunEvents` | **通过**；输出父卡 + 2 张子卡，汇总为“2 个子 Agent · 1 运行中 · 1 完成 · tokens 合计 2.7k · 上下文最高 31%”；token 区显示“18.0k / 64.0k · 28%”，事件区显示思考与命令 |
| 归组冒烟 | 临时 esbuild 脚本验证 `buildRunTree()` | **通过**；`dispatchId + /dispatches` 能挂到根卡；无 lineage 时保持 2 张孤儿卡平铺 |
| 补丁检查 | `git diff --check` | 通过，无空白错误 |

> 说明：`WorktreesGcSection` 的类型错误在本次改动前就存在，与 P0-P3 无关；为保持提交范围未顺手修改。如果要求 `tsc` 全绿，需要单独在 `WorktreeActionResult` 上补 `note?: string`。

#### 8.1.4 P0-P3 行为说明

- **识别**：结构化字段 `parentRunId/rootRunId` 优先；只有旧数据没有结构化字段时才回退 `dispatchedBy`。
- **归组**：`parentRunId → rootRunId → dispatchId→/dispatches`；不按 `dispatchedBy` 猜父子；找不到父卡时子卡作为孤儿卡留在主流程。
- **折叠行**：状态来自消息终态 + runs 索引；运行中显示当前步骤；用量优先 `tokensTotal`，只有 `used/size` 时显示“上下文 x%”。
- **展开**：按 `afterSeq/nextSeq` 增量拉事件；事件不足时回退消息里的 `lines/tools/activities`；`TokenMeter` 分开显示上下文占用、输入/输出/合计 token 与估算成本。
- **汇总**：父卡下显示子 Agent 数、运行中/等待确认/完成/异常/停止数量、token 合计、上下文最高百分比；`childrenCount` 大于窗口内子卡数时提示“还有 N 个不在当前消息窗口”。
- **动作**：运行中可停止；停止/中断/超时/没动手可续跑；结果可看改动、撤销、回到这一步之前、看完整进程。
- **兼容**：`run → result` 保持同一 `message.id`，卡片不重挂载；子卡锚点 `msg-<runId>` 保留，原有跳转不受影响；现有 `RunCard / ResultCard` 未改。

#### 8.1.5 下一步 P4 与服务端联调

| 项 | 内容 |
| --- | --- |
| **P4 完整详情与分享** | 基于现有 `RunEvents/TokenMeter` 增加独立 `RunDetailView/Modal`：标题、派发链、大纲、分享、底部固定动作条；可选 hash 深链 `#/run/<projectId>/<runId>` |
| **服务端联调** | 用真实 `/runs`、`/runs/:runId/events`、`/dispatches` 返回校准 wrapper 字段（当前按 `runs/items/list/data`、`events/items/list/data` 兼容）；确认 `nextSeq` 语义、事件 `kind` 取值与 `childrenCount` 统计层级 |
| **UI 走查** | 用真实派发在深/浅色、窄屏、Rail 拖宽下验证折叠、展开、事件追加、token 缺失态与滚动位置 |

---

### 8.2 P5/P6 自动配置实施记录（2026-12-19）

#### 8.2.1 阶段状态

| 阶段 | 状态 | 说明 |
| --- | --- | --- |
| P5 前端规则 | ✅ 已完成（代码层） | 项目信号分析、3 条候选、扫描结果、编辑与逐条接入已接 |
| P6 服务端建议 | ✅ 已完成（代码层，防御性适配） | `suggest` 8 秒超时、签名缓存、蓝图预览、幂等应用优先、404/405 回退 |
| 真实联调 | ⬜ 待服务端合并 | 当前分支本地没有 `suggest`/`apply` 路由，只能按契约归一与降级 |

#### 8.2.2 实际改动文件

| 文件 | 类型 | 实际改动 |
| --- | --- | --- |
| [types.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/types.ts) | 改 | 新增 `AgentSuggestion / AgentSetupBasis / AgentBlueprint / AgentSuggestPayload / AgentSetupData` |
| [projectProfile.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/projectProfile.ts) | 新增 | `projectSignature()`、`analyzeProject()`、`buildLocalSuggestions()`；按目标/资料扩展名/任务/现有 Agent 打分；排除 demo 与不可用执行器；生成证据与置信度 |
| [agentSetup.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/agentSetup.ts) | 新增 | `fetchSuggestions()`（8 秒超时）、`applyBlueprint()`、`normalizeSuggestPayload()`；兼容 `suggestions/agents/items`、`blueprint/plan`、嵌套 `agent/executor` 字段 |
| [AgentAutoSetupModal.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/AgentAutoSetupModal.tsx) | 新增 | 自动配置主流程：依据、扫描结果、蓝图预览、候选编辑、执行器/模型选择、主 Agent、勾选接入、逐条失败提示 |
| [ui.ts](file:///workspace/Arrow-7jligo0f/web/src/store/ui.ts) | 改 | `Overlay` 新增 `agentSuggest` |
| [ModalHost.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/ModalHost.tsx) | 改 | 渲染 `AgentAutoSetupModal` |
| [Rail.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/Rail.tsx) | 改 | 项目配置区新增“按项目配置 Agent”入口 |
| [ChatView.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/ChatView.tsx) | 改 | 协作群无 Agent 空态新增“按项目内容配一位”/“接入已有 Agent”两个入口 |
| [AssistantModal.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/AssistantModal.tsx) | 改 | 接入 Agent 弹窗顶部新增“按项目分析”banner |
| [store/app.ts](file:///workspace/Arrow-7jligo0f/web/src/store/app.ts) | 改 | `attachAssistant` 类型增加可选 `model`，保持与蓝图选择字段兼容 |
| [index.css](file:///workspace/Arrow-7jligo0f/web/src/index.css) | 改 | 新增 `.agent-setup-*`、`.agent-suggest-banner`、`.empty-actions` 样式与窄屏适配 |

#### 8.2.3 构建与类型检查结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `cd web && npx tsc --noEmit` | 本次 P5/P6 文件无错误；仍剩 2 个未改动基线错误：[WorktreesGcSection.tsx L73](file:///workspace/Arrow-7jligo0f/web/src/components/WorktreesGcSection.tsx#L73) |
| 生产构建 | `cd web && npm run build` | **通过**，97 modules；CSS 90.71 kB、JS 452.27 kB；产物输出 `app/public` |
| 规则/蓝图冒烟 | 临时 esbuild 脚本 | **通过**：工程类项目推断为 coding，生成“前端工程师/数据分析师/服务端工程师”，demo 执行器被排除；服务端 blueprint 字段可归一为候选 |
| 弹窗渲染冒烟 | esbuild + `react-dom/server` | **通过**：`AgentAutoSetupModal` 可渲染标题、扫描 loading 与基础结构 |
| 补丁检查 | `git diff --check` | 通过，无空白错误 |

#### 8.2.4 P5/P6 行为说明

- **入口**：右栏配置卡、协作群无 Agent 空态、接入 Agent 弹窗顶部三处均可打开。
- **项目扫描**：展示项目类型、资料数、任务/计划数、现有 Agent 数与目标摘要；本机执行器区展示可用项和 `needs_login/needs_install/not_acp` 等原因。
- **候选生成**：先请求 `POST /api/projects/:id/agents/suggest`；8 秒超时、404/405 或异常时降级到本地规则，并明确提示“已用本地规则”。
- **蓝图预览**：服务端返回 `blueprint/plan` 时展示标题、摘要、警告与“幂等应用/仅预览”标记；候选仍由用户勾选确认。
- **确认应用**：有蓝图 `id` 时先走 `POST /api/projects/:id/agents/apply`；接口未就绪（404/405）自动回退逐条 `attachAssistant`。全程不自动创建、不自动安装。
- **幂等与去重**：已在项目的 `agentId`/名称默认禁用勾选；批量接入时按名称跳过已接入项；蓝图路径由服务端保证幂等。
- **编辑**：名称、身份、能力、执行器、模型、主 Agent 均可改；执行器只列扫描可用项，模型只列 `/settings/models` 清单，缺失显示“跟随默认”。
- **空/错态**：无可用执行器时禁止接入并提供“去 Agent 设置”；无项目信息时仍给通用“协作助手”并提示补充资料；失败逐条保留原因。

#### 8.2.5 P5/P6 遗留风险与下一步

| 风险 | 说明 | 下一步 |
| --- | --- | --- |
| 建议/蓝图接口未联调 | 本地分支没有真实路由，wrapper 与字段名靠归一化 | 服务端合并后用真实 `suggest/apply` 校准 `agentSetup.ts` |
| 蓝图应用路径不确定 | 当前按 `POST /agents/apply` 调用，404/405 回退逐条接入 | 若服务端采用 `/agents/blueprints/:id/apply`，只需改 `applyBlueprint()` |
| 幂等边界 | 逐条 `/assistants` 回退依赖名称/agentId 去重，服务端未提供幂等键时仍可能重复 | 优先蓝图应用；回退时保持弹窗内 `attachedNames` 去重 |
| 模型字段 | 现有 `/assistants` 不持久化 `model`，选择模型主要用于蓝图应用 | 服务端在蓝图/接入接口中落库模型，或前端明确提示“跟随执行器默认” |
| 扫描/模型失败 | `/agents/scan` 或 `/settings/models` 超时会令可用执行器为空 | 弹窗给出“去 Agent 设置”，不伪装可接入 |
| 规则粗糙 | 关键词与扩展名启发式会误判综合项目 | 服务端模型建议优先；界面保留“低置信”和证据，用户可编辑 |
| 未做浏览器视觉走查 | 仅完成类型检查、构建、规则与弹窗 SSR 冒烟 | 用真实项目在深浅色/窄屏下走查入口、候选卡与接入反馈 |
| 基线类型错误 | `WorktreesGcSection` 的 `note` 字段未声明 | 单独小修 `note?: string` |

---

### 8.3 P7/P8 仓库对接实施记录（2026-12-19）

#### 8.3.1 阶段状态

| 阶段 | 状态 | 说明 |
| --- | --- | --- |
| P7 只读状态 | ✅ 已完成（代码层） | 唯一仓库源、模式、远端、分支、同步、最后提交、并行 repo 与空态已接 |
| P8 连接/同步/PR | ✅ 已完成（代码层，防御性适配） | 关联/克隆、HTTPS/SSH、job 轮询、fetch/pull/push、冲突、PR compare、凭据引导、断开、权限禁用 |
| 真实联调 | ⬜ 待服务端合并 | 当前分支本地没有 `/repo` 路由；GET 404 显示“接口未就绪 + 本地状态” |

#### 8.3.2 实际改动文件

| 文件 | 类型 | 实际改动 |
| --- | --- | --- |
| [repo.ts](file:///workspace/Arrow-7jligo0f/web/src/lib/repo.ts) | 新增 | `RepoStatus/RepoConnectRequest/RepoJob/RepoActionResult`；`repoApi.get/connect/job/fetch/pull/push/disconnect/branches`；`normalizeRepoStatus()` 兼容 `{repo}` 包裹与字符串 remote；`fallbackRepo()`；`repoErrorHint()` 统一 401/403/404/非空/分支/冲突/push rejected/网络/空间错误 |
| [RepoModal.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/RepoModal.tsx) | 新增 | 仓库状态页 + 连接/切换表单 + clone job 步骤 + 同步动作 + 冲突列表 + PR compare + DiffPanel + 凭据引导 + 只读/空态 |
| [ui.ts](file:///workspace/Arrow-7jligo0f/web/src/store/ui.ts) | 改 | `Overlay` 新增 `repo` |
| [ModalHost.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/ModalHost.tsx) | 改 | 渲染 `RepoModal` |
| [Rail.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/Rail.tsx) | 改 | 项目配置区新增“代码仓库”入口 |
| [ParallelModal.tsx](file:///workspace/Arrow-7jligo0f/web/src/components/ParallelModal.tsx) | 改 | 并行模式提示“合并后仍需再推送”，并提供“打开代码仓库” |
| [index.css](file:///workspace/Arrow-7jligo0f/web/src/index.css) | 改 | 新增 `.repo-*` 样式：状态、连接表单、目标卡、job 步骤、冲突、空态与窄屏适配 |

#### 8.3.3 构建与类型检查结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `cd web && npx tsc --noEmit` | 本次 P7/P8 文件无错误；仍剩 2 个未改动基线错误：[WorktreesGcSection.tsx L73](file:///workspace/Arrow-7jligo0f/web/src/components/WorktreesGcSection.tsx#L73) |
| 生产构建 | `cd web && npm run build` | **通过**，99 modules；CSS 97.31 kB、JS 469.05 kB；产物输出 `app/public` |
| 仓库适配/弹窗冒烟 | 临时 esbuild 脚本 | **通过**：`{repo}` 包裹与字符串 remote 可归一；401 映射为权限提示；fallback 保留并行标记；`RepoModal` 可渲染 |
| 补丁检查 | `git diff --check` | 通过，无空白错误 |

#### 8.3.4 P7/P8 行为说明

- **唯一仓库源**：状态页显示 `root/path`、远端、分支、凭据状态；并行模式额外提示 `workspace` 与 `repo/` 两个仓库，合并后仍需推送。
- **三态**：已连接 / 仅本地 / 未连接；`GET /repo` 404 时显示“接口未就绪”，按本地兜底，不伪造远端。
- **连接/切换**：选择“关联现有工作区”或“克隆到 `repo/`”，填写 URL、分支、HTTPS Token/SSH Key；不移动现有项目资料。
- **clone 进度**：`POST /repo/connect` 返回 `jobId` 后轮询 `GET /repo/jobs/:id`，展示 pending/running/done/error 步骤；超时 120 秒提示。
- **同步**：fetch/pull/push 分别调用接口；pull 前有未提交改动会确认；push 在 `ahead<=0` 时禁用。
- **冲突**：展示冲突文件列表，点击“去看改动”打开工作区 `DiffPanel`。
- **PR**：根据远端 provider 打开 GitHub/GitLab/Gitee compare 页面；没有网页地址时提示复制；不伪造 PR 创建接口。
- **凭据**：Token 只提交一次，不写 localStorage；勾选“记住凭据”由服务端保存；状态页只显示“已保存/未保存”。
- **权限**：非管理员只读，连接/同步/断开按钮禁用并提示。
- **异常**：401/403、404、目录非空、分支不存在、冲突、push rejected、网络超时、空间不足均有中文提示。

#### 8.3.5 P7/P8 遗留风险与下一步

| 风险 | 说明 | 下一步 |
| --- | --- | --- |
| 未真实联调 | 本地无 `/repo`、`/repo/connect`、`/repo/jobs` 路由 | 服务端合并后用真实 clone/关联/权限/冲突数据校准 `repo.ts` 与字段 |
| 契约差异 | wrapper、`jobId`、`ok/error`、`conflict` 字段可能不同 | 已兼容 `{repo}`、`job.id`、`ok:false`；联调时只需改适配层 |
| 双仓库 | `workspace` 与 `repo/` 仍是两个 git 仓库 | 服务端统一唯一仓库源后再去掉“再推送一次”的提示 |
| PR 能力有限 | 当前只打开 compare 页面，没有 PR 创建 API | 服务端提供 PR 接口后再补标题/描述/评审人 |
| 凭据边界 | Token 不落前端，但“记住凭据”依赖服务端安全存储 | 服务端明确凭据存储与轮换策略；前端不显示 token |
| 未做浏览器视觉走查 | 仅完成类型检查、构建与 SSR 冒烟 | 用真实仓库走查连接表单、job 步骤、冲突、无权限、窄屏 |

下一步进入 **P4 详情分享** 与 **P9 硬化**；仓库侧等待服务端真实接口后联调。

---

## 9. 风险与应对

### 9.1 P0-P8 实施后遗留风险

| 遗留风险 | 现状 | 影响 | 下一步 |
| --- | --- | --- | --- |
| **未与真实服务端联调** | 当前分支的 `app/server.mjs` 尚未包含三个新路由；前端按用户给定的接口契约做防御性适配 | 响应 wrapper、`nextSeq` 语义、事件 `kind` 命名、`childrenCount` 统计层级可能与契约有偏差，真实环境需校准 | 服务端代码合并后，用真实派发跑一遍 `/runs`、`/runs/:id/events`、`/dispatches`；必要时只改 `runs.ts` 适配层 |
| **归组依赖消息上的 lineage 字段** | 优先 `parentRunId`，其次 `rootRunId`，再回退 `dispatchId → /dispatches` | 如果消息没有 lineage 且 `/dispatches` 也没返回对应批次，子卡只能作为孤儿卡平铺，父卡无法汇总 | 服务端确保运行卡/结果卡持久化 `parentRunId/rootRunId/dispatchId`；前端保留孤儿卡兜底 |
| **远端直派仍可能误折叠** | `dispatchedBy` 兼容回退仍在；服务端对远端 Agent 直派也可能写 `dispatchedBy: "我"` | 用户直派的远端任务会显示成“我 → 远端 Agent”的折叠卡，语义偏差 | P4 结合 `dispatch.kind` 或 `parentRunId` 区分“子任务”与“直派” |
| **轮询带来请求量** | 无 SSE run 帧：运行索引 2.5s、派发索引 4s、展开事件 1s；隐藏页暂停 | 多个子 Agent 同时运行时，展开多张卡会增加请求数 | 后续服务端加 SSE run 帧；前端可在 P4 做“只轮询可视区域/单个活跃详情”的合并 |
| **token 口径** | `tokensTotal`/`usage.total` 为真实 token；`used/size` 只代表上下文；缺失显示“未上报” | 如果服务端把上下文占用塞进 `tokensTotal`，界面会把上下文误标成 token | 服务端保持字段语义；联调时用一条只有 `used/size`、一条有 `tokensTotal` 的记录对照 |
| **消息窗口截断** | 首屏只有最近 80 条消息；父卡不在窗口时子卡独立展示 | 派发链不完整；`childrenCount` 只能提示“还有 N 个不在当前消息窗口” | P4 单轮详情接口/翻页兜底；父卡侧可加载更早消息 |
| **未做浏览器视觉走查** | 已完成 `tsc`、`vite build` 和 SSR 渲染冒烟 | 折叠/展开动画、事件追加滚动、暗色、窄屏、Rail 拖宽后的实际观感未验证 | 用真实 Agent 派发两条子任务，在深浅色与窄屏下逐项走查 10.1 |
| **基线类型错误** | `WorktreesGcSection.tsx` 的 `note` 字段未声明 | `tsc --noEmit` 不能完全返回 0，影响“全绿”判断 | 单独小修：给 `WorktreeActionResult` 补 `note?: string` |

> P5/P6 自动配置专项风险（蓝图路径、幂等边界、模型字段、规则误判）见 8.2.5。

### 9.2 方案全量风险与应对

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| `parentRunId` 未落库，回落归组误判 | 子卡挂错父卡，汇总数字错 | P1 只做平铺折叠，不做父子汇总；P3 等字段上线再开 |
| 文本/思考/用量广播造成帧膨胀 | 多 Agent 并行时前端卡顿、SSE 背压 | 服务端精简投影 + 300~500ms 节流 + 帧大小上限；前端 Map + memo |
| token 语义混淆 | 用户把上下文占用当账单消耗 | UI 三层分栏；文案强制“上下文/输入输出/估算”；缺失显示未上报 |
| 进度百分比造假 | 用户误判任务快完成 | 只有后端给 `progress.percent` 才叫“进度”；否则叫“上下文” |
| run → result 同 id 转换 | 卡片重挂载、展开状态丢失 | 所有 UI 状态按 `message.id` 存；卡片 `key=message.id`；不要按 `kind` 做 key |
| 父卡不在 80 条窗口 | 子卡孤儿、详情缺数据 | 孤儿卡平铺 + “找父任务”；P4 单轮接口/翻页兜底 |
| `executions` 5 分钟后消失 | 详情页突然没进度 | 完成后以 `message.usage/tools` 为准；详情读取 `/process` 或单轮接口 |
| 双仓库（workspace 根 vs repo/） | 推送错仓库、worktree 合并不上远端 | P7 前先由服务端统一仓库源；前端在未统一时明确提示并禁用推送 |
| 克隆覆盖项目资料 | 用户资产丢失 | 克隆只允许空目录/子目录；非空二次确认；保留现有资料目录 |
| 凭据泄露 | Token 进入前端存储/日志/URL | Token 只提交一次；服务端 `secrets.local.json`；前端不落盘；URL 脱敏 |
| 自动配置建议不准 | 接入不需要的 Agent，增加混乱 | 只建议不自动接入；证据透明；可编辑；低置信度标注；最多 3 条 |
| 扫描/模型状态过期 | 接入后跑不起来 | 采纳前重新校验 scan；不可用则禁用；错误原因直出 |
| 提示词 `<dispatch>` 不稳定 | 模型不按格式输出，主 Agent 自己做完 | 这是现有机制风险；前端不假装有子任务；父卡正常展示；后续推动结构化输出 |
| 新页签导致顶栏拥挤 | 小屏不可用 | 新功能走右栏/弹窗；仓库内容变多再升级页签 |
| TypeScript strict / noUnusedLocals | 构建失败 | 所有新增可选字段、未用参数都要处理；提交前 `tsc --noEmit` + build |

---

## 10. 验收清单

### 10.1 折叠卡

> P0-P3 已完成代码实施；`[x]` 表示代码层已具备，真实派发、真实接口联调与视觉走查仍待补。

- [x] 主 Agent 派发后，子任务消息显示为折叠卡，默认收起。
- [x] 折叠行显示 Agent 名、任务、状态、实时步骤、耗时、token/上下文。
- [x] 点击/Enter 展开，再点收起。
- [x] 展开显示原任务、事件时间线、工具、文件、用量与动作。
- [x] 运行中停止、异常续跑、完成后看改动/撤销/回滚/看完整进程入口已接。
- [x] `parentRunId/rootRunId/dispatchId` 命中时挂到父卡；父卡汇总子任务状态、token 与上下文。
- [x] 只有 `used/size` 时显示“上下文 x%”；有 `tokensTotal` 时显示 token；缺失显示“未上报”。
- [x] 事件按 `afterSeq/nextSeq` 增量追加，不重复；展开后运行中自动轮询。
- [ ] 用真实 `/runs`、`/runs/:id/events`、`/dispatches` 联调，校准 wrapper 与字段命名。
- [ ] 用演示 Agent 真实派发两条子任务，验证停止、续跑、增量事件与父卡汇总。
- [ ] 历史窗口截断时子卡仍可独立阅读，`childrenCount` 提示正确。
- [ ] 暗色/亮色、窄屏、Rail 宽度变化下布局正常。

### 10.2 自动配置

- [x] 新建空项目能打开“按项目内容配置 Agent”。
- [x] 建议包含理由/证据/执行器/模型；不可用执行器不可选。
- [x] 只选中并点击后才接入；不会自动创建/安装。
- [x] 已在项目的 Agent 不重复接入。
- [x] 部分失败逐条提示；成功后右栏与协作群刷新。
- [x] 无 Agent/无模型/信息不足/超时都有明确空态或降级。
- [x] 候选可在卡内编辑名称/身份/能力/执行器/模型；“手动配置”仍走现有 Agent 设置，不新造写接口。
- [ ] 用真实 `suggest/apply` 联调蓝图 wrapper、幂等响应与失败码。
- [ ] 深/浅色、窄屏、Rail 拖宽下走查候选卡与底部操作条。

### 10.3 仓库

- [x] 未连接/仅本地/已连接三种状态准确。
- [x] 连接前显示步骤与影响；克隆非空目录有二次确认。
- [x] 进度可见；失败保留表单并可重试。
- [x] 拉取/推送/断开有确认；无权限只读。
- [x] Token 只提交一次，不写入 Zustand 持久化、localStorage、URL；提交后清空输入。
- [x] 并行模式下明确提示 `repo/` 与主工作区的关系。
- [x] 冲突/401/404/非 git/网络错误都有可读文案。
- [ ] 用真实仓库联调 clone/关联、fetch/pull/push、PR 与凭据保存。
- [ ] 深/浅色、窄屏下走查连接表单与 job 步骤。

### 10.4 构建与回归

- [x] `npm --prefix web run build` 通过，产物输出 `app/public`。
- [ ] `npx tsc --noEmit` 完全通过（当前仅剩 `WorktreesGcSection` 基线错误）。
- [ ] 现有运行卡、结果卡、问答卡、上传卡、AgentProcessModal、UsageModal、ParallelModal、DiffPanel 无行为回退。
- [ ] `npm test`（服务端回归）不受前端改动影响。

---

## 附录 A：类型草案

```ts
// web/src/lib/types.ts（在原有字段上扩展；保留 used/size 语义，不要重复声明同名字段）

export interface RunUsage {
  used?: number | null;
  size?: number | null;
  input?: number | null;
  output?: number | null;
  total?: number | null;
  cost?: number | null;
  at?: number | null;
}

export interface RunProgress {
  percent?: number | null; // 只有后端明确给才显示为“进度”
  done?: number;
  total?: number;
  step?: string;
}

export interface RunStats {
  filesRead?: number;
  searches?: number;
  commands?: number;
  filesChanged?: number;
}

export interface DispatchMeta {
  id: string;
  children: Array<{ agentId?: string; name: string; task: string }>;
}

export interface Message {
  parentRunId?: string;
  dispatchId?: string;
  dispatch?: DispatchMeta;
  usage?: RunUsage; // 扩展原有 usage，保留 used/size
  progress?: RunProgress;
  stats?: RunStats;
}

export interface Execution {
  parentRunId?: string;
  agentId?: string;
  usage?: RunUsage; // 扩展原有 usage，保留 used/size
  progress?: RunProgress;
  stats?: RunStats;
  outputTail?: string;
  thoughtTail?: string;
  activities?: ProcessActivity[];
}

export interface RepoStatus {
  mode: "none" | "local" | "connected";
  path?: string;
  isGitRepo?: boolean;
  branch?: string;
  remote?: {
    name: string;
    url: string;
    displayUrl?: string;
    provider?: string;
    hasCredential?: boolean;
  };
  status?: {
    clean?: boolean;
    changed?: number;
    ahead?: number;
    behind?: number;
    lastCommit?: { sha?: string; message?: string; at?: number; author?: string };
  };
  parallel?: { enabled?: boolean; repoPath?: string; worktrees?: number };
  capabilities?: Record<string, boolean>;
  error?: string;
}

export interface RepoJob {
  status: "running" | "done" | "error";
  steps: Array<{ key: string; label: string; status: "pending" | "running" | "done" | "error"; detail?: string; at?: number }>;
  error?: string;
}
```

## 附录 B：建议的渲染伪代码

```tsx
// ChatView 内
const executions = useApp((s) => s.data?.executions);
const executionMap = useMemo(() => new Map((executions ?? []).map((e) => [e.runId, e])), [executions]);

const tree = useMemo(() => buildRunTree(messages, dispatchMap), [messages, dispatchMap]);

tree.map((node) =>
  node.children.length ? (
    <div className="run-group" key={node.message.id}>
      <MessageItem message={node.message} project={project} ... />
      <SubAgentGroup nodes={node.children} project={project} runs={runMap} ... />
    </div>
  ) : (
    <MessageItem ... key={node.message.id} />
  ),
);
```

> `buildRunTree` 只负责按 `parentRunId/rootRunId/dispatchId` 归组，不修改消息；`SubAgentCard` 折叠时用 `runs` 索引显示实时状态/用量，展开时才用 `useRunStream` 增量拉事件。

---

## 总结

- **P0-P8 已落地（代码层）**：折叠卡/运行事件/token/归组、自动配置、仓库三态/连接/同步/PR 均已完成；构建通过，类型检查只剩基线错误；未改服务端。
- **P2 已按显式拉取实现**：没有 SSE run 帧，折叠行靠运行索引，展开面板靠 `afterSeq/nextSeq` 增量事件；`tokensTotal` 与 `used/size` 分开显示，ACP 只有上下文时不会冒充 token。
- **P3 已按结构化字段归组**：`parentRunId/rootRunId/dispatchId` 优先，`dispatchedBy` 只做旧数据兼容；父卡汇总子任务状态、token 与上下文，孤儿卡保留主流程。
- **P5/P6 坚持“建议 + 用户确认”**：本地规则立即可用；服务端 `suggest` 8 秒超时降级；蓝图优先幂等应用，接口缺失时回退逐条 `/assistants`，绝不自动创建/安装。
- **P7/P8 明确唯一仓库源**：未连接/仅本地/已连接三态；连接/克隆 job、同步、冲突、PR compare、凭据只提交一次；接口缺失显示“未就绪”并只保留本地状态。
- **下一步先联调再走查**：当前分支本地没有运行/建议/仓库路由，需用真实响应校准 wrapper、字段名与错误码；随后做 P4 详情分享、P9 硬化与视觉走查。
- **仓库对接先统一仓库源**，再谈连接与推送；在 `workspace` 与 `repo/` 双仓库问题解决前，前端应明确提示而不是假装已打通。
