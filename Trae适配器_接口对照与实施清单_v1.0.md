# Trae 适配器：接口对照与实施清单

**版本**：v1.0　　**日期**：2026-12-03　　**所属**：v1.2 方案 · S1 工作流 A

> **重大修正**：v1.2 与 WorkBuddy 文档里把 Trae 定为「T2 无障碍树抓取为主」已经过时。**Trae CLI 2.0 官方支持 ACP v1**，应改走 T1 结构化协议；T2 只作为 Trae IDE／SOLO 桌面版的兜底。

---

## 一、Trae 当前形态与接入路径

| 形态 | 协议／接口 | 接入方式 | 优先级 |
|---|---|---|---|
| **Trae CLI 2.0** | 官方 ACP v1（`traecli acp serve` 或 `traecli --acp`） | T1：直接接 ACP，复用 T3 Code 的 `provider-acp`／`effect-acp` | **P0** |
| Trae IDE／SOLO 桌面版 | 无公开协议；中国版可导出 Markdown 对话 | T2：本地扩展读无障碍树；无扩展时只读 | P2 兜底 |
| Trae 企业版 API | 官方**没有**公开 API 文档 | 不接 | ❌ |

### 1.1 Trae CLI 2.0 的 ACP 事实（已核实）

- 官方文档：`docs.trae.cn/cli_about-trae-code-cli-2` 明确「支持 Agent Client Protocol（ACP），可作为智能体服务端接入支持 ACP 的编辑器或客户端」。
- 启动命令：`traecli acp serve`，或 `traecli --acp`。
- 命令结构：`traecli [全局参数] acp serve [ACP Server 参数]`。
- 全局参数：`-p/--profile`（配置在 `$TRAE_HOME/.traecli.toml`）、`--permission-mode`（`default`／`auto`／`bypass_permissions`）、`-c/--config`（TOML，可多次）。
- ACP Server 参数：`-y/--yolo`（跳过确认并关闭沙箱，**禁止默认使用**）、`--dangerously-bypass-hook-trust`。
- 第三方实测（Rovai v0.83，2026-08-15，traecli 0.120.52）：`protocolVersion: 1`；stdout 全程合法 JSON-RPC、stderr 无污染；`session/new` 返回稳定 ID；模型目录动态返回；跨 Host `session/load` 成功；普通 prompt 以 `end_turn` 结束；MCP 能力可用。
- ⚠️ 授权约束：据 TRAE 官方社区，Trae Code CLI 1.0／2.0 **仅 TRAE 企业版旗舰版套餐可用**。采购前必须确认席位。

### 1.2 为什么仍不是「零改动」

- Trae CLI **不在 ACP Registry 当前清单里**（我拉取 `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` 核对过，45 个 agent 中没有 Trae）。所以 T3 Code 的 `AcpRegistryDriver` 无法自动发现它。
- 需要写一个本地 driver，把 `traecli acp serve` 作为本地 ACP server 启动；协议层复用 `packages/provider-acp`／`packages/effect-acp`，不重写 JSON-RPC。

---

## 二、与 T3 Code 的映射

### 2.1 推荐路径：本地 ACP driver

| 步骤 | 动作 | 落点 |
|---|---|---|
| T1 | 新建 `packages/provider-trae-cli`，定义 `ProviderDriver`（id `trae-cli`，bin `traecli`） | 新包 |
| T2 | 启动时拉起 `traecli acp serve`，通过 `packages/effect-acp` 做 initialize／能力协商 | 新包 server 目录 |
| T3 | 把 ACP `session/update` 事件流转成 `ProviderAdapterV2Event` | `apps/server/src/orchestration-v2/Adapters/TraeAdapterV2.ts` |
| T4 | 把 ACP `session/request_permission` 转成 `ProviderApprovalOption`，复用 T3 Code 审批卡 | 参考 `apps/server/src/provider/CodexMcpElicitation.ts` |
| T5 | 用户选择 → ACP 权限回应 → 平台做会话回显校验 | `respondToRuntimeRequest()` + `AnswerVerification.ts` |
| T6 | 注册到 `BUILT_IN_DRIVERS` | `apps/server/src/provider/builtInDrivers.ts` |
| T7 | 镜像能力探测结果：不假设每个 client 都有文件、终端、elicitation | `getCapabilities()` |

### 2.2 能力探测清单（必须实测，不能照抄 Codex）

| 能力 | 检查方法 | 不支持时 |
|---|---|---|
| `protocolVersion` | `initialize` 返回值 | 非 1 则拒绝接入（v2 是草案） |
| `session/new`／`session/load` | 实调一次 | 无 load 则 `canResumeAfterRestart=false` |
| `session/list` | 实调 | 无则用平台自己的 thread 映射 |
| `session/fork` | 实调 | 无则 `forkThread` 返回不支持 |
| 权限请求 | 触发一次需要审批的命令 | 无 `request_permission` 则只能自动放行，风险高，需提示 |
| elicitation | 检查能力声明 | 无则选项走审批卡而不是表单 |
| MCP 透传 | 实调一次 tool list | 无则不暴露 `mcpApps` |
| 模型目录 | `session/new` 返回 | 动态拉取，不静态伪造 |

### 2.3 相对原 T2 方案的变化

| 项 | 原方案（v1.2） | 现方案 |
|---|---|---|
| 主路径 | 浏览器／IDE 扩展读无障碍树 | ACP v1 结构化协议 |
| 选项捕获置信度 | 需 `confidence ≥0.8` | 原生事件，无需置信度 |
| 回传方式 | 剪贴板／模拟点击（半自动） | ACP 权限回应（精确） |
| 版本失效风险 | 高（DOM 变了就坏） | 中（协议版本变化） |
| 企业采购 | 无要求 | 需旗舰版席位（CLI） |

> T2 扩展只保留给「用户坚持用 Trae IDE／SOLO 桌面版」的场景，且默认关闭。

---

## 三、验收清单

- [ ] `traecli acp serve` 能被平台拉起，`initialize` 返回 `protocolVersion: 1`
- [ ] stdout 无协议污染，stderr 未被误当作事件解析
- [ ] `session/new` 与 `session/load` 可用；重启后线程可恢复
- [ ] 模型目录动态拉取成功，不硬编码
- [ ] 触发一次需审批命令，`session/request_permission` 转成审批卡
- [ ] 用户选择回传后会话有回显；不一致进 `needs_review`
- [ ] `--yolo` 默认不启用；权限模式默认 `default`
- [ ] 设置页可见 Trae CLI provider，图标与字段正确
- [ ] `vp run check:changed` 通过

---

## 四、附带发现：WorkBuddy 侧可能不用自研适配器

ACP Registry 当前清单（45 个 agent）里有一条：

```json
{
  "id": "codebuddy-code",
  "name": "Codebuddy Code",
  "version": "2.188.1",
  "description": "Tencent Cloud's official intelligent coding tool",
  "website": "https://www.codebuddy.cn/cli/",
  "license": "Proprietary",
  "distribution": {
    "npx": {
      "package": "@tencent-ai/codebuddy-code@2.188.1",
      "args": ["--acp"]
    }
  }
}
```

启动命令：`npx @tencent-ai/codebuddy-code@2.188.1 --acp`。

也就是说 **CodeBuddy／WorkBuddy Code 已有官方 ACP 入口**，T3 Code 内建的 `AcpRegistryDriver` 可能直接可用，`packages/provider-workbuddy` 的自研优先级要下调。

但必须先确认三件事：

1. `codebuddy-code` 与用户所说的 WorkBuddy 是不是同一产品／同一套团队能力（文档域名都是 codebuddy.cn，WorkBuddy Code CLI 的 Agent Teams 文档也在该站，但**不能仅凭域名断定**）。
2. ACP 接口下是否暴露团队、共享任务列表、信箱、会话回放；若不暴露，自研适配器仍必要。
3. 该 agent 是 Proprietary license，能否在内部分发使用需确认条款。

---

## 五、下一步

1. 用户在有 Trae CLI 旗舰版席位的机器上跑 `traecli acp serve`，抓一次 `initialize` 与 `session/request_permission` 的原始 JSON。
2. 用 `npx @tencent-ai/codebuddy-code --acp` 起一次 ACP，确认能否列团队／任务／回放。
3. 两项确认后再决定：Trae 写本地 ACP driver；WorkBuddy 是直接用 Registry 还是仍需自研。
4. GitHub fork 与 `vp i && vp run dev` 基线仍待完成，代码改动继续延后。
