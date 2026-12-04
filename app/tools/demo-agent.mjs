// 本地 ACP 演示助手 —— 完全遵守 ACP 的 JSON-RPC over stdio 协议。
// 用途：不依赖任何账号登录，就能把同舟的「发消息 → 流式回话 → 权限请求 → 选项回传 → 继续」整条链路跑通。
// 它模拟一个编码助手：收到任务后分几段吐字，中途问用户一个二选一，收到选择后再给出结论。

import * as NodeReadline from "node:readline";

let sessionId = null;
let promptCount = 0;
const pendingPermissions = new Map();

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function chunk(text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 演示任务：先分析，再问用户要哪种口径，收到选择后收尾。
async function handlePrompt(id, params) {
  const prompt = (params.prompt ?? [])
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join("")
    .trim();
  promptCount += 1;

  chunk(`我收到任务了：「${prompt || "先把这件事做起来"}」。\n`);
  await sleep(260);
  chunk("我先按目标把资料过了一遍，找到一处需要你拍板的地方。\n");
  await sleep(260);
  chunk("这一步先往下走，要拿主意的我会直接列出来。\n");
  await sleep(200);

  // 真协议里的权限请求：客户端（同舟）要把 options 变成选项卡，点选后回传 optionId。
  const requestId = `perm_${promptCount}`;
  const choice = new Promise((resolve) => pendingPermissions.set(requestId, resolve));
  send({
    jsonrpc: "2.0",
    id: requestId,
    method: "session/request_permission",
    params: {
      sessionId,
      message: "报告用哪种口径来写？",
      options: [
        { optionId: "data_first", name: "数据优先", kind: "allow_once", description: "先摆数据，再配现场说法" },
        { optionId: "story_first", name: "现场优先", kind: "allow_once", description: "先讲现场，再用数据佐证" },
      ],
    },
  });

  const picked = await choice;
  const label = picked === "story_first" ? "现场优先" : "数据优先";
  await sleep(180);
  chunk(`\n好，按「${label}」来。我把这一版的结构定下来，资料清单和初稿一起给你。\n`);
  await sleep(180);
  chunk("这一步做完了，你可以在步骤里看到结果。\n");

  reply(id, { stopReason: "end_turn" });
}

const rl = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params, result } = message;

  // 客户端对权限请求的回应：id 指向 pending 的请求，把 optionId 交回去。
  if (typeof id === "string" && pendingPermissions.has(id)) {
    const resolve = pendingPermissions.get(id);
    pendingPermissions.delete(id);
    const chosen = result?.outcome?.optionId ?? result?.optionId;
    resolve(chosen ?? "data_first");
    return;
  }

  const hasId = id !== undefined;
  switch (method) {
    case "initialize":
      if (hasId) reply(id, { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "演示助手" } });
      return;
    case "notifications/initialized":
      return;
    case "session/new":
      sessionId = `demo_session_${Date.now()}`;
      if (hasId) reply(id, { sessionId });
      return;
    case "session/prompt":
      void handlePrompt(id, params ?? {});
      return;
    case "session/cancel":
      return;
    default:
      if (hasId) fail(id, -32601, `演示助手不支持：${method}`);
  }
});

rl.on("close", () => process.exit(0));
