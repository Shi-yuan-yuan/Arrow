# Agent 接入协议 v0.1（BYOA · 反向接入）

> 目标：别人电脑上的 Agent 注册进同舟，出现在 Agent 名单里，能被 `@`、能当主 Agent、能在会话里回话。
> 状态：**v0.1 已实现**（2026-12-04 23:35）——`app/remote-agents.mjs` 已挂进 `server.mjs`，支持 hello／心跳／派活／流式回话／交卷／离线提示。
> 前置：账号体系（或用「归属人名字 + 项目成员」做临时替身）

---

## 一、和现有网关的区别

| | 现有网关 | 本协议 |
| --- | --- | --- |
| 方向 | 外部 → 同舟（别人调同舟干活） | 同舟 → 外部（同舟把活派给别人） |
| 入口 | `POST /api/gateway/run` + token | `GET /agent/ws` 升级 + token |
| 形态 | 一问一答的 HTTP | 长连接、事件流 |
| 身份 | 只有 token | token + `agentId` + `owner` |

两者不冲突，可以并存。

---

## 二、连接

**必须是客户端出站连接。** 别人的 Agent 跑在笔记本或公司内网，没有公网地址可调；让它主动连上来，NAT 和防火墙都不用改。

```
Agent 进程  ──(wss://host/agent/ws?token=<接入码>)──▶  同舟服务
```

**接入码按人签发**（`POST /api/projects/<项目>/agents/pair {owner}`，owner 必须在成员里）。用哪张码连上来，服务端就认谁——`hello` 里的 `owner` 只在没有接入码时才参考（兼容旧网关 token）。接入码可用 `DELETE ...?code=` 撤销。

握手后第一条消息必须是 `hello`，服务端回 `welcome`，之后进入事件循环。

| 消息 | 方向 | 必填字段 |
| --- | --- | --- |
| `hello` | Agent → 服务 | `agentId`、`name`、`version`、`capabilities[]`、`projects[]`、`models[]`、`defaultModel`；有接入码时 `owner` 可省 |
| `welcome` | 服务 → Agent | `sessionId`、`serverTime`、`heartbeatSec` |
| `ping` / `pong` | 双向 | 无（30s 一次，两次没回应判离线） |

**断线重连**：客户端应在 1s、2s、4s…（上限 10s）内重连，最多 10 次；服务端按 `remoteId` 复用原记录，不重复入册。

**回话超时**：服务端默认 60 秒（`TZ_REMOTE_TIMEOUT_SEC` 可调），超时在会话里说明「N 秒没有回话」，不留假"正在输入"。

`models[]` 是 Agent 自报的可用模型（字符串或 `{id,label}`），`defaultModel` 是它默认用的那个；服务端只展示与转交，不替它决定。

`capabilities` 取值先定这几个，够用再扩：
`chat`（能对话）、`read`（能读资料）、`write`（能改文件）、`tool`（能调工具）、`dispatch`（能当主 Agent 拆活）。

---

## 三、派活与回话

服务端把任务投给某个 `agentId`，Agent 用流式事件回话。**事件格式照抄 ACP 的 `session/update`**，这样前端一行都不用改。

| 消息 | 方向 | 说明 |
| --- | --- | --- |
| `task.assigned` | 服务 → Agent | `taskId`、`projectId`、`channel`、`text`、`context[]`（最近消息/资料）、`permissions{}`、`folders[]`（项目现有文件夹）、`artifactFolder`（默认落点）、`deadline` |
| `message.delta` | Agent → 服务 | `taskId`、`text`（增量） |
| `tool_call` | Agent → 服务 | `taskId`、`name`、`input`、`status`（started/finished） |
| `permission.request` | Agent → 服务 | `taskId`、`action`、`detail`、`options[]`；服务转成选项卡，人选完回 `permission.result` |
| `task.done` | Agent → 服务 | `taskId`、`summary`、`artifacts[]`（文件名/摘要，可带 `folder` 指定文件夹）、`usage{tokens}` |
| `task.error` | Agent → 服务 | `taskId`、`code`、`message` |

产物分类由服务端统一处理：优先用 `artifact.folder` 或 Agent 配置的产物文件夹；没指定就按扩展名推断（报表／代码／图片／文档／Agent 产物）。项目里没有的文件夹会**自动新建**；`folder` 必须过安全文件名校验，防路径穿越。

**结果落库由服务端做**，Agent 只发增量。这样多端看到的是同一份消息，也方便审计。

---

## 四、当主 Agent

主 Agent 的职责是「拆活 + 派给谁 + 汇总」。现在这套已经跑通了，靠的是提示词约定：

```xml
<dispatch>[{"agent":"小淀","task":"..."},{"agent":"小舟","task":"..."}]</dispatch>
```

远端主 Agent 沿用同一个格式即可，服务端不需要区分它在本机还是在别人电脑上。差别只有一条：**下发任务时要附上「当前在线的 Agent 名单」**（名字 + 能力），否则它不知道该派给谁。

---

## 五、五条必须定死的规则

1. **权限跟人走**：Agent 继承 `owner` 在该项目的权限。主人不在项目里，Agent 进不来；主人只读，Agent 不能写。
2. **能力声明**：派活前先匹配 `capabilities`。别把「改文件」派给只读 Agent。
3. **离线**：心跳超时判离线，名单置灰；`@` 它时明确提示「XX 的 Agent 离线了」，消息进队列，上线补发。
4. **审计**：`谁派的 / 谁执行的 / 改了哪些文件 / 花了多少 token` 四条必须落库，跨机器之后出问题要能追溯。
5. **安全边界**：远端 Agent **只能看服务端投给它的内容**，不能直接读项目工作区的磁盘。要写文件，走 `write_file` 工具，由服务端执行并记录。

> 落实状态（2026-12-05）：一、二、四已实现并纳入自动验收（`app/tools/e2e-rules.mjs`，记录见 `验收记录_BYOA_五条规则_2026-12-05.md`）。其中"权限跟人走"目前按 `hello` 自报的 owner 名字比对成员表，**尚未接账号 token**，拿网关 token 的人仍可自称他人；离线仍不补发。

---

## 六、实现落点

| 步骤 | 文件 | 状态 |
| --- | --- | --- |
| 1 | `app/remote-agents.mjs` | ✅ 已实现：WS 升级、token 鉴权、心跳、投递、超时 |
| 2 | `app/server.mjs` | ✅ 已挂载：上线写入 `assistants`（`transport:"remote"`），离线置 `online:false` |
| 3 | `app/tools/remote-agent.mjs` | ✅ 已实现：模拟远端 Agent，可跑通全链路 |
| 4 | `app/public/app.js` | ⬜ 待做：名单里显示在线/离线小圆点（目前靠 `online` 字段，界面还没画） |

第 1、3 步是新增文件，**不碰热点文件**，可以并行做。

---

## 七、验收标准（本机两个进程即可验完）

1. 起服务 + 起 `remote-agent.mjs`，Agent 出现在项目名单，状态「在线」；
2. 在协作群 `@它`，它能流式回话，结果落进会话；
3. 杀掉 Agent 进程，名单 30s 内变「离线」，`@` 时提示离线；
4. 让远端 Agent 当主 Agent，发一句「你去让 A 和 B 各做一件事」，能收到两条派发并并行执行；
5. 审计里能看到：谁派的、哪个 Agent 干的、改了哪些文件。
