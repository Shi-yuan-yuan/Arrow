# Arrow 多 Agent 协作平台

Arrow 是面向多人、多 Agent 协同完成同一项目的协作平台。成员在浏览器或桌面窗口中对话、分配任务、查看 Agent 执行过程、审批敏感操作，并对工作区改动进行差异审阅、检查点回滚与按轮撤销。服务端只负责协议编排、状态管理与访问控制，模型推理由外部 Agent 完成。

## 主要能力

- 项目、成员与角色权限；账号口令登录与签名 Cookie 会话
- Agent 接入：ACP 子进程（CodeBuddy、Claude Code、Trae CLI 等）、Codex CLI、自定义 OpenAI 兼容接口、远端 WebSocket Agent
- 对话流中的运行卡、结果卡、审批卡与上传确认卡；权限请求转为可读说明
- 工作树并行隔离、工作区租约排队、检查点快照与按轮撤销
- SSE 实时推送、增量帧、断线按序号补拉与重置
- React 前端（构建产物由服务端托管）与 Electron 桌面端

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `app/` | Node.js 服务端：HTTP 接口、身份认证、业务编排、ACP 会话、实时推送；仅使用 Node.js 内置模块 |
| `app/lib/` | 拆分出的模块：认证、配置、Git、租约、工作树 |
| `app/storage.mjs` | 状态存储：写入队列、原子写、本地文件与 Supabase 两种后端 |
| `web/` | React 19 + Zustand 5 + Vite 7 + Tailwind CSS 4 前端工程 |
| `desktop/` | Electron 桌面壳与打包配置 |
| `scripts/` | 发布校验与发布脚本 |
| `docs/` | 架构说明书与专题设计文档 |
| `models/`、`ref/`、`tools/` | 模型配置、界面参考与辅助脚本 |

## 快速开始

服务端零第三方运行时依赖：

```bash
cd app
npm start            # 启动服务端，默认 http://127.0.0.1:4930
```

- 默认端口 `4930`，可用环境变量 `PORT` 覆盖；数据目录默认 `app/data`，可用 `DATA_DIR` 覆盖。
- 本地文件模式直接运行即可；云端协作模式在 `app/.env` 中配置 `SUPABASE_URL` 与 `SUPABASE_SERVICE_KEY`，`STORE_BACKEND=file` 可强制本地模式。
- 首次访问需注册账号；自定义模型与 Supabase 凭据只保存在本机，状态快照中不包含明文 API Key。

构建前端（产物写入 `app/public`）：

```bash
cd web
npm install
npm run build
```

运行测试：

```bash
cd app
npm test
```

启动桌面端：

```bash
cd desktop
npm install
npm start
```

## 文档

- 《Arrow 架构说明书 v4.0》（内部技术文档，59 页）：
  - `docs/架构说明书_v4.0/Arrow架构说明书_v4.0.pdf`
  - `docs/架构说明书_v4.0/Arrow架构说明书_v4.0.docx`
  - 文档源文件与插图位于 `docs/架构说明书_v4.0/src/`
- 专题文档：
  - `docs/Arrow应用架构.md`
  - `docs/Arrow功能对照与差距清单.md`
  - `docs/Arrow补齐实施清单.md`
  - `docs/工作区隔离_方案与任务分配.md`
  - `docs/发布与版本管理.md`
  - `docs/发布记录.md`
  - `docs/t3code-全流程技术文档.md`

## 版本

当前版本 1.5.0，版本号唯一来源为根目录 `version.json`。发布流程见 `docs/发布与版本管理.md`。
