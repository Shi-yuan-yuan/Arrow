// 阶段 4 接口回归：项目唯一仓库源、clone/link、fetch/pull/push、PR、凭据与权限。
// 用本地 bare 仓当远端，不需要外网；gh 不在 PATH 里，用来验证「没装 gh 不报 500」。
// 单独跑：node app/tools/repo-api-test.mjs
import { spawn, execFileSync } from "node:child_process";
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

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-repo-api-"));
const DATA = path.join(sandbox, "data");
const HOME = path.join(sandbox, "home");
const BIN = path.join(sandbox, "bin");
for (const dir of [DATA, HOME, BIN]) fs.mkdirSync(dir, { recursive: true });
const REAL_GIT = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
fs.symlinkSync(REAL_GIT, path.join(BIN, "git"));

const git = (args, cwd) =>
  execFileSync("git", ["-c", "user.name=回归", "-c", "user.email=repo@test.local", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();

// 本地 bare 仓 + 一份种子提交，充当远端。
const REMOTE = path.join(sandbox, "remote.git");
git(["init", "--bare", "-b", "main", REMOTE], sandbox);
const SEED = path.join(sandbox, "seed");
git(["clone", REMOTE, SEED], sandbox);
fs.writeFileSync(path.join(SEED, "README.md"), "# 远端仓库\n", "utf8");
git(["add", "-A"], SEED);
git(["commit", "-m", "初始化远端"], SEED);
git(["push", "-u", "origin", "main"], SEED);

let BASE = "";
let cookie = "";
let serverLog = "";
let child = null;
function startServer(port) {
  child = spawn(process.execPath, [ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: DATA,
      HOST_MODE: "local",
      STORE_BACKEND: "file",
      SUPABASE_URL: "",
      SUPABASE_SERVICE_KEY: "",
      HOME,
      USERPROFILE: HOME,
      // PATH 里只有 git：gh 不存在，扫描也不会误把本机 Agent 算进来。
      PATH: BIN,
      ARROW_REPO_ALLOW_FILE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => {
    serverLog += String(chunk);
  });
  return child;
}
async function ready() {
  for (let i = 0; i < 120; i += 1) {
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
  const text = await res.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  return { status: res.status, body, text };
}
const post = (pathname, body) => call(pathname, { method: "POST", body: JSON.stringify(body ?? {}) });
const del = (pathname) => call(pathname, { method: "DELETE" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 15000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeout) {
    const value = await fn();
    if (value) return value;
    await sleep(150);
  }
  return null;
}
async function stop() {
  if (!child) return;
  child.kill();
  child = null;
  await sleep(700);
}

const port = await freePort();
BASE = `http://127.0.0.1:${port}`;
startServer(port);

try {
  await ready();
  await post("/api/auth/register", { email: "repo@test.local", password: "123456", name: "仓库回归" });
  const created = await post("/api/projects", { sentence: "仓库对接接口回归" });
  const projectId = created.body.project?.id;
  check("建项目", Boolean(projectId), JSON.stringify(created.body).slice(0, 160));

  // ---------- 未关联仓库 ----------
  const noneStatus = await call(`/api/projects/${projectId}/repo`);
  eq("默认仓库模式 none", noneStatus.body.mode, "none");
  eq("默认没有就绪", noneStatus.body.ready, false);
  eq("默认没有凭据", noneStatus.body.credentialReady, false);
  eq("未关联时 pull 被拒", (await post(`/api/projects/${projectId}/repo/pull`, {})).status, 409);
  eq("未关联时 push 被拒", (await post(`/api/projects/${projectId}/repo/push`, { branch: "agent/x" })).status, 409);
  eq("未关联时 PR 被拒", (await post(`/api/projects/${projectId}/repo/pr`, { branch: "agent/x" })).status, 409);

  // ---------- clone ----------
  const cloned = await post(`/api/projects/${projectId}/repo/clone`, { url: REMOTE, baseBranch: "main" });
  eq("clone 返回 202", cloned.status, 202);
  check("clone 返回任务号", Boolean(cloned.body.taskId), JSON.stringify(cloned.body).slice(0, 160));
  const clonedStatus = await waitFor(async () => {
    const got = await call(`/api/projects/${projectId}/repo`);
    return got.body.mode === "clone" && (got.body.ready || got.body.status === "failed") ? got.body : null;
  });
  eq("clone 完成变为 ready", clonedStatus?.ready, true);
  eq("clone 后模式", clonedStatus?.mode, "clone");
  check("clone 后 HEAD 非空", Boolean(clonedStatus?.head), JSON.stringify(clonedStatus));
  eq("克隆后 provider 为 generic", clonedStatus?.provider, "generic");
  const workspaceDir = path.join(DATA, "workspaces", projectId);
  const repoDir = path.join(workspaceDir, "repo");
  check("代码仓落在 workspace/repo", fs.existsSync(path.join(repoDir, ".git")));
  check("工作区根不再 git init（唯一仓库源）", !fs.existsSync(path.join(workspaceDir, ".git")));

  const repoBranches = await call(`/api/projects/${projectId}/repo/branches`);
  eq("分支接口返回 200", repoBranches.status, 200);
  check("包含 main 分支", (repoBranches.body.branches ?? []).includes("main"), JSON.stringify(repoBranches.body));
  eq("当前在 main", repoBranches.body.current, "main");

  // ---------- Agent worktree → 提交 → push ----------
  const assistant = await post(`/api/projects/${projectId}/assistants`, { name: "仓库助手A", role: "开发" });
  eq("建助手", assistant.status, 201);
  const agentId = assistant.body.assistant?.id;
  const ensured = await post(`/api/projects/${projectId}/worktrees/${agentId}`, {});
  eq("创建 Agent worktree", ensured.status, 201);
  const worktreeDir = path.join(workspaceDir, "worktrees", agentId);
  check("worktree 从克隆仓创建", fs.existsSync(path.join(worktreeDir, ".git")));
  fs.writeFileSync(path.join(worktreeDir, "feature.txt"), "agent work\n", "utf8");
  git(["add", "-A"], worktreeDir);
  git(["commit", "-m", "Agent 提交"], worktreeDir);

  const pushed = await post(`/api/projects/${projectId}/repo/push`, { branch: `agent/${agentId}` });
  eq("推送 Agent 分支成功", pushed.status, 200);
  eq("推送返回分支名", pushed.body.branch, `agent/${agentId}`);
  let remoteHasBranch = true;
  try {
    git(["show-ref", "--verify", `refs/heads/agent/${agentId}`], REMOTE);
  } catch {
    remoteHasBranch = false;
  }
  check("远端出现 Agent 分支", remoteHasBranch);

  const protectedPush = await post(`/api/projects/${projectId}/repo/push`, { branch: "main" });
  eq("拒绝推送主分支", protectedPush.status, 409);
  eq("主分支错误码", protectedPush.body.code, "protected_branch");

  // ---------- pull：快进 / 脏工作区 / 非快进 ----------
  const OTHER = path.join(sandbox, "other");
  git(["clone", REMOTE, OTHER], sandbox);
  const beforePull = (await call(`/api/projects/${projectId}/repo`)).body.head;
  fs.writeFileSync(path.join(OTHER, "from-remote.txt"), "remote\n", "utf8");
  git(["add", "-A"], OTHER);
  git(["commit", "-m", "远端新提交"], OTHER);
  git(["push", "origin", "main"], OTHER);
  const pulled = await post(`/api/projects/${projectId}/repo/pull`, {});
  eq("快进 pull 成功", pulled.status, 200);
  check("pull 后 HEAD 变化", pulled.body.head && pulled.body.head !== beforePull, `${beforePull} -> ${pulled.body.head}`);
  check("pull 拿到远端文件", fs.existsSync(path.join(repoDir, "from-remote.txt")));

  fs.writeFileSync(path.join(repoDir, "dirty.txt"), "dirty\n", "utf8");
  const dirtyPull = await post(`/api/projects/${projectId}/repo/pull`, {});
  eq("脏工作区拒绝 pull", dirtyPull.status, 409);
  eq("脏工作区错误码", dirtyPull.body.code, "dirty");
  fs.rmSync(path.join(repoDir, "dirty.txt"), { force: true });

  // 本地先提交一笔、远端再提交一笔，形成分叉。
  fs.writeFileSync(path.join(repoDir, "local-only.txt"), "local\n", "utf8");
  git(["add", "-A"], repoDir);
  git(["commit", "-m", "本地分叉提交"], repoDir);
  fs.writeFileSync(path.join(OTHER, "remote-only.txt"), "remote\n", "utf8");
  git(["add", "-A"], OTHER);
  git(["commit", "-m", "远端分叉提交"], OTHER);
  git(["push", "origin", "main"], OTHER);
  const divergedPull = await post(`/api/projects/${projectId}/repo/pull`, {});
  eq("分叉时拒绝快进", divergedPull.status, 409);
  eq("分叉错误码", divergedPull.body.code, "not_fast_forward");

  // ---------- fetch ----------
  git(["checkout", "-b", "extra"], OTHER);
  fs.writeFileSync(path.join(OTHER, "extra.txt"), "extra\n", "utf8");
  git(["add", "-A"], OTHER);
  git(["commit", "-m", "额外分支"], OTHER);
  git(["push", "origin", "extra"], OTHER);
  const fetched = await post(`/api/projects/${projectId}/repo/fetch`, {});
  eq("fetch 成功", fetched.status, 200);
  check("fetch 记录时间", Number(fetched.body.lastFetchAt) > 0, JSON.stringify(fetched.body));

  // ---------- 凭据：只存本机、不入库、不回传 ----------
  const TOKEN = "repo-secret-token-9f8e7d";
  const savedCredential = await post(`/api/projects/${projectId}/repo/credential`, { token: TOKEN, username: "git" });
  eq("保存凭据", savedCredential.status, 200);
  eq("凭据标记就绪", savedCredential.body.credentialReady, true);
  const statusWithCredential = await call(`/api/projects/${projectId}/repo`);
  eq("状态显示凭据就绪", statusWithCredential.body.credentialReady, true);
  check("接口响应不含 token", !statusWithCredential.text.includes(TOKEN), statusWithCredential.text.slice(0, 200));
  await sleep(300);
  const dbText = fs.readFileSync(path.join(DATA, "db.json"), "utf8");
  check("db.json 不含 token", !dbText.includes(TOKEN));
  const secretsText = fs.readFileSync(path.join(DATA, "secrets.local.json"), "utf8");
  check("token 存在本机 secrets", secretsText.includes(TOKEN));
  const clearedCredential = await del(`/api/projects/${projectId}/repo/credential`);
  eq("清除凭据", clearedCredential.status, 200);
  eq("清除后凭据不就绪", clearedCredential.body.credentialReady, false);
  const clearedStatus = await call(`/api/projects/${projectId}/repo`);
  eq("状态凭据已清空", clearedStatus.body.credentialReady, false);

  // ---------- PR：没有 gh 时返回 unavailable，不抛 500 ----------
  const pr = await post(`/api/projects/${projectId}/repo/pr`, { branch: `agent/${agentId}`, title: "回归 PR" });
  eq("PR 接口不报 500", pr.status, 200);
  eq("PR 标记 unavailable", pr.body.unavailable, true);
  check("PR 给出原因", Boolean(pr.body.reason), JSON.stringify(pr.body));

  // ---------- 重复 clone 目标已存在 ----------
  const againClone = await post(`/api/projects/${projectId}/repo/clone`, { url: REMOTE });
  eq("目标目录已存在时拒绝", againClone.status, 409);
  eq("重复克隆错误码", againClone.body.code, "target_exists");

  // ---------- link：工作区内 / 工作区外 / 非仓库 ----------
  const projectB = await post("/api/projects", { sentence: "关联本地仓库" });
  const projectBId = projectB.body.project?.id;
  const linkedDir = path.join(DATA, "workspaces", projectBId, "linked");
  fs.mkdirSync(linkedDir, { recursive: true });
  fs.writeFileSync(path.join(linkedDir, "README.md"), "# 本地仓\n", "utf8");
  git(["init", "-b", "main"], linkedDir);
  git(["add", "-A"], linkedDir);
  git(["commit", "-m", "初始化本地仓"], linkedDir);
  git(["remote", "add", "origin", "https://github.com/demo/linked.git"], linkedDir);
  const linked = await post(`/api/projects/${projectBId}/repo/link`, { dir: linkedDir });
  eq("关联工作区内仓库", linked.status, 200);
  eq("关联后模式", linked.body.repo?.mode, "link");
  eq("关联后 provider", linked.body.repo?.provider, "github");
  eq("关联后就绪", linked.body.repo?.ready, true);
  const linkPr = await post(`/api/projects/${projectBId}/repo/pr`, { branch: "arrow/demo" });
  eq("缺 token 时 PR 返回 200", linkPr.status, 200);
  eq("缺 token 标记 auth", linkPr.body.code, "auth");

  const outsideDir = path.join(sandbox, "outside");
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideLink = await post(`/api/projects/${projectBId}/repo/link`, { dir: outsideDir });
  eq("拒绝关联工作区外目录", outsideLink.status, 400);

  const plainDir = path.join(DATA, "workspaces", projectBId, "plain");
  fs.mkdirSync(plainDir, { recursive: true });
  const plainLink = await post(`/api/projects/${projectBId}/repo/link`, { dir: plainDir });
  eq("拒绝关联非 git 目录", plainLink.status, 409);
  eq("非 git 目录错误码", plainLink.body.code, "not_repo");

  const unlinked = await del(`/api/projects/${projectBId}/repo/unlink`);
  eq("解绑仓库", unlinked.status, 200);
  eq("解绑后模式", unlinked.body.repo?.mode, "none");
  check("解绑不删文件", fs.existsSync(path.join(linkedDir, "README.md")));
  const unlinkedAlias = await del(`/api/projects/${projectBId}/repo`);
  eq("DELETE /repo 也可解绑", unlinkedAlias.status, 200);
  eq("重复解绑仍为 none", unlinkedAlias.body.repo?.mode, "none");

  // ---------- 权限 ----------
  await post("/api/auth/register", { email: "other@test.local", password: "123456", name: "普通成员" });
  eq("普通成员不能 clone", (await post(`/api/projects/${projectId}/repo/clone`, { url: REMOTE })).status, 403);
  eq("普通成员不能 pull", (await post(`/api/projects/${projectId}/repo/pull`, {})).status, 403);
  eq("普通成员不能保存凭据", (await post(`/api/projects/${projectId}/repo/credential`, { token: "x" })).status, 403);
  eq("普通成员不能 fetch", (await post(`/api/projects/${projectId}/repo/fetch`, {})).status, 403);
  eq("普通成员仍可查看状态", (await call(`/api/projects/${projectId}/repo`)).status, 200);

  check("服务端日志不含 token", !serverLog.includes(TOKEN), serverLog.slice(0, 300));
} finally {
  await stop();
  fs.rmSync(sandbox, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
