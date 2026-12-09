import { apiGet, apiPost } from "@/lib/api";
import type { Checkpoint, CheckpointRestoreResult } from "@/lib/types";
import type { DiffPayload } from "@/lib/diff";

export interface RestoreConflictItem {
  path: string;
  reason?: string;
  [key: string]: unknown;
}

export class CheckpointConflictError extends Error {
  conflict: RestoreConflictItem[];

  constructor(message: string, conflict: RestoreConflictItem[]) {
    super(message);
    this.name = "CheckpointConflictError";
    this.conflict = conflict;
  }
}

export async function listCheckpoints(projectId: string, limit = 50): Promise<Checkpoint[]> {
  const data = await apiGet<{ checkpoints?: Checkpoint[] }>(
    `/api/projects/${encodeURIComponent(projectId)}/checkpoints?limit=${limit}`,
  );
  return data.checkpoints ?? [];
}

export async function createCheckpoint(projectId: string, label = ""): Promise<Checkpoint> {
  const data = await apiPost<{ checkpoint?: Checkpoint }>(`/api/projects/${encodeURIComponent(projectId)}/checkpoints`, {
    ...(label ? { label } : {}),
  });
  if (!data.checkpoint) throw new Error("服务端没有返回检查点");
  return data.checkpoint;
}

// 检查点预览和 /diff 返回同一结构，直接复用 diff 面板的数据类型。
export async function fetchCheckpointDiff(projectId: string, checkpointId: string): Promise<DiffPayload> {
  return apiGet<DiffPayload>(
    `/api/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(checkpointId)}/diff`,
  );
}

function normalizeConflict(value: unknown): RestoreConflictItem[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (typeof item === "string") return { path: item };
    const row = item as Record<string, unknown>;
    return {
      path: String(row.path ?? row.file ?? row.name ?? "未知文件"),
      reason: row.reason ? String(row.reason) : undefined,
      ...row,
    };
  });
}

export async function restoreCheckpoint(
  projectId: string,
  checkpointId: string,
  options: { force?: boolean } = {},
): Promise<CheckpointRestoreResult> {
  const response = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
    {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(options.force ? { force: true } : {}),
    },
  );
  const payload = (await response.json().catch(() => ({}))) as CheckpointRestoreResult & { error?: string };
  if (response.status === 409) {
    throw new CheckpointConflictError(payload.error || "有文件在打点之后被改过", normalizeConflict(payload.conflict));
  }
  if (!response.ok) throw new Error(payload.error || `回滚失败（HTTP ${response.status}）`);
  return payload;
}
