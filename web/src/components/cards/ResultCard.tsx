import { useState } from "react";
import DiffPanel from "@/components/DiffPanel";
import { RestoreTurnButton } from "@/components/RestoreTurnButton";
import { ResumeRunButton } from "@/components/ResumeRunButton";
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
  const activities = message.activities ?? [];
  const abnormal = !message.reverted && Boolean(message.incomplete || message.timedOut);
  const statusLabel = message.reverted
    ? "已撤销"
    : message.timedOut
      ? "超时"
      : message.incomplete
        ? "没动手"
        : "完成";

  return (
    <div className="card">
      <div className="card-head">
        <span className={abnormal ? "check-dot is-warn" : "check-dot"}>
          <Icon name={abnormal ? "info" : "check"} className="size-3.5" />
        </span>
        <span>{message.title}</span>
        <span className="meta">
          · {statusLabel} · {message.minutes ?? ""}
          {message.autoContinued ? ` · 自动续跑 ${message.autoContinued} 次` : ""}
          {usageLabel(message)}
        </span>
      </div>
      <div className="card-body">
        {message.text}
        {truncNote(message) && <div className="truncated-note">{truncNote(message)}</div>}
      </div>
      {activities.length > 0 && (
        <div className="card-lines">
          {activities.slice(-8).map((item, index) => (
            <span key={index}>
              <b>{item.kind === "file" ? "改" : "$"}</b>
              {item.kind === "file" ? item.title : String(item.title ?? "").split(/\r?\n/)[0]}
            </span>
          ))}
          {activities.length > 8 ? <span>… 还有 {activities.length - 8} 条记录</span> : null}
        </div>
      )}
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
          <button
            className="btn btn-ghost btn-sm"
            type="button"
            onClick={() => {
              if (!window.confirm("只撤销这一轮写过的文件？之后别人改过的内容不会动。")) return;
              void onRevert();
            }}
          >
            撤销这一轮
          </button>
          <RestoreTurnButton project={project} message={message} />
          {abnormal && message.prompt ? (
            <ResumeRunButton projectId={project.id} message={message} />
          ) : null}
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
