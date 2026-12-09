import { useState } from "react";
import DiffPanel from "@/components/DiffPanel";
import { RestoreTurnButton } from "@/components/RestoreTurnButton";
import { ToolCards } from "@/components/cards/ToolCards";
import { Icon } from "@/components/icons";
import { truncNote, usageLabel } from "@/lib/format";
import type { Message, Project } from "@/lib/types";
import { useApp } from "@/store/app";

interface Props {
  message: Message;
  project: Project;
  onRevert: () => Promise<void>;
}

export function ResultCard({ message, project, onRevert }: Props) {
  const notify = useApp((store) => store.notify);
  const [diffOpen, setDiffOpen] = useState(false);
  const files = message.files ?? [];
  const hasDiff = Boolean(message.diff?.patch || message.diff?.untracked?.length);

  return (
    <div className="card">
      <div className="card-head">
        <span className="check-dot">
          <Icon name="check" className="size-3.5" />
        </span>
        <span>{message.title}</span>
        <span className="meta">
          · {message.reverted ? "已撤销" : "完成"} · {message.minutes ?? ""}
          {usageLabel(message)}
        </span>
      </div>
      <div className="card-body">
        {message.text}
        {truncNote(message) && <div className="truncated-note">{truncNote(message)}</div>}
      </div>
      {files.length > 0 && (
        <div className="file-chips">
          {files.map((name) => (
            <span className="file-chip" key={name}>
              <Icon name="file" className="size-3.5" />
              {name}
            </span>
          ))}
        </div>
      )}
      <ToolCards tools={message.tools} />
      {!message.reverted && (
        <div className="card-actions">
          <button
            className="btn btn-ghost btn-sm"
            type="button"
            onClick={() => {
              if (!hasDiff) {
                notify("这一轮没有记录到代码改动");
                return;
              }
              setDiffOpen(true);
            }}
          >
            {hasDiff ? "看改动" : "看对比"}
          </button>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => void onRevert()}>
            撤销
          </button>
          <RestoreTurnButton project={project} message={message} />
        </div>
      )}
      {diffOpen && (
        <DiffPanel
          projectId={project.id}
          title={message.title || "这一轮改了什么"}
          scope="turn"
          messageId={message.id}
          agents={(project.assistants ?? []).map((agent) => agent.name)}
          onClose={() => setDiffOpen(false)}
        />
      )}
    </div>
  );
}
