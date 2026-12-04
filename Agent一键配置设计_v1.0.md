# Agent 一键配置设计 v1.0

> 目标：把「接一个 Agent」从填七八个字段、避三个坑，压缩成**扫描出来 → 点一下 → 出现在列表里**。
>
> 本文定义产品体验与规则；可运行的 P0 原型在 `t3code-fork/docs/fork/config/oneclick.mjs`。

---

## 一、现状为什么复杂

手工配置一个 ACP Agent 要做的判断：

| 步骤 | 要填／要判断的东西 | 容易错在哪 |
|---|---|---|
| 1 | 选 driver（`acpRegistry`） | 其实永远是它，不该让用户选 |
| 2 | 选 source：`registry` 还是 `local` | 用户不知道自己装的是哪种 |
| 3 | 填 `agentId` 或 `commandPath` | 装的是 IDE 还是 CLI 分不清 |
| 4 | 填 `commandArgs` | Windows 下 `.cmd` 包装脚本会直接失败 |
| 5 | 处理环境变量污染 | `CODEBUDDY_*` 会导致**静默退出**，最难排查 |
| 6 | 决定权限模式 | 默认全开太危险 |
| 7 | 验证是否真的可用 | 配完显示「已连接」但跑任务才挂 |

其中第 4、5 两条是实测踩出来的坑，文档写得再清楚，用户也不会读。**必须让工具自动处理，不能靠说明。**

---

## 二、目标体验

### 2.1 主流程：三步变一步

```
打开「添加 Agent」
   ↓ 自动扫描本机
┌──────────────────────────────────────────┐
│ 发现 3 个可接入的 Agent                   │
│                                           │
│ ● CodeBuddy Code   已安装 · ACP v1 可用   │ [一键接入]
│ ● Codex CLI        已安装 · ACP v1 可用   │ [一键接入]
│ ● Trae CLI         需旗舰版席位           │ [查看条件]
│                                           │
│ ○ 未发现？从 ACP Registry 选择 →          │
└──────────────────────────────────────────┘
   ↓ 点一下
正在接入：握手 ✓  能力探测 ✓  环境隔离 ✓  写入配置 ✓
   ↓
「CodeBuddy Code 已就绪，需要登录一次才能跑任务」 [去登录]
```

关键点：

- **不出现 driver、source、commandArgs、环境变量这些字段**。它们是内部实现，不是用户决策。
- 每个卡片直接显示**结论**（可用／需条件／不可用），不是显示原始路径让用户自己判断。
- 接入后如果还要登录，明确告诉用户下一步，而不是让他对着一个灰掉的 Agent 猜。

### 2.2 "一键接入"按钮背后做了什么

点一次按钮，工具自动执行七件事：

1. **解析启动方式**：判断是 Registry 条目还是本地命令；本地命令是 `.cmd` 还是原生 exe。
2. **环境隔离**：生成一层 wrapper，剥掉会劫持启动的环境变量。
3. **握手探测**：发 ACP `initialize`，确认 `protocolVersion: 1`。
4. **能力探测**：记录 `loadSession`／`image`／`mcp`／`delegate`／`elicitation` 等，用于后续派任务。
5. **生成配置**：按探测结果选最合适的字段组合，不填无用字段。
6. **合并写入**：在 `settings.json` 的 `providerInstances` 里**追加**，不覆盖已有实例；写前自动备份。
7. **回读验证**：重新读一遍配置并做一次 `inspect`，确认状态为 `ready`。

任一步失败 → 回滚到备份，显示具体原因和「重试」。

---

## 三、自动发现的四种来源

按可信度排序：

| 来源 | 怎么发现 | 结论 |
|---|---|---|
| **已有配置** | 读 `providerInstances` 里的实例 | 已接入，直接显示状态 |
| **本机可执行文件** | PATH + 常见安装目录扫描 | 候选，需握手确认 |
| **本地 npm 包** | 检查已知包目录（如 `codebuddy-code`） | 候选，可生成 wrapper |
| **ACP Registry** | 拉官方清单，与本机已装比对 | 显示「可一键安装」 |

### 3.1 本机扫描清单

预置这些名字，命中即列为候选：

```
codex, claude, gemini, opencode, goose, amp, auggie,
traecli, trae-cli, codebuddy, codebuddy-code, qwen, kimi, droid
```

同时扫描已知安装目录（Windows）：

- `%LOCALAPPDATA%\Programs\CodeBuddy CN`
- `%LOCALAPPDATA%\Programs\Trae CN`
- `%USERPROFILE%\.codebuddy`
- `%USERPROFILE%\.trae-cn`
- 工作区内的隔离探测目录

### 3.2 必须识别"假 ACP"

实测发现两个陷阱，扫描器必须排除：

- `buddycn`（CodeBuddy CN IDE）— 只是启动 IDE 窗口，**没有 ACP**
- `trae-cn`（Trae CN IDE）— 同上

处理方式：维护一个 `NON_ACP_COMMANDS` 名单，命中后不列为 Agent，而是显示：

> CodeBuddy CN IDE 不支持 ACP。要接入请安装独立的 CodeBuddy Code CLI（Registry 条目 `codebuddy-code`）。[一键安装]

这条提示比"扫描失败"有用得多——**用户最需要的是知道下一步怎么办**。

### 3.3 状态分类

每个候选给一个明确状态：

| 状态 | 含义 | 按钮 |
|---|---|---|
| `ready` | 握手成功，可直接用 | 一键接入 |
| `needs_login` | 握手成功，跑任务要登录 | 一键接入 → 去登录 |
| `needs_license` | 需要商业席位（如 Trae CLI 旗舰版） | 查看条件 |
| `needs_install` | Registry 有条目但本机没装 | 一键安装 |
| `not_acp` | 是 IDE 或别的程序，不是 ACP Agent | 查看替代方案 |
| `unreachable` | 命令存在但握手失败 | 重试 / 查看日志 |

---

## 四、环境隔离：一键配置的核心价值

### 4.1 问题回顾

在 WorkBuddy 会话里启动 T3 Code，宿主环境里的 `CODEBUDDY_*` 变量会原样传给 agent 子进程。CodeBuddy Code 启动时读到这些变量，直接走错分支、静默退出（只输出 `serve 0`）。

更麻烦的是：**T3 Code 的 provider 配置里没有 `environment` 字段**，无法按实例隔离环境。

### 4.2 解法：启动包装层（wrapper）

不修改 T3 Code 核心，改为给需要环境隔离的 Agent 生成一个中间层：

```
T3 Code
   ↓ spawn（干净环境由 wrapper 负责）
node.exe  acp-wrapper.mjs  <真实命令> <参数...>
   ↓ 剥掉 CODEBUDDY_* / CLAUDE_* 后 spawn
真实 Agent（ACP v1）
```

wrapper 做四件事：

1. 复制父进程环境，删掉会劫持的变量
2. 用干净环境启动真实 Agent（stdio 全继承，JSON-RPC 原样透传）
3. 转发退出码
4. 诊断信息只写 stderr，绝不污染 stdout（stdout 是 ACP 通道）

配置侧就变成：

```json
{
  "driver": "acpRegistry",
  "displayName": "CodeBuddy Code",
  "config": {
    "source": "local",
    "commandPath": "C:\\...\\node.exe",
    "commandArgs": ["C:\\...\\codebuddy-acp-wrapper.mjs", "D:\\...\\bin\\codebuddy", "--acp"]
  }
}
```

用户完全看不到这一层。**这正是一键配置的价值：把三个坑封进工具里。**

### 4.3 Windows 的第二个坑

T3 Code 启动本地命令时 `shell: false`，所以 `.cmd`／`.bat` 包装脚本会直接失败。

wrapper 内部可以自己决定用 `shell: true`，所以扫描到 `.cmd` 时：

- 不需要用户手动找底层 exe
- wrapper 负责正确启动它

这也封进工具里了。

---

## 五、默认安全策略

一键配置必须**默认安全**，不能为了"能跑"放开权限：

| 项 | 默认值 | 原因 |
|---|---|---|
| 权限模式 | `supervised`（每次工具调用需确认） | 不能一上来就 full access |
| 工作目录 | 用户选择的项目目录，不默认整个磁盘 | 限制破坏半径 |
| 文件范围 | 先空，加入项目分区时再按角色填 | 避免全盘可写 |
| `--yolo`／`--dangerously-skip-permissions` | **禁止写入配置** | 跳过确认和沙箱 |
| 凭据 | 不读取、不复制、不写进配置 | 用 Agent 自己的登录态 |
| 环境白名单 | 只删已知劫持变量，其余保留 | 过度清理会破坏正常启动 |

一条硬规则：**一键配置永远不生成绕过安全机制的参数**。如果用户非要开，必须去高级设置手动改，并看到明确警告。

---

## 六、登录引导

握手不需要登录，但跑任务需要——这是最容易让用户以为"接入失败"的地方。

一键配置完成后要区分：

- **接入成功 + 无需登录** → 直接显示「已就绪」
- **接入成功 + 需要登录** → 显示「已接入，还需登录一次」并给出具体方式

已知登录方式：

- CodeBuddy Code：iOA／微信／Google／GitHub／企业域名
- Codex CLI：`codex login`
- Trae CLI：旗舰版席位 + 官方登录

工具本身**不代替用户登录**，也不保存凭据。它只检测登录态（比如试着发一个 `session/new`）并给出引导。

---

## 七、失败处理与回滚

写入前一定先备份：

```
%USERPROFILE%\.t3\dev\settings.json
   → settings.json.bak-<timestamp>
```

失败时：

1. 恢复备份
2. 保留失败日志（命令、stderr、退出码）
3. 界面显示**人话**错误，而不是原始报错：

| 原始错误 | 界面显示 |
|---|---|
| `runner_unavailable` | 找不到这个程序。请确认已安装，或选择从 Registry 安装。 |
| `agent exited before responding` | Agent 启动了但没有回应。可能是环境变量冲突，点「用隔离模式重试」。 |
| `-32000 Authentication required` | 接入成功，但需要先登录才能使用。 |
| `timeout: no initialize response in 15s` | 15 秒内没有回应。可能是首次启动较慢，点重试。 |

**「用隔离模式重试」**是一键配置的兜底按钮：强制生成 wrapper 再来一次。用户不需要理解为什么。

---

## 八、配置共享与团队复用

个人配好之后，团队其他人不应该重复踩坑：

- **导出配置**：把 `providerInstances` 导出成团队配置片段
- **脱敏**：路径里的用户名、机器名替换为占位符；不含任何 token／凭据
- **导入**：成员导入后，工具自动把占位符替换成本机路径，并重新握手验证
- **差异提示**：如果成员机器上没有对应 Agent，显示「需要安装」而不是静默跳过

这个能力放到项目分区的「团队设置」里，跟成员管理放一起。

---

## 九、与项目分区的联动

一键接入只是让 Agent 出现在「我的 Agent」里；要真正干活还得进项目分区。

第二步也做成一键：

```
我的 Agent → CodeBuddy Code → [加入项目] → 选择分区
   ↓ 自动生成
AgentBinding：
  role = worker
  owner = 当前用户
  capabilityTags = 从握手能力自动推导（code / analysis / review）
  scope.paths = 该分区代码目录（默认最小集）
```

用户在分区里看到的只是：

> 张三的 CodeBuddy 已加入本项目（数据域）。[调整权限]

**能力标签自动推导规则**：

| 探测到的能力 | 标签 |
|---|---|
| 能读写文件、跑命令 | `code` |
| MCP／工具能力强 | `tool` |
| `loadSession` | `resumable` |
| `delegateToolsSupport` | `delegate` |
| `multitaskSupport` | `parallel` |
| 用户手动标记 | 追加，不覆盖自动项 |

---

## 十、界面文案草图

**扫描中**

> 正在检查你机器上能用的 Agent…

**发现结果**

> 发现 2 个可直接接入的 Agent，1 个需要额外条件。
> 说明：CodeBuddy CN IDE 和 Trae CN IDE 本身没有 ACP 接口，不能接入；这里找的是它们的命令行版本。

**接入中**

> 正在接入 CodeBuddy Code
> ✓ 握手成功（ACP v1）
> ✓ 检测到会话恢复、委派、多任务能力
> ✓ 已自动处理环境变量隔离
> ✓ 配置已写入

**完成**

> CodeBuddy Code 已就绪。
> 还差一步：用微信或 iOA 登录一次才能执行任务。 [打开登录]

---

## 十一、实施顺序

| 阶段 | 内容 | 状态 |
|---|---|---|
| **O1** | 扫描 + 握手探测 + 状态分类 | ✅ 原型已实现并实测 |
| **O2** | wrapper 环境隔离 + 配置合并 + 备份回滚 | ✅ 原型已实现并实测 |
| **O3** | Registry 一键安装（`npx` 包自动装） | 待做 |
| **O4** | 登录态检测与引导 | 待做 |
| **O5** | 做成 T3 Code 里的设置页（替代手填表单） | 待做 |
| **O6** | 团队配置导出／导入 | 待做 |
| **O7** | 加入项目分区时自动生成 AgentBinding | 待做 |

---

## 十二、风险与边界

| 风险 | 说明 | 应对 |
|---|---|---|
| ⚠️ 扫描误报 | 同名命令不一定是 ACP Agent | 一律握手确认后才列为可用 |
| ⚠️ wrapper 挡住输出 | wrapper 自己写了一行日志到 stdout，ACP 就废了 | 诊断信息只走 stderr；握手验证必做 |
| ⚠️ 配置合并冲突 | 用户手改过 settings.json | 只增改 `providerInstances` 下自己创建的键，其他原样保留 |
| ⚠️ 自动装包很慢 | Registry 包动辄几百 MB，网络慢 | 一键安装要有进度和取消；失败不写配置 |
| ⚠️ 过度承诺"一键" | 登录后还需要用户操作 | 文案明确区分「接入完成」和「可以跑任务」 |
| ⚠️ 权限误解 | 用户以为一键接入=全权授权 | 默认 supervised，加入项目时再显式给 scope |

---

## 十二点五、P0 原型实测结果

原型：`t3code-fork/docs/fork/config/oneclick.mjs`，2026-12-04 在本机跑通。

```
$ node oneclick.mjs scan
ready          CodeBuddy Code    ACP v1 · resumable/delegate/parallel/image
not_found      Trae CLI          未找到可执行文件
needs_install  Codex             可从 Registry 安装：codex-acp
not_acp        buddycn           CodeBuddy CN IDE 只启动桌面窗口，没有 ACP 接口
```

验证过的四件事：

- ✅ 自动识别 npm 包里的 `bin/codebuddy`（无扩展名脚本），改用 `node.exe` 启动，避免 `ENOENT`
- ✅ 自动生成环境隔离 wrapper，在带 `CODEBUDDY_*` 污染的进程里握手仍返回 `protocolVersion: 1`
- ✅ 配置合并进 `settings.json`，保留 `devReplay`，写入前备份带时间戳
- ✅ `--dry-run` 只打印配置、不写文件

原型命令：

```bash
node docs/fork/config/oneclick.mjs scan
node docs/fork/config/oneclick.mjs add codebuddy --dry-run
node docs/fork/config/oneclick.mjs add codebuddy
node docs/fork/config/oneclick.mjs status
```

---

## 十三、待确认

1. **是否要做 Registry 一键安装**：自动 `npx` 装包能省事，但慢且依赖网络；还是只提示用户自己装？
2. **wrapper 放在哪**：用户目录（`~/.t3/agents/`）还是工作区？前者跟随用户，后者跟随项目。
3. **登录检测要做到什么程度**：只提示「需要登录」，还是主动跑一次 `session/new` 判断？
4. **团队配置是否包含权限 scope**：包含则开箱即用但可能过宽；不包含则安全但每次要设。
5. **要不要保留手填表单作为高级模式**：建议保留，给特殊 Agent 留口子。
