// F1 · 工作区看板：每位 Agent 一张卡，只读展示工作区状态，缺失时可手动初始化。
import { useCallback, useEffect, useState } from "react";
import { timeLabel } from "@/lib/format";
import type { Project } from "@/lib/types";
import { worktreeApi, type WorktreeView } from "@/lib/worktrees";

function formatSize(bytes: number | null) {
  if (bytes === null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function WorktreesBoardSection({ project }: { project: Project }) {
  const [views, setViews] = useState<WorktreeView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busyAgent, setBusyAgent] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await worktreeApi.list(project.id);
      setViews(data.worktrees ?? []);
    } catch (err) {
      setError(`读取工作区列表失败：${(err as Error).message}`);
    } finally {
      setLoading(false);
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const initialize = async (view: WorktreeView) => {
    setBusyAgent(view.agentId);
    setError("");
    try {
      const result = await worktreeApi.create(project.id, view.agentId);
      if (result?.error) throw new Error(result.error);
      await load();
    } catch (err) {
      const status = (err as { status?: number }).status;
      const message = (err as Error).message || "请稍后再试";
      setError(
        status === 409
          ? `初始化 ${view.agentName || view.agentId} 的工作区被拒绝（409）：${message}`
          : `初始化 ${view.agentName || view.agentId} 的工作区失败：${message}`,
      );
    } finally {
      setBusyAgent("");
    }
  };

  return (
    <div className="wt-board">
      <div className="cp-head">
        <p className="modal-note">每位 Agent 一张卡：分支、改动数、领先/落后、最近活动、占用与磁盘占用。</p>
        <div className="cp-head-actions">
          <button className="btn btn-ghost btn-sm" type="button" disabled={loading} onClick={() => void load()}>
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>

      {error ? <p className="danger-error">{error}</p> : null}

      {loading && !views.length ? (
        <p className="modal-note">正在读取工作区…</p>
      ) : !views.length && !error ? (
        <p className="modal-note">这个项目还没有 Agent。接入一位助手后，这里会显示它的工作区状态。</p>
      ) : (
        <div className="wt-cards">
          {views.map((view) => (
            <article className="wt-card" key={view.agentId}>
              <div className="wt-card-top">
                <strong>{view.agentName || view.agentId}</strong>
                <code className="wt-branch">{view.branch}</code>
                {!view.exists ? <span className="badge wt-badge-missing">工作区不存在</span> : null}
                {view.merged ? <span className="badge">已合并</span> : null}
              </div>

              <div className="wt-meta">
                <span>改动 {view.dirty} 处</span>
                <span>
                  领先 {view.ahead} · 落后 {view.behind}
                </span>
                <span>最近活动：{view.lastAt ? timeLabel(view.lastAt) : "暂无"}</span>
                <span>磁盘占用：{formatSize(view.sizeBytes)}</span>
              </div>

              <div className="wt-foot">
                <span className={view.leased ? "wt-leased" : "wt-idle"}>
                  {view.leased
                    ? `占用中：${view.leased.agentName || "未知"}${
                        view.leased.task ? ` · ${view.leased.task}` : ""
                      }${view.leased.since ? `（${timeLabel(view.leased.since)} 起）` : ""}`
                    : "空闲"}
                </span>
                {!view.exists ? (
                  <button
                    className="btn btn-ghost btn-sm"
                    type="button"
                    disabled={busyAgent === view.agentId}
                    onClick={() => void initialize(view)}
                  >
                    {busyAgent === view.agentId ? "初始化中…" : "初始化工作区"}
                  </button>
                ) : null}
              </div>

              {view.error ? <p className="danger-error">{view.error}</p> : null}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
