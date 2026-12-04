# Agent 联调协作平台：基于 T3 Code 二次开发

**版本**：v1.2　　**日期**：2026-12-02　　**基于**：v1.0 调研、v1.1 MVP 技术规格（自研方案，已被本版替代）

> **方案变更**：不再从零实现控制平面。以 T3 Code（MIT）为底座，只做差异化三块——WorkBuddy／Trae 适配器、多人协同与治理层、文档／任务／科研平台。v1.1 里的 W1～W3（事件信封、SQLite 库、节点—宿主同步）由 T3 Code 现成能力覆盖，直接砍掉。

---

## 一、决策台账

| 编号 | 决策点       | 结论                                                                      | 状态           |
| -- | --------- | ----------------------------------------------------------------------- | ------------ |
| D1 | 部署形态      | 纯桌面／本地优先：所有组件跑在 Desktop；一台作宿主，其余经局域网／Tailscale 接入                       | ✅ 已确认        |
| D2 | Trae 接入方式 | 接受用户自装本地 IDE／浏览器扩展作为 T2 适配器；无扩展时降级只读                                    | ⚠️ 默认假设      |
| D3 | 主管 Agent  | 平台自研可切换调度器，默认挂 WorkBuddy 主理人                                            | ⚠️ 默认假设      |
| D4 | 是否对外服务    | 不对外，仅本机／团队内网；按对外标准预留标识与审计字段                                             | ⚠️ 默认假设      |
| D5 | 科研平台边界    | 轻量版：实验记录＋轨迹分析＋资料库＋Fork 复现                                               | ⚠️ 默认假设      |
| D6 | 技术底座      | **T3 Code fork**，MIT 源码可改可分发；商标与品牌必须替换                                  | ✅ 本版新增       |
| D7 | 远端仓库      | 本地 `origin` 已指向 `Shi-yuan-yuan/t3code`，`upstream` 指向 `pingdotgg/t3code` | ⚠️ fork 尚未创建 |

### 当前阻塞项

| 事项            | 状态                                                                 | 处理                                        |
| ------------- | ------------------------------------------------------------------ | ----------------------------------------- |
| GitHub 建 fork | ❌ 连接器返回 403「Resource not accessible by integration」                | 需要你在网页上点 Fork，或给连接器授予仓库创建权限；**不要反复重试连接器** |
| 本地源码          | ✅ 已落地 `D:/多agent联调应用/t3code-fork`，commit `ca36afa`，33935 文件／631 MB | 已就绪                                       |
| 工具链           | ⚠️ 需 Node 26.13.1＋pnpm 12.14.0；官方用 Vite+ 的 `vp` 锁定                 | 见第六节                                      |

---

## 二、T3 Code 已覆盖的能力（可直接省掉的自研量）

| 我们的模块       | T3 Code 现成实现                                                                                                 | 代码位置                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Agent 接入网关  | provider adapter 体系；已支持 Claude Code、Codex、Cursor、OpenCode、Grok Build、Antigravity、Kiro、Pi、Muse Code、fx、任意 ACP | `packages/provider-core`、`packages/provider-acp`、`packages/effect-codex-app-server`                 |
| 会话状态镜像      | 事件溯源＋投影；Orchestrator 只做决策不做 I／O，EventSink 在一个事务里落事件／投影／回执／outbox                                             | `apps/server/src/orchestration-v2/Orchestrator.ts`、`EventSink.ts`、`EventStore.ts`、`EffectWorker.ts` |
| 中断与选项回传     | 权限模式（Supervised／Auto-accept／Auto／Full access）；审批请求集中到界面；手机端审批                                                | `apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts`、`docs/user/permission-modes.md`  |
| 多人实时同步的基础设施 | 一个 server 多客户端（Desktop／Web／移动），认证 RPC，reconnect／多环境统一                                                        | `packages/contracts`、`packages/client-runtime`                                                      |
| 本地部署＋远程接入   | server 跑在本机；LAN／Tailscale／T3 Connect；SQLite 状态                                                               | `packages/tailscale`、`docs/user/remote-access.md`                                                   |
| 文件冲突隔离      | 每线程独立 Git worktree；checkpoint 隐藏 Git ref；回滚前校验会话能否一起回退                                                       | `apps/server/src/orchestration-v2/Checkpoint*.ts`                                                   |
| 跨 Agent 交接  | 对话中途把任务从 Claude 交给 Codex；subagent 并行＋Lineage                                                                 | `ContextHandoff*.ts`、`Delegated*.ts`                                                                |
| 手机端         | iOS／Android App，配对码或 T3 Connect                                                                              | `apps/mobile`                                                                                       |

> **结论**：v1.1 的 W1～W3 全部不用写了。省下的工作量转投到下面三块差异化。

---

## 三、差异化改造清单

### 工作流 A：WorkBuddy／Trae 适配器（最高优先级）

| 步骤 | 动作                                                                                                                             | 落点                                                               |
| -- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| A1 | 读 `packages/provider-core` 的接口与能力声明，确认新增 provider 需要实现哪些方法                                                                     | `packages/provider-core/src`                                     |
| A2 | 新建 `packages/provider-workbuddy`：复用 WorkBuddy 团队／共享任务／信箱／会话回放；消息类型映射 message／broadcast／shutdown_request／plan_approval_response | 新包                                                               |
| A3 | 新建 `packages/provider-trae`：一条走 ACP（若 Trae 暴露），一条走本地扩展读无障碍树；`confidence < 0.8` 进人工确认                                           | 新包＋`trae-bridge` 扩展                                              |
| A4 | 能力探测按 schema，不靠版本号；不支持主动请求输入时降级只读                                                                                              | 沿用 `CapabilitySet` 思路                                            |
| A5 | 回传必须做**会话回显校验**：点 A 但 Agent 收到 B → `needs_review`，保留原始证据                                                                       | 扩展 `DelegatedTaskQuestionReactor.ts` 或新增 `AnswerVerification.ts` |
| A6 | 验收：100 次选项点击回传准确 ≥99.5%；Trae 扩展版本不兼容时自动降级只读                                                                                    | 新增测试文件                                                           |

**为什么这是最高优先级**：T3 Code 支持 10 个 Agent，唯独没有 WorkBuddy 和 Trae，而这两个正是你的目标。

### 工作流 B：多人协同与治理层（第二优先）

| 步骤 | 动作                                                   | 落点                                     |
| -- | ---------------------------------------------------- | -------------------------------------- |
| B1 | 增加「项目／空间」概念：多个用户共享线程、任务板、文档；T3 Code 原本是单人控制自己的 Agent | 新 package `packages/collab-space`      |
| B2 | driver 锁：同一 Agent 线程同时只有一个驱动人，其他人观察；移交需显式并带未决中断清单    | server projection＋Redis／内存锁            |
| B3 | 主管 Agent 星型编排：主管→干事；干事之间不许直连；委派深度上限 3                | 扩展 `apps/server/src/orchestration-v2/` |
| B4 | 文件租约：写前认领，冲突直接拒绝，不靠 worktree 完全隔离（跨 Agent 共享文件时仍需）   | 新 `FileLeaseService.ts`                |
| B5 | 治理层：原始委托人贯穿授权链、scope 单调收敛、异议保留、多数裁决、防篡改审计日志          | 新 `packages/governance`＋审计表            |
| B6 | Agent 不得代答：`answered_by` 必须解析到真人；违规记 suspicious 事件   | 扩展中断服务                                 |
| B7 | 权限检查点：事件入库前／答复前／派活前／文档写入前／审计导出前                      | 复用现有 environment auth                  |

> ⚠️ 注意：Cursor Projects 的经验是**只共享任务板和 Context store，不做实时共编**。我们做共编，就意味着要自己承担冲突仲裁与错误传播的代价，治理层不能省。

### 工作流 C：文档／任务／科研平台（第三优先）

| 步骤 | 动作                                                          | 落点                        |
| -- | ----------------------------------------------------------- | ------------------------- |
| C1 | 协作文档：Yjs＋Hocuspocus room，Tiptap 编辑器；与线程／任务双向关联              | 新 package `packages/docs` |
| C2 | 任务板：状态机、看板、依赖、负责人、验收；Agent 结果须人工验收才算完成                      | 新 `packages/tasks`        |
| C3 | 知识库：文档分段、来源引用、检索；Agent 写入自动加生成内容标识                          | 新 `packages/knowledge`    |
| C4 | 学习科研轻量版：trajectory 入库、实验记录关联模型／提示词／数据集／种子、从任意节点 Fork 复现、资料库 | 新 `packages/research`     |
| C5 | 移动端审批复用 T3 Code 现有 App 能力，只在 UI 增加文档／任务入口                   | `apps/mobile`（改动最小）       |

---

## 四、版本策略与上游同步（新增，必须提前定）

T3 Code 迭代很快（2026-11 一个月内 0.1.13 等多次发布，nightly 每天构建），fork 后必须防「改不回去」。

| 规则   | 做法                                                                    |
| ---- | --------------------------------------------------------------------- |
| 分支结构 | `main` 只跟上游；`feature/*` 做我们的改造；`product` 作为我们自己的集成分支                  |
| 同步频率 | 每两周 `git fetch upstream && git rebase upstream/main feature/*`，冲突逐个解决 |
| 禁止事项 | ❌ 不在 `main` 上直接改代码；❌ 不把上游 main 强推到我们的分支                               |
| 上游优先 | 上游修了 bug 的功能（事件／权限／worktree）我们只跟不重写；只在差异化文件上保留自己的改动                   |
| 版本锁定 | 每次同步记录上游 commit SHA 到 `FORK_BASE.md`，便于复现与回滚                          |
| 升级前  | 跑 `vp run check:changed` 与全量验收清单，再合并                                  |

**冲突高风险文件**：`packages/contracts`（线协议）、`apps/server/src/orchestration-v2/`、客户端 UI。改这些地方要写清注释标记我们的改动段落。

---

## 五、合规与品牌

| 事项      | 要求                                                                                  |
| ------- | ----------------------------------------------------------------------------------- |
| MIT 许可  | 源码可改、可内部用、可再分发；保留 LICENSE 与版权声明                                                     |
| 商标（硬约束） | MIT **不覆盖** T3 Code 名称／Logo／图标；对外 fork／分发／上架必须换成自己的品牌，并明确声明非官方、无关联；见 `TRADEMARK.md` |
| 遥测      | 启动前设 `T3CODE_TELEMETRY_ENABLED=false` 或 `DO_NOT_TRACK=1`；`DO_NOT_TRACK` 优先          |
| 独立开关    | 「Publish agent activity」会把项目／线程标题发给 T3 Connect 用于手机通知，须单独关闭                         |
| 诊断上报    | 可 `T3CODE_OTEL_SDK_DISABLED`／`OTEL_SDK_DISABLED` 关掉；也可改指向本地 OTLP 接收端                |
| 数据边界    | 内网部署下禁止启用 T3 Connect；只用 LAN／Tailscale                                               |

---

## 六、修订后的实施计划

| 阶段          | 周期    | 内容                                                                                                  | 完成判据                            |
| ----------- | ----- | --------------------------------------------------------------------------------------------------- | ------------------------------- |
| **S0 基线**   | 1 周   | 建 GitHub fork、装 Node 26.13.1＋pnpm 12.14.0＋Vite+、装 `vp i`、`vp run dev` 跑通、关遥测、建立分支结构与 `FORK_BASE.md` | 本地能开 Web／桌面，线程可跑一个 Codex 任务     |
| **S1 适配器**  | 3～4 周 | WorkBuddy 适配器＋Codex 回显校验加固；Trae T2 原型                                                               | WorkBuddy 全功能；100 次回传准确率 ≥99.5% |
| **S2 协同治理** | 4～6 周 | 空间／任务板／driver 锁／主管 Agent／文件租约／治理审计                                                                  | 两人同时工作无冲突；异议与授权链可查              |
| **S3 平台化**  | 4～6 周 | 协作文档、知识库、科研轻量版、移动端入口                                                                                | 一次多人＋多 Agent 任务可完整复现            |
| **S4 长期**   | 持续    | 上游同步、Trae 正式适配、稳定性加固                                                                                | 每两周同步一次，验收清单全绿                  |

### 环境准备命令

```bash
# 1. 安装 Vite+（提供固定 Node 版本）
curl -fsSL https://vite.plus | bash
# Windows PowerShell: irm https://vite.plus/ps1 | iex

# 2. 进入仓库安装依赖
cd D:/多agent联调应用/t3code-fork
vp i

# 3. 启动（server + web）
vp run dev
# 桌面端: vp run dev:desktop
# 经 Tailscale 共享: vp run dev --share
```

> 注意：开发实例状态默认在 `~/.t3/dev`，**不要**指向 `~/.t3/userdata`。Windows 下 VS Code 建议通过 WSL 打开工作区以获得 tsgo 支持。

---

## 七、验收清单（修订版）

- [ ] 本地 fork 能 `vp run dev` 跑通，且遥测确认关闭（抓包／日志无 `ingest.t3.codes`）
- [ ] WorkBuddy 线程创建、任务派发、信箱通信、会话回放均可用
- [ ] 选项 A／B／C 连续 100 次，回传与回显一致率 ≥99.5%
- [ ] 回显不一致时卡片进 `needs_review`，原始证据可查
- [ ] Trae 扩展版本不匹配时自动降级只读，UI 有明确提示
- [ ] 两人同时打开同一线程，第二人只能观察；移交后未决中断清单完整交接
- [ ] 两个 Agent 认领同一文件，第二个被明确拒绝
- [ ] Agent 代答被拒，生成 suspicious 审计事件
- [ ] 异议保留、授权链可回溯、scope 不可放大
- [ ] 上游同步一次（记录 SHA），`check:changed` 与验收清单全绿
- [ ] 对外分发场景下品牌已替换、非官方声明已加

---

## 八、风险表

| 风险                  | 等级 | 缓解                                  |
| ------------------- | -- | ----------------------------------- |
| 上游迭代快，fork 落后导致合并冲突 | 高  | 两周同步节奏；差异化改动集中在新 package；禁止改 main   |
| GitHub 连接器无建仓权限     | 中  | 用户网页手动 Fork；本地远端已预设，建好即可 push       |
| Trae 无官方协议，T2 扩展易失效 | 高  | 能力探测＋兼容矩阵＋自动降级只读；保留 DOM／截图证据        |
| T3 Code 默认权限偏宽      | 高  | 新线程统一 Supervised；不可逆操作强制人审；实测权限模式行为 |
| 遥测／手机通知外发           | 高  | 三层开关全关；内网禁用 T3 Connect；抓包验证         |
| 多人共编的错误传播           | 中  | 共享记忆写入白名单＋来源追踪＋失效机制                 |
| 商标侵权                | 高  | 任何对外交付前完成品牌替换与非官方声明                 |
| 内容标识合规              | 中  | 文档／知识库写入时打标识字段；预留导出标识               |

---

## 九、下一步（按顺序）

1. **你**：在 GitHub 网页打开 `https://github.com/pingdotgg/t3code` 点 Fork（或给连接器仓库创建权限）。fork 名保持 `t3code`，本地远端已按此配置。
2. **你**：装 Vite+ 并跑 `vp i && vp run dev`，确认基线可用；告诉我是否成功。
3. **我**：基于跑通的基线进入 S1，先写 WorkBuddy 适配器文档与接口对照表，再落代码。

> 如果第 2 步跑不起来，把报错贴给我，我先解决环境问题再动代码。
