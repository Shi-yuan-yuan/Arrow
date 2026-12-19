// 服务端接口回归：diff / 检查点 / 用量 / 续跑。
// 只在系统临时目录起一个临时服务，不碰 app/data 与真实工作区。
//
// 单独跑：node app/tools/api-tests.mjs
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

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

function makeStub(dir) {
  const file = path.join(dir, "stub-codex.cjs");
  fs.writeFileSync(
    file,
    `const fs=require("node:fs");const path=require("node:path");
const emit=(o)=>process.stdout.write(JSON.stringify(o)+"\\n");
const delay=Number(process.env.STUB_DELAY_MS??0)||0;
emit({type:"thread.started",thread_id:"t_stub"});
emit({type:"item.completed",item:{type:"reasoning",text:"先看看资料再动手。"}});
fs.writeFileSync(path.join(process.cwd(),"汇总.md"),"# 汇总\\n\\n读完了。\\n","utf8");
emit({type:"item.completed",item:{type:"command_execution",command:"cat 项目说明.txt",aggregated_output:"hi",exit_code:0,status:"completed"}});
emit({type:"item.completed",item:{type:"file_change",changes:[{path:"汇总.md"}],status:"completed"}});
emit({type:"item.completed",item:{type:"agent_message",text:"读完了，已经整理成 汇总.md。"}});
setTimeout(()=>emit({type:"turn.completed"}),delay);
`,
    "utf8",
  );
  return file;
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-api-test-"));
const DATA = path.join(sandbox, "data");
fs.mkdirSync(DATA, { recursive: true });
const STUB = makeStub(sandbox);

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
  // 服务端要是崩了，把原因带出来；不然只看到 fetch ECONNRESET，不知道死因。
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
  // 轮询时偶尔会撞上 keep-alive 连接被服务端收掉（ECONNRESET）；只读请求重试两次，
  // 写请求不重试，免得重复派活。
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
  // ---------- 一、单实例：diff / 检查点 / 用量 ----------
  await ready();
  await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email: "api@test.local", password: "123456", name: "回归" }),
  });
  const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ sentence: "接口回归" }) });
  const projectId = created.body.project.id;
  check("建项目", Boolean(projectId), JSON.stringify(created.body).slice(0, 120));

  const ws = path.join(DATA, "workspaces", projectId);
  // 触发建工作区与 git 初始化
  const firstCp = await call(`/api/projects/${projectId}/checkpoints`, { method: "POST", body: JSON.stringify({ label: "基线" }) });
  check("打检查点", firstCp.status === 201 && Boolean(firstCp.body.checkpoint?.sha), JSON.stringify(firstCp.body).slice(0, 140));
  check("工作区自有 git", fs.existsSync(path.join(ws, ".git")));

  // 工作区骨架：旧列表仍然可用，新路由先冻结契约。
  // preview-merge / env / 回收 的具体断言由各自功能分支的测试文件负责（合入时会注册进 run-tests）。
  const wtList = await call(`/api/projects/${projectId}/worktrees`);
  check("工作区列表骨架保持可用", wtList.status === 200 && Array.isArray(wtList.body.worktrees), JSON.stringify(wtList.body).slice(0, 120));
  const wtMissing = await call(`/api/projects/${projectId}/worktrees/a_skeleton`);
  check("工作区详情骨架可达", wtMissing.status === 404, String(wtMissing.status));

  // 先把 a.txt 写进去并打点，这样它才算检查点里的文件，改动它才会被判成冲突。
  fs.writeFileSync(path.join(ws, "a.txt"), "第一版\n", "utf8");
  const baseCp = await call(`/api/projects/${projectId}/checkpoints`, { method: "POST", body: JSON.stringify({ label: "基线" }) });
  check("基线检查点带 label 与快照", baseCp.body.checkpoint?.label === "基线" && Boolean(baseCp.body.checkpoint?.sha), JSON.stringify(baseCp.body.checkpoint ?? null).slice(0, 120));

  fs.writeFileSync(path.join(ws, "b.txt"), "新增\n", "utf8");
  const workingDiff = await call(`/api/projects/${projectId}/diff?scope=working`);
  const diffPaths = (workingDiff.body.files ?? []).map((f) => f.path);
  check("工作区 diff 含未跟踪文件", diffPaths.includes("a.txt") && diffPaths.includes("b.txt"), diffPaths.join(","));

  fs.writeFileSync(path.join(ws, "a.txt"), "第二版\n", "utf8");
  const blocked = await call(`/api/projects/${projectId}/checkpoints/${baseCp.body.checkpoint.id}/restore`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  check("冲突时拒回滚", blocked.status === 409 && (blocked.body.conflict ?? []).includes("a.txt"), JSON.stringify(blocked.body).slice(0, 140));

  const forced = await call(`/api/projects/${projectId}/checkpoints/${baseCp.body.checkpoint.id}/restore`, {
    method: "POST",
    body: JSON.stringify({ force: true }),
  });
  check("强制回滚成功", forced.status === 200 && forced.body.ok === true, JSON.stringify(forced.body).slice(0, 140));
  check("文件内容回到快照", fs.readFileSync(path.join(ws, "a.txt"), "utf8") === "第一版\n", fs.readFileSync(path.join(ws, "a.txt"), "utf8"));
  check("后来新增的文件被清掉", !fs.existsSync(path.join(ws, "b.txt")));

  const listCp = await call(`/api/projects/${projectId}/checkpoints`);
  check("检查点列表带 restorable", typeof listCp.body.checkpoints?.[0]?.restorable === "boolean", JSON.stringify(listCp.body.checkpoints?.[0] ?? null).slice(0, 120));

  const usageAll = await call("/api/usage");
  check("用量总览可用", usageAll.status === 200 && typeof usageAll.body.total?.turns === "number", JSON.stringify(usageAll.body.total));
  const usageProject = await call(`/api/projects/${projectId}/usage`);
  check("单项目用量带名字", usageProject.body.projectName === created.body.project.name, String(usageProject.body.projectName));
  const usageText = await call("/api/usage?format=text");
  check("用量文本报告", String(usageText.body.report ?? "").includes("用量与成本统计"), String(usageText.body.report ?? "").slice(0, 40));

  // 续跑的错误分支
  const resumeMissing = await call(`/api/projects/${projectId}/runs/m_nope/resume`, { method: "POST" });
  check("续跑不存在的运行卡 404", resumeMissing.status === 404, String(resumeMissing.status));

  // ---------- 二、重启后续跑 ----------
  await waitPersisted((db) => (db.projects ?? []).some((p) => p.id === projectId));
  await stop(child);

  const dbFile = path.join(DATA, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  const project = db.projects.find((item) => item.id === projectId);
  project.assistants.push({ id: "a_reg", name: "测试助手", role: "协作助手", owner: "我", color: "#1c1c20", status: "ready", instanceId: "codex" });
  project.messages.push({
    id: "m_interrupted",
    channel: "collab",
    author: "测试助手",
    role: "assistant",
    kind: "run",
    title: "让测试助手处理：把资料过一遍",
    prompt: "把资料过一遍",
    lines: ["接收任务"],
    stopped: true,
    interrupted: true,
    stopReason: "服务重启，本轮中断",
    instanceId: "codex",
    agentId: "a_reg",
    model: "test-model",
    usage: { used: 1024, size: 200000 },
    at: Date.now(),
  });
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2), "utf8");

  child = startServer(port);
  await ready();
  await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "api@test.local", password: "123456" }),
  });

  const resumed = await call(`/api/projects/${projectId}/runs/m_interrupted/resume`, { method: "POST" });
  check("续跑返回 202", resumed.status === 202 && resumed.body.ok === true, JSON.stringify(resumed.body).slice(0, 140));

  let resultCard = null;
  for (let i = 0; i < 100; i += 1) {
    const state = await call("/api/state");
    const p = state.body.projects.find((item) => item.id === projectId);
    resultCard = (p?.messages ?? []).find((m) => m.kind === "result");
    if (resultCard) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  check("续跑真的跑出一轮结果", Boolean(resultCard), "没有结果卡");
  check("续跑结果带过程记录", (resultCard?.activities ?? []).length >= 1, JSON.stringify(resultCard?.activities ?? []).slice(0, 120));
  check("续跑结果带思考留痕", (resultCard?.activities ?? []).some((item) => item.kind === "reasoning"), JSON.stringify(resultCard?.activities ?? []).slice(0, 160));

  const runWs = resultCard?.worktree || ws;
  // 结果卡落库时这一轮的租约可能刚在释放，等到它真正松手再撤。
  let reverted = await call(`/api/projects/${projectId}/messages/${resultCard?.id}/revert`, {
    method: "POST",
    body: "{}",
  });
  for (let i = 0; i < 20 && reverted.status === 409 && reverted.body?.lease; i += 1) {
    await new Promise((r) => setTimeout(r, 150));
    reverted = await call(`/api/projects/${projectId}/messages/${resultCard?.id}/revert`, {
      method: "POST",
      body: "{}",
    });
  }
  check("撤销这一轮成功", reverted.status === 200 && reverted.body.ok === true, JSON.stringify(reverted.body).slice(0, 140));
  check("撤销后这一轮新增的文件消失", !fs.existsSync(path.join(runWs, "汇总.md")));
  const stateAfterRevert = await call("/api/state");
  const revertedCard = stateAfterRevert.body.projects
    .find((item) => item.id === projectId)
    ?.messages.find((item) => item.id === resultCard?.id);
  check("撤销后消息标记已撤销", revertedCard?.reverted === true, JSON.stringify(revertedCard?.reverted));
  const revertAgain = await call(`/api/projects/${projectId}/messages/${resultCard?.id}/revert`, {
    method: "POST",
    body: "{}",
  });
  check("重复撤销被拒", revertAgain.status === 400, String(revertAgain.status));

  // 按 Agent 看工作进程：跨轮聚合 + 改文件清单
  const process = await call(`/api/projects/${projectId}/agents/a_reg/process`);
  check(
    "Agent 工作进程可用",
    process.status === 200 && (process.body.runs ?? []).length >= 1 && typeof process.body.totals?.commands === "number",
    JSON.stringify(process.body).slice(0, 160),
  );
  check("工作进程带改文件清单", (process.body.runs ?? []).some((run) => (run.files ?? []).length > 0), JSON.stringify(process.body.runs?.[0]?.files ?? []).slice(0, 120));
  check(
    "工作进程带上下文占用",
    (process.body.runs ?? []).some((run) => run.usage?.used === 1024 && run.usage?.size === 200000),
    JSON.stringify(process.body.runs?.[0]?.usage ?? null),
  );
  const usageByModel = await call("/api/usage");
  check(
    "用量按模型分组",
    (usageByModel.body.byModel ?? []).some((row) => row.model === "test-model" && row.used === 1024),
    JSON.stringify(usageByModel.body.byModel ?? []).slice(0, 160),
  );
  const byName = await call(`/api/projects/${projectId}/agents/${encodeURIComponent("测试助手")}/process`);
  check("按名字也能查工作进程", byName.status === 200, String(byName.status));
  const noAgent = await call(`/api/projects/${projectId}/agents/a_nobody/process`);
  check("不存在的 Agent 404", noAgent.status === 404, String(noAgent.status));

  const again = await call(`/api/projects/${projectId}/runs/m_interrupted/resume`, { method: "POST" });
  check("同一轮不能重复续跑", again.status === 409, String(again.status));

  // ---------- 三、超时 / 只说了打算没动手也允许续跑 ----------
  await stop(child);
  const db2 = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  const project2 = db2.projects.find((item) => item.id === projectId);
  project2.messages.push(
    {
      id: "m_timedout", channel: "collab", author: "测试助手", role: "assistant", kind: "result",
      title: "测试助手这次没跑完（超时）", prompt: "把资料过一遍", text: "没跑完",
      timedOut: true, instanceId: "codex", agentId: "a_reg", at: Date.now(),
    },
    {
      id: "m_incomplete", channel: "collab", author: "测试助手", role: "assistant", kind: "result",
      title: "测试助手只说了打算，没动手", prompt: "把资料过一遍", text: "我先看看资料",
      incomplete: true, instanceId: "codex", agentId: "a_reg", at: Date.now(),
    },
  );
  fs.writeFileSync(dbFile, JSON.stringify(db2, null, 2), "utf8");

  child = startServer(port);
  await ready();
  await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "api@test.local", password: "123456" }),
  });

  const timeoutResume = await call(`/api/projects/${projectId}/runs/m_timedout/resume`, { method: "POST" });
  check("超时的一轮也能续跑 202", timeoutResume.status === 202 && timeoutResume.body.ok === true, JSON.stringify(timeoutResume.body).slice(0, 140));
  const incompleteResume = await call(`/api/projects/${projectId}/runs/m_incomplete/resume`, { method: "POST" });
  check("只说了打算也能续跑 202", incompleteResume.status === 202 && incompleteResume.body.ok === true, JSON.stringify(incompleteResume.body).slice(0, 140));

  // ---------- 四、租约：有任务在跑时不许回滚 ----------
  await stop(child);
  child = startServer(port, { STUB_DELAY_MS: "5000" });
  await ready();
  await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "api@test.local", password: "123456" }),
  });

  const dispatched = await call(`/api/projects/${projectId}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "@测试助手 再把资料过一遍", channel: "collab" }),
  });
  check("派活请求被接受", dispatched.status < 400, `${dispatched.status} ${JSON.stringify(dispatched.body).slice(0, 140)}`);

  // v10 数据模型：运行卡必须带 runId/rootRunId/status，刷新后仍能定位这次运行。
  let runCard = null;
  for (let i = 0; i < 40; i += 1) {
    const state = await call("/api/state");
    const p = state.body.projects.find((item) => item.id === projectId);
    runCard = (p?.messages ?? []).filter((m) => m.kind === "run" && m.author === "测试助手").at(-1) ?? null;
    if (runCard?.status === "working") break;
    runCard = null;
    await new Promise((r) => setTimeout(r, 150));
  }
  check(
    "运行卡带 runId 与根关系",
    Boolean(runCard?.runId) && runCard.status === "working" && runCard.rootRunId === runCard.runId,
    JSON.stringify(runCard ?? null).slice(0, 200),
  );

  let held = null;
  for (let i = 0; i < 40; i += 1) {
    const leaseList = await call("/api/leases");
    held = (leaseList.body.leases ?? [])[0] ?? null;
    if (held) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  check("运行中的任务占用工作区租约", Boolean(held) && held.agentName === "测试助手", JSON.stringify(held));

  const leasedCp = await call(`/api/projects/${projectId}/checkpoints`);
  check("检查点列表标出占用中", (leasedCp.body.checkpoints ?? []).some((item) => item.leased === true), JSON.stringify(leasedCp.body.checkpoints?.[0] ?? null).slice(0, 160));

  // 第二个任务撞上同一个工作区：应该排队，而不是抢着写。
  const queuedDispatch = await call(`/api/projects/${projectId}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "@测试助手 顺带再检查一遍", channel: "collab" }),
  });
  check("第二个任务派活被接受", queuedDispatch.status < 400, String(queuedDispatch.status));
  let queuedNotice = "";
  for (let i = 0; i < 40; i += 1) {
    const state = await call("/api/state");
    const p = state.body.projects.find((item) => item.id === projectId);
    queuedNotice = (p?.messages ?? []).map((m) => String(m.text ?? "")).find((text) => text.includes("先排队")) ?? "";
    if (queuedNotice) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  check("撞车时提示排队而不是并行写", queuedNotice.includes("先排队") && queuedNotice.includes("测试助手"), queuedNotice.slice(0, 120));

  const blockedRestore = await call(`/api/projects/${projectId}/checkpoints/${baseCp.body.checkpoint.id}/restore`, {
    method: "POST",
    body: JSON.stringify({ force: true }),
  });
  check(
    "占用中回滚被拒并说明原因",
    blockedRestore.status === 409 && String(blockedRestore.body.error ?? "").includes("干活") && blockedRestore.body.lease?.agentName === "测试助手",
    JSON.stringify(blockedRestore.body).slice(0, 200),
  );
  const blockedSnapshot = await call(`/api/projects/${projectId}/checkpoints`, {
    method: "POST",
    body: JSON.stringify({ label: "占用中打点" }),
  });
  check(
    "占用中手动打点被拒",
    blockedSnapshot.status === 409 && String(blockedSnapshot.body.error ?? "").includes("打检查点") && blockedSnapshot.body.lease?.agentName === "测试助手",
    JSON.stringify(blockedSnapshot.body).slice(0, 200),
  );

  let drained = false;
  for (let i = 0; i < 120; i += 1) {
    try {
      const leaseList = await call("/api/leases");
      const state = await call("/api/state");
      const working = (state.body.executions ?? []).filter((item) => item.status === "working");
      if ((leaseList.body.leases ?? []).length === 0 && working.length === 0) {
        // 连查两次，避免两轮之间那一瞬间的空档。
        await new Promise((r) => setTimeout(r, 300));
        const againLeases = await call("/api/leases");
        if ((againLeases.body.leases ?? []).length === 0) {
          drained = true;
          break;
        }
      }
    } catch (error) {
      // 把「第几轮、服务端还在不在」打出来，ECONNRESET 才定位得到是网络抖动还是服务端死了。
      process.stderr.write(`[drain] 第 ${i} 轮失败：${error?.cause?.code ?? error?.message} pid=${child.pid} exitCode=${child.exitCode}\n`);
      throw error;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  check("排队的两轮都跑完后租约清空", drained);

  const restoreAfter = await call(`/api/projects/${projectId}/checkpoints/${baseCp.body.checkpoint.id}/restore`, {
    method: "POST",
    body: JSON.stringify({ force: true }),
  });
  check("没有任务在跑时可以正常回滚", restoreAfter.status === 200 && restoreAfter.body.ok === true, JSON.stringify(restoreAfter.body).slice(0, 160));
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
