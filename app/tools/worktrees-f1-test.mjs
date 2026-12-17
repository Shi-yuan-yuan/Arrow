// F1 工作区看板回归：只读列表 / 详情、显式初始化、改动与合并状态、占用映射。
// 只在系统临时目录起一个临时服务，不碰 app/data 与真实工作区。
//
// 单独跑：node app/tools/worktrees-f1-test.mjs
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { GIT_IDENTITY, gitSync } from "../lib/git.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const ENTRY = path.join(ROOT, "app", "server.mjs");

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

// 假 Codex 跑完会停在「等放行」上：只有看到放行文件才发 turn.completed。
// 这样工作区租约稳定保持，不受 git 命令在慢机器上的耗时影响。
function makeStub(dir, releaseFlag) {
  const file = path.join(dir, "stub-codex.cjs");
  fs.writeFileSync(
    file,
    `const fs=require("node:fs");const path=require("node:path");
const emit=(o)=>process.stdout.write(JSON.stringify(o)+"\\n");
const releaseFlag=${JSON.stringify(releaseFlag)};
emit({type:"thread.started",thread_id:"t_stub"});
emit({type:"item.completed",item:{type:"reasoning",text:"先看看资料再动手。"}});
fs.writeFileSync(path.join(process.cwd(),"汇总.md"),"# 汇总\\n\\n读完了。\\n","utf8");
emit({type:"item.completed",item:{type:"agent_message",text:"读完了，已经整理成 汇总.md。"}});
const startedAt=Date.now();
const tick=()=>{
  if (fs.existsSync(releaseFlag) || Date.now()-startedAt > 30000) { emit({type:"turn.completed"}); return; }
  setTimeout(tick, 100);
};
tick();
`,
    "utf8",
  );
  return file;
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-wt-f1-"));
const DATA = path.join(sandbox, "data");
fs.mkdirSync(DATA, { recursive: true });
const RELEASE_FLAG = path.join(sandbox, "release-agent.flag");
const STUB = makeStub(sandbox, RELEASE_FLAG);

let BASE = "";
let cookie = "";

function startServer(port, extraEnv = {}) {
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
      CODEX_CLI: STUB,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));
  child.on("exit", (code, signal) => {
    if (code !== 0 && code !== null) process.stderr.write(`[server pid=${child.pid}] 退出了 code=${code} signal=${signal}\n`);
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

try {
  await ready();
  const reg = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email: "wt-f1@test.local", password: "123456", name: "看板" }),
  });
  check("注册测试账号", reg.status < 400, `${reg.status} ${JSON.stringify(reg.body).slice(0, 120)}`);

  const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ sentence: "工作区看板回归" }) });
  const projectId = created.body.project?.id;
  check("建项目", created.status === 201 && Boolean(projectId), JSON.stringify(created.body).slice(0, 120));

  const added = await call(`/api/projects/${projectId}/assistants`, {
    method: "POST",
    body: JSON.stringify({ name: "测试助手", instanceId: "codex" }),
  });
  const agentId = added.body.assistant?.id;
  check("建助手", added.status === 201 && Boolean(agentId), JSON.stringify(added.body).slice(0, 140));

  // 只打开并行开关、不触发初始化：直接改落盘状态里的 project.parallel 再重启。
  const persisted = await waitPersisted(
    (db) => (db.projects ?? []).some((p) => p.id === projectId && (p.assistants ?? []).some((a) => a.id === agentId)),
  );
  check("建好的项目已落盘", persisted);
  await stop(child);
  const dbFile = path.join(DATA, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  db.projects.find((p) => p.id === projectId).parallel = true;
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2), "utf8");

  child = startServer(port);
  await ready();
  await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "wt-f1@test.local", password: "123456" }),
  });

  const ws = path.join(DATA, "workspaces", projectId);
  const wtRoot = path.join(ws, "worktrees");
  const repoDir = path.join(ws, "repo");
  const wtDir = path.join(wtRoot, agentId);
  const branch = `agent/${agentId}`;
  const listUrl = `/api/projects/${projectId}/worktrees`;
  const detailUrl = `${listUrl}/${agentId}`;

  // ---------- 一、未初始化：只读，不建目录 ----------
  const before = await call(listUrl);
  const beforeView = before.body.worktrees?.[0];
  check(
    "列表返回 enabled 与助手工作区",
    before.status === 200 && before.body.enabled === true && before.body.worktrees?.length === 1,
    JSON.stringify(before.body).slice(0, 160),
  );
  check(
    "未初始化时 exists=false 且字段默认完整",
    beforeView?.agentId === agentId &&
      beforeView?.agentName === "测试助手" &&
      beforeView?.branch === branch &&
      beforeView?.path === wtDir &&
      beforeView?.exists === false &&
      beforeView?.dirty === 0 &&
      beforeView?.ahead === 0 &&
      beforeView?.behind === 0 &&
      beforeView?.lastAt === null &&
      beforeView?.sizeBytes === null &&
      beforeView?.leased === null &&
      beforeView?.merged === false,
    JSON.stringify(beforeView),
  );
  check(
    "未初始化时列表不创建 worktrees / repo 目录",
    !fs.existsSync(wtRoot) && !fs.existsSync(repoDir),
    `worktrees=${fs.existsSync(wtRoot)} repo=${fs.existsSync(repoDir)}`,
  );

  const detailBefore = await call(detailUrl);
  check(
    "未初始化时详情只读且 exists=false",
    detailBefore.status === 200 &&
      detailBefore.body.exists === false &&
      detailBefore.body.agentId === agentId &&
      !fs.existsSync(wtRoot) &&
      !fs.existsSync(repoDir),
    JSON.stringify(detailBefore.body).slice(0, 160),
  );

  // ---------- 二、显式初始化 ----------
  const initRes = await call(detailUrl, { method: "POST", body: "{}" });
  check("显式初始化工作区 201", initRes.status === 201 && initRes.body.ok === true, JSON.stringify(initRes.body).slice(0, 160));
  check("初始化后工作区与仓库目录存在", fs.existsSync(wtDir) && fs.existsSync(repoDir));
  const afterInit = await call(detailUrl);
  check(
    "初始化后详情 exists=true",
    afterInit.status === 200 && afterInit.body.exists === true && afterInit.body.path === wtDir && afterInit.body.branch === branch,
    JSON.stringify(afterInit.body).slice(0, 160),
  );

  // ---------- 三、改动 / 提交 / 合并 / 落后 ----------
  fs.writeFileSync(path.join(wtDir, "board.txt"), "看板改动\n", "utf8");
  const dirtyView = await call(detailUrl);
  check("写入文件后 dirty=1", dirtyView.body.dirty === 1, JSON.stringify(dirtyView.body).slice(0, 200));
  check(
    "写入文件后 lastAt 有值且 sizeBytes>0",
    typeof dirtyView.body.lastAt === "number" &&
      dirtyView.body.lastAt > 0 &&
      typeof dirtyView.body.sizeBytes === "number" &&
      dirtyView.body.sizeBytes > 0,
    `lastAt=${dirtyView.body.lastAt} sizeBytes=${dirtyView.body.sizeBytes}`,
  );
  check("空闲时 leased 为 null", dirtyView.body.leased === null, JSON.stringify(dirtyView.body.leased));

  gitSync([...GIT_IDENTITY, "add", "-A"], wtDir);
  gitSync([...GIT_IDENTITY, "commit", "-m", "工作区改动"], wtDir);
  const committed = await call(detailUrl);
  check("提交后 dirty=0", committed.body.dirty === 0, String(committed.body.dirty));
  check("提交后 ahead=1", committed.body.ahead === 1, String(committed.body.ahead));
  check("提交后 merged=false", committed.body.merged === false, String(committed.body.merged));

  gitSync([...GIT_IDENTITY, "checkout", "main"], repoDir);
  gitSync([...GIT_IDENTITY, "merge", branch], repoDir);
  const mergedView = await call(detailUrl);
  check("分支合入 main 后 merged=true", mergedView.body.merged === true, JSON.stringify(mergedView.body).slice(0, 200));
  check(
    "合入 main 后 ahead=0 且 behind=0",
    mergedView.body.ahead === 0 && mergedView.body.behind === 0,
    `ahead=${mergedView.body.ahead} behind=${mergedView.body.behind}`,
  );

  fs.writeFileSync(path.join(repoDir, "main-only.txt"), "主线前进\n", "utf8");
  gitSync([...GIT_IDENTITY, "add", "-A"], repoDir);
  gitSync([...GIT_IDENTITY, "commit", "-m", "主线前进"], repoDir);
  const behindView = await call(listUrl);
  const behindRow = behindView.body.worktrees?.find((item) => item.agentId === agentId);
  check("main 前进后 behind 正确", behindRow?.behind === 1, `behind=${behindRow?.behind}`);

  // ---------- 四、详情完整字段与 404 ----------
  const full = await call(detailUrl);
  const expectedKeys = [
    "agentId",
    "agentName",
    "branch",
    "path",
    "exists",
    "dirty",
    "ahead",
    "behind",
    "lastAt",
    "sizeBytes",
    "leased",
    "merged",
  ];
  const missing = expectedKeys.filter((key) => !(key in (full.body ?? {})));
  check(
    "详情返回完整字段",
    full.status === 200 && missing.length === 0,
    `missing=${missing.join(",")} body=${JSON.stringify(full.body).slice(0, 200)}`,
  );
  check(
    "详情字段值与工作区一致",
    full.body.agentId === agentId &&
      full.body.agentName === "测试助手" &&
      full.body.branch === branch &&
      full.body.path === wtDir &&
      full.body.exists === true &&
      typeof full.body.dirty === "number" &&
      typeof full.body.ahead === "number" &&
      typeof full.body.behind === "number" &&
      typeof full.body.merged === "boolean" &&
      typeof full.body.lastAt === "number" &&
      typeof full.body.sizeBytes === "number",
    JSON.stringify(full.body).slice(0, 220),
  );

  const unknown = await call(`${listUrl}/a_missing`);
  check(
    "未知 Agent 返回 404",
    unknown.status === 404 && unknown.body.error === "没有这位 Agent",
    `${unknown.status} ${JSON.stringify(unknown.body).slice(0, 120)}`,
  );

  // ---------- 五、占用中的租约映射 ----------
  const dispatched = await call(`/api/projects/${projectId}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "@测试助手 跑一下工作区看板", channel: "collab" }),
  });
  check("派活请求被接受", dispatched.status < 400, `${dispatched.status} ${JSON.stringify(dispatched.body).slice(0, 140)}`);

  // 假 Codex 占着租约等我们放行，详情和列表都能稳定读到占用状态。
  let leasedView = null;
  let leasedRow = null;
  for (let i = 0; i < 40; i += 1) {
    const current = await call(detailUrl);
    if (current.body?.leased) {
      leasedView = current.body;
      const listed = await call(listUrl);
      leasedRow = listed.body.worktrees?.find((item) => item.agentId === agentId) ?? null;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  fs.writeFileSync(RELEASE_FLAG, "done", "utf8");
  check(
    "占用时 leased 非空并映射 agentName/task/since",
    Boolean(leasedView?.leased) &&
      leasedView.leased.agentName === "测试助手" &&
      typeof leasedView.leased.task === "string" &&
      leasedView.leased.task.length > 0 &&
      typeof leasedView.leased.since === "number",
    JSON.stringify(leasedView?.leased ?? null),
  );
  check("列表中同样带出 leased", Boolean(leasedRow?.leased) && leasedRow.leased.agentName === "测试助手", JSON.stringify(leasedRow?.leased ?? null));
} catch (error) {
  console.error(error);
  failed += 1;
} finally {
  await stop(child);
  try {
    fs.rmSync(sandbox, { recursive: true, force: true });
  } catch {
    /* 临时目录删不掉不影响结果 */
  }
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
