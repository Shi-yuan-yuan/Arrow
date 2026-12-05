// 验收专用：连上后报个 hello，然后装死（不回心跳、不回应任何帧）。
// 用来验证「心跳超时判离线」这条，而不是只验「进程被杀」。

import * as NodeNet from "node:net";
import * as NodeProcess from "node:process";

const args = NodeProcess.argv.slice(2);
const arg = (name, fallback = "") => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};

const url = new URL(arg("url", "http://127.0.0.1:4951"));
const token = arg("token", "");
const name = arg("name", "装死的助手");
const owner = arg("owner", "小王");
const agentId = arg("id", `mute_${Date.now().toString(36)}`);

const socket = NodeNet.connect({ host: url.hostname, port: Number(url.port) }, () => {
  socket.write(
    [
      `GET /agent/ws?token=${encodeURIComponent(token)} HTTP/1.1`,
      `Host: ${url.host}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "\r\n",
    ].join("\r\n"),
  );
});

function frame(text) {
  const payload = Buffer.from(text);
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | payload.length;
  } else {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  header[0] = 0x81;
  return Buffer.concat([header, mask, masked]);
}

let upgraded = false;
socket.on("data", (chunk) => {
  if (upgraded) return; // 之后什么都不回，连 ping 也不 pong
  if (!String(chunk).includes("101")) return;
  upgraded = true;
  socket.write(frame(JSON.stringify({ type: "hello", agentId, name, owner, capabilities: ["chat"], projects: ["p_water"] })));
  console.log("已握手，开始装死");
});

socket.on("error", () => {});
