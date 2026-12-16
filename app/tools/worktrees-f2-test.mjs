// F2 安全合并回归：预检 / 冲突拦截 / 主工作区脏检查 / 合并与检查点 / 丢弃 / 未知 Agent。
// 只在系统临时目录起一个临时服务，不碰 app/data 与真实工作区。
//
// 单独跑：node app/tools/worktrees-f2-test.mjs
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { GIT_IDENTITY, gitSync } from "../lib/git.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const ENTRY = path.join(ROOT, "app", "server.mjs");
const git = (args, cwd) => gitSync(args, cwd);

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

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-wt-f2-"));
const DATA = path.join(sandbox, "data");
fs.mkdirSync(DATA, { recursive: true });

let BASE = "";
let cookie = "";
let child = null;

function startServer(port) {
  const proc = spawn(process.execPath, [ENTRY], {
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
  proc.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));
  proc.on("exit", (code, signal) => {
    if (code !== 0 && code !== null) process.stderr.write(`[server pid=${proc.pid}] 退出了 code=${code} signal=${signal}\n`);
  });
  return proc;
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

const hasBranch = (repo, branch) => {
  try {
    git(["rev-parse", "--verify", `refs/heads/${branch}`], repo);
    return true;
  } catch {
    return false;
  }
};

const commitIn = (dir, message) => {
  git([...GIT_IDENTITY, "add", "-A"], dir);
  git([...GIT_IDENTITY, "commit", "-m", message], dir);
};

const port = await freePort();
BASE = `http://127.0.0.1:${port}`;

try {
  child = startServer(port);
  await ready();
  await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email: "wtf2@test.local", password: "123456", name: "合并回归" }),
  });

  // ---------- 1. 准备工作区并提交一个文件 ----------
  const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ sentence: "安全合并回归" }) });
  const projectId = created.body.project?.id;
  check("建项目", Boolean(projectId), JSON.stringify(created.body).slice(0, 120));

  const assistantRes = await call(`/api/projects/${projectId}/assistants`, {
    method: "POST",
    body: JSON.stringify({ name: "合并助手", instanceId: "codex" }),
  });
  const agentId = assistantRes.body.assistant?.id;
  check("建助手", Boolean(agentId), JSON.stringify(assistantRes.body).slice(0, 120));

  const parallelRes = await call(`/api/projects/${projectId}/parallel`, {
    method: "POST",
    body: JSON.stringify({ enabled: true }),
  });
  check("开启并行", parallelRes.status === 200 && parallelRes.body.enabled === true, JSON.stringify(parallelRes.body).slice(0, 120));

  const ensureRes = await call(`/api/projects/${projectId}/worktrees/${agentId}`, { method: "POST", body: "{}" });
  check("初始化工作区", ensureRes.status === 201, `${ensureRes.status} ${JSON.stringify(ensureRes.body).slice(0, 120)}`);

  const ws = path.join(DATA, "workspaces", projectId);
  const repo = path.join(ws, "repo");
  const dir = path.join(ws, "worktrees", agentId);
  const branch = `agent/${agentId}`;
  check("项目仓库与固定分支已建好", fs.existsSync(path.join(repo, ".git")) && fs.existsSync(dir), `${repo} / ${dir}`);

  fs.writeFileSync(path.join(dir, "a.txt"), "agent 版本\n", "utf8");
  commitIn(dir, "agent 改动");
  const branchAhead = Number(git(["rev-list", "--count", `main..${branch}`], repo));
  check("工作区提交 1 个", branchAhead === 1, String(branchAhead));

  // ---------- 2. 预检：干净可合并 ----------
  const previewClean = await call(`/api/projects/${projectId}/worktrees/${agentId}/preview-merge`, {
    method: "POST",
    body: "{}",
  });
  check(
    "预检干净可合并",
    previewClean.status === 200 &&
      previewClean.body.clean === true &&
      previewClean.body.commits === 1 &&
      Array.isArray(previewClean.body.conflicts) &&
      previewClean.body.conflicts.length === 0 &&
      previewClean.body.mainDirty === false,
    JSON.stringify(previewClean.body).slice(0, 200),
  );
  const cpBefore = await call(`/api/projects/${projectId}/checkpoints`);
  check("预检只读：不产生检查点", cpBefore.status === 200 && (cpBefore.body.checkpoints ?? []).length === 0, JSON.stringify(cpBefore.body).slice(0, 140));
  check("预检只读：主工作区保持干净", git(["status", "--porcelain"], repo) === "", git(["status", "--porcelain"], repo));

  // ---------- 3. 冲突场景 ----------
  const mainHeadBefore = git(["rev-parse", "HEAD"], repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "main 版本\n", "utf8");
  commitIn(repo, "主线改同一行");
  const mainHeadConflict = git(["rev-parse", "HEAD"], repo);
  check("主线产生冲突提交", mainHeadConflict !== mainHeadBefore);

  const previewConflict = await call(`/api/projects/${projectId}/worktrees/${agentId}/preview-merge`, {
    method: "POST",
    body: "{}",
  });
  check(
    "预检识别冲突并列出文件",
    previewConflict.status === 200 &&
      previewConflict.body.clean === false &&
      (previewConflict.body.conflicts ?? []).includes("a.txt"),
    JSON.stringify(previewConflict.body).slice(0, 200),
  );

  const mergeConflict = await call(`/api/projects/${projectId}/worktrees/${agentId}/merge`, { method: "POST", body: "{}" });
  check(
    "有冲突时合并返回 409 与冲突文件",
    mergeConflict.status === 409 &&
      (mergeConflict.body.conflicts ?? []).includes("a.txt") &&
      String(mergeConflict.body.error ?? "").includes("冲突"),
    `${mergeConflict.status} ${JSON.stringify(mergeConflict.body).slice(0, 200)}`,
  );
  check("冲突失败后主分支 HEAD 不变", git(["rev-parse", "HEAD"], repo) === mainHeadConflict, git(["rev-parse", "HEAD"], repo));
  check("冲突失败后没有 MERGE_HEAD", !fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")));
  check("冲突失败后主工作区干净", git(["status", "--porcelain"], repo) === "", git(["status", "--porcelain"], repo));
  const mainFile = fs.readFileSync(path.join(repo, "a.txt"), "utf8");
  check("冲突失败后主工作区文件无冲突标记", mainFile === "main 版本\n" && !mainFile.includes("<<<<<<<"), JSON.stringify(mainFile));
  const cpAfterConflict = await call(`/api/projects/${projectId}/checkpoints`);
  check(
    "冲突失败后不留下合并检查点",
    cpAfterConflict.status === 200 && (cpAfterConflict.body.checkpoints ?? []).length === 0,
    JSON.stringify(cpAfterConflict.body).slice(0, 140),
  );

  // 把主线退回冲突提交之前，恢复成可合并场景
  git(["reset", "--hard", "HEAD~1"], repo);

  // ---------- 4. 主工作区脏 ----------
  fs.writeFileSync(path.join(repo, "README.md"), "# 主工作区被改了\n", "utf8");
  const previewDirty = await call(`/api/projects/${projectId}/worktrees/${agentId}/preview-merge`, {
    method: "POST",
    body: "{}",
  });
  check(
    "主工作区脏时预检 clean=false / mainDirty=true",
    previewDirty.status === 200 && previewDirty.body.clean === false && previewDirty.body.mainDirty === true,
    JSON.stringify(previewDirty.body).slice(0, 200),
  );
  const dirtyHead = git(["rev-parse", "HEAD"], repo);
  const mergeDirty = await call(`/api/projects/${projectId}/worktrees/${agentId}/merge`, { method: "POST", body: "{}" });
  check(
    "主工作区脏时合并返回 409 并说明原因",
    mergeDirty.status === 409 &&
      String(mergeDirty.body.error ?? "").includes("主工作区有未提交的改动") &&
      Number(mergeDirty.body.dirty) >= 1,
    `${mergeDirty.status} ${JSON.stringify(mergeDirty.body).slice(0, 200)}`,
  );
  check("主工作区脏被拒后 HEAD 不变且未合并", git(["rev-parse", "HEAD"], repo) === dirtyHead && git(["status", "--porcelain"], repo) !== "");
  git(["checkout", "--", "README.md"], repo);
  check("主工作区恢复干净", git(["status", "--porcelain"], repo) === "", git(["status", "--porcelain"], repo));

  // ---------- 5. 合并成功并留下检查点 ----------
  const previewReady = await call(`/api/projects/${projectId}/worktrees/${agentId}/preview-merge`, {
    method: "POST",
    body: "{}",
  });
  check(
    "恢复后预检可合并",
    previewReady.status === 200 && previewReady.body.clean === true && previewReady.body.commits === 1 && previewReady.body.conflicts.length === 0,
    JSON.stringify(previewReady.body).slice(0, 200),
  );
  const merged = await call(`/api/projects/${projectId}/worktrees/${agentId}/merge`, { method: "POST", body: "{}" });
  check(
    "合并成功返回 ok / output / head",
    merged.status === 200 &&
      merged.body.ok === true &&
      typeof merged.body.output === "string" &&
      merged.body.output.length > 0 &&
      typeof merged.body.head === "string" &&
      merged.body.head.length > 0,
    `${merged.status} ${JSON.stringify(merged.body).slice(0, 240)}`,
  );
  const mergeSubject = git(["log", "-1", "--format=%s"], repo);
  check("main 上有合并提交", mergeSubject === `合并 ${branch}`, mergeSubject);
  check("合并后 main HEAD 与返回 head 一致", git(["rev-parse", "--short", "HEAD"], repo) === merged.body.head, `${git(["rev-parse", "--short", "HEAD"], repo)} vs ${merged.body.head}`);
  const mergedText = fs.readFileSync(path.join(repo, "a.txt"), "utf8").trim();
  check(
    "main 工作区干净且拿到 agent 的文件",
    git(["status", "--porcelain"], repo) === "" && mergedText === "agent 版本",
    `${git(["status", "--porcelain"], repo)} | ${JSON.stringify(mergedText)}`,
  );
  check("分支已合入 main", (() => {
    try {
      git(["merge-base", "--is-ancestor", branch, "main"], repo);
      return true;
    } catch {
      return false;
    }
  })());

  const expectedLabel = `合并 ${branch} 之前`;
  check(
    "合并在返回中带上检查点",
    merged.body.checkpoint?.label === expectedLabel && Boolean(merged.body.checkpoint?.id) && Boolean(merged.body.checkpoint?.sha),
    JSON.stringify(merged.body.checkpoint ?? null).slice(0, 200),
  );
  const cps = await call(`/api/projects/${projectId}/checkpoints`);
  const savedCp = (cps.body.checkpoints ?? []).find((item) => item.id === merged.body.checkpoint?.id);
  check(
    "project.checkpoints 多了一条合并前检查点",
    cps.status === 200 && Boolean(savedCp) && savedCp.label === expectedLabel,
    JSON.stringify(cps.body.checkpoints ?? []).slice(0, 240),
  );

  // 已合入、工作区干净时再合并：没有可合并提交 → 409
  const mergeAgain = await call(`/api/projects/${projectId}/worktrees/${agentId}/merge`, { method: "POST", body: "{}" });
  check("没有新提交时再次合并被拒 409", mergeAgain.status === 409 && String(mergeAgain.body.error ?? "").includes("没有可合并的提交"), `${mergeAgain.status} ${JSON.stringify(mergeAgain.body).slice(0, 160)}`);

  // ---------- 6. 丢弃工作区 ----------
  const discarded = await call(`/api/projects/${projectId}/worktrees/${agentId}/discard`, { method: "POST", body: "{}" });
  check("丢弃返回 ok", discarded.status === 200 && discarded.body.ok === true, `${discarded.status} ${JSON.stringify(discarded.body).slice(0, 140)}`);
  check("丢弃后 worktree 目录消失", !fs.existsSync(dir));
  check("丢弃后分支消失", !hasBranch(repo, branch));
  const discardedAgain = await call(`/api/projects/${projectId}/worktrees/${agentId}/discard`, { method: "POST", body: "{}" });
  check("重复丢弃仍返回 ok", discardedAgain.status === 200 && discardedAgain.body.ok === true, `${discardedAgain.status}`);

  const previewGone = await call(`/api/projects/${projectId}/worktrees/${agentId}/preview-merge`, { method: "POST", body: "{}" });
  check("工作区不存在时预检返回 404/409", previewGone.status === 404 || previewGone.status === 409, `${previewGone.status} ${JSON.stringify(previewGone.body).slice(0, 140)}`);

  // ---------- 7. 未知 Agent ----------
  const previewUnknown = await call(`/api/projects/${projectId}/worktrees/a_nobody/preview-merge`, { method: "POST", body: "{}" });
  check("未知 Agent 预检 404", previewUnknown.status === 404 && previewUnknown.body.error === "没有这位 Agent", `${previewUnknown.status} ${JSON.stringify(previewUnknown.body).slice(0, 140)}`);
  const mergeUnknown = await call(`/api/projects/${projectId}/worktrees/a_nobody/merge`, { method: "POST", body: "{}" });
  check("未知 Agent 合并 404", mergeUnknown.status === 404 && mergeUnknown.body.error === "没有这位 Agent", `${mergeUnknown.status} ${JSON.stringify(mergeUnknown.body).slice(0, 140)}`);
  const discardUnknown = await call(`/api/projects/${projectId}/worktrees/a_nobody/discard`, { method: "POST", body: "{}" });
  check("未知 Agent 丢弃 404", discardUnknown.status === 404 && discardUnknown.body.error === "没有这位 Agent", `${discardUnknown.status} ${JSON.stringify(discardUnknown.body).slice(0, 140)}`);

  // ---------- 未开启并行 / 仓库未初始化时预检不建仓库 ----------
  const other = await call("/api/projects", { method: "POST", body: JSON.stringify({ sentence: "未初始化仓库的项目" }) });
  const otherId = other.body.project?.id;
  const otherAgent = await call(`/api/projects/${otherId}/assistants`, {
    method: "POST",
    body: JSON.stringify({ name: "闲助手", instanceId: "codex" }),
  });
  const otherAgentId = otherAgent.body.assistant?.id;
  const otherPreview = await call(`/api/projects/${otherId}/worktrees/${otherAgentId}/preview-merge`, { method: "POST", body: "{}" });
  const otherRepo = path.join(DATA, "workspaces", otherId, "repo");
  check(
    "仓库未初始化时预检返回 404/409 且不建仓库",
    (otherPreview.status === 404 || otherPreview.status === 409) && !fs.existsSync(path.join(otherRepo, ".git")),
    `${otherPreview.status} ${JSON.stringify(otherPreview.body).slice(0, 140)}`,
  );
} catch (error) {
  console.error("测试异常：", error);
  failed += 1;
} finally {
  if (child) {
    child.kill();
    await new Promise((r) => setTimeout(r, 700));
  }
  try {
    fs.rmSync(sandbox, { recursive: true, force: true });
  } catch {
    /* 清理不彻底不影响结果 */
  }
}

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
