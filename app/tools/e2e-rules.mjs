// 按《Agent接入协议 v0.1》第五节的五条规则逐条验。
// 用独立端口 4951 + 独立数据目录，心跳调到 2 秒，跑完自动清理。

import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

const PORT = 4951;
const BASE = `http://127.0.0.1:${PORT}`;
const RUN_DIR = NodePath.resolve("data/e2e-rules");
const DB_FILE = NodePath.join(RUN_DIR, "db.json");
const HEARTBEAT = 2;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rows = [];
const children = [];
let server = null;

function verdict(rule, ok, evidence) {
  rows.push({ rule, ok, evidence });
  console.log(`${ok ? "PASS" : "FAIL"}  ${rule}\n        ${evidence}\n`);
}

async function get(path) {
  const response = await fetch(`${BASE}${path}`);
  if (!response.ok) throw new Error(`${path} → ${response.status}`);
  return response.json();
}

async function post(path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function pair(owner) {
  return post("/api/projects/p_water/agents/pair", { owner });
}

async function waitFor(check, timeoutMs = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  return null;
}

const projectState = (data) => data.projects.find((item) => item.id === "p_water");

function spawnAgent({ script = "tools/remote-agent.mjs", name, token, owner = "", caps = "chat", dump = "", id = "" }) {
  const argv = [script, "--url", BASE, "--token", token, "--name", name, "--caps", caps];
  if (owner) argv.push("--owner", owner);
  if (dump) argv.push("--dump", dump);
  if (id) argv.push("--id", id);
  const child = NodeChildProcess.spawn(process.execPath, argv, { stdio: "ignore" });
  children.push(child);
  return child;
}

async function main() {
  NodeFs.rmSync(RUN_DIR, { recursive: true, force: true });
  NodeFs.mkdirSync(RUN_DIR, { recursive: true });
  const outFd = NodeFs.openSync(NodePath.join(RUN_DIR, "server.log"), "w");
  const errFd = NodeFs.openSync(NodePath.join(RUN_DIR, "server.err.log"), "w");
  server = NodeChildProcess.spawn(process.execPath, ["server.mjs"], {
    env: { ...process.env, PORT: String(PORT), HOST_MODE: "local", DATA_DIR: RUN_DIR, TZ_HEARTBEAT_SEC: String(HEARTBEAT) },
    stdio: ["ignore", outFd, errFd],
  });
  NodeFs.closeSync(outFd);
  NodeFs.closeSync(errFd);
  await waitFor(async () => (await fetch(`${BASE}/api/host`)).ok, 25_000);
  const legacyToken = JSON.parse(NodeFs.readFileSync(DB_FILE, "utf8")).gateway?.token ?? "";
  const members = projectState(await get("/api/state")).members.map((m) => m.name);

  // ---------- 规则一：权限跟人走 ----------
  const deniedPair = await pair("路人甲");
  spawnAgent({ name: "路人的助手", token: legacyToken, owner: "路人甲" });
  await sleep(1500);
  const outsider = (await get("/api/state")).projects.flatMap((p) =>
    (p.assistants ?? []).filter((a) => a.name === "路人的助手"),
  );
  verdict(
    "规则一 · 权限跟人走",
    deniedPair.status === 400 && outsider.length === 0,
    `给非成员「路人甲」签发接入码 → ${deniedPair.status}；用旧网关 token 自称路人甲 → 未被写入任何项目名单（成员：${members.join("、")}）`,
  );

  // ---------- 规则二：能力声明 ----------
  const pairChen = await pair("陈老师");
  const chatAgent = spawnAgent({ name: "只会聊天的助手", token: pairChen.body.code, caps: "chat" });
  await waitFor(async () => {
    const project = projectState(await get("/api/state"));
    return (project.assistants ?? []).find((item) => item.name === "只会聊天的助手") ?? null;
  }, 8000);
  await post("/api/projects/p_water/messages", { text: "@只会聊天的助手 把结论写进报告并保存", channel: "collab" });
  const refusal = await waitFor(async () => {
    const project = projectState(await get("/api/state"));
    const last = project.messages[project.messages.length - 1];
    return /能力/.test(String(last?.text)) ? last : null;
  }, 6000);
  const leakedToChatAgent = Boolean(
    await waitFor(async () => {
      const project = projectState(await get("/api/state"));
      return project.messages.find((item) => item.author === "只会聊天的助手") ?? null;
    }, 2500),
  );
  verdict(
    "规则二 · 能力声明",
    Boolean(refusal) && !leakedToChatAgent,
    refusal
      ? `只声明 chat 的 Agent 没拿到「写报告」的活；服务端回：${String(refusal.text).slice(0, 46)}…`
      : "没有拒绝，任务被派给了不具备 write 能力的 Agent",
  );

  // ---------- 规则三 A：进程退出 ----------
  const killStart = Date.now();
  chatAgent.kill("SIGKILL");
  const goneByKill = await waitFor(async () => {
    const project = projectState(await get("/api/state"));
    const row = (project.assistants ?? []).find((item) => item.name === "只会聊天的助手");
    return row && row.online === false ? row : null;
  }, 8000);
  verdict("规则三 A · 进程退出后判离线", Boolean(goneByKill), goneByKill ? `online=false，${Date.now() - killStart}ms 内` : "8 秒内没识别");

  // ---------- 规则三 B：只断心跳 ----------
  const pairZhao = await pair("小赵");
  const silentStart = Date.now();
  children.push(
    NodeChildProcess.spawn(
      process.execPath,
      ["tools/silent-agent.mjs", "--url", BASE, "--token", pairZhao.body.code, "--name", "装死的助手"],
      { stdio: "ignore" },
    ),
  );
  const silentOnline = await waitFor(async () => {
    const project = projectState(await get("/api/state"));
    const row = (project.assistants ?? []).find((item) => item.name === "装死的助手");
    return row?.online ? row : null;
  }, 8000);
  const silentGone = await waitFor(async () => {
    const project = projectState(await get("/api/state"));
    const row = (project.assistants ?? []).find((item) => item.name === "装死的助手");
    return row && row.online === false ? row : null;
  }, 15_000);
  verdict(
    "规则三 B · 心跳超时判离线（连接没断，只是不回应）",
    Boolean(silentOnline && silentGone),
    `先上线，${Date.now() - silentStart}ms 内判离线（心跳 ${HEARTBEAT}s × 2）`,
  );

  // ---------- 规则五：安全边界（抓一份真实 payload）----------
  const dumpFile = NodePath.join(RUN_DIR, "boundary-task.json");
  spawnAgent({ name: "边界探针", token: pairZhao.body.code, caps: "chat,read", dump: dumpFile });
  await waitFor(async () => {
    const project = projectState(await get("/api/state"));
    return (project.assistants ?? []).find((item) => item.name === "边界探针") ?? null;
  }, 8000);
  await post("/api/projects/p_water/messages", { text: "@边界探针 读一下资料，说说你怎么理解", channel: "collab" });
  await waitFor(async () => NodeFs.existsSync(dumpFile), 6000);
  const payload = NodeFs.existsSync(dumpFile) ? JSON.parse(NodeFs.readFileSync(dumpFile, "utf8")) : null;
  const text = JSON.stringify(payload ?? {});
  const leaksPath = /[A-Za-z]:\\\\|[A-Za-z]:\\|\/home\/|\/Users\//.test(text);
  verdict(
    "规则五 · 安全边界",
    Boolean(payload) && !leaksPath && payload?.permissions?.canWrite === false,
    payload
      ? `字段=${Object.keys(payload).join(",")}；canWrite=${payload.permissions?.canWrite}；${leaksPath ? "含本机路径（不该有）" : "不含任何绝对路径"}；上下文仅 ${payload.context?.length ?? 0} 条`
      : "没抓到 payload",
  );

  // ---------- 规则四：审计 ----------
  await sleep(600);
  const dbNow = JSON.parse(NodeFs.readFileSync(DB_FILE, "utf8"));
  const audits = Array.isArray(dbNow.audits) ? dbNow.audits : [];
  const last = audits[0];
  const complete = Boolean(last && last.agentName && last.owner && last.dispatchedBy && last.taskId && last.status === "done");
  verdict(
    "规则四 · 审计",
    complete,
    complete
      ? `audits=${audits.length} 条；最近一条：dispatchedBy=${last.dispatchedBy}，agent=${last.agentName}(${last.owner})，tokens=${last.tokens ?? "—"}，chars=${last.chars}`
      : `audits=${audits.length} 条，缺字段：${last ? Object.keys(last).join(",") : "无记录"}`,
  );

  // ---------- 主人由服务端认定 ----------
  const owners = (await get("/api/state")).projects.flatMap((p) => (p.assistants ?? []).filter((a) => a.transport === "remote"));
  const ownerOk = owners.every((a) => ["陈老师", "小赵"].includes(a.owner));
  verdict(
    "附 · 主人由服务端认定（自报无效）",
    ownerOk,
    owners.map((a) => `${a.name}→${a.owner}`).join("，") || "无远端 Agent",
  );
}

main()
  .catch((error) => console.log("执行中断：", error?.message ?? error))
  .finally(async () => {
    for (const child of children) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
    if (server) {
      try {
        server.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
    await sleep(1500);
    try {
      NodeFs.rmSync(RUN_DIR, { recursive: true, force: true });
    } catch {
      console.log(`临时目录没删掉，可手动删：${RUN_DIR}`);
    }
    const failed = rows.filter((row) => !row.ok);
    console.log(`规则检查：通过 ${rows.length - failed.length} 项，未通过 ${failed.length} 项`);
    process.exit(0);
  });
