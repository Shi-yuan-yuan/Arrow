# Agent 接入与多人协同：机制说明

**版本**：v1.0　　**日期**：2026-12-04

> 回答三个问题：接入的是谁？怎么接？多人同时工作时怎么处理？

---

## 一、接入的是谁

**不是接入某个大模型，是接入「编码 Agent 程序」**——那些能读文件、跑命令、改代码、多步执行的程序。

| 类别 | 具体 | 你机器上的情况 |
|---|---|---|
| CLI 型 Agent | CodeBuddy Code（`codebuddy --acp`）、Codex CLI、Trae CLI | CodeBuddy Code 已装并实测 ACP 成功 |
| IDE 型 Agent | Trae IDE、CodeBuddy CN IDE | 装了，但**没有对外协议，接不了** |
| ACP Registry 里的其他 Agent | Gemini CLI、GitHub Copilot CLI、OpenCode、Cursor 等 45 个 | 想接就能接 |

关键区分：

- ❌ 不是接「混元」「DeepSeek」这类**模型 API**——那是另一回事。
- ❌ 不是接「WorkBuddy 桌面办公版」——它没有对外协议。
- ✅ 是接 **CodeBuddy Code 这类编码 Agent 程序**，通过 ACP 协议驱动它。

---

## 二、怎么接入

### 2.1 入口：ACP 协议

ACP（Agent Client Protocol）是「编辑器／客户端 ↔ Agent」的 JSON-RPC 标准，类似 LSP。T3 Code 已经内置 `acpRegistry` driver，专门干这件事。

```text
我们的应用（客户端）
      │ JSON-RPC over stdio
      ▼
Agent 进程（服务端）
  codebuddy --acp
  codex-acp
  traecli acp serve
```

### 2.2 两种配置方式

**方式一：Registry 入口**（已知 Agent 用这个）

```json
{
  "driver": "acpRegistry",
  "config": { "source": "registry", "agentId": "codebuddy-code" }
}
```

平台自动从 ACP Registry 下载并启动，不用管路径。

**方式二：本地命令入口**（Registry 里没有的 Agent）

```json
{
  "driver": "acpRegistry",
  "config": {
    "source": "local",
    "commandPath": "traecli",
    "commandArgs": ["acp", "serve"]
  }
}
```

直接启动你机器上的可执行文件。

### 2.3 接入流程（实测过）

1. `initialize` 握手 → Agent 返回协议版本和能力集。
2. 我们看它支持什么：`loadSession`（会话恢复）、`image`、`delegateToolsSupport`、`elicitation` 等。
3. `session/new` 创建会话（**需要登录**，未登录返回 `Authentication required`）。
4. `session/prompt` 下发任务。
5. Agent 通过 `session/update` 流式返回文本、工具调用、计划。
6. Agent 需要用户决策时发 `session/request_permission` → 我们展示选项 → 回传选择。

### 2.4 现状

| 步骤 | 状态 |
|---|---|
| 1 握手 | ✅ 实测通过（CodeBuddy Code，v1） |
| 2 能力探测 | ✅ 已拿到完整能力集 |
| 3 创建会话 | ⚠️ 需登录才能测 |
| 4 下发任务 | ⚠️ 需登录 |
| 5 事件流 | ⚠️ 需登录 |
| 6 选项回传 | ⚠️ 需登录验证 |

---

## 三、多人协同工作时怎么处理

这是最容易出问题的地方。**一个 Agent 会话同时只能有一个人驱动**，否则上下文会乱。

### 3.1 角色分工

| 角色 | 能做什么 | 不能做什么 |
|---|---|---|
| **驱动人（driver）** | 给 Agent 发消息、点选项、中断任务 | — |
| **观察人（observer）** | 看实时会话、看光标、评论 | 不能直接给 Agent 输入 |
| **主管（supervisor）** | 分配任务、强制移交驱动权、裁决分歧 | — |

### 3.2 驱动权移交

观察人想接手时：

1. 点「请求接管」；
2. 当前驱动人同意；
3. 系统释放旧锁、加新锁；
4. **未决的中断卡清单一并移交**——否则接手人不知道有个问题在等他。

### 3.3 Agent 的提问谁来答

- 每个 `session/request_permission` 生成一张卡，可**指派给具体人**。
- 只有被指派的人能答，其他人围观。
- 超时（默认 4 小时）自动升级给备份人。
- 用户点选 → 回传给 Agent → 检查会话里有没有回显。不一致就标红，不静默通过。

### 3.4 文档共编与 Agent 会话的关系

两者是**分开的**：

- **文档**：用 Yjs CRDT，多人真同时改同一份，自动合并。
- **Agent 会话**：单驱动人在某一时刻操作，其他人只读。

一个任务卡可以同时关联一份协作文档和一个 Agent 会话——人在文档里讨论需求，驱动人把结论发给 Agent 执行。

### 3.5 多 Agent 之间

v1 固定**星型拓扑**：

```text
主管 Agent
 ├─ 干事 Agent A（CodeBuddy Code）
 ├─ 干事 Agent B（Codex）
 └─ 干事 Agent C（Trae CLI）
```

- 干事之间不许直接聊，必须经主管中转并留痕。
- 委派深度上限 3，防止无限套娃。
- 写文件前要认领，冲突直接拒绝第二个认领。

---

## 四、一句话总结

> **接入的是编码 Agent 程序，通过 ACP 协议驱动；多人协同时文档可以真共编，但 Agent 会话同一时刻只有一个驱动人，提问做成可指派的卡片。**

---

## 五、当前阻塞

- CodeBuddy Code 需要登录一次（iOA／微信／Google／GitHub／企业域名），才能验证会话、事件流、选项回传。
- Trae CLI 需要旗舰版席位。
- 这两项完成后才能把「选项回传」的骨架写死。
