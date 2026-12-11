import { useState } from "react";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { CheckpointConflictError, restoreCheckpoint, type RestoreConflictItem } from "@/lib/checkpoints";
import { timeLabel } from "@/lib/format";
import type { Checkpoint } from "@/lib/types";
import { useApp } from "@/store/app";

interface Props {
  projectId: string;
  checkpoint: Checkpoint;
  onClose: () => void;
  onRestored?: () => void;
}

type Step = "confirm" | "conflict" | "force";

export function RestoreDialog({ projectId, checkpoint, onClose, onRestored }: Props) {
  const reload = useApp((store) => store.reload);
  const notify = useApp((store) => store.notify);
  const [step, setStep] = useState<Step>("confirm");
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<RestoreConflictItem[]>([]);
  const [conflictMessage, setConflictMessage] = useState("");
  const [error, setError] = useState("");

  const files = checkpoint.summary?.files ?? checkpoint.files?.length ?? 0;
  const additions = checkpoint.summary?.additions ?? 0;
  const deletions = checkpoint.summary?.deletions ?? 0;

  const run = async (force: boolean) => {
    setBusy(true);
    setConflictMessage("");
    setError("");
    try {
      const result = await restoreCheckpoint(projectId, checkpoint.id, { force });
      // 全量重拉，别用增量：整棵工作区都变了。
      await reload();
      const restored = result.restored?.length ?? 0;
      const removed = result.removed?.length ?? 0;
      notify(`已回滚到 ${timeLabel(checkpoint.at)} 的检查点：恢复 ${restored} 个文件，删除 ${removed} 个新增文件`);
      onRestored?.();
      onClose();
    } catch (err) {
      if (err instanceof CheckpointConflictError) {
        setConflict(err.conflict);
        // 409 不一定是文件冲突：工作区被别的任务占着时也会返回 409，
        // 这时没有冲突文件，强制覆盖也没用，直接说明原因。
        setConflictMessage(err.conflict.length ? "" : err.message);
        setStep("conflict");
      } else {
        setError((err as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="回到这个检查点" onClose={busy ? () => {} : onClose}>
      <div className="danger-card">
        <div className="danger-head">
          <span className="danger-icon">
            <Icon name="history" className="size-4" />
          </span>
          <div>
            <strong>{checkpoint.label || "未命名检查点"}</strong>
            <span>
              {timeLabel(checkpoint.at)}
              {checkpoint.head ? ` · ${checkpoint.head}` : ""}
            </span>
          </div>
        </div>
        <p className="danger-copy">
          将恢复 <b>{files}</b> 个文件（+{additions} / −{deletions}）。
          <br />
          打点之后新增的文件会被<b>删除</b>，这之后别人改过的内容也会被覆盖。这个操作不可撤销。
        </p>
        {step === "confirm" && (
          <div className="danger-actions">
            <button className="btn btn-ghost" type="button" disabled={busy} onClick={onClose}>
              取消
            </button>
            <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void run(false)}>
              {busy ? "正在回滚…" : "确认回到这里"}
            </button>
          </div>
        )}
      </div>

      {step === "conflict" && (
        <div className="conflict-box">
          <strong>{conflict.length ? "这些文件在打点之后又被改过" : "现在还不能回滚"}</strong>
          {conflictMessage ? <p className="danger-copy">{conflictMessage}</p> : null}
          <div className="conflict-list">
            {conflict.map((item) => (
              <div className="conflict-row" key={item.path}>
                <code>{item.path}</code>
                {item.reason ? <span>{item.reason}</span> : null}
              </div>
            ))}
            {!conflict.length && !conflictMessage ? <div className="conflict-row">服务端没有列出具体文件</div> : null}
          </div>
          <div className="danger-actions">
            <button className="btn btn-ghost" type="button" disabled={busy} onClick={onClose}>
              取消
            </button>
            {conflict.length ? (
              <button className="btn btn-danger" type="button" disabled={busy} onClick={() => setStep("force")}>
                强制覆盖
              </button>
            ) : null}
          </div>
        </div>
      )}

      {step === "force" && (
        <div className="conflict-box">
          <strong>再确认一次：强制覆盖会丢掉别人在这之后的改动</strong>
          <p className="danger-copy">点「确认强制覆盖」后，这些文件会直接回到检查点时的内容，冲突版本的改动不会保留。</p>
          <div className="danger-actions">
            <button className="btn btn-ghost" type="button" disabled={busy} onClick={() => setStep("conflict")}>
              再想想
            </button>
            <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void run(true)}>
              {busy ? "正在回滚…" : "确认强制覆盖"}
            </button>
          </div>
        </div>
      )}

      {error ? <p className="danger-error">{error}</p> : null}
    </Modal>
  );
}
