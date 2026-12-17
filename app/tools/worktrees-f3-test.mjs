// F3 独立实例回归：env 接口返回独立 dataDir / 端口顺延 / 启动命令 / 不建 worktree 与 repo / 未知 Agent 404。
// 在系统临时目录起一个临时服务，不碰 app/data 与真实工作区。
//
// 单独跑：node app/tools/worktrees-f3-test.mjs
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const ENTRY = path.join(ROOT, "app", "server.mjs");
const PORT_BASE = 4951;
const PORT_TRIES = 100;

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  if (!ok) failed += 1;
};

function freePort() {
  return new Promise((resolve, reject) => {
    const tester = net.createServer();
    tester.once("error", reject);
    tester.listen(0, "127.0.0.1", () => {
      const { port } = tester.address();
      tester.close(() => resolve(port));
    });
  });
}

function probeFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once("error", () => resolve(false));
    tester.listen(port, "127.0.0.1", () => {
      tester.close(() => resolve(true));
    });
  });
}

function occupy(port) {
  return new Promise((resolve, reject) => {
    const holder = net.createServer();
    holder.once("error", reject);
    holder.listen(port, "127.0.0.1", () => resolve(holder));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// 与服务端同一套规则：从 start 起顺延找空闲端口，跳过 reserved。
async function expectedPort(start, reserved = new Set()) {
  for (let offset = 0; offset < PORT_TRIES; offset += 1) {
    const port = start + offset;
    if (reserved.has(port)) continue;
    if (await probeFree(port)) return port;
  }
  return null;
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-f3-test-"));
const DATA = path.join(sandbox, "data");
fs.mkdirSync(DATA, { recursive: true });

let BASE = "";
let cookie = "";

function startServer(port) {
  const child = spawn(process.execPath, [ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: DATA,
      HOST_MODE: "local",
      STORE_BACKEND: "file",
      SUPABASE_URL: "",
      SUPABASE_SERVICE_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));
  child.on("exit", (code, signal) => {
    if (code !== 0) process.stderr.write(`[server pid=${child.pid}] 退出了 code=${code} signal=${signal}\n`);
  });
  return child;
}

async function ready() {
  for (let i = 0; i < 80; i += 1) {
    try {
      if ((await fetch(`${BASE}/api/state`)).ok) return;
    } catch {
      /* 等启动 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("服务没起来");
}

async function call(pathname, init = {}) {
  const method = String(init.method ?? "GET").toUpperCase();
  const attempt = async () => {
    const headers = { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) };
    const res = await fetch(BASE + pathname, { ...init, headers });
    const set = res.headers.getSetCookie?.() ?? [];
    if (set.length) cookie = set.map((item) => item.split(";")[0]).join("; ");
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  for (let round = 0; ; round += 1) {
    try {
      return await attempt();
    } catch (error) {
      const code = String(error?.cause?.code ?? "");
      const retryable = method === "GET" && (code === "ECONNRESET" || code === "ECONNREFUSED");
      if (!retryable || round >= 2) throw error;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function stop(child) {
  child.kill();
  await new Promise((r) => setTimeout(r, 700));
}

async function waitPersisted(predicate) {
  const file = path.join(DATA, "db.json");
  for (let i = 0; i < 50; i += 1) {
    try {
      if (predicate(JSON.parse(fs.readFileSync(file, "utf8")))) return true;
    } catch {
      /* 正在写 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const port = await freePort();
BASE = `http://127.0.0.1:${port}`;
let child = startServer(port);
const holders = [];

try {
  await ready();
  await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email: "f3@test.local", password: "123456", name: "回归" }),
  });
  const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ sentence: "F3 独立实例" }) });
  const projectId = created.body.project?.id;
  check("建项目", Boolean(projectId), JSON.stringify(created.body).slice(0, 120));

  const first = await call(`/api/projects/${projectId}/assistants`, {
    method: "POST",
    body: JSON.stringify({ name: "助手甲", role: "协作助手" }),
  });
  const second = await call(`/api/projects/${projectId}/assistants`, {
    method: "POST",
    body: JSON.stringify({ name: "助手乙", role: "协作助手" }),
  });
  const agentA = first.body.assistant?.id;
  const agentB = second.body.assistant?.id;
  check("添加两个助手", Boolean(agentA && agentB), JSON.stringify([first.status, second.status]));

  // 打开 parallel 走接口会立刻建 repo 与 worktree；这里直接改落盘状态，保持“干净”状态验证 env 不建目录。
  const persisted = await waitPersisted((db) =>
    (db.projects ?? []).some((p) => p.id === projectId && (p.assistants ?? []).length === 2),
  );
  check("项目与助手落盘", persisted);
  await stop(child);
  const dbFile = path.join(DATA, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  const savedProject = db.projects.find((item) => item.id === projectId);
  savedProject.parallel = true;
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2), "utf8");

  child = startServer(port);
  await ready();
  await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "f3@test.local", password: "123456" }),
  });

  const ws = path.join(DATA, "workspaces", projectId);

  // ---------- 一、env 返回 dataDir / port / command ----------
  const expectA = await expectedPort(PORT_BASE);
  const reserved = new Set();
  if (expectA !== null) reserved.add(expectA);
  const expectB = await expectedPort(PORT_BASE + 1, reserved);

  const envA = await call(`/api/projects/${projectId}/worktrees/${agentA}/env`);
  const envB = await call(`/api/projects/${projectId}/worktrees/${agentB}/env`);
  check("env 接口 200", envA.status === 200 && envB.status === 200, JSON.stringify([envA.status, envB.status, envA.body]).slice(0, 200));

  const dataDirA = path.join(ws, "instances", agentA);
  const dataDirB = path.join(ws, "instances", agentB);
  check(
    "dataDir 位于 workspaces/<pid>/instances/<agentId>",
    envA.body.dataDir === dataDirA && envB.body.dataDir === dataDirB,
    JSON.stringify([envA.body.dataDir, envB.body.dataDir]),
  );
  check(
    "调用后实例数据目录已创建",
    fs.existsSync(dataDirA) && fs.statSync(dataDirA).isDirectory() && fs.existsSync(dataDirB) && fs.statSync(dataDirB).isDirectory(),
  );
  check(
    "端口按 Agent 序号从 4951/4952 起错开",
    envA.body.port === expectA && envB.body.port === expectB && envA.body.port !== envB.body.port,
    `实际 ${envA.body.port}/${envB.body.port}，预期 ${expectA}/${expectB}`,
  );
  check(
    "返回 agentId 与数字端口",
    envA.body.agentId === agentA && envB.body.agentId === agentB && Number.isInteger(envA.body.port) && Number.isInteger(envB.body.port),
    JSON.stringify([envA.body.agentId, envB.body.agentId]),
  );
  check(
    "同一状态下重复探测端口稳定",
    (await call(`/api/projects/${projectId}/worktrees/${agentA}/env`)).body.port === envA.body.port,
  );

  // ---------- 二、启动命令内容 ----------
  const cmdA = String(envA.body.command ?? "");
  check("命令包含 dataDir", cmdA.includes(dataDirA), cmdA);
  check("命令包含端口号", cmdA.includes(String(envA.body.port)), cmdA);
  check("命令包含 app/server.mjs（含 server.mjs）", cmdA.includes("app/server.mjs") && cmdA.includes("server.mjs"), cmdA);
  check("命令包含 DATA_DIR 与 PORT 关键字", cmdA.includes("DATA_DIR") && cmdA.includes("PORT"), cmdA);

  // ---------- 三、端口被占时自动顺延 ----------
  const holder = await occupy(envA.body.port);
  holders.push(holder);
  const envAgain = await call(`/api/projects/${projectId}/worktrees/${agentA}/env`);
  check(
    "占用后顺延到不同且可用的端口",
    envAgain.status === 200 &&
      envAgain.body.port !== envA.body.port &&
      envAgain.body.port >= PORT_BASE &&
      (await probeFree(envAgain.body.port)),
    JSON.stringify({ before: envA.body.port, after: envAgain.body?.port, error: envAgain.body?.error }),
  );
  check(
    "顺延后的命令同步新端口",
    String(envAgain.body.command ?? "").includes(String(envAgain.body.port)),
    String(envAgain.body.command ?? ""),
  );
  await closeServer(holder);
  holders.pop();

  // ---------- 四、env 不创建工作区/仓库 ----------
  check("env 不创建 worktrees 目录", !fs.existsSync(path.join(ws, "worktrees")));
  check("env 不创建 repo 目录", !fs.existsSync(path.join(ws, "repo")));

  // ---------- 五、未知 Agent ----------
  const missing = await call(`/api/projects/${projectId}/worktrees/a_nope/env`);
  check(
    "未知 Agent 返回 404 与文案",
    missing.status === 404 && missing.body.error === "没有这位 Agent",
    JSON.stringify({ status: missing.status, body: missing.body }),
  );
} catch (error) {
  check("测试执行没有抛异常", false, String(error?.stack ?? error));
} finally {
  for (const holder of holders) {
    try {
      await closeServer(holder);
    } catch {
      /* 已关 */
    }
  }
  await stop(child);
  try {
    fs.rmSync(sandbox, { recursive: true, force: true });
  } catch {
    /* Windows 偶尔还锁着，临时目录留着也无妨 */
  }
}

console.log(failed ? `\n${failed} 项失败` : "\nF3 独立实例全部通过");
process.exit(failed ? 1 : 0);
