// 本地 ACP 演示助手 —— 完全遵守 ACP 的 JSON-RPC over stdio 协议。
// 用途：不依赖任何账号登录，就能把同舟的「发消息 → 流式回话 → 权限请求 → 选项回传 → 继续」整条链路跑通。
// 同时支持 session/cancel 真中断与 session/load 恢复上下文。

import * as NodeReadline from "node:readline";

let sessionId = null;
let promptCount = 0;
let nextId = 100;
const pendingPermissions = new Map();
const pendingRequests = new Map();
const activePrompt = { id: null, cancelled: false, listeners: new Set() };
const transcripts = new Map();

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

// 助手向客户端发请求（读/写文件），等同舟回结果。
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pendingRequests.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function remember(text) {
  if (!transcripts.has(sessionId)) transcripts.set(sessionId, []);
  transcripts.get(sessionId).push(text.trim());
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

// wait 可被 session/cancel 打断：注册监听，取消时 resolve(true)。
function wait(ms) {
  if (activePrompt.cancelled) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onCancel = () => {
      clearTimeout(timer);
      activePrompt.listeners.delete(onCancel);
      resolve(true);
    };
    const timer = setTimeout(() => {
      activePrompt.listeners.delete(onCancel);
      resolve(false);
    }, ms);
    activePrompt.listeners.add(onCancel);
  });
}

function waitForChoice(requestId) {
  return new Promise((resolve) => {
    const onCancel = () => {
      pendingPermissions.delete(requestId);
      activePrompt.listeners.delete(onCancel);
      resolve({ cancelled: true });
    };
    activePrompt.listeners.add(onCancel);
    pendingPermissions.set(requestId, (value) => {
      activePrompt.listeners.delete(onCancel);
      resolve({ value });
    });
  });
}

function finish(id, stopReason) {
  activePrompt.id = null;
  activePrompt.cancelled = false;
  activePrompt.listeners.clear();
  reply(id, { stopReason });
}

// 演示任务：先分析，再问用户要哪种口径，收到选择后收尾。
async function handlePrompt(id, params) {
  const prompt = (params.prompt ?? [])
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join("")
    .trim();
  promptCount += 1;
  activePrompt.id = id;
  activePrompt.cancelled = false;

  const say = (text) => {
    remember(text);
    chunk(text);
  };

  // 续接时把上一轮结论带出来，让「没丢上下文」在界面上可见。
  const history = transcripts.get(sessionId) ?? [];
  if (history.length > 0) say(`我们上一轮已经做过：${history[history.length - 1]}\n`);
  say(`我收到任务了：「${prompt || "先把这件事做起来"}」。\n`);
  if (await wait(260)) return finish(id, "cancelled");

  // 真工具调用：通过 ACP 读一份项目资料，读到什么就照实说。
  const read = await request("fs/read_text_file", { sessionId, path: "项目说明.txt" });
  const readContent = read?.result?.content ?? "";
  say(readContent ? `我先读了项目说明：${readContent.trim().slice(0, 60)}\n` : "我先看了资料区，暂时没有可读取的说明文件。\n");
  if (await wait(220)) return finish(id, "cancelled");
  say("资料过了一遍，找到一处需要你拍板的地方。\n");
  if (await wait(260)) return finish(id, "cancelled");
  say("这一步先往下走，要拿主意的我会直接列出来。\n");
  if (await wait(200)) return finish(id, "cancelled");

  // 真协议里的权限请求：客户端（同舟）要把 options 变成选项卡，点选后回传 optionId。
  const requestId = `perm_${promptCount}`;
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

  const answer = await waitForChoice(requestId);
  if (answer.cancelled) return finish(id, "cancelled");
  const label = answer.value === "story_first" ? "现场优先" : "数据优先";
  if (await wait(180)) return finish(id, "cancelled");

  // 真工具调用：通过 ACP 把成果写回项目，文件会登记到资料区。
  const fileName = `报告提纲_${label}.md`;
  const body = `# 报告提纲（${label}）\n\n任务：${prompt}\n\n按「${label}」口径组织：\n- 资料清单\n- 初稿结构\n- 待补数据\n`;
  const written = await request("fs/write_text_file", { sessionId, path: fileName, content: body });
  say(written?.error ? "\n写文件没成功，我先口头给你结论。\n" : `\n好，按「${label}」来。我把《${fileName}》写进了资料区，你打开就能看到。\n`);
  if (await wait(180)) return finish(id, "cancelled");
  say("这一步做完了，你可以在资料区和步骤里看到结果。\n");

  // 按 ACP 报一次上下文用量，让 Arrow 的卡片能显示这一轮占了多少。
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "usage_update", used: 1280 + promptCount * 120, size: 131072 } },
  });

  finish(id, "end_turn");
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

  // 客户端对我们自己发起的请求（读/写文件）的回应。
  if (pendingRequests.has(id)) {
    pendingRequests.get(id)({ result, error: message.error });
    pendingRequests.delete(id);
    return;
  }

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
      transcripts.set(sessionId, []);
      if (hasId) reply(id, { sessionId });
      return;
    case "session/load":
      sessionId = params?.sessionId || sessionId;
      transcripts.set(sessionId, Array.isArray(params?.transcript) ? params.transcript : []);
      if (hasId) reply(id, { sessionId });
      return;
    case "session/prompt":
      void handlePrompt(id, params ?? {});
      return;
    case "session/cancel":
      activePrompt.cancelled = true;
      for (const listener of [...activePrompt.listeners]) listener();
      return;
    default:
      if (hasId) fail(id, -32601, `演示助手不支持：${method}`);
  }
});

rl.on("close", () => process.exit(0));
