# Arrow 协作台 × T3 Code 功能对照与差距清单

> 对照对象：`docs/t3code-全流程技术文档.md`（T3 Code 上游基线 `ca36afa`，2026-12-02）
> 被评估对象：`app/`（Arrow 协作台，`server.mjs` 5,709 行 + `public/app.js` 3,868 行）
> 评估方式：逐章读文档 + grep 源码核实，不以文档自述为准
> 评估日期：2026-12-06

---

## 0. 一句话结论

Arrow 把 T3 的 **协议层（ACP）与审批交互**吃透了，并补上了 T3 完全没有的 **多人协作、产物资料区、交接复核**；
但 T3 的 **编排层（事件溯源、检查点、Outbox）** 基本没有落地，属于「协议通了、编排没通」。

整体完成度约 **45%**：

```
协议层（ACP 收发、权限、会话）   ████████░░  80%
UI 层（对话、卡片、资产）        ███████░░░  70%
编排层（事件溯源、检查点）       ██░░░░░░░░  20%
工程层（Git、多端、远程）        █░░░░░░░░░  10%
```

---

## 1. 九步链路逐步对照

T3 的核心执行链路共 9 步，逐段核对 Arrow 的实现位置。

| # | T3 Code | Arrow 实现 | 契合度 |
|---|---|---|---|
| 1 | `orchestration.dispatchCommand` / `launchThread` RPC | `POST /api/projects/:id/messages` | ⚠️ 形似，无类型化命令 |
| 2 | 组装命令对象（Effect/Schema 校验） | 直接 push 进 `project.messages` 数组 | ⚠️ 无校验 |
| 3 | `Orchestrator` 串行决策，读投影、不 I/O | `scheduleRealReply()` 一步到尾 | ❌ 无独立决策层 |
| 4 | `EventSink` 单事务提交：事件+投影+回执+Outbox | `save()` 整包覆盖 `db.json` | ❌ 无事务、无 Outbox |
| 5 | `EffectWorker` 执行 Outbox（起 turn、抓检查点、同步 diff） | 直接在 `scheduleRealReply` 里 `openAcpSession()` | ❌ 无副作用队列 |
| 6 | `provider/*` 适配器 → `session/new` / `session/prompt` | `openAcpSession()` + `client.send()` | ✅ 基本一致 |
| 7 | 子进程回 `session/update`（文本/思考/工具/权限） | `case "session/update"` 分支 | ✅ 已接 |
| 8 | `ProviderEventIngestor` → `EventSink` 持久化新事件 | `postMessage()` → `save()` → `broadcast()` | ⚠️ 改状态，无事件流 |
| 9 | `subscribeThread` → 快照+历史事件+实时 tail，按 sequence 去重 | `EventSource` 收 `{type:"state"}` → 整包重拉 `/api/state` | ❌ 非流式 |

```
1 入口        ▓▓▓▓▓░░░░░  50%
2 组装        ▓▓▓▓▓░░░░░  50%
3 决策        ▓░░░░░░░░░  10%
4 事务        ░░░░░░░░░░   0%
5 副作用队列  ░░░░░░░░░░   0%
6 Provider    ▓▓▓▓▓▓▓▓░░  80%
7 事件接入    ▓▓▓▓▓▓▓░░░  70%
8 持久化      ▓▓▓░░░░░░░  30%
9 订阅推送    ▓▓░░░░░░░░  20%
```

**只有第 6、7 步真正对齐。**

---

## 2. 已完成能力

### 2.1 协议与执行

| 能力 | 实现位置 | 状态 |
|---|---|---|
| ACP 子进程接管（CodeBuddy / Codex / Trae） | `openAcpSession()` | ✅ |
| `session/update` 流式文本 | `case "session/update"` | ✅ |
| 双通道权限（`onPermission` + `answerPermission`） | 权限请求处理段 | ✅ |
| 权限选项 kind 归一化（兼容 CodeBuddy / Trae 两种形状） | `PERMISSION_OPTION_TEXT` 反推 | ✅ |
| 命令白话解释（只读/危险分级） | `explainCommand()` | ✅ |
| `fs/read_text_file` / `fs/write_text_file` | 3429 / 3440 行 | ✅ |
| 会话恢复（`session/load`） | 3094 行附近 | ✅ |
| 模型目录实时读取（`codebuddy --help` + `models.json`） | `codebuddyOfficialModels()` | ✅ |
| 自定义 API 直连（`api:` 前缀，OpenAI 兼容） | `customChat()` | ✅ |
| 权限超时（120s）与自动取消 | 权限请求段 | ✅ |

### 2.2 Worktree 与产物

| 能力 | 实现位置 | 状态 |
|---|---|---|
| 项目级 Git 仓库初始化 | `ensureProjectRepo()` | ✅ |
| Agent 独立 worktree 创建 | `agentWorktree()` | ✅ |
| **worktree 合并** | `mergeAgentWorktree()` | ✅（T3 文档未提及此项已有） |
| **worktree 丢弃** | `discardAgentWorktree()` | ✅ |
| 产物自动分类归档 | `resolveArtifactFolder()` | ✅ |
| 产物 blob 上传（Supabase） | `blobs.put()` | ✅ |
| 资料区 assets 管理 | 资产页 | ✅ |

### 2.3 协作（T3 没有的部分）

| 能力 | 实现位置 | 状态 |
|---|---|---|
| 多人成员与在线状态 | `people` / `devices()` | ✅ |
| 局域网配对码加入 | `/api/net` | ✅ |
| Agent 之间 `@` 接力（限 3 跳、不回头） | `dispatchAgentMentions()` | ✅ |
| 交接复核（review / handoff 双模式） | 4540 行 | ✅ |
| 任务派发与进度 | `addTask()` / tasks | ✅ |
| 产物文件夹约定 | `artifactFolder` | ✅ |
| 中文界面与文案 | 全套 | ✅ |

---

## 3. 未实现清单

### 🔴 核心层：编排与可恢复性

| # | 能力 | 现状 | 后果 |
|---|---|---|---|
| C1 | **事件溯源**（Command → Event → Projection → Outbox） | `grep eventLog\|projection\|outbox` = 0 | 无重放、无审计、断线只能拉全量 |
| C2 | **单事务提交** | `save()` 整包覆写 `db.json` / Supabase 单文档 | 并发后写覆盖先写；中途失败状态撕裂 |
| C3 | **Checkpoint 检查点** | `grep checkpoint\|检查点` = 0 | 文件改了无法按轮次回退 |
| C4 | **Turn Diff** | `grep getTurnDiff` = 0 | 看不到 Agent 每一轮改了什么 |
| C5 | **回滚** | `grep rollback\|回滚` = 0 | 只有 worktree 级丢弃，无 turn 级恢复 |
| C6 | **工作区租约（workspaceLease）** | 无 semaphore | 同一目录并发写无互斥 |
| C7 | **重启恢复**（ProjectionRecovery / RestartContinuation） | 进程死了即丢 | 运行中的 turn 无法续上 |

### 🟠 协议层：能力缺口

| # | 能力 | 现状 | 后果 |
|---|---|---|---|
| P1 | **多权限并发** | 单个 `activeQuestionId` 槽位 | 一轮两个审批卡，后者覆盖前者 |
| P2 | **Terminal 能力** | `clientCapabilities: { fs: {...} }`，**无 terminal** | Agent 请求终端服务时落空 |
| P3 | **MCP 注入** | `mcpServers: []`（4 处，全空数组） | Agent 无法调用外部工具（数据库/浏览器/GitHub） |
| P4 | **TurnItem 结构化** | 工具调用仅为中文文字描述 | 无法做结构化渲染（名称/输入/输出/耗时） |
| P5 | **取消门槛** | `session/cancel` 有，但不判断 turn 是否已开始 | 可能发送无效取消 |
| P6 | **长命令流式输出** | 仅「看日志」弹窗一次性展示 | 无 `{kind: replace\|append}` 增量帧 |

### 🟡 工程层：产品与安全

| # | 能力 | 现状 | 后果 |
|---|---|---|---|
| E1 | **增量订阅** | 推 `{type:"state"}` 信号 → 客户端整包重拉 | 数据越多越慢 |
| E2 | **客户端能力声明完整性** | 只有 `fs`，缺 `terminal` / `approval` 细分 | Agent 按残缺能力降级 |
| E3 | **密钥管理** | API Key 明文存 `db.json` / `models.json` | 泄露即失守 |
| E4 | **用量统计** | `grep usage` 无实际实现 | 不知道花了多少 token / 额度 |
| E5 | **定时任务** | `grep scheduled` = 0 | 无法定时触发 |
| E6 | **PR 同步** | `grep pullRequest` = 0 | 不能一键开 PR |
| E7 | **代码审查模块** | 仅「交接复核」标签，非独立 review | 无 diff 级审查能力 |
| E8 | **MCP 服务端** | 有 gateway，非 MCP 协议 | 外部编排器不能用 MCP 调用我们 |
| E9 | **访客只读链接** | `guest` 含义为「未登录」 | 无 T3 那种只读分享链接 |
| E10 | **桌面端** | 仅浏览器 | 无 Electron 壳 |
| E11 | **移动端** | 无 | 无 iOS / Android |
| E12 | **远程接入** | 仅局域网配对码 | 无 SSH / Tailscale / 中继 |
| E13 | **工作流脚本** | `grep workflow` = 0 | 无 workflows 模块 |
| E14 | **诊断与遥测** | 无 observability | 出问题无追踪数据 |

---

## 4. 重点差异说明

### 4.1 Worktree 强于文档描述，但缺「合并前审查」

文档认为 Arrow「只有 worktree 与 diff 概念」，实际代码已有三件套：

```js
function agentWorktree(projectId, agentId)       // 创建独立检出
function mergeAgentWorktree(projectId, agentId)  // 合并回主仓
function discardAgentWorktree(projectId, agentId)// 丢弃
```

真正缺口在**中间环节**：合并前没有 diff 视图，用户只能选择「合」或「扔」，看不到「改了什么」。
补齐 Turn Diff 后，这一块即可达到 T3 水平。

### 4.2 MCP 全空是最可惜的一项

```js
mcpServers: []   // 出现 4 次，均为空数组
```

每个 Agent 都是孤岛，接不上外部工具链。T3 的 `mcp` 与 `mcpApps` 模块可注入 MCP server，
这是 Agent 能力放大的关键杠杆，成本远低于事件溯源。

### 4.3 密钥明文

```json
{ "id": "deepseek-flash", "apiKey": "sk-8f0..." }
```

`db.json` 与 `~/.workbuddy/models.json` 均为明文。T3 有独立 `secrets` 模块。
本地单机可接受，一旦走云端存储（当前 Supabase 模式）即是风险。

### 4.4 整包覆盖写入

```js
async save(doc) {
  await fetch(`${base}?on_conflict=id`, {
    body: JSON.stringify({ id: "main", doc }),   // 整个 db 一条 JSON
  });
}
```

Supabase 模式下，任何一次 `save()` 都是全量覆盖。两个用户同时操作 → 后写抹掉先写。
这是当前最隐蔽的数据丢失风险。

---

## 5. 优先级建议

按「投入产出比」排序，前六项均可在 1 天内完成。

| 顺序 | 事项 | 预估成本 | 收益 |
|---|---|---|---|
| 1 | **Turn Diff 展示**（worktree 已有，补一览视图） | 0.5 天 | 消除最大盲区：看不到改动 |
| 2 | **增量订阅 + 写入队列**（C2 局部 + E1） | 0.5 天 | 解决性能与并发覆盖 |
| 3 | **多权限并发**（P1，槽位改队列） | 2 小时 | 避免并发时丢请求 |
| 4 | **MCP 注入**（P3） | 1 天 | 打开外部工具能力 |
| 5 | **Terminal 能力**（P2） | 0.5 天 | 补齐协议声明缺口 |
| 6 | **密钥加密**（E3） | 2 小时 | 安全底线 |
| — | Checkpoint / 回滚（C3/C5） | 3 天+ | 架构级改造，暂缓 |
| — | 事件溯源（C1） | 1 周+ | 需重构同步模型 |
| — | 桌面 / 移动端（E10/E11） | 周级 | 无明确需求，暂缓 |

---

## 6. 架构取舍说明

Arrow 走的是一条**与 T3 不同的路**：

| 维度 | T3 Code | Arrow |
|---|---|---|
| 代码规模 | 533 个 TS 文件，monorepo | 9,639 行，单文件服务 |
| 依赖 | Effect-TS、GraphQL、React、Electron | **零依赖**，仅 Node 内置模块 |
| 部署 | 桌面 / Web / 移动 四端 | `node server.mjs` 单进程 |
| 设计中心 | 单人 + 多设备 + Git 工作流 | 多人 + 角色分工 + 产物流转 |

**取舍的代价与收益：**

- ✅ 改 bug 极快（单文件定位，异步链路一目了然）
- ✅ 迁移成本几乎为零（拷过去 `node server.mjs` 即可）
- ❌ 数据量增长后全量推送会成为瓶颈
- ❌ 无事务 → 并发不安全
- ❌ 单文件已达 5,709 行，继续加功能将依赖改这个文件
- ❌ 缺检查点 → 文件改动不可逆

**建议定位：** 不与 T3 争「个人编码控制台」，沿「团队协作执行」深挖，
把多人可见性、产物流转、跨机同步做透，同时补齐 Diff 与增量推送这两个工程短板。

---

## 7. 附录：核对方法

本次评估不做主观判断，全部结论均有源码依据：

```bash
# 统计各能力关键词出现次数
for k in "checkpoint" "rollback" "diff" "worktree" "mcp" "scheduled" \
         "pullRequest" "secrets" "usage" "workflow"; do
  echo "$k => $(grep -ci "$k" app/server.mjs)"
done

# 核实 SSE 推送内容
grep -n "type: \"state\"" app/server.mjs

# 核实客户端能力声明
grep -n "clientCapabilities" app/server.mjs

# 核实 MCP 是否为空
grep -n "mcpServers" app/server.mjs
```

关键文件索引：

| 主题 | 文件与行号 |
|---|---|
| ACP 会话建立 | `app/server.mjs` `openAcpSession()` ~3380 |
| 权限请求处理 | `app/server.mjs` ~1256–1400 |
| 命令白话解释 | `app/server.mjs` `explainCommand()` |
| Worktree 三件套 | `app/server.mjs` ~2692–2800 |
| SSE 推送 | `app/server.mjs` `broadcast()` ~4270 |
| 存储层 | `app/storage.mjs`（62 行） |
| 前端实时接收 | `app/public/app.js` `connectEvents()` ~3655 |
