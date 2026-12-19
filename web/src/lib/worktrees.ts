// 工作区能力的前端契约：骨架阶段先冻结类型与请求封装，F1~F4 只填自己的实现。
import { apiDelete, apiGet, apiPost } from "@/lib/api";

export interface WorktreeLease {
  agentName: string;
  task: string;
  since: number;
}

export interface WorktreeView {
  agentId: string;
  agentName: string;
  branch: string;
  path: string;
  exists: boolean;
  dirty: number;
  ahead: number;
  behind: number;
  lastAt: number | null;
  sizeBytes: number | null;
  leased: WorktreeLease | null;
  merged: boolean;
  error?: string;
}

export interface MergePreview {
  agentId?: string;
  clean: boolean;
  conflicts: string[];
  commits: number;
  error?: string;
  pending?: boolean;
}

export interface WorktreeEnv {
  agentId?: string;
  dataDir: string;
  port: number;
  command: string;
  error?: string;
  pending?: boolean;
}

export interface WorktreeActionResult {
  ok?: boolean;
  error?: string;
  pending?: boolean;
  output?: string;
  removed?: string[];
  kept?: string[];
  note?: string;
  freedBytes?: number | null;
}

const root = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/worktrees`;
const agent = (projectId: string, agentId: string) => `${root(projectId)}/${encodeURIComponent(agentId)}`;

export const worktreeApi = {
  list: (projectId: string) => apiGet<{ enabled: boolean; worktrees: WorktreeView[] }>(root(projectId)),
  get: (projectId: string, agentId: string) => apiGet<WorktreeView>(agent(projectId, agentId)),
  create: (projectId: string, agentId: string) => apiPost<WorktreeActionResult>(agent(projectId, agentId), {}),
  previewMerge: (projectId: string, agentId: string) =>
    apiPost<MergePreview>(`${agent(projectId, agentId)}/preview-merge`, {}),
  merge: (projectId: string, agentId: string) => apiPost<WorktreeActionResult>(`${agent(projectId, agentId)}/merge`, {}),
  discard: (projectId: string, agentId: string) =>
    apiPost<WorktreeActionResult>(`${agent(projectId, agentId)}/discard`, {}),
  env: (projectId: string, agentId: string) => apiGet<WorktreeEnv>(`${agent(projectId, agentId)}/env`),
  gc: (projectId: string, agentId: string) => apiDelete<WorktreeActionResult>(agent(projectId, agentId)),
};
