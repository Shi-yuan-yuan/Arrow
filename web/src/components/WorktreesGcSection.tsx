// F4 · 回收与占用：每位 Agent 的工作区能不能回收，回收前二次确认。
// 只读列表 + 单个回收按钮，不负责建工作区或合并（那两块是 F1 / F2）。
import { useEffect, useState } from "react";
import type { Project } from "@/lib/types";
import { worktreeApi, type WorktreeActionResult, type WorktreeView } from "@/lib/worktrees";

// 兼容 F1 合入前的旧列表字段（changed 而不是 dirty，且没有 exists / merged / sizeBytes）。
type GcView = WorktreeView & { changed?: number };

function fmtBytes(value: number | null) {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function WorktreesGcSection({ project }: { project: Project }) {
  const [views, setViews] = useState<GcView[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const data = await worktreeApi.list(project.id);
      setEnabled(Boolean(data.enabled));
      setViews((data.worktrees ?? []) as GcView[]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  const rows = views.map((view) => {
    const exists = view.exists !== false;
    const dirty = view.dirty ?? view.changed ?? 0;
    const sizeBytes = view.sizeBytes ?? null;
    const merged = view.merged ?? false;
    const leased = view.leased ?? null;
    const reason = !exists
      ? "工作区不存在"
      : leased
        ? `占用中：${leased.agentName || "有任务在跑"}`
        : dirty > 0
          ? `有 ${dirty} 处改动`
          : !merged
            ? "未合并"
            : "";
    return { view, exists, dirty, sizeBytes, merged, leased, reason, canGc: exists && merged && dirty === 0 && !leased };
  });

  const gc = async (row: (typeof rows)[number]) => {
    const name = row.view.agentName || row.view.agentId;
    if (!window.confirm(`回收「${name}」的工作区？目录会被删掉，只保留已合并进 main 的提交。`)) return;
    setBusy(row.view.agentId);
    setFeedback(null);
    try {
      const result: WorktreeActionResult & { freedBytes?: number | null } = await worktreeApi.gc(project.id, row.view.agentId);
      const freed = result.freedBytes;
      setFeedback({
        ok: true,
        text: `已回收「${name}」${typeof freed === "number" ? `，释放 ${fmtBytes(freed)}` : ""}${result.note ? `（${result.note}）` : ""}`,
      });
    } catch (err) {
      setFeedback({ ok: false, text: (err as Error).message });
    } finally {
      setBusy("");
      await load();
    }
  };

  return (
    <section>
      <div className="cp-head">
        <p className="usage-label">F4 · 回收与占用</p>
        <div className="cp-head-actions">
          <button className="btn btn-ghost btn-sm" type="button" disabled={loading} onClick={() => void load()}>
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>
      <p className="modal-note">分支已合并且没有未提交改动的工作区可以回收，回收前会再确认一次。磁盘占用按工作区里的文件累计（不含 .git）。</p>

      {!enabled ? <p className="modal-note">这个项目还没开并行工作区，Agent 共用主工作区，没有可回收的独立目录。</p> : null}
      {error ? <p className="danger-error">{error}</p> : null}

      {!error && loading && !rows.length ? <p className="modal-note">正在读取工作区…</p> : null}
      {!error && !loading && !rows.length ? (
        <p className="modal-note">还没有 Agent 工作区。先接入助手并开启并行工作区。</p>
      ) : null}

      {!error && rows.length ? (
        <div className="usage-table wt-gc-table">
          {rows.map((row) => (
            <div className="usage-row wt-gc-row" key={row.view.agentId}>
              <strong title={row.view.agentName || row.view.agentId}>{row.view.agentName || row.view.agentId}</strong>
              <span>{fmtBytes(row.sizeBytes)}</span>
              <span className="wt-gc-tags">
                {row.leased ? <i className="wt-gc-tag wt-gc-warn">占用中</i> : null}
                {!row.exists ? <i className="wt-gc-tag">工作区不存在</i> : null}
                {row.merged ? <i className="wt-gc-tag wt-gc-ok">已合并</i> : <i className="wt-gc-tag wt-gc-warn">未合并</i>}
                {row.dirty > 0 ? <i className="wt-gc-tag wt-gc-warn">有未提交改动</i> : null}
              </span>
              <span className="wt-gc-action">
                <button
                  className="btn btn-ghost btn-sm"
                  type="button"
                  disabled={!row.canGc || busy === row.view.agentId}
                  title={row.canGc ? "回收这个工作区" : row.reason}
                  onClick={() => void gc(row)}
                >
                  {busy === row.view.agentId ? "回收中…" : "回收"}
                </button>
                {!row.canGc && row.reason ? <em className="wt-gc-reason">{row.reason}</em> : null}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {feedback ? <p className={feedback.ok ? "wt-gc-ok" : "danger-error"}>{feedback.text}</p> : null}
    </section>
  );
}
