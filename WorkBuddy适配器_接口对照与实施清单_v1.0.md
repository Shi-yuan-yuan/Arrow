# WorkBuddy 适配器：接口对照与实施清单

**版本**：v1.0　　**日期**：2026-12-03　　**所属**：v1.2 方案 · S1 工作流 A

> 本文基于已落地的 T3 Code 源码（commit `ca36afa`）逐行核对接口，不是推测。目标是把 WorkBuddy 接进 T3 Code 的 `ProviderAdapterV2`，复用现成的事件流、审批卡片和回传机制。

> **补充发现（2026-12-03）**：ACP Registry 里有腾讯官方条目 `codebuddy-code`（`npx @tencent-ai/codebuddy-code@2.188.1 --acp`），T3 Code 内建 `AcpRegistryDriver` 可能直接可用。本文的自研适配器方案优先级因此下调，需先实测该 ACP 入口是否暴露团队／共享任务／信箱／会话回放。详见 `Trae适配器_接口对照与实施清单_v1.0.md` 第四节。

---

## 一、为什么不能只靠 ACP

ACP（Agent Client Protocol）是 Zed 主导、与 JetBrains 联合开放的标准，2025-08 提出，2026-01 上线 Registry。它解决「编辑器 ↔ Agent」互操作，类似 LSP。

**ACP 应用（客户端）**：Zed、JetBrains 全系、VS Code（扩展）、Neovim（CodeCompanion／Avante）、Emacs（agent-shell.el）、Obsidian、Qt Creator、Sublime Text、Visual Studio、Unity；还有终端／TUI（acpx、Toad、Hydra）、桌面／Web、移动端、IM 桥接（Telegram／Discord／Slack／微信／QQ／飞书／Matrix）、Notebook（Jupyter kernel、marimo）、框架（LangChain Deep Agents、LlamaIndex、Mastra）。

**兼容 ACP 的 Agent**：Claude Agent（经 `claude-agent-acp` 适配器）、Codex CLI（经官方 `codex-acp` 适配器）、Gemini CLI、GitHub Copilot CLI（public preview）、Cursor、Grok Build、Goose、OpenCode、Junie、Cline、Qwen Code、Kimi CLI、Factory Droid、Devin、Amp、Auggie、Mistral Vibe、OpenHands、Pi 等，30 个以上。

**但对本项目的结论**：

- ❌ **WorkBuddy 不在 ACP 名单**，❌ **Trae 也不在**。ACP 解决不了最核心的两个目标。
- ⚠️ 目录收录不等于方法齐全。Codex／Claude 都是适配器桥接，不是原生 ACP；生产要用 `protocolVersion 1`，v2 仍是草案。
- ✅ 因此路线是：T3 Code 的 `ProviderAdapterV2`（自有适配层）为统一入口，ACP 只作为**可选的通用 Agent 来源**（T3 Code 已内建 `AcpRegistryDriver`），不作为 WorkBuddy／Trae 的方案。

---

## 二、T3 Code 侧的真实接口

### 2.1 必须实现的层

| 层 | 文件 | 作用 |
|---|---|---|
| 适配器协议 | `packages/provider-core/src/server/ProviderAdapter.ts`（`ProviderAdapterV2`，第 901 行） | 定义会话与运行时能力 |
| 驱动器接口 | `packages/provider-core/src/server/driver.ts`（`ProviderDriver`） | 定义 provider 元数据与实例创建 |
| 注册点 | `apps/server/src/provider/builtInDrivers.ts` | `BUILT_IN_DRIVERS` 数组，新增 driver 在这里登记 |
| 端能力声明 | `packages/provider-core/src/client.ts`（`ProviderClientDefinition`） | 客户端展示用的图标、设置字段 |
| 选项回传范式 | `apps/server/src/provider/CodexMcpElicitation.ts`（`describeMcpElicitation`） | MCP 表单 `enum`／`oneOf` → `ProviderApprovalOption` |
| 编排接入 | `apps/server/src/orchestration-v2/Adapters/` | 各 provider 的 V2 适配器实现 |

### 2.2 `ProviderAdapterV2SessionRuntime` 方法清单（第 774～899 行）

| 方法 | 必选 | 用途 | 对 WorkBuddy 的含义 |
|---|---|---|---|
| `events: Stream<ProviderAdapterV2Event>` | ✅ | 事件流 | 把 WorkBuddy 成员消息、任务状态变化、会话回放转成事件 |
| `getCapabilities()` | ✅ | 能力声明 | 声明是否支持 resume／fork／rollback／steer／elicitation |
| `openSession()` | ✅ | 打开会话 | 创建 WorkBuddy 团队会话 |
| `ensureThread()` | ✅ | 确保原生线程存在 | 映射团队／任务到 WorkBuddy 会话 |
| `resumeThread()` | ✅ | 重启后恢复 | 依赖 WorkBuddy 会话是否可恢复，需实测 |
| `startTurn()` | ✅ | 发起一轮 | 向成员下发任务／提问 |
| `steerTurn()` | ✅ | 运行中插话 | 对应 WorkBuddy 给成员发消息（成员完成会自动唤醒） |
| `interruptTurn()` | ✅ | 中断 | 终止成员任务 |
| `respondToRuntimeRequest()` | ✅ | **回答 Agent 的请求** | **这就是选项回传的落点**，直接复用 |
| `readThreadSnapshot()` | ✅ | 读快照 | 对应 WorkBuddy 任务卡的真实会话回放 |
| `rollbackThread()` | ✅ | 回滚 | WorkBuddy 若无原生回滚，用 checkpoint 模拟／返回不支持 |
| `forkThread()` | ✅ | 分叉 | 对应任务交接／Fork |
| `canResumeAfterRestart?` | 可选 | 重启后可恢复标记 | 需实测 |
| `subscribeEvents?` | 可选 | 多订阅者 | 多人观察同一线程需要，**我们要实现** |
| `hasPendingBackgroundWork?` | 可选 | 后台任务探测 | 团队是否有活跃成员 |
| `injectHistory?` | 可选 | 历史注入 | 任务交接时注入上下文 |
| `compactThread?` | 可选 | 压缩 | 长会话压缩 |
| `applyModelSelection?` | 可选 | 运行中换模型 | 可先不做 |
| `applyThreadTitle?` | 可选 | 改标题 | 可先不做 |
| `stopTask?`／`awaitBackgroundTasks?`／`stopSubagent?` | 可选 | 子任务控制 | 对应干事 Agent 管理，S2 再做 |
| `unloadThread?` | 可选 | 卸载／归档 | 可先不做 |
| `mcpApps?`／`mcpSignIn?` | 可选 | MCP 展示与登录 | 可先不做 |

---

## 三、WorkBuddy → ProviderAdapterV2 映射表

| WorkBuddy 能力 | 映射到 | 实现方式 | 优先级 |
|---|---|---|---|
| 团队主理人＋成员 | `openSession`／`driver` | 建团队实例，主理人作为 thread 的 coordinator | P0 |
| `@成员名` 直接对话 | `steerTurn` | 单播消息，成员完成自动唤醒 | P0 |
| `@all` 广播 | 事件流 | 映射为广播消息；超过 5 人默认改单播（Token 线性增长） | P1 |
| 成员消息类型 | `events` | `message`／`broadcast`／`shutdown_request`／`plan_approval_response` 转 `ProviderAdapterV2Event` | P0 |
| 共享任务列表 | `ensureThread`／`startTurn` | 任务即 thread 的子单元，状态映射到平台任务板（S2） | P0 |
| 会话回放 | `readThreadSnapshot` | 直接取 WorkBuddy 任务卡的真实会话回放作为快照 | P0 |
| 计划审批 | `respondToRuntimeRequest` | `plan_approval_response` → 审批选项 | P0 |
| 成员独立上下文 | `injectHistory` | 交接时把任务上下文注入新成员，注意成员**不继承主理人会话历史** | P1 |
| 权限模式优先级 | `getCapabilities` | WorkBuddy 有 5 级权限优先级，映射成 T3 的权限模式 | P1 |
| 本地团队数据 | 持久化 | `~/.codebuddy/teams/{team}/config.json`、`inboxes/{member}.json`、`~/.codebuddy/tasks/{team}` | P0 |
| 会话回放 | `rawRef` | 原始回放数据另存，便于适配层升级后重新解释 | P1 |

### 3.1 选项回传的具体做法（最关键）

T3 Code 已有范式：`CodexMcpElicitation.ts` 把 MCP 表单的 `enum`／`oneOf` 转成 `ProviderApprovalOption`（`{ value, label }`），并识别 `_meta` 里的持久授权字段，映射为 `acceptForSession`／`acceptAlways`。

WorkBuddy 照做：

1. 捕获成员发出的询问＋选项 → 构造 `ProviderApprovalOption[]`，复用同一类型，不要另造结构。
2. 界面审批卡展示选项，用户点选 → 走 T3 Code 现成的审批流。
3. 平台层追加**回显校验**（`AnswerVerification.ts`）：检查 WorkBuddy 会话里是否出现所选选项的回显；不一致则标 `needs_review` 并保留原始证据。
4. 幂等键＋`correlationId` 由平台层生成，避免重复点击导致重复下发。

> 不要在 WorkBuddy 适配器里自己画审批 UI——T3 Code 的 Desktop／Web／手机三端审批是现成的。

---

## 四、实施步骤

| 步骤 | 动作 | 文件 | 完成判据 |
|---|---|---|---|
| A1 | 确认 WorkBuddy 接入方式：本地文件读写 vs CLI／API（**需实测**，见第六节） | 新建 `notes/workbuddy-probe.md` | 能列出团队、成员、任务、会话回放 |
| A2 | 新建 driver 包，定义 `ProviderDriver` 元数据与实例创建 | `packages/provider-workbuddy/` | 包可被 workspace 解析 |
| A3 | 实现 `ProviderAdapterV2` 必选方法（先 P0 列） | `apps/server/src/orchestration-v2/Adapters/WorkBuddyAdapterV2.ts` | 类型检查通过 |
| A4 | 实现事件转换：WorkBuddy 消息／任务状态 → `ProviderAdapterV2Event` | 同目录 + `packages/provider-workbuddy/src/events.ts` | 回放测试通过 |
| A5 | 接入审批选项与回显校验 | `apps/server/src/provider/WorkBuddyElicitation.ts` + `AnswerVerification.ts` | 100 次点击准确率 ≥99.5% |
| A6 | 注册 driver 与客户端定义 | `apps/server/src/provider/builtInDrivers.ts`、`packages/provider-core/src/client.ts` | 设置页可见 WorkBuddy |
| A7 | 写测试 | `WorkBuddyAdapterV2.test.ts`／`.testkit.ts` | 参照 `CodexAdapterV2.testkit.ts` |
| A8 | 上游同步检查 | `FORK_BASE.md` | `vp run check:changed` 通过 |

### 4.1 注册点示例（改动位置）

```typescript
// apps/server/src/provider/builtInDrivers.ts
import { WorkBuddyDriver, type WorkBuddyDriverEnv } from "@t3tools/provider-workbuddy/server";

export type BuiltInDriversEnv = ... | WorkBuddyDriverEnv;
export const BUILT_IN_DRIVERS = [ ..., WorkBuddyDriver, AcpRegistryDriver ];
```

---

## 五、验收清单

- [ ] 设置页能添加 WorkBuddy provider，显示正确图标与字段
- [ ] 创建团队会话，主理人＋成员可见
- [ ] 给成员发消息，`@成员名` 单播可用；成员完成自动唤醒
- [ ] 会话回放能在任务卡里打开
- [ ] 成员提问的选项以审批卡形式出现在 Desktop／Web／手机
- [ ] 选择回传后会话有回显；不一致进入 `needs_review`
- [ ] 重复点击不产生重复下发（幂等验证）
- [ ] 广播超过 5 人时自动降级单播并有提示
- [ ] 所有必选方法缺能力时明确返回不支持，不静默失败
- [ ] `vp run check:changed` 通过

---

## 六、待确认（不靠猜）

1. **WorkBuddy 对外集成方式**：本地文件（`~/.codebuddy/teams/...`）是否 stable？有没有官方 CLI／API 可创建团队、发消息、读回放？如果没有，A1 就是读本地文件＋写本地指令，属于非官方适配，要在方案里标风险。
2. **会话是否可恢复**：`canResumeAfterRestart` 需要实测，不能照抄 Codex 的行为。
3. **回滚能力**：`rollbackThread` 若 WorkBuddy 无原生支持，是返回不支持还是用平台 checkpoint 模拟？建议先返回不支持。
4. **`plan_approval_response` 的选项结构**：需要抓一条真实消息，确认字段与 `ProviderApprovalOption` 的对应关系。
5. **多订阅者**：`subscribeEvents?` 是否必须实现才能让第二个人观察同一线程——这决定 S2 多人协同的改动量。

---

## 七、当前阻塞

| 事项 | 状态 |
|---|---|
| GitHub fork | ❌ 连接器 403，需网页手动建；本地远端已预设 |
| 基线环境 | ⚠️ 需 Node 26.13.1＋Vite+＋`vp i`，尚未验证 |
| 第六节 5 个问题 | ⚠️ 需接上真实 WorkBuddy 后实测 |

> 建议顺序：先建 fork → 跑通基线 → 用 WorkBuddy 真机抓一次团队消息与回放 → 再动 A2 之后的代码。否则很可能写出对不上的接口。
