// F2 · 安全合并：先预检冲突与提交数，干净才允许合并；可丢弃工作区。
import { useState } from "react";
import type { Project } from "@/lib/types";
import { worktreeApi, type MergePreview, type WorktreeActionResult } from "@/lib/worktrees";
import { useApp } from "@/store/app";

interface MergeResult extends WorktreeActionResult {
  checkpoint?: { id: string; label: string; sha: string } | null;
  head?: string;
}

// 冻结的 MergePreview 只保证 clean/conflicts/commits；后端还会带主工作区与分支说明。
interface PreviewResult extends MergePreview {
  mainDirty?: boolean;
  mainChanges?: number;
  worktreeDirty?: number;
  branch?: string;
  note?: string;
  conservative?: boolean;
}

interface RowState {
  preview?: PreviewResult;
  previewing?: boolean;
  previewError?: string;
  busy?: "merge" | "discard" | "";
  error?: string;
  message?: string;
  mergeResult?: MergeResult;
}

// 合并按钮的禁用原因：返回空字符串才表示可以合并。
function mergeBlockReason(row: RowState): string {
  if (row.busy) return "正在处理，请稍候";
  if (row.previewError) return `预检没通过：${row.previewError}`;
  const preview = row.preview;
  if (!preview) return "先点「预检合并」检查冲突和提交数";
  if (preview.pending) return preview.error || "预检功能还没实现";
  if (preview.error) return `预检失败：${preview.error}`;
  const conflicts = preview.conflicts ?? [];
  if (conflicts.length > 0) return `有 ${conflicts.length} 个冲突文件，先在主线处理再合并`;
  if (preview.mainDirty) return "主工作区有未提交的改动，先处理再合并";
  if (preview.clean !== true) return "预检结果不是干净可合并";
  return "";
}

export function WorktreesMergeSection({ project }: { project: Project }) {
  const notify = useApp((store) => store.notify);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const agents = project.assistants ?? [];

  const patch = (agentId: string, next: Partial<RowState>) => {
    setRows((current) => ({ ...current, [agentId]: { ...(current[agentId] ?? {}), ...next } }));
  };

  const handlePreview = async (agentId: string) => {
    patch(agentId, { previewing: true, previewError: "", preview: undefined, error: "", message: "", mergeResult: undefined });
    try {
      const result = (await worktreeApi.previewMerge(project.id, agentId)) as PreviewResult;
      const normalized: PreviewResult = {
        ...result,
        conflicts: result.conflicts ?? [],
        commits: Number(result.commits) || 0,
        mainDirty: Boolean(result.mainDirty),
      };
      if (result.pending || result.error) {
        patch(agentId, { previewing: false, previewError: result.error || "预检还没实现", preview: normalized });
        return;
      }
      patch(agentId, { previewing: false, preview: normalized });
    } catch (err) {
      patch(agentId, { previewing: false, preview: undefined, previewError: (err as Error).message });
    }
  };

  const handleMerge = async (agentId: string) => {
    patch(agentId, { busy: "merge", error: "", message: "", mergeResult: undefined });
    try {
      const result = (await worktreeApi.merge(project.id, agentId)) as MergeResult;
      if (result.pending || result.error) {
        patch(agentId, { busy: "", error: result.error || "合并还没实现", preview: undefined });
        notify(result.error || "合并还没实现");
        return;
      }
      patch(agentId, { busy: "", mergeResult: result, message: "已合并到 main", preview: undefined });
      notify(
        result.checkpoint
          ? `已合并到 main，并留下合并前检查点「${result.checkpoint.label}」`
          : "已合并到 main",
      );
    } catch (err) {
      const text = (err as Error).message;
      // 合并被拒（冲突 / 主工作区脏 / 租约）后预检结果已过期，要求重新预检。
      patch(agentId, { busy: "", error: text, preview: undefined });
      notify(text);
    }
  };

  const handleDiscard = async (agentId: string, agentName: string) => {
    if (!window.confirm(`丢弃 ${agentName || "这位 Agent"} 的工作区改动？这个操作不可撤销。`)) return;
    patch(agentId, { busy: "discard", error: "", message: "", mergeResult: undefined });
    try {
      const result = await worktreeApi.discard(project.id, agentId);
      if (result.pending || result.error) {
        const text = result.error || "丢弃还没实现";
        patch(agentId, { busy: "", error: text });
        notify(text);
        return;
      }
      patch(agentId, { busy: "", message: "已丢弃这个工作区", preview: undefined, previewError: "", previewing: false });
      notify("已丢弃这个工作区");
    } catch (err) {
      const text = (err as Error).message;
      patch(agentId, { busy: "", error: text });
      notify(text);
    }
  };

  return (
    <div className="exec-list">
      {agents.length ? (
        agents.map((agent) => {
          const row = rows[agent.id] ?? {};
          const pv = row.preview;
          const conflicts = pv?.conflicts ?? [];
          const blockReason = mergeBlockReason(row);
          const canMerge = !blockReason;
          const working = Boolean(row.busy || row.previewing);
          return (
            <div className="exec-card" key={agent.id}>
              <div className="exec-top">
                <strong>{agent.name}</strong>
                <span className="exec-state">
                  {pv ? (pv.clean ? "可以合并" : "需要处理") : row.previewError ? "预检失败" : "未预检"}
                </span>
                <span className="exec-time">
                  {row.busy === "merge" ? "合并中…" : row.busy === "discard" ? "丢弃中…" : pv ? `提交数 ${pv.commits}` : ""}
                </span>
              </div>
              <div className="exec-project">agent/{agent.id}</div>

              {pv ? (
                <div className="exec-files">
                  <span>提交数 {pv.commits}</span>
                  <span>{pv.mainDirty ? "主工作区有未提交改动" : "主工作区干净"}</span>
                  <span>{conflicts.length ? `冲突 ${conflicts.length} 个文件` : "无冲突"}</span>
                </div>
              ) : null}

              {conflicts.length > 0 ? <div className="danger-error">冲突文件：{conflicts.join("、")}</div> : null}
              {pv?.mainDirty && conflicts.length === 0 ? (
                <div className="danger-error">主工作区有未提交的改动，先处理再合并。</div>
              ) : null}
              {row.previewError ? <div className="danger-error">预检失败：{row.previewError}</div> : null}
              {row.error ? <div className="danger-error">{row.error}</div> : null}
              {row.message ? <div className="exec-output">{row.message}</div> : null}
              {row.mergeResult ? (
                <div className="exec-output" style={{ maxHeight: "none", whiteSpace: "pre-wrap" }}>
                  {row.mergeResult.output || "合并完成"}
                  {row.mergeResult.checkpoint
                    ? `\n合并前检查点：「${row.mergeResult.checkpoint.label}」（${String(row.mergeResult.checkpoint.sha).slice(0, 8)}）`
                    : ""}
                  {row.mergeResult.head ? `\nmain 当前提交：${row.mergeResult.head}` : ""}
                </div>
              ) : null}

              <div className="parallel-actions">
                <button
                  className="btn btn-ghost btn-sm"
                  type="button"
                  disabled={working}
                  onClick={() => void handlePreview(agent.id)}
                >
                  {row.previewing ? "预检中…" : "预检合并"}
                </button>
                <button
                  className="btn btn-dark btn-sm"
                  type="button"
                  disabled={!canMerge}
                  title={blockReason}
                  onClick={() => void handleMerge(agent.id)}
                >
                  合并
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  type="button"
                  disabled={working}
                  onClick={() => void handleDiscard(agent.id, agent.name)}
                >
                  丢弃工作区
                </button>
              </div>
              {!canMerge && blockReason && !working ? (
                <div className="usage-hint">合并按钮不可用：{blockReason}</div>
              ) : null}
            </div>
          );
        })
      ) : (
        <p className="modal-note">项目里还没有 Agent，先接入一位再合并。</p>
      )}
    </div>
  );
}
