import { useId, useState } from "react";
import { AgentProcessModal } from "@/components/AgentProcessModal";
import { Avatar } from "@/components/Avatar";
import DiffPanel from "@/components/DiffPanel";
import { Icon } from "@/components/icons";
import { Prose } from "@/components/Prose";
import { RestoreTurnButton } from "@/components/RestoreTurnButton";
import { ResumeRunButton } from "@/components/ResumeRunButton";
import { ToolCards } from "@/components/cards/ToolCards";
import { truncNote } from "@/lib/format";
import { subAgentProvenance, subAgentStatus, subAgentTitle } from "@/lib/run";
import type { Assistant, Message, Project } from "@/lib/types";
import { useApp } from "@/store/app";

interface Props {
  message: Message;
  project: Project;
  assistant?: Assistant;
  onAction: (message: Message, kind: "stop" | "revert" | "resend") => void | Promise<void>;
}

/**
 * 子 Agent 折叠卡（P1）。
 * 只读消息本身的字段，不订阅 executions：实时进度与 token 留给 P2 接后端接口。
 */
export function SubAgentCard({ message, project, assistant, onAction }: Props) {
  const notify = useApp((store) => store.notify);
  const [open, setOpen] = useState(false);
  const [processOpen, setProcessOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const panelId = useId();

  const author = String(message.author ?? "助手");
  const status = subAgentStatus(message);
  const title = subAgentTitle(message);
  const provenance = subAgentProvenance(message);
  const prompt = String(message.prompt ?? "").trim();
  const activities = message.activities ?? [];
  const files = message.files ?? [];
  const hasDiff = Boolean(message.diff?.patch || message.diff?.untracked?.length);
  const abnormal = !message.reverted && Boolean(message.incomplete || message.timedOut);
  const restoreAllowed = Boolean(message.incomplete || message.timedOut || message.interrupted);
  const resumable = Boolean(message.stopped || message.interrupted) && Boolean(message.prompt);
  const agentId = String(message.agentId ?? assistant?.id ?? author);

  const revert = () => {
    if (!window.confirm("只撤销这一轮写过的文件？之后别人改过的内容不会动。")) return;
    void onAction(message, "revert");
  };

  const openDiff = () => {
    if (!hasDiff) {
      notify("这一轮没有记录到代码改动");
      return;
    }
    setDiffOpen(true);
  };

  return (
    <div className={`subagent-card ${open ? "is-open" : ""}`.trim()}>
      <button
        className="subagent-row"
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <Avatar name={author} color={assistant?.color ?? "#1c1c20"} size="sm" />
        <span className="subagent-heading">
          <strong className="subagent-name">
            {author}
            <span className="subagent-colon">：</span>
          </strong>
          <span className="subagent-title">{title}</span>
        </span>
        <span className={`subagent-status is-${status.tone}`.trim()}>
          {status.spinning ? (
            <span className="subagent-spinner" aria-hidden="true" />
          ) : (
            <span className={`subagent-dot is-${status.tone}`.trim()} aria-hidden="true">
              <Icon name={status.tone === "done" ? "check" : status.tone === "warn" ? "info" : "x"} className="size-2.5" />
            </span>
          )}
          {status.label}
        </span>
        {message.minutes ? <span className="subagent-time">{message.minutes}</span> : null}
        <Icon name="chevron" className="size-3.5 subagent-chevron" />
      </button>

      {open && (
        <div className="subagent-body" id={panelId}>
          {provenance ? (
            <div className="subagent-provenance">
              <Icon name="send" className="size-3" />
              {provenance}
            </div>
          ) : null}

          {prompt ? (
            <div className="subagent-prompt">
              <span className="subagent-prompt-label">派发的任务</span>
              <Prose text={prompt} />
            </div>
          ) : null}

          {message.kind === "run" ? (
            <>
              <div className="subagent-steps">
                {(message.lines ?? []).length ? (
                  (message.lines ?? []).map((line, index) => {
                    const space = line.indexOf(" ");
                    if (space > 0 && line.slice(0, space).length <= 3) {
                      return (
                        <span key={index}>
                          <b>{line.slice(0, space)}</b>
                          {line.slice(space + 1)}
                        </span>
                      );
                    }
                    return <span key={index}>{line}</span>;
                  })
                ) : (
                  <span className="subagent-muted">还没有步骤记录</span>
                )}
              </div>
              {message.interrupted && message.stopReason ? <p className="hint">{message.stopReason}</p> : null}
              <ToolCards tools={message.tools} />
              <div className="card-actions">
                {restoreAllowed ? <RestoreTurnButton project={project} message={message} /> : null}
                {resumable ? <ResumeRunButton projectId={project.id} message={message} /> : null}
                {!message.stopped ? (
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => void onAction(message, "stop")}>
                    停止运行
                  </button>
                ) : null}
                <button className="btn btn-ghost btn-sm" type="button" onClick={() => setProcessOpen(true)}>
                  看完整进程
                </button>
              </div>
            </>
          ) : (
            <>
              {message.text ? (
                <div className="card-body">
                  <Prose text={String(message.text)} />
                  {truncNote(message) ? <div className="truncated-note">{truncNote(message)}</div> : null}
                </div>
              ) : null}
              {activities.length > 0 ? (
                <div className="subagent-activity">
                  {activities.slice(-8).map((item, index) => (
                    <span key={index}>
                      <b>{item.kind === "file" ? "改" : "$"}</b>
                      {item.kind === "file" ? item.title : String(item.title ?? "").split(/\r?\n/)[0]}
                    </span>
                  ))}
                  {activities.length > 8 ? <span className="subagent-muted">… 还有 {activities.length - 8} 条记录</span> : null}
                </div>
              ) : null}
              {files.length > 0 ? (
                <div className="file-chips">
                  {files.map((name) => (
                    <span className="file-chip" key={name}>
                      <Icon name="file" className="size-3.5" />
                      {name}
                    </span>
                  ))}
                </div>
              ) : null}
              <ToolCards tools={message.tools} />
              {!message.reverted ? (
                <div className="card-actions">
                  <button className="btn btn-ghost btn-sm" type="button" onClick={openDiff}>
                    {hasDiff ? "看改动" : "看对比"}
                  </button>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={revert}>
                    撤销这一轮
                  </button>
                  <RestoreTurnButton project={project} message={message} />
                  {abnormal && message.prompt ? <ResumeRunButton projectId={project.id} message={message} /> : null}
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => setProcessOpen(true)}>
                    看完整进程
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
      )}

      {processOpen && (
        <AgentProcessModal
          project={project}
          agentId={agentId}
          agentName={author}
          onClose={() => setProcessOpen(false)}
        />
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
