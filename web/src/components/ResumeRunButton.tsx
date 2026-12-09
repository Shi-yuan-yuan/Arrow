import { useState } from "react";
import { apiPost } from "@/lib/api";
import type { Message } from "@/lib/types";
import { useApp } from "@/store/app";

interface Props {
  projectId: string;
  message: Message;
  className?: string;
}

// 被中断的一轮：用原话接着做，不用让用户重新打一遍。
export function ResumeRunButton({ projectId, message, className = "btn btn-ghost btn-sm" }: Props) {
  const notify = useApp((store) => store.notify);
  const reload = useApp((store) => store.reload);
  const [busy, setBusy] = useState(false);

  if (message.resumed) {
    return <span className="chip">已续跑</span>;
  }

  const resume = async () => {
    setBusy(true);
    try {
      await apiPost(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(message.id)}/resume`, {});
      notify("已让它接着做，结果会回到协作群");
      await reload();
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <button className={className} type="button" disabled={busy} onClick={() => void resume()}>
      {busy ? "正在续跑…" : "接着做"}
    </button>
  );
}
