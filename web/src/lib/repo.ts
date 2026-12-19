import { apiDelete, apiGet, apiPost } from "@/lib/api";
import type { Project } from "@/lib/types";

export type RepoMode = "none" | "local" | "connected";

export interface RepoRemote {
  name?: string;
  url?: string;
  displayUrl?: string;
  provider?: string;
  hasCredential?: boolean;
  [key: string]: unknown;
}

export interface RepoCommit {
  sha?: string;
  message?: string;
  at?: number;
  author?: string;
  [key: string]: unknown;
}

export interface RepoStatus {
  mode?: RepoMode | string;
  path?: string;
  root?: string;
  isGitRepo?: boolean;
  branch?: string;
  remote?: RepoRemote | null;
  status?: {
    clean?: boolean;
    changed?: number;
    ahead?: number;
    behind?: number;
    lastCommit?: RepoCommit | null;
    [key: string]: unknown;
  } | null;
  parallel?: {
    enabled?: boolean;
    repoPath?: string;
    worktrees?: number;
    [key: string]: unknown;
  } | null;
  capabilities?: Record<string, boolean> | null;
  error?: string;
  [key: string]: unknown;
}

export interface RepoConnectRequest {
  url: string;
  branch?: string;
  target: "workspace" | "repo";
  auth: {
    kind: "https" | "ssh";
    credentialId?: string;
    token?: string;
  };
  remember?: boolean;
}

export interface RepoConnectResponse {
  ok?: boolean;
  jobId?: string;
  job?: { id?: string; status?: string };
  repo?: RepoStatus;
  error?: string;
  [key: string]: unknown;
}

export interface RepoJobStep {
  key?: string;
  label?: string;
  status?: "pending" | "running" | "done" | "error" | string;
  detail?: string;
  at?: number;
  [key: string]: unknown;
}

export interface RepoJob {
  status?: "running" | "done" | "error" | string;
  steps?: RepoJobStep[];
  error?: string;
  [key: string]: unknown;
}

export interface RepoActionResult {
  ok?: boolean;
  error?: string;
  ahead?: number;
  behind?: number;
  changed?: number;
  pushed?: number;
  conflict?: string[];
  [key: string]: unknown;
}

const root = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/repo`;

/**
 * 服务端阶段 4 的仓库接口与前端早期约定的差异：
 * - 服务端用 mode=clone|link 表示已连接，字段是 dir/head/remoteHead/dirty；
 * - 前端卡片沿用 mode=connected + remote/status/capabilities；
 * 这里统一在客户端做一次映射，组件层不需要感知服务端字段名。
 */
function displayRepoUrl(url: string): string {
  return url
    .replace(/^https?:\/\//, "")
    .replace(/^git@([^:]+):/, "$1/")
    .replace(/\.git$/, "")
    .replace(/\/$/, "");
}

function repoError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

async function serverRepo(projectId: string): Promise<Record<string, unknown>> {
  const payload = await apiGet<unknown>(root(projectId));
  return isRecord(payload) && isRecord(payload.repo) ? payload.repo : isRecord(payload) ? payload : {};
}

export const repoApi = {
  get: (projectId: string) => apiGet<RepoStatus>(root(projectId)),

  // 前端传 target=workspace|repo；服务端统一把代码仓放在 <workspace>/repo，
  // 因此两者都走 clone，差异只在 UI 文案与确认提示。
  connect: async (projectId: string, body: RepoConnectRequest): Promise<RepoConnectResponse> => {
    if (body.auth?.kind === "https" && body.auth.token) {
      await apiPost(`${root(projectId)}/credential`, { token: body.auth.token });
    }
    const result = await apiPost<{ taskId?: string; repo?: unknown; error?: string }>(`${root(projectId)}/clone`, {
      url: body.url,
      baseBranch: body.branch || undefined,
    });
    return { ok: true, jobId: result.taskId, repo: normalizeRepoStatus(result.repo) };
  },

  // 服务端克隆是后台任务：用同一份状态轮询 cloneTask，翻译成前端 job 步骤。
  job: async (projectId: string, _jobId: string): Promise<RepoJob> => {
    const status = await serverRepo(projectId);
    const task = isRecord(status.cloneTask) ? status.cloneTask : null;
    const failed = task?.status === "failed" || status.status === "failed";
    const done = task?.status === "done" || (Boolean(status.ready) && !failed);
    return {
      status: failed ? "error" : done ? "done" : "running",
      error: String(task?.error ?? status.error ?? ""),
      steps: [
        { key: "prepare", label: "准备 workspace/repo", status: "done" },
        { key: "fetch", label: "拉取远端对象", status: done || failed ? "done" : "running" },
        { key: "checkout", label: "检出分支", status: failed ? "error" : done ? "done" : "pending" },
      ],
    };
  },

  fetch: async (projectId: string): Promise<RepoActionResult> => {
    const result = await apiPost<Record<string, unknown>>(`${root(projectId)}/fetch`, {});
    return { ok: true, ...result };
  },

  pull: async (projectId: string): Promise<RepoActionResult> => {
    const result = await apiPost<Record<string, unknown>>(`${root(projectId)}/pull`, {});
    const repo = isRecord(result.repo) ? result.repo : {};
    return {
      ok: true,
      ahead: Number(repo.ahead) || 0,
      behind: Number(repo.behind) || 0,
      ...result,
    };
  },

  push: async (projectId: string): Promise<RepoActionResult> => {
    const [status, list] = await Promise.all([serverRepo(projectId), apiGet<unknown>(`${root(projectId)}/branches`)]);
    const branches = isRecord(list) && Array.isArray(list.branches) ? list.branches.map(String) : [];
    const current = String(status.currentBranch ?? "");
    const preferred =
      (current && /^(arrow|agent)\//.test(current) ? current : "") ||
      branches.find((name) => /^(arrow|agent)\//.test(name)) ||
      "";
    if (!preferred) throw repoError("还没有可推送的 Agent 分支；先让 Agent 在 worktree 里提交。", 409);
    const result = await apiPost<Record<string, unknown>>(`${root(projectId)}/push`, { branch: preferred });
    return { ok: true, pushed: 1, ...result };
  },

  disconnect: async (projectId: string): Promise<RepoActionResult> => {
    await apiDelete(root(projectId), {});
    return { ok: true };
  },

  branches: async (projectId: string) => {
    const result = await apiGet<{ branches?: string[]; current?: string }>(`${root(projectId)}/branches`);
    const current = result?.current ?? "";
    return {
      branches: (result?.branches ?? []).map((name) => ({ name, current: name === current })),
    };
  },
};

/** 服务端阶段 4 状态 → 前端仓库卡状态。 */
function mapServerRepo(raw: Record<string, unknown>): RepoStatus {
  // 已经是前端口径（有 remote / capabilities）就直接用。
  if (raw.remote !== undefined || raw.capabilities !== undefined || raw.isGitRepo !== undefined) {
    return raw as RepoStatus;
  }
  const mode = String(raw.mode ?? "none").toLowerCase();
  const connected = mode === "clone" || mode === "link";
  const ready = Boolean(raw.ready);
  const url = typeof raw.url === "string" ? raw.url : "";
  const dir = typeof raw.dir === "string" ? raw.dir : "";
  const dirty = Number(raw.dirty) || 0;
  const head = typeof raw.head === "string" ? raw.head : "";
  return {
    ...(raw as RepoStatus),
    mode: connected ? "connected" : mode === "local" ? "local" : "none",
    path: dir,
    root: dir,
    isGitRepo: ready,
    branch: String(raw.currentBranch || raw.baseBranch || ""),
    remote: url
      ? {
          name: "origin",
          url,
          displayUrl: displayRepoUrl(url),
          provider: String(raw.providerLabel || raw.provider || ""),
          hasCredential: Boolean(raw.credentialReady),
        }
      : null,
    status: {
      clean: dirty === 0,
      changed: dirty,
      ahead: Number(raw.ahead) || 0,
      behind: Number(raw.behind) || 0,
      lastCommit: head ? { sha: head } : null,
    },
    parallel: { enabled: connected, repoPath: dir, worktrees: 0 },
    capabilities: {
      canConnect: !connected,
      canClone: !connected,
      canFetch: connected,
      canPull: connected,
      canPush: connected,
      canDisconnect: connected,
    },
    error: String(raw.error ?? ""),
  };
}

/** 服务端可能直接返回状态，也可能包在 { repo } 里；统一成 RepoStatus。 */
export function normalizeRepoStatus(payload: unknown): RepoStatus {
  const raw = isRecord(payload) && isRecord(payload.repo) ? payload.repo : payload;
  if (!isRecord(raw)) return { mode: "none" };
  return mapServerRepo(raw);
}

export function isRepoUnsupported(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  return status === 404 || status === 405 || status === 501;
}

/** 仓库接口未就绪时的只读本地兜底，不伪造“已连接”。 */
export function fallbackRepo(project: Project): RepoStatus {
  return {
    mode: "local",
    path: "",
    root: "",
    isGitRepo: false,
    branch: "",
    remote: null,
    status: { clean: true, changed: 0, ahead: 0, behind: 0, lastCommit: null },
    parallel: { enabled: Boolean(project.parallel), worktrees: 0 },
    capabilities: { canConnect: true, canFetch: false, canPull: false, canPush: false, canClone: true, canDisconnect: false },
  };
}

export function repoErrorHint(error: unknown): string {
  const status = (error as { status?: number })?.status;
  const message = String((error as Error)?.message ?? error ?? "").trim();
  if (status === 401 || status === 403) return "没有这个仓库的权限，或 Token 已过期。请重新填写凭据。";
  if (status === 404) return "仓库地址不对，或私有仓库未授权。请检查地址和权限。";
  if (/not a git repository/i.test(message)) return "当前工作区不是独立 git 仓库，可能嵌在父仓库里；请先初始化或关联。";
  if (/not empty|非空|已有文件/i.test(message)) return "目标目录里已有文件，不能直接克隆；换子目录或选择关联现有工作区。";
  if (/branch.*not|分支/i.test(message)) return "远端没有这个分支，换一个分支或留空使用远端默认。";
  if (/conflict|冲突/i.test(message)) return "拉取有冲突，未自动合并；请查看改动后手动处理。";
  if (/rejected|拒绝|non-fast-forward/i.test(message)) return "推送被拒绝：远端有新提交，先 fetch/pull 再推送。";
  if (/timeout|超时|network|网络|ENOTFOUND|ECONN/i.test(message)) return "连接超时，网络或代理有问题；请重试。";
  if (/space|空间/i.test(message)) return "磁盘空间不足，克隆中止；请清理空间或换目录。";
  return message || "操作失败，请稍后重试。";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
