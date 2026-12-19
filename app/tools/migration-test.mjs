// version:10 迁移回归：纯函数 + 真实服务启动两条路径。
// 单独跑：node app/tools/migration-test.mjs
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { migrateToV10 } from "../lib/schema.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const ENTRY = path.join(ROOT, "app", "server.mjs");

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  if (!ok) failed += 1;
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(name, a === b, `期望 ${b}，实际 ${a}`);
}

// ---------- 一、纯函数 ----------
{
  const raw = {
    version: 9,
    agents: [],
    projects: [
      {
        id: "p_mig",
        name: "迁移项目",
        parallel: true,
        messages: [
          { id: "m_run", kind: "run", author: "Codex", at: 100 },
          { id: "m_child", kind: "result", author: "Claude", at: 200, parentRunId: "m_run" },
          { id: "m_text", kind: "text", author: "我", at: 300, text: "普通消息" },
        ],
      },
    ],
  };
  const migrated = migrateToV10(raw);
  eq("版本升到 10", migrated.version, 10);
  eq("事件容器初始化", [migrated.runEvents, migrated.runIndex], [{}, {}]);

  const project = migrated.projects[0];
  eq("派活组从老数据推断出来", project.dispatches.length, 1);
  eq("派活组 id 沿用父运行", project.dispatches[0].id, "dp_m_run");
  eq("派活组任务绑定子运行", [project.dispatches[0].tasks.length, project.dispatches[0].tasks[0].childRunId], [1, "m_child"]);
  eq("自动配置容器初始化", [project.agentBlueprint, project.blueprintHistory], [null, []]);
  eq("仓库默认值", [project.repo.mode, project.repo.baseBranch, project.repo.dir, project.repo.pr.enabled], ["local", "main", "repo", false]);

  const [run, child, text] = project.messages;
  eq("运行卡补 runId/startedAt/status", [run.runId, run.startedAt, run.status], ["m_run", 100, "working"]);
  eq("运行卡自己是根", run.rootRunId, "m_run");
  eq("子结果补 runId/endedAt/status", [child.runId, child.endedAt, child.status], ["m_child", 200, "done"]);
  eq("子结果继承根", child.rootRunId, "m_run");
  eq("子结果生成派活组 id", child.dispatchId, "dp_m_run");
  eq("普通消息不动", [text.runId, text.status], [undefined, undefined]);

  // 幂等：已有数据不能被重置
  project.dispatches.push({ id: "dp_keep" });
  project.repo.url = "git@example.com:a/b.git";
  project.agentBlueprint = { id: "bp_keep" };
  const again = migrateToV10(project && migrated);
  check("重复迁移保留派活组", again.projects[0].dispatches.length === 2 && again.projects[0].dispatches.some((item) => item.id === "dp_m_run"));
  eq("重复迁移保留仓库地址", again.projects[0].repo.url, "git@example.com:a/b.git");
  eq("重复迁移保留方案", again.projects[0].agentBlueprint.id, "bp_keep");
  eq("空输入不炸", migrateToV10(null), null);
  check("缺 projects 不炸", migrateToV10({ version: 9 }).projects.length === 0);
}

// ---------- 二、真实服务启动 ----------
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

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-migrate-test-"));
const DATA = path.join(sandbox, "data");
fs.mkdirSync(DATA, { recursive: true });

const v9 = {
  version: 9,
  accounts: [],
  agents: [],
  llm: { model: "deepseek-v4.1-flash" },
  models: { codebuddy: "deepseek-v4.1-flash" },
  customModels: [],
  settings: { workspaceDir: null },
  gateway: { token: "migrate-test-token" },
  me: { id: "u_me", name: "我", color: "#1c1c20" },
  net: { code: "MIG123", machine: "test", at: 1 },
  people: [{ id: "u_me", name: "我", color: "#1c1c20", at: 1, machine: "test" }],
  acpSessions: {},
  projects: [
    {
      id: "p_mig",
      name: "迁移项目",
      goal: "验证 v10",
      createdAt: 1,
      askBeforeRun: true,
      config: { instructions: [], connectors: [], experts: [], skills: [], schedules: [], mcp: [] },
      members: [{ id: "u_me", name: "我", role: "发起人", color: "#1c1c20" }],
      assistants: [],
      flow: "new",
      tasks: [],
      files: [],
      messages: [
        { id: "m_old_run", channel: "collab", author: "Codex", role: "assistant", kind: "run", at: 100, title: "旧运行" },
        { id: "m_old_result", channel: "collab", author: "Codex", role: "assistant", kind: "result", at: 200, parentRunId: "m_old_run", text: "旧结果" },
      ],
    },
  ],
};
fs.writeFileSync(path.join(DATA, "db.json"), JSON.stringify(v9), "utf8");

const port = await freePort();
const BASE = `http://127.0.0.1:${port}`;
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

let cookie = "";
async function call(pathname, init = {}) {
  const headers = { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) };
  const res = await fetch(BASE + pathname, { ...init, headers });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((item) => item.split(";")[0]).join("; ");
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

try {
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    try {
      if ((await fetch(`${BASE}/api/state`)).ok) {
        ready = true;
        break;
      }
    } catch {
      /* 等启动 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  check("服务启动", ready);
  if (ready) {
    await call("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: "migrate@test.local", password: "123456", name: "迁移测试" }),
    });
    const state = await call("/api/state");
    const project = (state.body.projects ?? []).find((item) => item.id === "p_mig");
    check("旧项目仍在", Boolean(project));
    if (project) {
      eq("接口层：派活组已生成", [project.dispatches.length, project.dispatches[0]?.id], [1, "dp_m_old_run"]);
      eq("接口层：仓库默认", [project.repo.mode, project.repo.dir], ["none", "repo"]);
      eq("接口层：自动配置为空", project.agentBlueprint, null);
      const run = (project.messages ?? []).find((item) => item.id === "m_old_run");
      const result = (project.messages ?? []).find((item) => item.id === "m_old_result");
      eq("接口层：运行卡补字段", [run.runId, run.status, run.rootRunId], ["m_old_run", "working", "m_old_run"]);
      eq("接口层：旧子结果补关系", [result.runId, result.status, result.dispatchId], ["m_old_result", "done", "dp_m_old_run"]);
    }
    const saved = JSON.parse(fs.readFileSync(path.join(DATA, "db.json"), "utf8"));
    eq("落盘版本为 10", saved.version, 10);
    eq("落盘事件容器", [saved.runEvents, saved.runIndex], [{}, {}]);
  }
} finally {
  child.kill();
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(sandbox, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
