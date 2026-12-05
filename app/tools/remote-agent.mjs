// 模拟「别人电脑上的 Agent」：连到 /agent/ws，领活、流式回话、交卷。
// 用法：node tools/remote-agent.mjs --url http://localhost:4930 --token <接入码> --name 陈老师的助手
// 接入码用 POST /api/projects/<项目>/agents/pair 签发；用接入码时不用写 --owner，服务端知道是谁。

import * as NodeProcess from "node:process";
import * as NodeFs from "node:fs";

const args = NodeProcess.argv.slice(2);
function arg(name, fallback = "") {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}

const base = arg("url", "http://localhost:4930");
const token = arg("token", "");
const name = arg("name", "远端助手");
const owner = arg("owner", "");
const agentId = arg("id", `remote_${Buffer.from(name).toString("hex").slice(0, 8)}`);
const capabilities = arg("caps", "chat,read").split(",").map((item) => item.trim()).filter(Boolean);
const projects = arg("projects", "").split(",").map((item) => item.trim()).filter(Boolean);
const reply = arg("reply", "");
const dump = arg("dump", "");
const models = arg("models", "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const defaultModel = arg("model", models[0] ?? "");
const artifactFolder = arg("folder", "");
const artifacts = arg("artifacts", "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);

const endpoint = `${base.replace(/^http/, "ws").replace(/\/+$/, "")}/agent/ws?token=${encodeURIComponent(token)}`;
const MAX_RETRY = 10;

function stamp() {
  return new Date().toTimeString().slice(0, 8);
}

function log(text) {
  console.log(`${stamp()}  ${text}`);
}

let socket = null;
let attempt = 0;
let retryScheduled = false;

function scheduleOnce() {
  // error 和 close 可能先后都来，别因此排两次重连。
  if (retryScheduled) return;
  retryScheduled = true;
  schedule();
}

function schedule() {
  if (attempt >= MAX_RETRY) {
    log(`重连 ${MAX_RETRY} 次都失败，退出`);
    NodeProcess.exit(1);
  }
  attempt += 1;
  const wait = Math.min(1000 * 2 ** (attempt - 1), 10_000);
  log(`${Math.round(wait / 1000)}s 后第 ${attempt} 次重连`);
  setTimeout(connect, wait);
}

function connect() {
  retryScheduled = false;
  socket = new WebSocket(endpoint);

  socket.addEventListener("open", () => {
    attempt = 0;
    log(`已连上 ${endpoint.replace(/\?.*$/, "")}`);
    socket.send(
      JSON.stringify({
        type: "hello",
        agentId,
        name,
        owner,
        version: "0.1.0",
        capabilities,
        projects,
        models: models.map((id) => ({ id, label: id })),
        defaultModel,
      }),
    );
  });

  socket.addEventListener("message", (event) => {
    let message = null;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }

    if (message.type === "welcome") {
      log(`握手完成，session=${message.sessionId}，心跳 ${message.heartbeatSec}s`);
      return;
    }

    if (message.type === "task.assigned") {
      log(`收到任务 ${message.taskId}：${String(message.text ?? "").slice(0, 60)}`);
      if (dump) {
        try {
          NodeFs.writeFileSync(dump, JSON.stringify(message, null, 2));
        } catch {
          /* 落盘失败不影响回话 */
        }
      }
      const text =
        reply || `我是 ${name}，收到你说的「${String(message.text ?? "").slice(0, 40)}」。这一步我能接，先把结论写在下面。`;
      const chunks = text.match(/.{1,12}/g) ?? [text];
      let index = 0;
      const timer = setInterval(() => {
        if (index < chunks.length) {
          socket.send(JSON.stringify({ type: "message.delta", taskId: message.taskId, text: chunks[index] }));
          index += 1;
          return;
        }
        clearInterval(timer);
        socket.send(
          JSON.stringify({
            type: "task.done",
            taskId: message.taskId,
            summary: text.slice(0, 120),
            artifacts: artifacts.map((name) => ({
              name,
              ...(artifactFolder ? { folder: artifactFolder } : {}),
            })),
            usage: { tokens: Math.ceil(text.length / 2) },
          }),
        );
        log(`任务 ${message.taskId} 已交卷`);
      }, 60);
      return;
    }

    if (message.type === "permission.request") {
      const option = message.options?.[0];
      socket.send(JSON.stringify({ type: "permission.result", taskId: message.taskId, optionId: option?.id ?? "allow" }));
      return;
    }

    if (message.type === "error") {
      log(`服务端报错：${message.code} ${message.message ?? ""}`);
      // 主人不在项目里这类错误，重连也没用，直接退出等人处理。
      if (message.code === "not_a_member") NodeProcess.exit(2);
    }
  });

  socket.addEventListener("close", () => {
    log("连接已断开");
    scheduleOnce();
  });

  socket.addEventListener("error", (event) => {
    log(`连接出错：${event?.message ?? "未知"}`);
    // 连不上时只有 error 事件，没有 close，得在这里也排一次重连。
    if (socket.readyState !== 1) scheduleOnce();
  });
}

setInterval(() => {
  if (socket && socket.readyState === 1) socket.send(JSON.stringify({ type: "ping" }));
}, 25_000);

connect();
