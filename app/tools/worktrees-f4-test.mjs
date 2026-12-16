// 工作区回收与占用（F4）的接口回归：未合并 / 有改动 / 租约占用拒绝，已合并干净工作区能回收，
// 手动删掉目录后 prune 生效，以及未知 Agent 404。
// 只在系统临时目录起一个临时服务，不碰 app/data 与真实工作区。
//
// 单独跑：node app/tools/worktrees-f4-test.mjs
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { createWorktreeService } from "../lib/worktrees.mjs";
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

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-wt-f4-"));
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

const git = (args, cwd) => gitSync(args, cwd);
const commitAll = (cwd, message) => {
  git([...GIT_IDENTITY, "add", "-A"], cwd);
  git([...GIT_IDENTITY, "commit", "-m", message], cwd);
};
const norm = (target) => path.resolve(target).replace(/\\/g, "/").toLowerCase();
const worktreeList = (repo) =>
  git(["worktree", "list", "--porcelain"], repo)
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => norm(line.slice("worktree ".length)));
const branchExists = (repo, branch) => {
  try {
    git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo);
    return true;
  } catch {
    return false;
  }
};

const port = await freePort();
BASE = `http://127.0.0.1:${port}`;
const child = startServer(port);

try {
  await ready();
  const registered = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email: "gc@test.local", password: "123456", name: "回收回归" }),
  });
  check("注册测试账号", registered.status < 400, `${registered.status} ${JSON.stringify(registered.body).slice(0, 120)}`);

  const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ sentence: "回收回归" }) });
  const projectId = created.body.project?.id;
  check("建项目", Boolean(projectId), JSON.stringify(created.body).slice(0, 120));

  // 先加助手，再开启并行（开启时会自动建好仓库和每位助手的工作区）。
  const added = await call(`/api/projects/${projectId}/assistants`, {
    method: "POST",
    body: JSON.stringify({ name: "甲", role: "协作助手" }),
  });
  const agent1 = added.body.assistant?.id;
  check("加助手甲", Boolean(agent1), JSON.stringify(added.body).slice(0, 120));

  const parallelOn = await call(`/api/projects/${projectId}/parallel`, { method: "POST", body: JSON.stringify({ enabled: true }) });
  check("开启并行工作区", parallelOn.status === 200 && parallelOn.body.enabled === true, JSON.stringify(parallelOn.body).slice(0, 120));

  const ws = path.join(DATA, "workspaces", projectId);
  const repo = path.join(ws, "repo");
  const dir1 = path.join(ws, "worktrees", agent1);
  const branch1 = `agent/${agent1}`;

  const ensured = await call(`/api/projects/${projectId}/worktrees/${agent1}`, { method: "POST", body: "{}" });
  check("初始化助手工作区", ensured.status === 201 && fs.existsSync(dir1), `${ensured.status} ${JSON.stringify(ensured.body).slice(0, 140)}`);
  check("项目仓库与 main 存在", fs.existsSync(path.join(repo, ".git")) && branchExists(repo, "main"));

  // ---------- 一、未合并的分支不能回收 ----------
  fs.writeFileSync(path.join(dir1, "未合并.txt"), "第一版\n", "utf8");
  commitAll(dir1, "甲：还没合并的提交");

  const unmerged = await call(`/api/projects/${projectId}/worktrees/${agent1}`, { method: "DELETE" });
  check("未合并分支回收返回 409", unmerged.status === 409, `${unmerged.status} ${JSON.stringify(unmerged.body).slice(0, 160)}`);
  check("未合并拒绝文案", String(unmerged.body.error ?? "").includes("还没合并进 main"), String(unmerged.body.error ?? ""));
  check("未合并拒绝时 kept 含该 Agent", Array.isArray(unmerged.body.kept) && unmerged.body.kept.includes(agent1), JSON.stringify(unmerged.body.kept));
  check("未合并拒绝后工作区仍在", fs.existsSync(dir1) && branchExists(repo, branch1));
  check("未合并拒绝后 worktree 记录仍在", worktreeList(repo).includes(norm(dir1)));

  // ---------- 二、合并后：有未提交改动仍拒绝，清掉后回收成功 ----------
  const merged = await call(`/api/projects/${projectId}/worktrees/${agent1}/merge`, { method: "POST", body: "{}" });
  check("通过接口合并成功", merged.status === 200 && merged.body.ok === true, `${merged.status} ${JSON.stringify(merged.body).slice(0, 160)}`);
  check("合并后主线拿到文件", fs.existsSync(path.join(repo, "未合并.txt")));

  fs.writeFileSync(path.join(dir1, "脏文件.txt"), "还没提交\n", "utf8");
  const dirty = await call(`/api/projects/${projectId}/worktrees/${agent1}`, { method: "DELETE" });
  check("有未提交改动回收返回 409", dirty.status === 409, `${dirty.status} ${JSON.stringify(dirty.body).slice(0, 160)}`);
  check("未提交拒绝文案带改动数", String(dirty.body.error ?? "").includes("未提交的改动") && dirty.body.dirty === 1, `${JSON.stringify(dirty.body.error ?? "")} dirty=${dirty.body.dirty}`);
  check("未提交拒绝时 kept 含该 Agent", Array.isArray(dirty.body.kept) && dirty.body.kept.includes(agent1), JSON.stringify(dirty.body.kept));
  check("未提交拒绝后工作区仍在", fs.existsSync(dir1));

  fs.rmSync(path.join(dir1, "脏文件.txt"), { force: true });
  const cleaned = await call(`/api/projects/${projectId}/worktrees/${agent1}`, { method: "DELETE" });
  check("干净且已合并的工作区回收 200", cleaned.status === 200 && cleaned.body.ok === true, `${cleaned.status} ${JSON.stringify(cleaned.body).slice(0, 160)}`);
  check("回收结果 removed 含该 Agent、kept 为空", (cleaned.body.removed ?? []).includes(agent1) && (cleaned.body.kept ?? []).length === 0, JSON.stringify({ removed: cleaned.body.removed, kept: cleaned.body.kept }));
  check("回收结果带释放空间 freedBytes", typeof cleaned.body.freedBytes === "number" && cleaned.body.freedBytes >= 0, String(cleaned.body.freedBytes));
  check("回收后工作区目录不存在", !fs.existsSync(dir1));
  check("回收后 worktree list 不再包含该目录", !worktreeList(repo).includes(norm(dir1)), worktreeList(repo).join(", "));
  check("回收后 agent 分支已删除", !branchExists(repo, branch1));
  check("回收没动主线文件", fs.existsSync(path.join(repo, "README.md")) && fs.existsSync(path.join(repo, "未合并.txt")));

  // ---------- 三、手动删了目录后 prune 生效（已合并分支顺手清掉） ----------
  const added2 = await call(`/api/projects/${projectId}/assistants`, {
    method: "POST",
    body: JSON.stringify({ name: "乙", role: "协作助手" }),
  });
  const agent2 = added2.body.assistant?.id;
  const dir2 = path.join(ws, "worktrees", agent2);
  const branch2 = `agent/${agent2}`;
  const ensured2 = await call(`/api/projects/${projectId}/worktrees/${agent2}`, { method: "POST", body: "{}" });
  check("初始化助手乙工作区", ensured2.status === 201 && fs.existsSync(dir2), `${ensured2.status}`);
  fs.writeFileSync(path.join(dir2, "乙.txt"), "乙的改动\n", "utf8");
  commitAll(dir2, "乙：提交");
  const merged2 = await call(`/api/projects/${projectId}/worktrees/${agent2}/merge`, { method: "POST", body: "{}" });
  check("助手乙合并成功", merged2.status === 200 && merged2.body.ok === true, `${merged2.status} ${JSON.stringify(merged2.body).slice(0, 160)}`);
  check("合并后 worktree 记录里有助手乙", worktreeList(repo).includes(norm(dir2)));

  // 模拟有人绕过 Arrow 直接删目录，git 里的 worktree 记录还残留着。
  fs.rmSync(dir2, { recursive: true, force: true });
  check("手动删除后目录确实不在", !fs.existsSync(dir2));
  check("手动删除后 git 仍有残留记录", worktreeList(repo).includes(norm(dir2)));

  const pruned = await call(`/api/projects/${projectId}/worktrees/${agent2}`, { method: "DELETE" });
  check("目录不存在时回收返回 200 且标记 pruned", pruned.status === 200 && pruned.body.ok === true && pruned.body.pruned === true, `${pruned.status} ${JSON.stringify(pruned.body).slice(0, 180)}`);
  check("prune 后 worktree list 不再残留", !worktreeList(repo).includes(norm(dir2)), worktreeList(repo).join(", "));
  check("prune 后已合并的残留分支被清掉", !branchExists(repo, branch2));
  check("prune 结果 kept 为空", (pruned.body.kept ?? []).length === 0, JSON.stringify(pruned.body.kept));

  // 目录不在了但分支未合并：prune 残留记录，但分支先留着，kept 标出这位 Agent。
  const added3 = await call(`/api/projects/${projectId}/assistants`, {
    method: "POST",
    body: JSON.stringify({ name: "丙", role: "协作助手" }),
  });
  const agent3 = added3.body.assistant?.id;
  const dir3 = path.join(ws, "worktrees", agent3);
  const branch3 = `agent/${agent3}`;
  await call(`/api/projects/${projectId}/worktrees/${agent3}`, { method: "POST", body: "{}" });
  fs.writeFileSync(path.join(dir3, "丙.txt"), "丙的改动\n", "utf8");
  commitAll(dir3, "丙：还没合并的提交");
  fs.rmSync(dir3, { recursive: true, force: true });
  const keptBranch = await call(`/api/projects/${projectId}/worktrees/${agent3}`, { method: "DELETE" });
  check(
    "目录不在但分支未合并：200 + pruned + kept",
    keptBranch.status === 200 && keptBranch.body.ok === true && keptBranch.body.pruned === true && (keptBranch.body.kept ?? []).includes(agent3),
    `${keptBranch.status} ${JSON.stringify(keptBranch.body).slice(0, 180)}`,
  );
  check("未合并的残留分支保留", branchExists(repo, branch3));
  check("未合并残留分支的 worktree 记录被 prune", !worktreeList(repo).includes(norm(dir3)), worktreeList(repo).join(", "));
  check("未合并残留分支返回带说明", String(keptBranch.body.note ?? "").includes("先留着"), String(keptBranch.body.note ?? ""));

  // ---------- 四、未知 Agent 404 ----------
  const missing = await call(`/api/projects/${projectId}/worktrees/a_nobody`, { method: "DELETE" });
  check("未知 Agent 回收返回 404", missing.status === 404 && missing.body.error === "没有这位 Agent", `${missing.status} ${JSON.stringify(missing.body).slice(0, 120)}`);

  // ---------- 五、租约占用（直接给 service 注入 leaseHolder，确定性地模拟有人在干活） ----------
  const leaseRoot = path.join(sandbox, "lease");
  const leaseRepo = path.join(leaseRoot, "repo");
  const leaseWt = path.join(leaseRoot, "worktree");
  fs.mkdirSync(leaseRepo, { recursive: true });
  git(["init", "-b", "main"], leaseRepo);
  fs.writeFileSync(path.join(leaseRepo, "README.md"), "# 租约回归\n", "utf8");
  commitAll(leaseRepo, "初始化");
  git(["worktree", "add", "-b", "agent/a_lease", leaseWt, "HEAD"], leaseRepo);

  const holder = { agentName: "占位助手", label: "整理资料", since: Date.now() };
  const makeService = (leaseHolder) =>
    createWorktreeService({
      git: (args, cwd) => gitSync(args, cwd),
      exists: (target) => fs.existsSync(target),
      projectRepo: () => leaseRepo,
      projectWorkspace: () => leaseRoot,
      worktreeDir: () => leaseWt,
      leaseHolder,
    });
  const leaseProject = { id: "p_lease", assistants: [{ id: "a_lease", name: "占位助手" }] };

  const leased = makeService((dir) => (path.resolve(dir) === path.resolve(leaseWt) ? holder : null)).gcWorktrees(leaseProject, "a_lease");
  check("占用中拒绝回收返回 409", leased.status === 409 && (leased.kept ?? []).includes("a_lease"), JSON.stringify(leased).slice(0, 180));
  check("占用拒绝带 lease 信息", leased.lease?.agentName === "占位助手" && leased.lease?.label === "整理资料", JSON.stringify(leased.lease));
  check(
    "占用拒绝文案说明谁在干活",
    String(leased.error ?? "").includes("正在这个工作区里干活") && String(leased.error ?? "").includes("占位助手"),
    String(leased.error ?? ""),
  );
  check(
    "占用拒绝后工作区与分支都还在",
    fs.existsSync(leaseWt) && branchExists(leaseRepo, "agent/a_lease") && worktreeList(leaseRepo).includes(norm(leaseWt)),
  );

  // 同一位 Agent 没人占用时（分支已在 main 里、目录干净）就能回收。
  const freed = makeService(() => null).gcWorktrees(leaseProject, "a_lease");
  check("无人占用时可直接回收", freed.ok === true && (freed.removed ?? []).includes("a_lease") && freed.kept.length === 0, JSON.stringify(freed).slice(0, 180));
  check("回收后目录与分支消失", !fs.existsSync(leaseWt) && !branchExists(leaseRepo, "agent/a_lease"));
} catch (error) {
  check("测试过程未抛异常", false, String(error?.stack ?? error));
} finally {
  await stop(child);
  fs.rmSync(sandbox, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
