import { useEffect, useState } from "react";
import DiffPanel from "@/components/DiffPanel";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { RestoreDialog } from "@/components/RestoreDialog";
import { createCheckpoint, listCheckpoints } from "@/lib/checkpoints";
import { timeLabel } from "@/lib/format";
import type { Checkpoint, Project } from "@/lib/types";
import { useApp } from "@/store/app";

export function CheckpointsModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const reload = useApp((store) => store.reload);
  const messageAction = useApp((store) => store.messageAction);
  const notify = useApp((store) => store.notify);

  const [list, setList] = useState<Checkpoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [preview, setPreview] = useState<Checkpoint | null>(null);
  const [restoring, setRestoring] = useState<Checkpoint | null>(null);
  const [busy, setBusy] = useState("");

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const data = await listCheckpoints(project.id, 50);
      setList(data);
      setSelectedId((current) => (data.some((item) => item.id === current) ? current : data[0]?.id ?? ""));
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

  const selected = list.find((item) => item.id === selectedId) ?? null;

  const authorOf = (checkpoint: Checkpoint) => {
    const message = (project.messages ?? []).find((item) => item.id === checkpoint.messageId);
    if (message?.author) return String(message.author);
    const agent = (project.assistants ?? []).find((item) => item.id === checkpoint.agentId);
    return agent?.name ?? "我";
  };

  const mark = async () => {
    setBusy("mark");
    try {
      await createCheckpoint(project.id, "手动打点");
      await load();
      await reload();
      notify("检查点打好了");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setBusy("");
    }
  };

  const revertTurn = async (checkpoint: Checkpoint) => {
    if (!checkpoint.messageId) return;
    if (!window.confirm("只撤这一轮写过的文件？之后别人改的内容不会动。")) return;
    setBusy(checkpoint.id);
    try {
      await messageAction(project.id, checkpoint.messageId, "revert");
      await reload();
      await load();
      notify("已撤销这一轮的改动");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setBusy("");
    }
  };

  return (
    <>
      <Modal title="检查点" onClose={onClose} wide>
        <div className="cp-head">
          <p className="modal-note">每轮干活前自动打点，可预览后回滚。</p>
          <div className="cp-head-actions">
            <button className="btn btn-ghost btn-sm" type="button" disabled={busy === "mark"} onClick={() => void mark()}>
              <Icon name="plus" className="size-3.5" />
              {busy === "mark" ? "打点中…" : "现在打个点"}
            </button>
          </div>
        </div>

        {loading ? (
          <p className="modal-note">正在读取检查点…</p>
        ) : error ? (
          <p className="danger-error">{error}</p>
        ) : list.length ? (
          <div className="cp-list">
            {list.map((checkpoint) => {
              const files = checkpoint.summary?.files ?? checkpoint.files?.length ?? 0;
              const additions = checkpoint.summary?.additions ?? 0;
              const deletions = checkpoint.summary?.deletions ?? 0;
              return (
                <div className={`cp-row ${checkpoint.id === selectedId ? "on" : ""}`.trim()} key={checkpoint.id}>
                  <button className="cp-row-main" type="button" onClick={() => setSelectedId(checkpoint.id)}>
                    <span className="cp-dot" />
                    <span className="cp-main">
                      <strong>{checkpoint.label || "未命名检查点"}</strong>
                      <span>
                        {authorOf(checkpoint)} · {timeLabel(checkpoint.at)}
                        {checkpoint.restorable === false ? " · 不可回滚" : ""}
                        {checkpoint.leased ? " · 工作区占用中" : ""}
                      </span>
                    </span>
                    <span className="cp-stat">
                      {files} 个文件
                      {additions ? <i className="cp-add">+{additions}</i> : null}
                      {deletions ? <i className="cp-del">−{deletions}</i> : null}
                    </span>
                  </button>
                  <button className="cp-preview" type="button" onClick={() => setPreview(checkpoint)}>
                    看改动
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="modal-note">还没有检查点。每次干活前会自动打点。</p>
        )}

        <div className="cp-foot">
          <span className="cp-foot-copy">
            {selected
              ? `已选：${selected.label || "未命名"} · ${timeLabel(selected.at)}${
                  selected.leased ? " · 工作区占用中，等这一轮结束再回滚" : ""
                }`
              : "先选一条检查点"}
          </span>
          <div className="cp-foot-actions">
            <button className="btn btn-ghost btn-sm" type="button" onClick={onClose}>
              关闭
            </button>
            <button
              className="btn btn-ghost btn-sm"
              type="button"
              disabled={!selected?.messageId || busy === selected?.id}
              onClick={() => selected && void revertTurn(selected)}
            >
              只撤这一轮
            </button>
            <button
              className="btn btn-danger btn-sm"
              type="button"
              disabled={!selected || selected.restorable === false || selected.leased === true}
              onClick={() => selected && setRestoring(selected)}
            >
              回到这里
            </button>
          </div>
        </div>
      </Modal>

      {preview && (
        <DiffPanel
          projectId={project.id}
          title={`${preview.label || "检查点"} · 预览`}
          scope="checkpoint"
          checkpointId={preview.id}
          agents={(project.assistants ?? []).map((agent) => agent.name)}
          onClose={() => setPreview(null)}
        />
      )}

      {restoring && (
        <RestoreDialog
          projectId={project.id}
          checkpoint={restoring}
          onClose={() => setRestoring(null)}
          onRestored={() => void load()}
        />
      )}
    </>
  );
}
