// 项目仓库对接：统一仓库源、clone/link、fetch/pull/push、PR 与凭据注入。
// 纯函数负责 URL / 分支 / 错误分类；createRepoService 负责调用 git 与 provider API。
// 约束：不把 Token 写进 URL、参数或日志；凭据由调用方从本机 secrets 取出后注入环境变量。
import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import { randomUUID } from "node:crypto";

export const REPO_MODES = ["none", "local", "clone", "link"];
export const REPO_READY_STATUS = ["", "cloning", "ready", "failed"];
export const PUSH_PREFIXES = ["arrow/", "agent/"];
export const PROVIDER_LABELS = { github: "GitHub", gitlab: "GitLab", gitee: "Gitee", generic: "通用 Git" };

const text = (value, max) => String(value ?? "").trim().slice(0, max);
const samePath = (a, b) => {
  if (!a || !b) return false;
  return NodePath.resolve(a).toLowerCase() === NodePath.resolve(b).toLowerCase();
};
const insideDir = (root, target) => {
  if (!root || !target) return false;
  const base = NodePath.resolve(root).toLowerCase();
  const full = NodePath.resolve(target).toLowerCase();
  return full === base || full.startsWith(`${base}${NodePath.sep}`);
};
const errorText = (error) => {
  for (const value of [error?.stderr, error?.stdout, error?.message]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return String(error ?? "");
};
const countLines = (value) => String(value ?? "").split(/\r?\n/).filter(Boolean).length;

/** 脱掉 URL 里的账号密码，避免把凭据写进库、日志或接口响应。 */
export function sanitizeRepoUrl(url) {
  const raw = text(url, 1000);
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    return parsed.toString();
  } catch {
    return raw.replace(/\/\/[^/@\s]+@/, "//");
  }
}

/** 归一化 project.repo，兼容阶段 0 留下的默认字段。 */
export function normalizeRepoConfig(input = {}) {
  const cfg = input && typeof input === "object" ? input : {};
  return {
    mode: REPO_MODES.includes(cfg.mode) ? cfg.mode : "none",
    provider: text(cfg.provider, 30) || "generic",
    url: sanitizeRepoUrl(cfg.url),
    baseBranch: text(cfg.baseBranch, 120) || "main",
    branchPrefix: text(cfg.branchPrefix, 40) || "arrow/",
    dir: text(cfg.dir, 1200),
    credentialRef: text(cfg.credentialRef, 200),
    sync: cfg.sync === "interval" ? "interval" : "manual",
    intervalSec: Math.max(30, Math.min(86_400, Number(cfg.intervalSec) || 300)),
    status: REPO_READY_STATUS.includes(cfg.status) ? cfg.status : "",
    error: text(cfg.error, 300),
    head: text(cfg.head, 64),
    remoteHead: text(cfg.remoteHead, 64),
    ahead: Math.max(0, Number(cfg.ahead) || 0),
    behind: Math.max(0, Number(cfg.behind) || 0),
    lastFetchAt: Number(cfg.lastFetchAt) || null,
    cloneTask: cfg.cloneTask && typeof cfg.cloneTask === "object"
      ? {
          id: text(cfg.cloneTask.id, 60),
          status: text(cfg.cloneTask.status, 20),
          startedAt: Number(cfg.cloneTask.startedAt) || null,
          endedAt: Number(cfg.cloneTask.endedAt) || null,
          error: text(cfg.cloneTask.error, 300),
        }
      : null,
    pr: {
      enabled: Boolean(cfg.pr?.enabled),
      provider: text(cfg.pr?.provider, 20) || "gh",
    },
  };
}

/** 只接受 https/http/ssh/git；file:// 与本地路径仅用于测试或关联本地仓。 */
export function validateRepoUrl(url, options = {}) {
  const raw = text(url, 1000);
  if (!raw) return { ok: false, reason: "先填仓库地址" };
  if (/^[\w.-]+@[\w.-]+:[\w./-]+$/.test(raw)) return { ok: true, protocol: "ssh" };
  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch {
    if (NodePath.isAbsolute(raw)) {
      return options.allowFile
        ? { ok: true, protocol: "file" }
        : { ok: false, reason: "本地路径只能用于关联本地仓库，远程仓库请填 https/ssh 地址" };
    }
    return { ok: false, reason: "仓库地址格式不对" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "地址里不能带账号密码，凭据请单独保存" };
  }
  const protocol = parsed.protocol.replace(":", "");
  if (["https", "http", "ssh", "git"].includes(protocol)) return { ok: true, protocol };
  if (protocol === "file") {
    return options.allowFile
      ? { ok: true, protocol }
      : { ok: false, reason: "file:// 只能用于关联本地仓库" };
  }
  return { ok: false, reason: `不支持 ${protocol} 协议` };
}

/** 解析远端地址：host / owner / repo。解析不了（比如本地路径）返回 null。 */
export function parseRemote(url) {
  const raw = text(url, 1000);
  if (!raw) return null;
  let host = "";
  let path = "";
  if (raw.includes("://")) {
    try {
      const parsed = new URL(raw);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    // 兼容 git@github.com:owner/repo.git 与 github.com:owner/repo 两种写法。
    const scp = raw.match(/^(?:[^@/]+@)?([^:/]+):(.+)$/);
    if (!scp) return null;
    host = scp[1];
    path = scp[2];
  }
  const clean = path.replace(/^\/+/, "").replace(/\.git$/i, "").trim();
  const parts = clean.split("/").filter(Boolean);
  if (!host || parts.length < 2) return null;
  return {
    host: host.toLowerCase(),
    owner: parts.slice(0, -1).join("/"),
    repo: parts[parts.length - 1],
  };
}

export function detectProvider(url) {
  const remote = parseRemote(url);
  const host = remote?.host ?? (String(url ?? "").match(/@?([\w.-]+)[:/]/)?.[1] ?? "").toLowerCase();
  if (/^github\.com$|\.github\.com$/.test(host)) return "github";
  if (/gitlab/.test(host)) return "gitlab";
  if (/gitee\.com$/.test(host)) return "gitee";
  return "generic";
}

/** 推送白名单：只允许 arrow/* 与 agent/*，主分支一律拒绝。 */
export function isPushBranchAllowed(branch, baseBranch = "main") {
  const name = text(branch, 200);
  if (!name) return false;
  if (name === text(baseBranch, 120) || name === "main" || name === "master") return false;
  return PUSH_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** 把 git/HTTP 失败归成前端能处理的错误码。 */
export function classifyGitFailure(error) {
  const raw = `${error?.stderr ?? ""}\n${error?.stdout ?? ""}\n${error?.message ?? ""}`.toLowerCase();
  if (/authentication failed|could not read username|permission denied|access denied|invalid username or password|\b401\b|\b403\b/.test(raw)) {
    return "auth";
  }
  if (/not possible to fast-forward|non-fast-forward|\[rejected\].*fetch first|diverging branches|would be overwritten by merge|无法快进|偏离的分支/.test(raw)) {
    return "not_fast_forward";
  }
  if (/protected branch|pre-receive hook declined|cannot force-push/.test(raw)) return "protected_branch";
  if (/could not resolve host|connection refused|connection timed out|network is unreachable|failed to connect|ssl|timed out/.test(raw)) {
    return "network";
  }
  if (/conflict/.test(raw)) return "conflict";
  return "unknown";
}

/** 错误信息脱敏：抹掉 token 与 URL 里的账号密码，并截断到可读长度。 */
export function sanitizeGitText(value, secrets = []) {
  let out = String(value ?? "");
  for (const secret of secrets) {
    if (secret) out = out.split(String(secret)).join("***");
  }
  out = out.replace(/(https?:\/\/)([^/@\s]+)@/gi, "$1***@");
  return out.trim().slice(0, 500);
}

/** 构造 provider 的 PR 请求；不支持的平台返回 null。 */
export function buildPullRequestRequest(provider, remote, options = {}, token = "") {
  if (!remote) return null;
  const branch = text(options.branch, 200);
  const base = text(options.base, 120) || "main";
  const title = text(options.title, 200) || `Arrow: ${branch}`;
  const body = String(options.body ?? "").slice(0, 20_000);
  if (provider === "github") {
    return {
      url: `https://api.github.com/repos/${remote.owner}/${remote.repo}/pulls`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "Arrow",
      },
      body: { title, head: branch, base, body, draft: Boolean(options.draft) },
    };
  }
  if (provider === "gitlab") {
    return {
      url: `https://gitlab.com/api/v4/projects/${encodeURIComponent(`${remote.owner}/${remote.repo}`)}/merge_requests`,
      method: "POST",
      headers: { "PRIVATE-TOKEN": token, "Content-Type": "application/json" },
      body: {
        source_branch: branch,
        target_branch: base,
        title,
        description: body,
        ...(options.draft ? { draft: true } : {}),
      },
    };
  }
  if (provider === "gitee") {
    return {
      url: `https://gitee.com/api/v5/repos/${remote.owner}/${remote.repo}/pulls`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: { access_token: token, title, head: branch, base, body, draft: Boolean(options.draft) },
    };
  }
  return null;
}

// 默认 git 执行器：统一禁用交互提示，带超时与脱敏前的原始错误。
function defaultGit(args, cwd, options = {}) {
  return NodeChildProcess.execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeout ?? 120_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANG: "C", ...(options.env ?? {}) },
  }).trim();
}

function defaultExec(command, args, cwd, options = {}) {
  return NodeChildProcess.execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeout ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANG: "C", ...(options.env ?? {}) },
  }).trim();
}

/**
 * 仓库服务。依赖全部注入，便于纯函数测试：
 * workspaceDir(project) / secretFor(project) / leaseHolder(dir) / hasCommand(name)
 */
export function createRepoService(adapters = {}) {
  const now = adapters.now ?? (() => Date.now());
  const exists = adapters.exists ?? ((target) => NodeFs.existsSync(target));
  const mkdir = adapters.mkdir ?? ((dir) => NodeFs.mkdirSync(dir, { recursive: true }));
  const rm = adapters.rm ?? ((dir) => NodeFs.rmSync(dir, { recursive: true, force: true }));
  const workspaceDir = adapters.workspaceDir ?? (() => "");
  const secretFor = adapters.secretFor ?? (() => null);
  const secretClear = adapters.secretClear ?? (() => {});
  const hasCommand = adapters.hasCommand ?? (() => false);
  const fetchImpl = adapters.fetchImpl ?? globalThis.fetch;
  const leaseHolder = adapters.leaseHolder ?? (() => null);
  const env = adapters.env ?? process.env;
  const git = adapters.git ?? defaultGit;
  const exec = adapters.exec ?? defaultExec;

  const tokenOf = (project) => String(secretFor(project)?.token ?? "").trim();

  // HTTPS 凭据走 GIT_CONFIG 环境变量注入：不进 URL、不进命令行参数。
  const credentialEnv = (project) => {
    const secret = secretFor(project);
    const token = String(secret?.token ?? "").trim();
    if (!token) return {};
    const username = String(secret?.username ?? "").trim() || "arrow";
    const basic = Buffer.from(`${username}:${token}`, "utf8").toString("base64");
    return {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraheader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    };
  };

  const dirOf = (project) => {
    const cfg = normalizeRepoConfig(project?.repo);
    if (cfg.mode === "none") return "";
    if (cfg.mode === "link") return cfg.dir;
    return NodePath.join(workspaceDir(project), "repo");
  };

  const notRepo = () => ({ error: "这个项目还没关联仓库", code: "not_repo", status: 409 });

  const readyCheck = (project) => {
    const cfg = normalizeRepoConfig(project?.repo);
    if (cfg.mode === "none") return notRepo();
    const dir = dirOf(project);
    if (!dir || !exists(dir) || !exists(NodePath.join(dir, ".git"))) {
      return { error: "仓库目录还没准备好，先克隆或重新关联", code: "not_repo", status: 409 };
    }
    return null;
  };

  const safeGit = (args, dir, options) => {
    try {
      return git(args, dir, options);
    } catch {
      return "";
    }
  };

  const fail = (error, fallback = "仓库操作失败", project = null) => {
    const code = classifyGitFailure(error);
    const status = code === "network" ? 502 : code === "auth" ? 403 : 409;
    return {
      error: `${fallback}：${sanitizeGitText(errorText(error), [project ? tokenOf(project) : ""])}`,
      code,
      status,
    };
  };

  const status = (project) => {
    const cfg = normalizeRepoConfig(project?.repo);
    const view = {
      mode: cfg.mode,
      provider: cfg.provider,
      providerLabel: PROVIDER_LABELS[cfg.provider] ?? cfg.provider,
      url: cfg.url,
      baseBranch: cfg.baseBranch,
      branchPrefix: cfg.branchPrefix,
      dir: "",
      ready: false,
      head: cfg.head,
      remoteHead: cfg.remoteHead,
      currentBranch: "",
      ahead: cfg.ahead,
      behind: cfg.behind,
      dirty: 0,
      lastFetchAt: cfg.lastFetchAt,
      sync: cfg.sync,
      intervalSec: cfg.intervalSec,
      status: cfg.status,
      error: cfg.error,
      cloneTask: cfg.cloneTask,
      credentialReady: Boolean(tokenOf(project)),
      pr: cfg.pr,
    };
    if (cfg.mode === "none") return view;
    const dir = dirOf(project);
    view.dir = dir;
    if (!dir || !exists(dir) || !exists(NodePath.join(dir, ".git"))) return view;
    view.ready = true;
    view.head = safeGit(["rev-parse", "--short", "HEAD"], dir) || view.head;
    view.currentBranch = safeGit(["rev-parse", "--abbrev-ref", "HEAD"], dir);
    view.dirty = countLines(safeGit(["status", "--porcelain"], dir));
    view.remoteHead = safeGit(["rev-parse", "--short", `origin/${cfg.baseBranch}`], dir) || view.remoteHead;
    try {
      const [ahead, behind] = git(["rev-list", "--left-right", "--count", `HEAD...origin/${cfg.baseBranch}`], dir)
        .split(/\s+/)
        .map((value) => Number(value) || 0);
      view.ahead = ahead ?? 0;
      view.behind = behind ?? 0;
    } catch {
      /* 没有上游时保留旧值 */
    }
    return view;
  };

  const link = (project, options = {}) => {
    const raw = text(options.dir, 1200);
    if (!raw) return { error: "先选一个仓库目录", status: 400 };
    const dir = NodePath.resolve(raw);
    const root = NodePath.resolve(workspaceDir(project));
    if (!exists(dir)) return { error: "这个目录不存在", status: 400 };
    if (samePath(dir, root)) return { error: "工作区根目录不能作为仓库源，避免和资料区混在一起", status: 400 };
    if (!insideDir(root, dir) && env.ARROW_REPO_ALLOW_OUTSIDE !== "1") {
      return {
        error: "只能关联项目工作区内的仓库；如需关联外部目录，请设置 ARROW_REPO_ALLOW_OUTSIDE=1",
        status: 400,
      };
    }
    if (!exists(NodePath.join(dir, ".git"))) {
      return { error: "这个目录不是 git 仓库（不支持 bare 仓库）", code: "not_repo", status: 409 };
    }
    let isBare = "";
    try {
      isBare = git(["rev-parse", "--is-bare-repository"], dir);
    } catch {
      return { error: "这个目录不是可用的 git 仓库", code: "not_repo", status: 409 };
    }
    if (isBare === "true") return { error: "不支持 bare 仓库，请关联有工作区的仓库", code: "not_repo", status: 409 };
    let baseBranch = text(options.baseBranch, 120);
    if (!baseBranch) {
      try {
        baseBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], dir);
      } catch {
        baseBranch = "main";
      }
    }
    if (!baseBranch || baseBranch === "HEAD") baseBranch = "main";
    let url = "";
    try {
      url = sanitizeRepoUrl(git(["remote", "get-url", "origin"], dir));
    } catch {
      url = "";
    }
    const repo = {
      ...normalizeRepoConfig(project?.repo),
      mode: "link",
      dir,
      url,
      baseBranch,
      provider: detectProvider(url),
      status: "ready",
      error: "",
      cloneTask: null,
      head: safeGit(["rev-parse", "--short", "HEAD"], dir),
      remoteHead: "",
      ahead: 0,
      behind: 0,
    };
    return { ok: true, repo };
  };

  const clone = (project, options = {}) => {
    const raw = text(options.url, 1000);
    const check = validateRepoUrl(raw, { allowFile: env.ARROW_REPO_ALLOW_FILE === "1" });
    if (!check.ok) return { error: check.reason, code: "bad_url", status: 400 };
    const root = workspaceDir(project);
    const target = NodePath.join(root, "repo");
    if (exists(target)) {
      if (!options.replace) return { error: "repo 目录已经存在；确认替换后重试", code: "target_exists", status: 409 };
      if (!insideDir(root, target)) return { error: "目标目录不在项目工作区内", status: 400 };
      try {
        rm(target);
      } catch (error) {
        return { error: `清理旧目录失败：${sanitizeGitText(errorText(error))}`, status: 500 };
      }
    }
    try {
      mkdir(root);
    } catch {
      /* 目录已存在 */
    }
    const baseBranch = text(options.baseBranch, 120);
    const depth = Math.max(0, Math.min(10_000, Number(options.depth) || 0));
    const taskId = `clone_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const repo = {
      ...normalizeRepoConfig(project?.repo),
      mode: "clone",
      provider: detectProvider(raw),
      url: sanitizeRepoUrl(raw),
      baseBranch: baseBranch || "main",
      status: "cloning",
      error: "",
      head: "",
      remoteHead: "",
      ahead: 0,
      behind: 0,
      cloneTask: { id: taskId, status: "running", startedAt: now(), endedAt: null, error: "" },
    };
    const run = Promise.resolve()
      .then(() => {
        const args = ["clone"];
        if (baseBranch) args.push("--branch", baseBranch);
        args.push("--single-branch");
        if (depth) args.push("--depth", String(depth));
        args.push(raw, target);
        git(args, root, { timeout: 300_000, env: credentialEnv(project) });
        const head = git(["rev-parse", "--short", "HEAD"], target);
        const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], target);
        return {
          ok: true,
          repo: {
            ...repo,
            baseBranch: baseBranch || branch || "main",
            status: "ready",
            head,
            cloneTask: { ...repo.cloneTask, status: "done", endedAt: now() },
          },
        };
      })
      .catch((error) => {
        try {
          rm(target);
        } catch {
          /* 半成品目录删不掉也不影响把错误带回去 */
        }
        const message = sanitizeGitText(errorText(error), [tokenOf(project)]);
        return {
          ok: false,
          code: classifyGitFailure(error),
          repo: {
            ...repo,
            status: "failed",
            error: message,
            cloneTask: { ...repo.cloneTask, status: "failed", endedAt: now(), error: message },
          },
        };
      });
    return { taskId, repo, run };
  };

  const fetchRepo = (project) => {
    const problem = readyCheck(project);
    if (problem) return problem;
    const cfg = normalizeRepoConfig(project?.repo);
    const dir = dirOf(project);
    try {
      git(["fetch", "--prune", "origin"], dir, { timeout: 120_000, env: credentialEnv(project) });
    } catch (error) {
      return fail(error, "拉取远端引用失败", project);
    }
    const at = now();
    return {
      ok: true,
      lastFetchAt: at,
      head: safeGit(["rev-parse", "--short", "HEAD"], dir),
      remoteHead: safeGit(["rev-parse", "--short", `origin/${cfg.baseBranch}`], dir),
    };
  };

  const pull = (project) => {
    const problem = readyCheck(project);
    if (problem) return problem;
    const cfg = normalizeRepoConfig(project?.repo);
    const dir = dirOf(project);
    const holder = leaseHolder(dir);
    if (holder) {
      return {
        error: `${holder.agentName || "有任务"}正在这个仓库里干活，等这一轮结束再拉取`,
        code: "leased",
        status: 409,
        lease: holder,
      };
    }
    let dirty = 0;
    try {
      dirty = countLines(git(["status", "--porcelain"], dir));
    } catch {
      dirty = 0;
    }
    if (dirty > 0) {
      return { error: `仓库还有 ${dirty} 处未提交的改动，先提交或清理再拉取`, code: "dirty", status: 409, dirty };
    }
    try {
      const current = git(["rev-parse", "--abbrev-ref", "HEAD"], dir);
      if (current !== cfg.baseBranch) git(["checkout", cfg.baseBranch], dir);
      git(["pull", "--ff-only", "origin", cfg.baseBranch], dir, { timeout: 120_000, env: credentialEnv(project) });
    } catch (error) {
      const code = classifyGitFailure(error);
      const message = code === "not_fast_forward"
        ? "远端和本地已经分叉，不能快进；请手动合并或变基"
        : `拉取失败：${sanitizeGitText(errorText(error), [tokenOf(project)])}`;
      return { error: message, code, status: code === "network" ? 502 : code === "auth" ? 403 : 409 };
    }
    return {
      ok: true,
      baseBranch: cfg.baseBranch,
      head: safeGit(["rev-parse", "--short", "HEAD"], dir),
      remoteHead: safeGit(["rev-parse", "--short", `origin/${cfg.baseBranch}`], dir),
      lastFetchAt: now(),
    };
  };

  const push = (project, options = {}) => {
    const problem = readyCheck(project);
    if (problem) return problem;
    const cfg = normalizeRepoConfig(project?.repo);
    const dir = dirOf(project);
    const agentId = text(options.agentId, 80);
    const branch = text(options.branch, 200) || (agentId ? `agent/${agentId}` : "");
    if (!branch) return { error: "先指定要推送的分支", status: 400 };
    if (!isPushBranchAllowed(branch, cfg.baseBranch)) {
      return {
        error: `只允许推送 arrow/* 或 agent/*，不能推送 ${cfg.baseBranch}`,
        code: "protected_branch",
        status: 409,
      };
    }
    try {
      git(["rev-parse", "--verify", `refs/heads/${branch}`], dir);
    } catch {
      return { error: `本地没有分支 ${branch}`, code: "no_branch", status: 409 };
    }
    try {
      git(["push", "--dry-run", "origin", `${branch}:${branch}`], dir, { timeout: 120_000, env: credentialEnv(project) });
      git(["push", "origin", `${branch}:${branch}`], dir, { timeout: 120_000, env: credentialEnv(project) });
    } catch (error) {
      return fail(error, "推送失败", project);
    }
    return {
      ok: true,
      branch,
      remoteUrl: cfg.url,
      head: safeGit(["rev-parse", "--short", "HEAD"], dir),
    };
  };

  const branches = (project) => {
    const problem = readyCheck(project);
    if (problem) return problem;
    const cfg = normalizeRepoConfig(project?.repo);
    const dir = dirOf(project);
    const local = safeGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], dir)
      .split(/\r?\n/)
      .filter(Boolean);
    const remote = safeGit(["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"], dir)
      .split(/\r?\n/)
      .filter(Boolean)
      .map((name) => name.replace(/^origin\//, ""))
      .filter((name) => name && name !== "HEAD");
    return {
      baseBranch: cfg.baseBranch,
      current: safeGit(["rev-parse", "--abbrev-ref", "HEAD"], dir),
      branches: local,
      remotes: remote,
    };
  };

  const createPullRequest = async (project, options = {}) => {
    const problem = readyCheck(project);
    if (problem) return problem;
    const cfg = normalizeRepoConfig(project?.repo);
    const dir = dirOf(project);
    const branch = text(options.branch, 200);
    if (!branch) return { error: "先指定要开 PR 的分支", status: 400 };
    if (!isPushBranchAllowed(branch, cfg.baseBranch)) {
      return { error: `只允许为 arrow/* 或 agent/* 分支开 PR`, code: "protected_branch", status: 409 };
    }
    const provider = cfg.provider !== "generic" ? cfg.provider : detectProvider(cfg.url);
    const base = text(options.base, 120) || cfg.baseBranch;
    const title = text(options.title, 200) || `Arrow: ${branch}`;
    const body = String(options.body ?? "").slice(0, 20_000);
    const token = tokenOf(project);

    if (hasCommand("gh")) {
      try {
        const args = ["pr", "create", "--base", base, "--head", branch, "--title", title, "--body", body];
        if (options.draft) args.push("--draft");
        const output = exec("gh", args, dir, { timeout: 120_000, env: credentialEnv(project) });
        const url = output.match(/https?:\/\/\S+/)?.[0] ?? "";
        return { ok: true, url, via: "gh", provider };
      } catch (error) {
        const code = classifyGitFailure(error);
        return {
          error: `创建 PR 失败：${sanitizeGitText(errorText(error), [token])}`,
          code,
          status: code === "auth" ? 403 : 502,
        };
      }
    }

    const remote = parseRemote(cfg.url);
    const request = buildPullRequestRequest(provider, remote, { branch, base, title, body, draft: options.draft }, token);
    if (!request) {
      return {
        ok: false,
        unavailable: true,
        code: "unavailable",
        reason: "没装 gh，也不支持这个仓库平台自动开 PR",
      };
    }
    if (!token) {
      return {
        ok: false,
        unavailable: true,
        code: "auth",
        reason: "缺少仓库访问令牌，先在仓库设置里保存 Token",
      };
    }
    try {
      const response = await fetchImpl(request.url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(30_000) : undefined,
      });
      const raw = await response.text();
      let json = null;
      try {
        json = JSON.parse(raw);
      } catch {
        /* 非 JSON 响应 */
      }
      if (!response.ok) {
        return {
          error: `创建 PR 失败：${sanitizeGitText(json?.message ?? json?.error ?? raw, [token])}`,
          code: response.status === 401 || response.status === 403 ? "auth" : "unknown",
          status: response.status === 401 || response.status === 403 ? 403 : 502,
        };
      }
      const url = json?.html_url ?? json?.web_url ?? "";
      return { ok: true, url, via: "api", provider };
    } catch (error) {
      return {
        error: `创建 PR 失败：${sanitizeGitText(errorText(error), [token])}`,
        code: "network",
        status: 502,
      };
    }
  };

  const unlink = (project) => {
    secretClear(project);
    return {
      ok: true,
      repo: {
        ...normalizeRepoConfig(project?.repo),
        mode: "none",
        url: "",
        dir: "",
        provider: "generic",
        status: "",
        error: "",
        head: "",
        remoteHead: "",
        ahead: 0,
        behind: 0,
        lastFetchAt: null,
        cloneTask: null,
        credentialRef: "",
      },
    };
  };

  return {
    status,
    link,
    clone,
    fetch: fetchRepo,
    pull,
    push,
    branches,
    createPullRequest,
    unlink,
    credentialEnv,
    dirOf,
  };
}
