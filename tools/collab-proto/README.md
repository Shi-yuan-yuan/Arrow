# 共编原型

最小可运行的多人共编验证：一个 Yjs room，两个客户端同时改同一份文本。

## 启动

```bash
cd tools/collab-proto
node server.mjs
```

打开 `http://localhost:4919/`，**开两个浏览器窗口**，同时编辑文本，看是否自动同步、是否显示对方头像。

## 依赖

- `yjs` — CRDT 核心
- `y-websocket` — 客户端 WebSocket provider
- `@y/websocket-server` — 服务端（y-websocket 3.x 拆出的独立包）
- `ws` — WebSocket 服务
- `y-protocols` — awareness 协议

## 验证结果（2026-12-04）

- 页面与 ESM 模块均返回 200。
- 两个 Yjs 客户端连同一房间，A 写入的内容 B 能收到：`SYNC OK`。

## Windows 坑

`path.normalize` 会把 `/` 转成 `\`，导致 `startsWith("node_modules/")` 判断失败。要先从 URL 原始路径判断是否模块请求，再 normalize。

## 下一步

这个原型只验证技术可行性，不是最终产品。确认体验后移植进 T3 Code 的 `packages/docs`：

- 换成 Tiptap 编辑器（富文本）
- 接 `packages/contracts` 的线协议
- 加权限、历史、评论
- 部署到宿主机器或站点
