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

export const repoApi = {
  get: (projectId: string) => apiGet<RepoStatus>(root(projectId)),
  connect: (projectId: string, body: RepoConnectRequest) =>
    apiPost<RepoConnectResponse>(`${root(projectId)}/connect`, body),
  job: (projectId: string, jobId: string) =>
    apiGet<RepoJob>(`${root(projectId)}/jobs/${encodeURIComponent(jobId)}`),
  fetch: (projectId: string) => apiPost<RepoActionResult>(`${root(projectId)}/fetch`, {}),
  pull: (projectId: string) => apiPost<RepoActionResult>(`${root(projectId)}/pull`, {}),
  push: (projectId: string) => apiPost<RepoActionResult>(`${root(projectId)}/push`, {}),
  disconnect: (projectId: string) => apiDelete<RepoActionResult>(root(projectId), {}),
  branches: (projectId: string) =>
    apiGet<{ branches?: Array<{ name: string; current?: boolean }> }>(`${root(projectId)}/branches`),
};

/** 服务端可能直接返回状态，也可能包在 { repo } 里；统一成 RepoStatus。 */
export function normalizeRepoStatus(payload: unknown): RepoStatus {
  const raw = isRecord(payload) && isRecord(payload.repo) ? payload.repo : payload;
  if (!isRecord(raw)) return { mode: "none" };
  const remoteRaw = raw.remote;
  const remote = isRecord(remoteRaw)
    ? (remoteRaw as RepoRemote)
    : typeof remoteRaw === "string"
      ? { url: remoteRaw, displayUrl: remoteRaw }
      : null;
  const mode = String(raw.mode ?? "").toLowerCase();
  const normalizedMode: RepoMode =
    mode === "connected" || mode === "local" || mode === "none"
      ? mode
      : remote
        ? "connected"
        : raw.isGitRepo
          ? "local"
          : "none";
  return {
    ...(raw as RepoStatus),
    mode: normalizedMode,
    remote,
  };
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
