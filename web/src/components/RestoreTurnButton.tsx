import { useState } from "react";
import { RestoreDialog } from "@/components/RestoreDialog";
import { listCheckpoints } from "@/lib/checkpoints";
import type { Checkpoint, Message, Project } from "@/lib/types";
import { useApp } from "@/store/app";

interface Props {
  project: Project;
  message: Message;
  className?: string;
}

// 结果卡 / 未完成卡上的入口：找到这一轮对应的检查点，再弹危险确认。
export function RestoreTurnButton({ project, message, className = "btn btn-ghost btn-sm" }: Props) {
  const notify = useApp((store) => store.notify);
  const [loading, setLoading] = useState(false);
  const [checkpoint, setCheckpoint] = useState<Checkpoint | null>(null);

  const open = async () => {
    setLoading(true);
    try {
      const list = await listCheckpoints(project.id, 50);
      const found = list.find((item) => item.messageId === message.id);
      if (!found) {
        notify("这一步还没有检查点");
        return;
      }
      setCheckpoint(found);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <button className={className} type="button" disabled={loading} onClick={() => void open()}>
        {loading ? "查找检查点…" : "回到这一步之前"}
      </button>
      {checkpoint && <RestoreDialog projectId={project.id} checkpoint={checkpoint} onClose={() => setCheckpoint(null)} />}
    </>
  );
}
