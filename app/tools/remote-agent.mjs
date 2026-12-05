// 模拟「别人电脑上的 Agent」：连到 /agent/ws，领活、流式回话、交卷。
// 用法：node tools/remote-agent.mjs --url http://localhost:4930 --token <网关 token> --name 小王的助手 --owner 小王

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
const owner = arg("owner", "小王");
const agentId = arg("id", `remote_${Buffer.from(name).toString("hex").slice(0, 8)}`);
const capabilities = arg("caps", "chat,read").split(",").map((item) => item.trim()).filter(Boolean);
const projects = arg("projects", "").split(",").map((item) => item.trim()).filter(Boolean);
const reply = arg("reply", "");
// 验收用：交卷时带上这些产物名（逗号分隔），服务端会登记到「Agent 产物」。
const artifacts = arg("artifacts", "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
// 验收用：把收到的任务原样落盘，证明服务端到底给了什么。
const dump = arg("dump", "");

const endpoint = `${base.replace(/^http/, "ws").replace(/\/+$/, "")}/agent/ws?token=${encodeURIComponent(token)}`;

function stamp() {
  return new Date().toTimeString().slice(0, 8);
}

function log(text) {
  console.log(`${stamp()}  ${text}`);
}

const socket = new WebSocket(endpoint);

socket.addEventListener("open", () => {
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
    const text = reply || `我是 ${name}，收到你说的「${String(message.text ?? "").slice(0, 40)}」。这一步我能接，先把结论写在下面。`;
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
          artifacts: artifacts.map((name) => ({ name })),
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
  }
});

socket.addEventListener("close", () => {
  log("连接已断开");
});

socket.addEventListener("error", (event) => {
  log(`连接出错：${event?.message ?? "未知"}`);
});

setInterval(() => {
  if (socket.readyState === 1) socket.send(JSON.stringify({ type: "ping" }));
}, 25_000);

if (NodeProcess.argv.includes("--help")) {
  console.log(JSON.stringify({ endpoint, agentId, name, owner, capabilities, projects }, null, 2));
}
