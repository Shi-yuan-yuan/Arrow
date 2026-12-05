// BYOA 端到端验收：起一个独立服务实例 + 两个远端 Agent 进程，跑完整链路。
// 用法：node tools/e2e-remote.mjs
// 全程用独立的 DATA_DIR，不碰正式数据；跑完自动清理。

import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

const PORT = 4950;
const BASE = `http://127.0.0.1:${PORT}`;
const RUN_DIR = NodePath.resolve("data/e2e-run");
const DB_FILE = NodePath.join(RUN_DIR, "db.json");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let server = null;
const agents = [];

function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

async function get(path) {
  const response = await fetch(`${BASE}${path}`);
  if (!response.ok) throw new Error(`${path} → HTTP ${response.status}`);
  return response.json();
}

async function post(path, body, headers = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path} → ${payload.error ?? response.status}`);
  return payload;
}

async function waitFor(label, check, timeoutMs = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      /* 服务还没起来，继续等 */
    }
    await sleep(300);
  }
  throw new Error(`等待超时：${label}`);
}

function spawnAgent({ name, token }) {
  const child = NodeChildProcess.spawn(
    process.execPath,
    ["tools/remote-agent.mjs", "--url", BASE, "--token", token, "--name", name, "--projects", "p_water"],
    { stdio: "ignore" },
  );
  agents.push({ name, child });
  return child;
}

async function main() {
  NodeFs.rmSync(RUN_DIR, { recursive: true, force: true });
  NodeFs.mkdirSync(RUN_DIR, { recursive: true });

  console.log("— 起独立服务实例 —");
  const outFd = NodeFs.openSync(NodePath.join(RUN_DIR, "server.log"), "w");
  const errFd = NodeFs.openSync(NodePath.join(RUN_DIR, "server.err.log"), "w");
  server = NodeChildProcess.spawn(process.execPath, ["server.mjs"], {
    env: { ...process.env, PORT: String(PORT), HOST_MODE: "local", DATA_DIR: RUN_DIR },
    stdio: ["ignore", outFd, errFd],
  });
  // 父进程要及时放开这两个句柄，否则收尾时目录被占着删不掉。
  NodeFs.closeSync(outFd);
  NodeFs.closeSync(errFd);
  await waitFor("服务启动", async () => (await fetch(`${BASE}/api/host`)).ok, 25_000);
  record("服务实例启动", true, `port=${PORT}`);

  const pairChen = await post("/api/projects/p_water/agents/pair", { owner: "陈老师" });
  record("按人签发接入码", Boolean(pairChen.code), `陈老师 → ${pairChen.code}（主人由服务端认定）`);

  console.log("— 起两个远端 Agent 进程 —");
  spawnAgent({ name: "陈老师的助手", token: pairChen.code });
  spawnAgent({ name: "小赵的助手", token: (await post("/api/projects/p_water/agents/pair", { owner: "小赵" })).code });

  const state = await waitFor("两个 Agent 上线", async () => {
    const data = await get("/api/state");
    const project = data.projects.find((item) => item.id === "p_water");
    const remotes = (project?.assistants ?? []).filter((item) => item.transport === "remote");
    return remotes.length === 2 && remotes.every((item) => item.online) ? { data, remotes } : null;
  });
  record(
    "两个 Agent 入册并在线",
    true,
    state.remotes.map((item) => `${item.name}(${item.owner})`).join("、"),
  );
  record(
    "远端 Agent 标记正确",
    state.remotes.every((item) => item.transport === "remote" && item.remoteId),
    `transport=remote, remoteId 已写入`,
  );

  console.log("— @ 在线 Agent —");
  const before = state.data.projects.find((item) => item.id === "p_water").messages.length;
  const replyStart = Date.now();
  await post("/api/projects/p_water/messages", { text: "@陈老师的助手 汇报一下今天的进度", channel: "collab" });
  const replied = await waitFor("远端 Agent 回话", async () => {
    const data = await get("/api/state");
    const project = data.projects.find((item) => item.id === "p_water");
    const message = project.messages.find((item) => item.author === "陈老师的助手");
    return message ? { data, project, message } : null;
  });
  const replyMs = Date.now() - replyStart;
  record("被 @ 的远端 Agent 回了话", Boolean(replied.message.text), `作者=${replied.message.author}，${replyMs}ms 内回话`);
  record("回话落进会话且带内容", replied.project.messages.length > before + 1, `消息数 ${before} → ${replied.project.messages.length}`);

  console.log("— 另一个 Agent 不受影响 —");
  await post("/api/projects/p_water/messages", { text: "@小赵的助手 你也说一句", channel: "collab" });
  const second = await waitFor("第二个 Agent 回话", async () => {
    const data = await get("/api/state");
    const project = data.projects.find((item) => item.id === "p_water");
    const mine = project.messages.filter((item) => item.author === "陈老师的助手").length;
    const other = project.messages.find((item) => item.author === "小赵的助手");
    return other ? { mine, other } : null;
  });
  record("两个 Agent 各回各的", second.mine === 1, `陈老师=${second.mine} 条，小赵=1 条`);

  console.log("— 杀掉一个，验证离线 —");
  const target = agents.find((item) => item.name === "陈老师的助手");
  const offlineStart = Date.now();
  target.child.kill();
  const offline = await waitFor("离线状态", async () => {
    const data = await get("/api/state");
    const project = data.projects.find((item) => item.id === "p_water");
    const agent = (project.assistants ?? []).find((item) => item.name === "陈老师的助手");
    return agent && agent.online === false ? agent : null;
  });
  record("进程退出后置灰", offline.online === false, `online=false，${Date.now() - offlineStart}ms 内识别`);

  const beforeOffline = (await get("/api/state")).projects.find((item) => item.id === "p_water").messages.length;
  await post("/api/projects/p_water/messages", { text: "@陈老师的助手 你还在吗", channel: "collab" });
  const notice = await waitFor("@ 离线 Agent 有提示", async () => {
    const data = await get("/api/state");
    const project = data.projects.find((item) => item.id === "p_water");
    const message = project.messages[project.messages.length - 1];
    return project.messages.length > beforeOffline && /不在线/.test(String(message.text)) ? message : null;
  });
  record("@ 离线 Agent 明确提示", /不在线/.test(notice.text), notice.text.slice(0, 40));
  record("离线时不会假装有人回话", !notice.author.includes("陈老师的助手"), `作者=${notice.author}`);

  console.log("— 浏览器侧视角 —");
  const final = await get("/api/state");
  const project = final.projects.find((item) => item.id === "p_water");
  const remoteRows = (project.assistants ?? []).filter((item) => item.transport === "remote");
  record(
    "名单里保留离线 Agent（不消失）",
    remoteRows.length === 2 && remoteRows.some((item) => !item.online),
    remoteRows.map((item) => `${item.name}=${item.online ? "在线" : "离线"}`).join("、"),
  );
}

main()
  .catch((error) => {
    record("执行中断", false, error?.message ?? String(error));
  })
  .finally(async () => {
    for (const item of agents) {
      try {
        item.child.kill("SIGKILL");
      } catch {
        /* 已经退出 */
      }
    }
    if (server) {
      try {
        server.kill("SIGKILL");
      } catch {
        /* 已经退出 */
      }
    }
    await sleep(1500);
    try {
      NodeFs.rmSync(RUN_DIR, { recursive: true, force: true });
      console.log(`独立数据目录已清理：${RUN_DIR}`);
    } catch {
      console.log(`临时目录没删掉（进程可能还没退干净），可手动删：${RUN_DIR}`);
    }

    const failed = results.filter((item) => !item.ok);
    console.log(`\n合计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
    process.exit(failed.length ? 1 : 0);
  });
