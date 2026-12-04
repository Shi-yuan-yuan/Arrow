# Agent 联调协作平台：MVP 技术规格

**版本**：v1.1　　**日期**：2026-12-02　　**基于**：v1.0《调研与方案设计》

> 本版把调研结论收敛为可开工的 P0 范围。部署形态按用户追问改为**纯桌面／本地优先**：所有组件跑在 Desktop，不依赖公有云；多人协作用「一台宿主机器＋局域网／Tailscale」实现。其余四项按最稳妥默认值处理并明确标注，等待确认。

---

## 一、决策台账

| 编号 | 决策点 | 结论 | 状态 |
|---|---|---|---|
| D1 | 部署形态 | **纯桌面／本地优先**。所有组件跑在 Desktop；一台作为宿主承载控制平面，其余节点经局域网或 Tailscale 接入；无公有云、无公开注册入口 | ✅ 已确认（原混合方案已废弃） |
| D2 | Trae 接入方式 | 接受用户自装本地 IDE／浏览器扩展作为 T2 适配器；无扩展时自动降级为「只读＋人工回传」 | ⚠️ 默认假设，待确认 |
| D3 | 主管 Agent | 平台自研可切换调度器，默认挂载 WorkBuddy 团队主理人；可替换为 Codex／自定义 | ⚠️ 默认假设，待确认 |
| D4 | 是否对外服务 | 不对外：仅本机或团队内网使用，因而无算法备案／安全评估义务；但仍按对外标准预留内容标识与审计能力 | ⚠️ 默认假设，待确认 |
| D5 | 科研平台边界 | 轻量版：实验记录＋轨迹分析＋资料库＋Fork 复现，不做完整科研管理系统 | ⚠️ 默认假设，待确认 |

**如果任一项判断错了，告诉我编号即可，我只改对应章节。**

---

## 二、纯桌面部署形态

### 2.1 先说清楚：纯桌面能不能满足全部诉求

| 诉求 | 纯单机 | 纯桌面＋宿主（推荐） | 公有云混合 |
|---|---|---|---|
| Agent 接入／状态镜像／选项回传 | ✅ | ✅ | ✅ |
| 同一台机器上多 Agent 协作 | ✅ | ✅ | ✅ |
| 多人实时协同（共编文档／任务板） | ❌ 无对端 | ✅ 局域网／Tailscale | ✅ |
| 移动端随时审批 | ❌ | ⚠️ 同内网或 Tailscale 方可 | ✅ |
| 数据不出内网 | ✅ | ✅ | ❌ |
| 运维成本 | 最低 | 低（一台常开机器） | 高 |

> 结论：**纯桌面能做，但「多人实时协同」必须有连接对象**。完全零服务器的 P2P 还需要一台信令机（哪怕极轻），所以工程上最省事的纯桌面形态就是「一台 Desktop 当宿主」。

### 2.2 两种运行模式

**模式 A：单机模式（P0 默认）**
所有能力在一台 Electron Desktop 内闭环：Agent 连接、事件库、中断服务、任务板、协作文档（本地多标签页）、审计。适合一个人先用起来，也是开发调试的默认形态。

**模式 B：宿主模式（P0 设计预留，P1 实现）**
团队里指定一台常开机器作为宿主，跑同一份 Desktop 但开启 `--host`；其余 Desktop 作为节点连接。宿主持有权威事件库、任务库、审计库与 Yjs room；节点本地只留副本与缓冲。

### 2.3 组件归属

| 能力 | 单机模式 | 宿主模式（节点／宿主） | 理由 |
|---|---|---|---|
| Agent 进程启动／stdio 连接 | 本机 | 节点本机 | Agent 必须访问本地仓库与凭据 |
| 文件读写、Shell、本地 MCP server | 本机 | 节点本机 | 沙箱与权限在用户机器上 |
| 选项捕获 | 本机 | 节点本机 | 数据源在本地 Agent 窗口 |
| 选项回传执行 | 本机 | 节点本机 | 必须回到本地 Agent 进程 |
| 事件归一化与缓冲 | 本机 SQLite | 节点 SQLite 缓冲 → 宿主权威库 | 断网先接住，恢复补传 |
| 中断卡、任务板、权限、审计 | 本机 | 宿主权威，节点只读镜像＋本地写缓冲 | 集中管控、防篡改 |
| 协作文档（Yjs） | 本机 | 宿主 Hocuspocus room，节点本地副本 | 离线可编辑，上线合并 |
| 密钥 | 系统钥匙串 | 各节点自己的钥匙串，宿主不存 | 双重授权，永不共享 |

### 2.4 拓扑（宿主模式）

```text
┌──────────────────── 团队成员机器（节点） ────────────────────┐
│  Electron Desktop                                            │
│   ├─ Agent Connector Daemon                                  │
│   │    ├─ WorkBuddy adapter（团队接口／任务／信箱）            │
│   │    ├─ Codex adapter（App Server JSON-RPC／stdio）          │
│   │    └─ Trae adapter（无障碍树／扩展 API）                   │
│   ├─ 本地事件缓冲（SQLite，append-only）                       │
│   ├─ 中断捕获器 → 上行到宿主                                   │
│   └─ 回传执行器 ← 订阅宿主下发的 answer                        │
└────────────┬─────────────────────────────────────────────────┘
             │ 局域网 mDNS 直连，或 Tailscale 虚拟内网
             │ WSS（游标＋ACK＋离线补传），无公网入口
┌────────────▼─────────────────────────────────────────────────┐
│  宿主 Desktop（同一安装包，开启 --host）                       │
│  事件网关｜中断服务｜任务服务｜协作服务｜权限｜审计｜通知        │
│  SQLite 权威库＋本地对象存储（rawRef 截图／DOM 快照）            │
│  Hocuspocus（Yjs room）＋嵌入式 Redis 或内存锁                  │
└────────────┬─────────────────────────────────────────────────┘
             │ 同一台机器上自渲染
┌────────────▼─────────────────────────────────────────────────┐
│  宿主 UI：会话流／中断收件箱／任务板／文档／回放                 │
│  节点 UI：同样功能；移动端 PWA 经 Tailscale 访问宿主（P1）      │
└──────────────────────────────────────────────────────────────┘
```

### 2.5 断网／宿主离线行为矩阵

| 场景 | 节点本地行为 | 宿主行为 | 恢复后 |
|---|---|---|---|
| Agent 运行中，与宿主断连 | 事件继续写本地 SQLite | 该节点标记 offline，卡片显示「等待同步」 | 按 seq 补传，去重合并 |
| 中断已捕获，与宿主断连 | 本地缓存候选，远端不可见 | 无卡片 | 补传后成卡；若已过期直接标 expired |
| 用户已答复，节点离线 | 答复本地落库，回传执行器等待 | answer 不可见 | 上线后执行回传＋回显校验 |
| Agent 崩溃 | 回传失败记录 | answer 标 `delivery_failed` | 重试一次，仍失败升级给人 |
| **宿主关机** | 全部节点自动切到单机模式，本地功能继续 | 权威库不可用 | 宿主上线后批量对账；冲突以宿主为准，本地副本保留为 `rawRef` |
| **节点与宿主时钟漂移** | 本地时间仅展示 | 宿主分配全局 seq | 时间不参与排序，避免漂移问题 |

> 关键原则：**断网时不允许假装成功**。所有未确认回传的卡片显示「待送达」而非「已完成」。

### 2.6 纯桌面带来的新增约束

- ⚠️ 宿主是单点：必须每日自动备份权威库到外部磁盘或 NAS，并提供一键迁移到另一台机器。
- ⚠️ 节点不在内网时无法协作：需要 Tailscale／WireGuard，用户要接受装一个 VPN 客户端。
- ⚠️ 移动端审批不再是「随时」：只能在同一内网或 Tailscale 下访问宿主 PWA。
- ⚠️ 宿主机器性能决定多人上限：建议 10 人以内；超过则考虑把宿主换成一台小主机（形态仍是「非公有云」）。

---

## 三、组件清单与服务边界

| 组件 | 运行位置 | 职责 | 技术建议 | P0 |
|---|---|---|---|---|
| `desktop-shell` | 每个节点 | Electron 主进程、托盘、Agent 生命周期、钥匙串、`--host` 开关 | Electron＋TypeScript | ✅ |
| `connector-daemon` | 每个节点 | 适配器注册、能力探测、协议转换、事件缓冲 | Node.js／Go，stdio JSON-RPC | ✅ |
| `trae-bridge` | 节点（用户自装） | 无障碍树／DOM 抽取选项，受控输入注入 | 浏览器扩展／IDE 插件 | ⚠️ 实验 |
| `event-gateway` | 宿主 | 统一事件入库、全局序号、SSE 推送、游标续传 | Node.js＋SQLite | ✅ |
| `interrupt-service` | 宿主 | 中断卡 CRUD、指派、TTL、幂等 answer、回执校验 | Node.js＋SQLite | ✅ |
| `task-service` | 宿主 | 任务状态机、派活、认领、租约、验收 | Node.js＋SQLite | ✅ |
| `collab-service` | 宿主 | Yjs room、awareness、评论、driver 锁 | Hocuspocus＋内存／嵌入式 Redis | ✅ |
| `auth-service` | 宿主 | 设备证书、RBAC/ABAC、授权链、scope 收敛 | mTLS 设备证书＋OPA | ✅ |
| `audit-service` | 宿主 | hash 链日志、脱敏、导出 | 独立 SQLite，仅追加 | ✅ |
| `notifier` | 宿主 | 桌面通知、超时升级、可选企业微信机器人 | 系统通知＋Webhook | ✅ |
| `desktop-ui` | 每个节点 | 会话流、中断收件箱、任务板、文档、回放 | React＋Tiptap＋Yjs | ✅ |
| `mobile-pwa` | 经 Tailscale | 查看、审批、推送 | PWA | P1 |
| `supervisor-agent` | 宿主 | 星型调度、任务拆解、汇总 | 可插拔，默认 WorkBuddy 主理人 | P1 |

> 单机模式下「宿主」组件全部内嵌在同一进程，通过本地回调调用，不启动网络服务。

---

## 四、节点—宿主同步协议

### 4.1 上行（节点 → 宿主）

```
POST /v1/events/batch
{
  "deviceId": "dev_xxx",
  "threadId": "thr_xxx",
  "events": [ 统一事件信封, ... ],
  "localSeqFrom": 1830,
  "localSeqTo": 1842,
  "idempotencyKey": "idem_xxx"
}
→ 200 { "acceptedSeqTo": 1842, "hostCursor": 9071 }
```

- 宿主按 `(deviceId, localSeq)` 去重；重复批次返回同样 `acceptedSeqTo`，不产生新事件。
- 宿主分配全局 `seq`，所有 UI 只认全局序号。
- 传输走 mTLS：每个节点一张设备证书，宿主签发；节点间不互信。

### 4.2 下行（宿主 → 节点）

```
GET /v1/events/stream?cursor=9071&threadId=thr_xxx   (SSE over WSS)
event: answer.delivery
data: { "interruptId": "int_xxx", "chosenId": "opt_b", "idempotencyKey": "idem_yyy" }
```

- 节点收到 `answer.delivery` → 执行回传 → 回写 `delivery.ack`／`delivery.failed`。
- 断线重连从 `cursor` 续传；宿主保留 30 天事件窗口，超出则强制拉快照。
- 快照与 `rawRef` 对象存宿主本地磁盘，随备份一起走。

### 4.3 离线队列

- SQLite 表 `pending_events`：`seq`、`payload`、`syncedAt`、`retryCount`。
- 最多重试 5 次，指数退避；第 5 次失败进入「需人工介入」并在节点显式提示。
- 队列上限 10000 条，超出后停止接收新事件并告警。
- 宿主离线超过 24 h：节点提示「当前为单机模式，宿主上线后需对账」，并提供手动导出按钮。

---

## 五、适配器接口契约

所有适配器实现同一接口，差异只在内部：

```typescript
interface AgentAdapter {
  readonly id: string;
  readonly vendor: 'workbuddy' | 'codex' | 'trae' | 'custom';
  readonly tier: 1 | 2 | 3;

  probe(): Promise<CapabilitySet>;          // 能力探测，不靠版本号猜
  connect(): Promise<void>;
  listThreads(): Promise<ThreadRef[]>;
  attach(threadId: string): Promise<void>;
  onEvent(cb: (e: VendorEvent) => void): void;

  raiseInterrupt?(e: InterruptEnvelope): Promise<DeliveryReceipt>;
  deliverAnswer?(i: InterruptEnvelope, a: Answer): Promise<DeliveryReceipt>;
  verifyEcho?(receipt: DeliveryReceipt): Promise<boolean>;

  snapshot(threadId: string): Promise<StateSnapshot>;
  disconnect(): Promise<void>;
}

interface CapabilitySet {
  streaming: boolean;
  threadResume: boolean;
  serverInitiatedRequest: boolean;
  elicitation: 'form' | 'url' | null;
  interruptSchema: boolean;
  fileLease: boolean;
}
```

**降级规则**：`serverInitiatedRequest === false` 且 `elicitation === null` → 降到 T2；T2 探测失败 → 降到只读模式，UI 明确标注「此 Agent 仅支持查看」。

### 5.1 Codex 适配器（P0 首选验证对象）

1. 启动 `codex app-server` 子进程，stdio JSON-RPC 2.0。
2. 调 `initialize` 与 schema 发现，确认 thread 生命周期与审批回调方法名。
3. `thread/start` ↔ 平台 `threadId` 映射入库。
4. 监听通知流 → 转统一事件；收到 server-initiated approval → 生成 `InterruptEnvelope`。
5. 用户答复 → 发 `correlationId` 对应回应 → 等审批结果通知 → `verifyEcho` 检查 transcript 中出现该选项。
6. 断线重连用 `thread/resume`，不新建 thread。

### 5.2 WorkBuddy 适配器

1. 用团队能力创建主理人＋成员，任务列表与信箱映射到平台 `task-service`。
2. 成员消息类型：`message`／`broadcast`／`shutdown_request`／`plan_approval_response`。
3. 会话回放直接取 WorkBuddy 的任务卡回放，作为 `rawRef` 挂到平台事件。
4. 广播按人数计费，超过 5 人默认改单播并提示。

### 5.3 Trae 适配器（实验性）

1. 扩展读取无障碍树，定位提问文本＋选项按钮组；要求**问题和按钮同时出现**且按钮数 ≥2。
2. 生成 `confidence`；低于 0.8 的候选不自动成卡，进入人工确认队列。
3. 回传优先走扩展提供的受控输入 API；无 API 时用剪贴板＋模拟点击，标注「半自动」。
4. 每次回传前记录页面 DOM 指纹／截图到 `rawRef`，失败时可直接复核。
5. 扩展版本与 Trae 版本做兼容矩阵；不匹配时自动降级只读。

---

## 六、中断服务详细设计

### 6.1 状态机

```text
pending → answered → verified
    │        │          └→ mismatch → needs_review
    │        └→ delivery_failed → retry → escalated
    └→ expired → escalated → answered_by_backup
```

### 6.2 数据模型（关键字段）

| 表 | 关键字段 | 约束 |
|---|---|---|
| `interrupt` | id, thread_id, task_id, agent_id, question, options(jsonb), response_schema, source, confidence, expires_at, assignee, status | `expires_at` 必填；默认 TTL 4 h |
| `answer` | id, interrupt_id, chosen_id, raw_value, answered_by, idempotency_key, created_at | `(interrupt_id, idempotency_key)` 唯一 |
| `delivery` | id, answer_id, adapter_tier, receipt, echo_verified, retry_count, created_at | 一条 answer 可有多条 delivery（重试） |
| `escalation` | id, interrupt_id, from_user, to_user, reason, created_at | 每次升级留痕 |

### 6.3 API

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/v1/interrupts` | 适配器上报新中断 |
| GET | `/v1/interrupts?assignee=me&status=pending` | 收件箱 |
| POST | `/v1/interrupts/{id}/assign` | 改派 |
| POST | `/v1/interrupts/{id}/answer` | 用户答复（幂等） |
| POST | `/v1/interrupts/{id}/escalate` | 超时升级 |
| POST | `/v1/delivery/{id}/ack` | 节点确认回传成功 |
| POST | `/v1/delivery/{id}/fail` | 节点确认回传失败 |

---

## 七、多人协同与权限落地

- **Yjs room 粒度**：一个项目一个 doc room，一个 thread 一个 presence room；任务卡评论用独立 Y.Map。
- **driver 锁**：宿主内存／嵌入式 Redis key `driver:{threadId}`，TTL 30 min＋心跳续期；移交时先释放再加锁，写入事件日志。宿主离线时退化为本地锁，恢复后按事件序号裁决。
- **权限检查点**：事件入库前、中断答复前、任务派发前、文档写入前、审计导出前，共 5 处强制校验。
- **设备身份**：节点用宿主签发的 mTLS 设备证书；用户身份叠加在设备之上，换电脑要重新授权。
- **Agent 不得代答**：`answer.answered_by` 必须解析到真实用户 ID；Agent 发起的答复一律拒绝并记录 suspicious 事件。
- **密钥隔离**：各节点用系统钥匙串；宿主只存引用 ID；事件入库前跑脱敏扫描（正则＋熵检测）。

---

## 八、P0 实施计划（建议 4～6 周）

| 周次 | 目标 | 产出 | 验收 |
|---|---|---|---|
| W1 | 地基（单机） | 统一事件信封、InterruptEnvelope、本地 SQLite 事件库、单机全链路 | 事件不重不丢，本地回放可用 |
| W2 | Codex 闭环 | Codex App Server 适配器、中断收件箱、回传＋回显校验 | 100 次选项点击准确率 ≥99.5% |
| W3 | 宿主模式 | mTLS 设备证书、节点—宿主同步、全局序号、离线补传 | 断网 30 s 重连无重复副作用 |
| W4 | 协同最小集 | Yjs 文档、presence、driver 锁、任务板 | 两人同时工作无冲突 |
| W5 | WorkBuddy 接入 | 团队／任务／信箱映射、会话回放 | 任务卡可回放真实会话 |
| W6 | 加固与验收 | 超时升级、风险分级、Trae T2 原型、备份恢复、全量测试 | 通过下方验收清单 |

**P1 再做**：Trae T2 正式版、移动端 PWA、主管 Agent 调度器、科研轨迹分析。

---

## 九、验收清单（P0 必跑）

- [ ] 选项 A／B／C 三选一连续 100 次，回传与回显一致率 ≥99.5%
- [ ] 断网 30 s 后重连，事件序号连续、无重复、无缺失
- [ ] 宿主关机再上线，节点单机期间的数据完整对账，无覆盖丢失
- [ ] 中断超时 4 h 自动升级给备份人，原卡片保留原始选项
- [ ] 两个 Agent 同时认领同一文件，第二个被明确拒绝
- [ ] 用户点 A 但 Agent 回显 B，卡片进入 `needs_review` 且保留证据
- [ ] Agent 尝试代答被拒绝，生成 suspicious 审计事件
- [ ] 密钥不出现在事件库、文档库、审计日志
- [ ] 宿主权威库备份后可在另一台机器一键恢复
- [ ] 全量事件可按 `rawRef` 重放，适配层升级后重新解释不报错

---

## 十、开放风险

| 风险 | 影响 | 处理 |
|---|---|---|
| 宿主单点故障 | 全员协作停摆 | 每日自动备份＋一键迁移；节点可切单机模式继续工作 |
| 节点不在内网 | 无法协作与远程审批 | 强制 Tailscale／WireGuard；UI 明确提示当前网络状态 |
| D2 若不接受自装扩展，Trae 只能做只读 | 核心诉求「回传」在 Trae 上落空 | 改走官方 API，或只保留 Codex／WorkBuddy 闭环 |
| Codex App Server 方法名随版本变化 | 适配器频繁失效 | 只按 schema 探测启能力，版本字符串仅作日志 |
| 设备证书管理复杂 | 新成员接入门槛高 | 宿主提供一次性配对码，扫码签发证书 |
| 本地 SQLite 缓冲被清理 | 事件丢失 | 提示不要清理应用数据目录；提供手动导出 |
| 将来若改为对外服务 | 合规义务骤增 | P0 就在事件信封留 `sensitive` 与标识字段，审计字段一次到位 |

---

**下一步**：确认 D2～D5（或直接说「按默认」），我即可进入 P0 的 W1 地基实现，产出事件信封 schema、SQLite 迁移与单机全链路骨架。
