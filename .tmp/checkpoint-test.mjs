// 检查点接口端到端：只跑临时服务与临时工作区。
import { spawn, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const PORT = 4996;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(ROOT, ".tmp", "data-cp");

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  if (!ok) failed += 1;
};

fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });

const child = spawn(process.execPath, [path.join(ROOT, "app", "server.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR: DATA,
    HOST_MODE: "local",
    STORE_BACKEND: "file",
    SUPABASE_URL: "",
    SUPABASE_SERVICE_KEY: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (c) => (log += c));
child.stderr.on("data", (c) => (log += c));

let cookie = "";
async function call(p, init = {}) {
  const headers = { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) };
  const res = await fetch(BASE + p, { ...init, headers });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((item) => item.split(";")[0]).join("; ");
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function waitReady() {
  for (let i = 0; i < 80; i += 1) {
    try {
      if ((await fetch(`${BASE}/api/state`)).ok) return;
    } catch {
      /* 等服务 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`服务没起来\n${log}`);
}

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

try {
  await waitReady();
  const reg = await call("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email: "cp@local.test", password: "123456", name: "检查点" }),
  });
  check("注册", reg.status === 200, JSON.stringify(reg.body).slice(0, 120));

  const created = await call("/api/projects", { method: "POST", body: JSON.stringify({ sentence: "验证检查点" }) });
  const projectId = created.body.project?.id;
  check("建项目", Boolean(projectId), JSON.stringify(created.body).slice(0, 200));

  const ws = path.join(DATA, "workspaces", projectId);
  // 工作区是在第一次用到时才建的：先打一个点，顺便触发建目录与 git init。
  const first = await call(`/api/projects/${projectId}/checkpoints`, {
    method: "POST",
    body: JSON.stringify({ label: "初始化" }),
  });
  check("首次打点会创建工作区", first.status === 201, JSON.stringify(first.body).slice(0, 200));
  check("工作区自动纳入 git", fs.existsSync(path.join(ws, ".git")), ws);

  // 写一个基础文件并提交，模拟已有内容
  fs.writeFileSync(path.join(ws, "a.txt"), "第一版\n", "utf8");
  git(["-c", "user.name=t", "-c", "user.email=t@local", "add", "-A"], ws);
  git(["-c", "user.name=t", "-c", "user.email=t@local", "commit", "-m", "base"], ws);
  const headBefore = git(["rev-parse", "HEAD"], ws);

  // 1) 手动打点
  const made = await call(`/api/projects/${projectId}/checkpoints`, {
    method: "POST",
    body: JSON.stringify({ label: "动手之前" }),
  });
  const cp = made.body.checkpoint;
  check("打检查点返回 201", made.status === 201, JSON.stringify(made.body).slice(0, 200));
  check("检查点有 sha 与 label", Boolean(cp?.sha) && cp?.label === "动手之前", JSON.stringify(cp).slice(0, 160));

  // 2) 改文件 + 新增文件
  fs.writeFileSync(path.join(ws, "a.txt"), "第二版\n", "utf8");
  fs.writeFileSync(path.join(ws, "b.txt"), "新文件\n", "utf8");

  const diff = await call(`/api/projects/${projectId}/checkpoints/${cp.id}/diff`);
  const paths = (diff.body.files ?? []).map((file) => file.path);
  check("检查点差异含改动与新增", paths.includes("a.txt") && paths.includes("b.txt"), paths.join(","));

  // 3) 不强制回滚：有文件被改过，应报冲突
  const blocked = await call(`/api/projects/${projectId}/checkpoints/${cp.id}/restore`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  check("有改动时回滚被拦下", blocked.status === 409 && (blocked.body.conflict ?? []).includes("a.txt"), JSON.stringify(blocked.body).slice(0, 200));

  // 4) 强制回滚：内容回到快照，新增文件被清掉，HEAD 不动
  const forced = await call(`/api/projects/${projectId}/checkpoints/${cp.id}/restore`, {
    method: "POST",
    body: JSON.stringify({ force: true }),
  });
  check("强制回滚成功", forced.status === 200 && forced.body.ok === true, JSON.stringify(forced.body).slice(0, 200));
  check("文件内容回到快照", fs.readFileSync(path.join(ws, "a.txt"), "utf8") === "第一版\n", fs.readFileSync(path.join(ws, "a.txt"), "utf8"));
  check("后来新增的文件被清掉", !fs.existsSync(path.join(ws, "b.txt")));
  check("HEAD 未被改写", git(["rev-parse", "HEAD"], ws) === headBefore, git(["rev-parse", "HEAD"], ws));

  // 5) 列表与 limit
  await call(`/api/projects/${projectId}/checkpoints`, { method: "POST", body: JSON.stringify({ label: "第二个点" }) });
  const list = await call(`/api/projects/${projectId}/checkpoints?limit=1`);
  check("列表按倒序且 limit 生效", (list.body.checkpoints ?? []).length === 1 && list.body.checkpoints[0].label === "第二个点", JSON.stringify(list.body).slice(0, 200));

  // 6) 错误分支
  const badProject = await call("/api/projects/nope/checkpoints");
  check("项目不存在 404", badProject.status === 404, String(badProject.status));
  const badCp = await call(`/api/projects/${projectId}/checkpoints/cp_nope/diff`);
  check("检查点不存在 404", badCp.status === 404, String(badCp.status));

  // 7) 回滚后 git status 不应把文件当成丢失
  const status = git(["status", "--porcelain"], ws);
  check("回滚后工作区可继续使用", !/^ D /m.test(status), status || "(clean)");
} catch (error) {
  console.error(error);
  failed += 1;
} finally {
  child.kill();
  await new Promise((r) => setTimeout(r, 400));
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
