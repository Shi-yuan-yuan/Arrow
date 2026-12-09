# Arrow 协作台 · 应用架构

> 代码基线：`app/`（2026-12-06）
> 服务端 `server.mjs` 5,709 行 / 前端 `public/app.js` 3,868 行 / 总计约 9,600 行
> 依赖：**零**（只用 Node 内置模块），无构建步骤

---

## 1. 一句话架构

一个 **单进程 Node 服务** 同时承担四件事：HTTP 静态托管、REST API、SSE 实时推送、ACP 子进程编排。
浏览器是唯一客户端，通过 REST 读写状态、通过 SSE 感知变更、通过 WebSocket 接纳远端 Agent。

```
┌──────────────────────────────────────────────────────────────┐
│                         浏览器（唯一客户端）                    │
│  public/app.js   对话 / 项目 / 计划 / 资产 / Agent 看板          │
│  public/settings.js  设置面板（模型 / 存储 / 主机）              │
└───────┬──────────────────────────┬───────────────────────────┘
        │ REST (fetch)             │ SSE /api/events
        │                          │
┌───────▼──────────────────────────▼───────────────────────────┐
│                    server.mjs（单进程 :4930）                   │
│                                                              │
│  路由层 ── 鉴权 ── 业务函数 ── 状态内存(db)                     │
│                                    │                         │
│                    ┌───────────────┼───────────────┐          │
│                    ▼               ▼               ▼          │
│              ACP 编排器        Git/Worktree      对象存储       │
│           (子进程管理)        (并行隔离)      (blob-storage)   │
└───────┬──────────────────────────┬───────────────────────────┘
        │ stdio JSON-RPC           │ git CLI           │ 文件/云
        ▼                          ▼                   ▼
┌──────────────┐          ┌──────────────┐    ┌──────────────┐
│ CodeBuddy    │          │ 项目仓库      │    │ 本地 / 工作区  │
│ Codex        │          │ + worktrees  │    │ Supabase     │
│ Trae         │          └──────────────┘    │ Storage      │
│ 自定义 API    │                              └──────────────┘
└──────────────┘
```

---

## 2. 文件构成

| 文件 | 行数 | 职责 |
|---|---|---|
| `server.mjs` | 5,709 | **全部后端**：数据、鉴权、路由、ACP、Git、资产、网关 |
| `public/app.js` | 3,868 | 主界面：对话、项目、任务、资产、Agent 设置 |
| `public/settings.js` | — | 设置面板：模型、存储、主机模式 |
| `public/styles.css` / `ui-polish.css` / `settings.css` | — | 三套样式，分层叠加 |
| `storage.mjs` | 62 | 状态存储抽象（本地文件 / Supabase 单文档） |
| `blob-storage.mjs` | — | 对象存储抽象（本地 / Supabase Storage / S3 预留） |
| `remote-agents.mjs` | — | 远端 Agent WebSocket 接入层 |
| `model-catalog.json` | — | 旧的模型清单（现已改为运行时探测） |

**设计取向：** 后端全部塞在一个文件里，按 `// ---------- 分区 ----------` 注释切成 20 个逻辑模块。好处是定位快（今天修的 5 个 bug 都在半小时内改完），代价是文件已近 6,000 行。

---

## 3. 服务端模块分区

`server.mjs` 内的 20 个分区（行号为分区起始）：

| 分区 | 起始行 | 职责 |
|---|---|---|
| 数据 | 87 | `db` 结构、迁移、种子、`save()` |
| 身份与跨机 | 596 | 配对码、局域网发现、设备列表 |
| 账号与会话 | 635 | Cookie 会话、登录注册、云端账号 |
| 实时推送 | 803 | `broadcast()` / `pushTo()` / SSE 客户端集合 |
| 工具 | 835 | 通用小函数 |
| 演示助手 | 1064 | 不接 CLI 的内置演示链路 |
| @ 提及与主 Agent 派发 | 1173 | `dispatchAgentMentions()`、三跳限制 |
| Codex CLI | 1628 | 走本机 `codex` 命令的专用通道 |
| 自定义模型 | 1843 | OpenAI 兼容 API 直连（`api:` 前缀） |
| 对外网关 | 2178 | 把本平台当成一个 Agent 被外部调用 |
| 团队助手 | 2208 | 团队群 @ 时出面 |
| 项目工作区 | 2656 | 每个项目的文件根目录 |
| 资产 | 2677 | 产物落到 `assets/<文件夹>` + blob |
| worktree 并行 | 2842 | 每 Agent 一个独立 git 检出 |
| **ACP 会话** | 2956 | **核心**：子进程、权限、update、fs 代理 |
| CodeBuddy 模型 | 3100 | 从 `--help` 实时探测官方清单 |
| 助手登录 | 3693 | pty 驱动 CLI 登录并抓授权链接 |
| 助手体检 | 3905 | 扫描本机可用 CLI |
| 路由 | 4156 | 全部 HTTP 端点（约 34 个） |
| 远端 Agent | 5558 | 别人机器的 Agent 反向连入 |

---

## 4. 数据模型

### 4.1 顶层 `db.json`

```jsonc
{
  "version": 1,
  "agents":       [],   // 全局 Agent 档案（名字、身份、能力、模型）
  "llm":          {},   // 遗留字段
  "models":       {},   // { codebuddy: "model-id" } 按助手记默认模型
  "customModels": [],   // 自定义 OpenAI 兼容 API（含 Key）
  "settings":     {},   // 工作目录等
  "gateway":      {},   // 对外网关 token
  "me":           {},   // 本机主人身份
  "net":          {},   // 配对码、设备
  "people":       [],   // 协作成员
  "acpSessions":  {},   // ACP 会话缓存：sessionKey → {sessionId, model, transcript}
  "projects":     [],   // 项目
  "accounts":     []    // 登录账号
}
```

### 4.2 项目对象

```jsonc
{
  "id": "p_xxx",
  "name": "白洋淀水草治理调研",
  "goal": "...",
  "askBeforeRun": false,
  "config": {                    // 5 类配置
    "instructions": [],          // 项目约定
    "connectors": [],            // 外部连接
    "experts": [],               // 专家角色
    "skills": [],                // 技能
    "schedules": []              // 日程
  },
  "members":      [],            // 参与人
  "assistants":   [],            // 接入的 Agent
  "flow":         "planned",
  "tasks":        [],            // 任务派发
  "files":        [],            // 产物清单
  "messages":     [],            // 对话流（上限 400 条）
  "announcements":[],
  "assetFolders": []
}
```

### 4.3 消息类型

| `kind` | 含义 | 关键字段 |
|---|---|---|
| `text` | 普通对话 | `author` `role` `text` |
| `run` | 一次执行（进行中） | `title` `lines` `stopped` `sessionKey` |
| `result` | 执行结果 | `files` `minutes` `text` |
| `question` | **审批卡** | `options` `answer` `acpRequestId` `command` `effects` |

`question` 是 ACP `session/request_permission` 的落地面，`acpRequestId: true` 表示这是真正的协议请求，不是普通选择题。

---

## 5. 核心链路：一句话到 Agent 执行

以「用户在项目里 @ 某个助手」为例，实际调用顺序：

```
① 浏览器 POST /api/projects/:id/messages
      ↓
② postMessage()  写入 project.messages（上限 400 条）
      ↓
③ broadcast()    SSE 推 {type:"state"}，所有客户端整包重拉
      ↓
④ queueMicrotask(dispatchAgentMentions)
      ↓
⑤ scheduleRealReply()  按 instanceId 分三条路：
      · codebuddy / trae  → openAcpSession()  ACP 子进程
      · codex             → scheduleCodexReply()  本机 CLI
      · api:xxx           → customChat()  HTTP 直连
      ↓
⑥ client.send("session/new") → session/prompt
      ↓
⑦ 子进程回 session/update：
      · agent_message_chunk   → client.onText()  → 追加到 run.lines
      · tool_call(_update)    → client.onTool()  → 追加步骤
      · session/request_permission → 生成 question 卡片，等用户
      ↓
⑧ 用户点选项 → POST /answers → applyAnswer()
      ↓
⑨ client.answerPermission(optionId) → 写 stdin 回 ACP
      ↓
⑩ session/prompt 返回 → run 卡片转 result
```

**与 T3 Code 的差别：** 我们跳过了「命令 → 事件 → 投影 → Outbox」四层，直接改内存状态再广播信号。省掉了复杂度，也省掉了事务与可重放。

---

## 6. ACP 编排层（核心）

### 6.1 会话缓存

```js
const cacheKey = sessionKeyFor(instanceId, workspaceDir, scope);
// → "codebuddy::D:\...\workspaces\p_xxx::a_xxx"

db.acpSessions[cacheKey] = { sessionId, model, transcript }
```

同一「助手 + 工作区 + 作用域」复用同一个子进程，避免每次对话都重启 CLI。

### 6.2 子进程协议

```js
client.send(method, params)   // 带自增 id，返回 Promise
client.notify(method, params) // 无 id 通知
```

传输是 **NDJSON over stdio**：按 `\n` 切行，残留进 `buffer`。

### 6.3 能力声明

```js
initialize → {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: true, writeTextFile: true }
  }
}
```

**当前只声明了 `fs`，没有 `terminal`**（见补齐清单 P2-2）。

### 6.4 权限双通道

这是最容易出错的地方，今天刚修过：

```js
// 通道 A：把结果写回协议
client.writePermission = (outcome) => {
  stdin.write({ jsonrpc:"2.0", id: requestId, result:{ outcome } });
  client.writePermission = null;
  // ⚠️ 绝不能在这里清 answerPermission
};

// 通道 B：接用户点选
client.answerPermission = (optionId) => { resolve({ outcome:"selected", optionId }); };
```

`onPermission` 一返回就会立刻调 A 通道（默认 `cancelled`），如果 A 顺手把 B 清掉，用户晚点再点就没入口了——**UI 显示「已拍板」，助手却一直等**。这个 bug 之前让助手卡死了 2 分钟。

### 6.5 选项 kind 归一化

不同 CLI 传的形状不一样：

```js
// CodeBuddy
{ kind: "allow_always", name: "Always Allow" }
// Trae
{ name: "allow_always" }          // 把 kind 塞进 name
```

代码里做了反推：

```js
const kindFromName = name.replace(/\s+/g,"_")
                         .replace(/([a-z])([A-Z])/g,"$1_$2").toLowerCase();
const kind = rawKind || (PERMISSION_OPTION_TEXT[kindFromName] ? kindFromName : "");
```

---

## 7. Worktree 并行隔离

每个 Agent 在独立 git 检出里干活，互不覆盖：

```
data/workspaces/p_xxx/
├── repo/                 ← 主仓库（git init -b main）
└── worktrees/
    ├── a_5fb60070/       ← Agent A 的检出
    └── a_2c3db600/       ← Agent B 的检出
```

三个操作：

| 函数 | 作用 |
|---|---|
| `agentWorktree(projectId, agentId)` | 创建独立检出 |
| `mergeAgentWorktree(projectId, agentId)` | 合并回主仓 |
| `discardAgentWorktree(projectId, agentId)` | 丢弃 |

**缺的一环：** 合并前没有 diff 视图，用户只能「合」或「扔」（见补齐清单 P1-3）。

---

## 8. 存储层

### 8.1 状态存储 `storage.mjs`

62 行，两个实现：

| 模式 | 触发条件 | 行为 |
|---|---|---|
| `file` | 默认 | 读写 `data/db.json` |
| `supabase` | 配了 `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` | 单文档读写（`id=main`） |

**关键特征：整包覆盖。** 每次 `save()` 都把整个 `db.json` 序列化成一个 JSON 字段写入。

```js
async save(doc) {
  await fetch(`${base}?on_conflict=id`, {
    body: JSON.stringify({ id: "main", doc, updated_at: ... }),
  });
}
```

这是当前最隐蔽的风险：两人同时操作时后写者抹掉先写者（补齐清单 P0-1）。

### 8.2 对象存储 `blob-storage.mjs`

| 模式 | 位置 |
|---|---|
| 本地 | 项目工作区 `assets/` |
| Supabase Storage | 云端桶 |
| S3 / OSS | 预留接口，未实现 |

对外只暴露 `put / open / remove` 三个动作，换存储不影响业务代码。

---

## 9. 实时推送

### 9.1 现有机制

```js
// 服务端
broadcast() → SSE 推 { type:"state", online, at }
// 客户端
if (payload.type === "state") scheduleReload();   // 整包重拉 /api/state
```

**推的是「有变化了」的信号，不是变化本身。**

另有一条定向通道 `pushTo(names, payload)`，只发给被 @ 的人（`{type:"notify", kind:"mention"}`）。

### 9.2 完整端点列表

| 端点 | 说明 |
|---|---|
| `GET /api/events` | SSE 长连接 |
| `GET /api/state` | 全量状态 |
| `GET/POST /api/projects` | 项目列表 / 创建 |
| `POST /api/projects/:id/messages` | 发消息 |
| `POST /api/projects/:id/answers` | 回答审批卡 |
| `POST /api/projects/:id/messages/:mid/stop` | 停止运行 |
| `GET/POST/PATCH/DELETE /api/projects/:id/config` | 项目配置 |
| `GET /api/settings/models` | 模型清单（支持 `?refresh=1`） |
| `GET/POST /api/settings/custom-models` | 自定义 API |
| `GET /api/agents/scan` | 扫描本机 CLI（支持 `?refresh=1`） |
| `POST /api/agents/codebuddy/login/*` | 免命令行登录 |
| `GET /api/net` | 配对码与设备 |
| `POST /api/gateway/run` | 外部调用入口 |

---

## 10. 多 Agent 接入的四条路

| 路径 | 触发 | 实现 |
|---|---|---|
| **ACP 子进程** | `instanceId` = codebuddy / trae | `openAcpSession()` → stdio JSON-RPC |
| **本机 CLI** | `instanceId` = codex | `scheduleCodexReply()` → 进程流式读取 |
| **HTTP 直连** | `model` = `api:cm_xxx` | `customChat()` → OpenAI 兼容接口 |
| **演示** | `instanceId` = demo | 内置脚本，不拉起进程 |

模型来源分三层，全部**运行时读取，不硬编码**：

```
① CLI 官方模型   → codebuddy --help 解析（缓存 24h）
② 自定义模型     → ~/.workbuddy/models.json
③ 直连 API       → db.customModels（含 Key）
```

---

## 11. 身份与跨机

### 11.1 三种运行模式

| 模式 | 触发 | 行为 |
|---|---|---|
| `local` | 默认 | 局域网内用配对码加入，免登录 |
| `cloud` | `AUTH_REQUIRED=1` 或配了 Supabase | 必须账号登录 |
| 混合 | `HOST_MODE=cloud` | 账号 + 配对码 |

### 11.2 远端 Agent 反向接入

`remote-agents.mjs` 实现了 WebSocket 握手（手写 `acceptKey`，无 `ws` 依赖）：

```
别人的电脑                     我们的服务
┌────────┐   WS 握手 + 心跳   ┌────────┐
│ Agent  │ ─────────────────> │ 接入层 │
└────────┘   事件格式对齐 ACP   └────────┘
```

这一层只管连接、鉴权、心跳、投递，不认识项目与任务；注册和审计回调由 `server.mjs` 注入。

---

## 12. 前端架构

### 12.1 无框架，全手写 DOM

`public/app.js` 3,868 行，按注释分 18 个区块：

```
工具 / 数据 / 左栏 / 顶栏 / 消息 / 首页 / 计划任务资产
/ 右栏 / 总渲染 / 交互 / 弹窗 / Agent 看板 / 并行工作区
/ 助手登录 / 全局 Agent 设置 / 每位 Agent 的模型
/ 事件 / 实时 / 加入协作台 / 登录注册
```

### 12.2 渲染模型

```js
state.data           // 整个服务端状态
render()             // 全量重建 DOM
scheduleReload()     // 收到 SSE 信号 → 重新拉 /api/state → render
```

**是全量重绘，不是差量更新。** 好处是状态永远一致，坏处是消息多时重绘开销大。

### 12.3 三种布局

```
┌────────┬──────────────────────┬────────┐
│  左栏   │        中栏           │  右栏  │
│ 项目列表 │ 对话 / 计划 / 任务 / 资产│ 成员   │
│ 群组    │                      │ 状态   │
└────────┴──────────────────────┴────────┘
```

---

## 13. 与 T3 Code 的架构差异

| 维度 | T3 Code | Arrow |
|---|---|---|
| 传输 | WebSocket + 类型化 RPC | REST + SSE |
| 编排 | 命令 → 事件 → 投影 → Outbox | 直接改内存 → 广播信号 |
| 事务 | 单事务提交四件套 | 整包覆盖 |
| 快照 | 有界窗口 + 历史分页 + sequence 去重 | 全量拉取 |
| 客户端 | React，差量渲染 | 原生 DOM，全量重绘 |
| 多端 | 桌面 / Web / 移动 | 仅浏览器 |
| 代码 | 533 个 TS 文件 | 9,600 行，3 个文件 |
| 依赖 | Effect、GraphQL、React | **零** |

**取舍：** 换来了极低的部署成本和极快的改 bug 速度（单文件 + 零依赖），代价是并发安全、可重放性、增量同步上的欠账。

---

## 14. 当前已知风险

| 风险 | 位置 | 严重度 |
|---|---|---|
| 整包覆盖写入，并发丢数据 | `storage.mjs` `save()` | 🔴 高 |
| 单槽位权限，多请求互相覆盖 | `client.activeQuestionId` | 🔴 高 |
| API Key 明文入云端 | `db.customModels` | 🔴 高 |
| 全量广播，消息越多越慢 | `broadcast()` | 🟠 中 |
| `session/update` 只处理 2/7 类 | `case "session/update"` | 🟠 中 |
| MCP 全空，Agent 是孤岛 | `mcpServers: []` × 4 | 🟠 中 |
| 无 terminal 能力 | `clientCapabilities` | 🟠 中 |
| 重启后运行卡僵尸 | 启动逻辑 | 🟠 中 |
| 无 diff，改了什么看不见 | worktree 合并前 | 🟠 中 |

详细改法见 `docs/Arrow补齐实施清单.md`。

---

## 15. 关键文件索引

| 主题 | 位置 |
|---|---|
| 数据初始化与迁移 | `server.mjs` 87–595 |
| 实时推送 | `server.mjs` `broadcast()` ~803 |
| @ 派发与三跳 | `server.mjs` `dispatchAgentMentions()` ~1173 |
| ACP 会话建立 | `server.mjs` `openAcpSession()` @ 3431 |
| `session/update` 处理 | `server.mjs` @ 3388 |
| 权限请求 | `server.mjs` ~1256–1400 |
| 命令白话解释 | `server.mjs` `explainCommand()` |
| Worktree 三件套 | `server.mjs` ~2692–2800 |
| 模型探测 | `server.mjs` `codebuddyOfficialModels()` ~3100 |
| 全部路由 | `server.mjs` 4156–5557 |
| 状态存储 | `storage.mjs`（62 行） |
| 对象存储 | `blob-storage.mjs` |
| 远端接入 | `remote-agents.mjs` |
| 前端主逻辑 | `public/app.js` |
| 前端实时接收 | `public/app.js` `connectEvents()` ~3655 |
