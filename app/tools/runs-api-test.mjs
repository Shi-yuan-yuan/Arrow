// 阶段 1 接口回归：/runs、/runs/:id/events、/dispatches，以及 Codex token 采集。
// 单独跑：node app/tools/runs-api-test.mjs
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
const eq = (name, actual, expected) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(name, a === b, `期望 ${b}，实际 ${a}`);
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
  const file = path.join(dir, "stub-codex-usage.cjs");
  fs.writeFileSync(
    file,
    `const fs=require("node:fs");
const emit=(o)=>process.stdout.write(JSON.stringify(o)+"\\n");
emit({type:"thread.started",thread_id:"t_usage"});
emit({type:"item.completed",item:{type:"reasoning",text:"先想一下怎么做。"}});
emit({type:"item.started",item:{id:"c1",type:"command_execution",command:"echo hi"}});
emit({type:"item.completed",item:{id:"c1",type:"command_execution",command:"echo hi",aggregated_output:"hi",exit_code:0,status:"completed"}});
emit({type:"item.completed",item:{type:"file_change",changes:[{path:"out.txt"}],status:"completed"}});
fs.writeFileSync("out.txt","ok\\n","utf8");
emit({type:"item.completed",item:{type:"agent_message",text:"做完了。"}});
emit({type:"turn.completed",usage:{input_tokens:1000,cached_input_tokens:200,output_tokens:300,total_tokens:1300}});
`,
    "utf8",
  );
  return file;
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-runs-api-"));
const DATA = path.join(sandbox, "data");
fs.mkdirSync(DATA, { recursive: true });
const STUB = makeStub(sandbox);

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
      CODEX_CLI: STUB,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));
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
  const headers = { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) };
  const res = await fetch(BASE + pathname, { ...init, headers });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((item) => item.split(";")[0]).join("; ");
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
async function stop(child) {
  child.kill();
  await new Promise((r) => setTimeout(r, 700));
}

const port = await freePort();
BASE = `http://127.0.0.1:${port}`;
let child = startServer(port);

try {
  await ready();
  await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email: "runs@test.local", password: "123456", name: "运行回归" }),
  });
  const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ sentence: "运行接口回归" }) });
  const projectId = created.body.project.id;
  check("建项目", Boolean(projectId), JSON.stringify(created.body).slice(0, 120));

  // 直接补两位 Codex 助手，避免依赖 Agent 设置接口。
  await stop(child);
  const dbFile = path.join(DATA, "db.json");
  const db = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  const project = db.projects.find((item) => item.id === projectId);
  project.assistants = [
    { id: "a_runner", name: "RunnerA", role: "执行助手", owner: "我", color: "#1c1c20", status: "ready", instanceId: "codex" },
    { id: "a_runner2", name: "RunnerB", role: "执行助手", owner: "我", color: "#4b5a6b", status: "ready", instanceId: "codex" },
  ];
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2), "utf8");
  child = startServer(port);
  await ready();
  await call("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "runs@test.local", password: "123456" }),
  });

  // ---------- 单次派活：事件 + token ----------
  await call(`/api/projects/${projectId}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "@RunnerA 做一份", channel: "collab" }),
  });

  let run = null;
  for (let i = 0; i < 80; i += 1) {
    const list = await call(`/api/projects/${projectId}/runs`);
    run = (list.body.runs ?? []).find((item) => item.agentName === "RunnerA" && item.status === "done") ?? null;
    if (run) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  check("运行列表出现已完成 run", Boolean(run), JSON.stringify(run ?? null).slice(0, 240));
  if (run) {
    eq("run 带 token 总数", run.tokensTotal, 1300);
    eq("run 带 rootRunId", run.rootRunId, run.runId);
  }

  const events = await call(`/api/projects/${projectId}/runs/${run?.runId}/events`);
  const types = (events.body.events ?? []).map((event) => event.type);
  check("事件包含 run.start/thought/command/file/text/usage/run.end", ["run.start", "thought", "command", "file", "text", "usage", "run.end"].every((type) => types.includes(type)), types.join(","));
  check("事件响应带字节预算", typeof events.body.bytes === "number", JSON.stringify(events.body.bytes));
  eq("事件 usage token", events.body.usage?.tokens?.total, 1300);

  const page1 = await call(`/api/projects/${projectId}/runs/${run?.runId}/events?limit=2`);
  eq("事件分页 limit", page1.body.events.length, 2);
  check("事件分页 hasMore", page1.body.hasMore === true);
  const page2 = await call(`/api/projects/${projectId}/runs/${run?.runId}/events?afterSeq=${page1.body.nextSeq}&limit=2`);
  check("afterSeq 不重复", (page2.body.events ?? []).every((event) => event.seq > page1.body.nextSeq));

  const usage = await call(`/api/projects/${projectId}/usage`);
  eq("用量接口按 token 汇总", [usage.body.total?.tokens?.input, usage.body.total?.tokens?.output, usage.body.total?.tokens?.total], [1000, 300, 1300]);
  check("用量接口成本非空", typeof usage.body.total?.cost === "number", JSON.stringify(usage.body.total ?? null));

  // ---------- 多 @：派活组 ----------
  await call(`/api/projects/${projectId}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "@RunnerA @RunnerB 各做一份", channel: "collab" }),
  });

  let dispatch = null;
  for (let i = 0; i < 120; i += 1) {
    const list = await call(`/api/projects/${projectId}/dispatches`);
    dispatch = (list.body.dispatches ?? []).find((item) => item.source === "multi_mention") ?? null;
    if (dispatch?.summary?.done === 2) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  check("多 @ 生成派活组", Boolean(dispatch), JSON.stringify(dispatch ?? null).slice(0, 240));
  if (dispatch) {
    eq("派活组任务数", dispatch.tasks.length, 2);
    eq("派活组状态", dispatch.status, "done");
    eq("派活组 token 汇总", dispatch.summary.tokens.total, 2600);
    check("任务都绑定子运行", dispatch.tasks.every((task) => Boolean(task.childRunId)), JSON.stringify(dispatch.tasks));
    const children = await call(`/api/projects/${projectId}/runs?dispatchId=${dispatch.id}`);
    eq("按 dispatchId 查子运行", children.body.runs.length, 2);
  }

  const saved = JSON.parse(fs.readFileSync(dbFile, "utf8"));
  const eventsSaved = saved.runEvents ?? {};
  check("runEvents 已落盘", Object.keys(eventsSaved).length >= 3, String(Object.keys(eventsSaved).length));
  const savedRun = Object.values(eventsSaved).find((record) => record.agentName === "RunnerA");
  check("db 不再保存事件正文", !("events" in (savedRun ?? {})), JSON.stringify(Object.keys(savedRun ?? {})));
  check("db 记录 eventFile", Boolean(savedRun?.eventFile), JSON.stringify(savedRun ?? {}));
  const logFile = savedRun?.eventFile ? path.join(DATA, "run-events", savedRun.eventFile) : "";
  const logEvents = fs.existsSync(logFile)
    ? fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
    : [];
  check("JSONL 事件不超过 120 条", logEvents.length > 0 && logEvents.length <= 120, String(logEvents.length));
  check("JSONL 事件带 run.end", logEvents.at(-1)?.type === "run.end");
  const state = await call("/api/state");
  check("state 暴露事件容量", state.body.runEventsStorage?.external === true && typeof state.body.runEventsStorage?.bytes === "number");
} finally {
  await stop(child);
  fs.rmSync(sandbox, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
