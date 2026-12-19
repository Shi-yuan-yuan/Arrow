import { useCallback, useEffect, useState } from "react";
import { AgentProcessModal } from "@/components/AgentProcessModal";
import { CheckpointsModal } from "@/components/CheckpointsModal";
import DiffPanel from "@/components/DiffPanel";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { apiGet, apiPost } from "@/lib/api";
import type { Project, WorktreeInfo } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

interface Payload {
  enabled?: boolean;
  worktrees?: WorktreeInfo[];
}

export function ParallelModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const notify = useApp((store) => store.notify);
  const reload = useApp((store) => store.reload);
  const openOverlay = useUi((store) => store.open);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [list, setList] = useState<WorktreeInfo[]>([]);
  const [busy, setBusy] = useState("");
  const [diff, setDiff] = useState<{ agentId: string; name: string } | null>(null);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [processView, setProcessView] = useState<{ agentId: string; name: string } | null>(null);

  const load = useCallback(async () => {
    const payload = await apiGet<Payload>(`/api/projects/${encodeURIComponent(project.id)}/worktrees`);
    setEnabled(Boolean(payload.enabled));
    setList(payload.worktrees ?? []);
  }, [project.id]);

  useEffect(() => {
    void load()
      .catch((err) => setError((err as Error).message))
      .finally(() => setLoading(false));
  }, [load]);

  const toggle = async () => {
    setBusy("toggle");
    try {
      const next = await apiPost<{ enabled?: boolean }>(`/api/projects/${encodeURIComponent(project.id)}/parallel`, {
        enabled: !enabled,
      });
      await load();
      await reload();
      notify(next.enabled ? "并行已开启，每位 Agent 各用一个工作区" : "并行已关闭");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setBusy("");
    }
  };

  const merge = async (worktree: WorktreeInfo) => {
    setBusy(worktree.agentId);
    try {
      await apiPost(`/api/projects/${encodeURIComponent(project.id)}/worktrees/${encodeURIComponent(worktree.agentId)}/merge`, {});
      await load();
      await reload();
      notify("已合并到 main");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setBusy("");
    }
  };

  const discard = async (worktree: WorktreeInfo) => {
    if (!window.confirm(`丢弃 ${worktree.agentName ?? "这位 Agent"} 的工作区改动？这个操作不可撤销。`)) return;
    setBusy(worktree.agentId);
    try {
      await apiPost(`/api/projects/${encodeURIComponent(project.id)}/worktrees/${encodeURIComponent(worktree.agentId)}/discard`, {});
      await load();
      await reload();
      notify("已丢弃这个工作区");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setBusy("");
    }
  };

  if (diff) {
    return (
      <DiffPanel
        projectId={project.id}
        title={`${diff.name} 的 worktree 改动`}
        scope="worktree"
        agentId={diff.agentId}
        agents={(project.assistants ?? []).map((agent) => agent.name)}
        onClose={() => setDiff(null)}
      />
    );
  }

  return (
    <Modal title="并行工作区" onClose={onClose}>
      {loading ? (
        <p className="modal-note">正在读取工作区…</p>
      ) : error ? (
        <p className="modal-note">读取失败：{error}</p>
      ) : (
        <>
          <div className="parallel-head">
            <div className="parallel-copy">
              <b>{enabled ? "已开启并行" : "并行还没开"}</b>
              <p>每位 Agent 一个独立工作区，做完逐个合并或丢弃。</p>
            </div>
            <button
              className={`btn ${enabled ? "btn-ghost" : "btn-dark"} btn-sm`}
              type="button"
              disabled={busy === "toggle"}
              onClick={() => void toggle()}
            >
              {busy === "toggle" ? "处理中…" : enabled ? "关闭并行" : "开启并行"}
            </button>
          </div>
          <div className="repo-banner is-warn">
            并行工作区使用独立 repo/，合并到 main 后仍需在「代码仓库」再推送一次。
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => openOverlay("repo")}>
              打开代码仓库
            </button>
          </div>
          <div className="exec-list">
            {list.length ? (
              list.map((worktree) => (
                <div className="exec-card" key={worktree.agentId}>
                  <div className="exec-top">
                    <strong>{worktree.agentName}</strong>
                    <span className="exec-state">{worktree.changed ? `${worktree.changed} 个改动` : "没有改动"}</span>
                    <span className="exec-time">{worktree.ahead ? `领先 ${worktree.ahead} 次提交` : ""}</span>
                  </div>
                  <div className="exec-project">{worktree.branch}</div>
                  {worktree.error ? (
                    <div className="exec-output">{worktree.error}</div>
                  ) : (
                    <div className="parallel-actions">
                      <button
                        className="btn btn-ghost btn-sm"
                        type="button"
                        onClick={() => setDiff({ agentId: worktree.agentId, name: worktree.agentName ?? "Agent" })}
                      >
                        看改动
                      </button>
                      <button className="btn btn-ghost btn-sm" type="button" onClick={() => setCheckpointsOpen(true)}>
                        看检查点
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        type="button"
                        onClick={() => setProcessView({ agentId: worktree.agentId, name: worktree.agentName ?? "Agent" })}
                      >
                        看过程
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        type="button"
                        disabled={busy === worktree.agentId || (!worktree.changed && !worktree.ahead)}
                        onClick={() => void merge(worktree)}
                      >
                        合并到 main
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        type="button"
                        disabled={busy === worktree.agentId}
                        onClick={() => void discard(worktree)}
                      >
                        丢弃
                      </button>
                    </div>
                  )}
                </div>
              ))
            ) : (
              <p className="modal-note">项目里还没有 Agent，先接入一位。</p>
            )}
          </div>
        </>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" type="button" onClick={onClose}>
          <Icon name="x" className="size-3.5" />
          关闭
        </button>
      </div>
      {checkpointsOpen && <CheckpointsModal project={project} onClose={() => setCheckpointsOpen(false)} />}
      {processView && (
        <AgentProcessModal
          project={project}
          agentId={processView.agentId}
          agentName={processView.name}
          onClose={() => setProcessView(null)}
        />
      )}
    </Modal>
  );
}
