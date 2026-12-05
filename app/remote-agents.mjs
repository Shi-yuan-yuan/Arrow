// 远端 Agent 接入：别人的 Agent 从自己机器出站连上来，事件格式对齐 ACP。
// 这一层只管连接、鉴权、心跳与投递，不认识项目与任务；注册和审计的回调由 server.mjs 注入。

import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
// 心跳间隔可按环境调小，验收时不用真等 30 秒。
const HEARTBEAT_SEC = Math.max(1, Number(process.env.TZ_HEARTBEAT_SEC ?? 30) || 30);
const OFFLINE_AFTER_MS = HEARTBEAT_SEC * 2 * 1000;

function acceptKey(key) {
  return NodeCrypto.createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
}

function encodeText(text) {
  const payload = Buffer.from(String(text), "utf8");
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x81;
  return Buffer.concat([header, payload]);
}

function encodeControl(opcode, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(2);
  header[0] = 0x80 | opcode;
  header[1] = payload.length;
  return Buffer.concat([header, payload]);
}

// 解析客户端帧：浏览器/Node 客户端一律带掩码，支持分片与控制帧。
function readFrames(state, chunk, onText) {
  state.buf = state.buf?.length ? Buffer.concat([state.buf, chunk]) : chunk;
  for (;;) {
    const buf = state.buf;
    if (buf.length < 2) return;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let length = buf[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < 4) return;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return;
      length = Number(buf.readBigUInt64BE(2));
      offset = 10;
    }
    const maskOffset = offset;
    if (masked) offset += 4;
    if (buf.length < offset + length) return;
    let payload = Buffer.from(buf.subarray(offset, offset + length));
    if (masked) {
      const mask = buf.subarray(maskOffset, maskOffset + 4);
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    }
    state.buf = buf.subarray(offset + length);

    if (opcode === 0x8) {
      state.closed = true;
      return;
    }
    if (opcode === 0x9) {
      state.socket.write(encodeControl(0xa, payload));
      continue;
    }
    if (opcode === 0xa) {
      state.lastSeen = Date.now();
      continue;
    }
    if (opcode === 0x1 || opcode === 0x0) {
      state.fragments = [...(state.fragments ?? []), payload];
      if (!fin) continue;
      const text = Buffer.concat(state.fragments).toString("utf8");
      state.fragments = [];
      onText(text);
    }
  }
}

/**
 * 挂到 http server 上。
 * options.authorize(token, req) → { ok, agentId?, owner?, name? } | false
 * options.onMessage(msg, link) / options.onOnline(link) / options.onOffline(link)
 */
export function mountRemoteAgents(server, options = {}) {
  const bus = new NodeEvents.EventEmitter();
  const links = new Map();
  const authorize = options.authorize ?? (() => ({ ok: true }));
  const log = options.log ?? (() => {});

  function send(agentId, message) {
    const link = links.get(agentId);
    if (!link || link.state.closed) return false;
    try {
      link.socket.write(encodeText(JSON.stringify(message)));
      return true;
    } catch (error) {
      log(`投递失败 ${agentId}: ${error?.message ?? error}`);
      return false;
    }
  }

  function drop(agentId, reason) {
    const link = links.get(agentId);
    if (!link) return;
    links.delete(agentId);
    try {
      link.socket.write(encodeControl(0x8));
      link.socket.destroy();
    } catch {
      /* 已经断开 */
    }
    log(`离线 ${agentId}（${reason}）`);
    bus.emit("offline", { agentId, reason });
    options.onOffline?.({ agentId, reason });
  }

  function list() {
    const at = Date.now();
    return [...links.values()].map((link) => ({
      agentId: link.agentId,
      name: link.name,
      owner: link.owner,
      capabilities: link.capabilities,
      projects: link.projects,
      online: at - link.lastSeen < OFFLINE_AFTER_MS,
      lastSeen: link.lastSeen,
      connectedAt: link.connectedAt,
    }));
  }

  server.on("upgrade", (req, socket) => {
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      return;
    }
    if (pathname !== "/agent/ws") return;

    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const token = new URL(req.url, "http://localhost").searchParams.get("token") ?? "";
    const verdict = authorize(token, req);
    if (!verdict?.ok) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${acceptKey(key)}`,
        "\r\n",
      ].join("\r\n"),
    );
    socket.setNoDelay(true);
    socket.setTimeout(0);

    const state = { socket, buf: Buffer.alloc(0), lastSeen: Date.now(), closed: false, fragments: [] };
    let link = null;

    const handle = (text) => {
      let message = null;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      state.lastSeen = Date.now();
      if (!message?.type) return;

      if (!link) {
        if (message.type !== "hello") {
          socket.write(encodeText(JSON.stringify({ type: "error", code: "hello_required", message: "先说 hello" })));
          return;
        }
        const agentId = String(message.agentId ?? verdict.agentId ?? "").trim();
        if (!agentId) {
          socket.write(encodeText(JSON.stringify({ type: "error", code: "agent_id_required" })));
          return;
        }
        link = {
          agentId,
          name: String(message.name ?? agentId).slice(0, 24),
          // 服务端认得出主人（接入码）时以服务端为准，认不出才用 Agent 自报的。
          owner: String(verdict.owner ?? message.owner ?? "").slice(0, 24),
          capabilities: Array.isArray(message.capabilities) ? message.capabilities.slice(0, 12) : [],
          // Agent 自己报上来的模型清单：服务端只负责展示和选用，不猜。
          models: Array.isArray(message.models)
            ? message.models
                .map((item) => (typeof item === "string" ? { id: item, label: item } : { id: String(item?.id ?? ""), label: String(item?.label ?? item?.id ?? "") }))
                .filter((item) => item.id)
                .slice(0, 12)
            : [],
          defaultModel: String(message.defaultModel ?? "").slice(0, 60),
          projects: verdict.projectId ? [verdict.projectId] : Array.isArray(message.projects) ? message.projects.slice(0, 20) : [],
          socket,
          state,
          connectedAt: Date.now(),
          lastSeen: Date.now(),
        };
        const previous = links.get(agentId);
        if (previous) drop(agentId, "同名的 Agent 重新连上");
        links.set(agentId, link);
        send(agentId, { type: "welcome", sessionId: agentId, serverTime: Date.now(), heartbeatSec: HEARTBEAT_SEC });
        log(`上线 ${agentId}（${link.owner || "未署名"}）`);
        bus.emit("online", link);
        options.onOnline?.(link);
        return;
      }

      link.lastSeen = Date.now();
      if (message.type === "ping") {
        send(link.agentId, { type: "pong", at: Date.now() });
        return;
      }
      bus.emit("message", message, link);
      options.onMessage?.(message, link);
    };

    socket.on("data", (chunk) => {
      if (state.closed) return;
      readFrames(state, chunk, handle);
      if (state.closed) {
        if (link) drop(link.agentId, "客户端关闭");
        else socket.destroy();
      }
    });
    socket.on("error", () => {
      if (link) drop(link.agentId, "连接出错");
    });
    socket.on("close", () => {
      if (link) drop(link.agentId, "连接断开");
    });
  });

  const timer = setInterval(() => {
    const at = Date.now();
    for (const [agentId, link] of links) {
      if (at - link.lastSeen > OFFLINE_AFTER_MS) {
        drop(agentId, "心跳超时");
        continue;
      }
      try {
        link.socket.write(encodeControl(0x9));
      } catch {
        drop(agentId, "心跳写失败");
      }
    }
  }, HEARTBEAT_SEC * 1000);
  if (timer.unref) timer.unref();

  return {
    bus,
    list,
    send,
    assign(agentId, task) {
      return send(agentId, { type: "task.assigned", ...task });
    },
    drop,
    stop() {
      clearInterval(timer);
      for (const agentId of [...links.keys()]) drop(agentId, "服务关闭");
    },
  };
}
