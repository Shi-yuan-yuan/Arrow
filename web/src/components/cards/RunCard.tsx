import { useState } from "react";
import { RestoreTurnButton } from "@/components/RestoreTurnButton";
import { ResumeRunButton } from "@/components/ResumeRunButton";
import { ToolCards } from "@/components/cards/ToolCards";
import { Modal } from "@/components/Modal";
import type { Message, Project } from "@/lib/types";
import { useApp } from "@/store/app";

interface Props {
  message: Message;
  project: Project;
  onAction: (kind: "stop") => Promise<void>;
}

function statusText(status?: string) {
  if (status === "done") return "完成";
  if (status === "waiting") return "等你确认";
  if (status === "stopped") return "已停止";
  if (status === "working") return "进行中";
  return "历史运行";
}

export function RunCard({ message, project, onAction }: Props) {
  const stopped = Boolean(message.stopped);
  const interrupted = Boolean(message.interrupted);
  const executions = useApp((store) => store.data?.executions ?? []);
  const [logOpen, setLogOpen] = useState(false);
  const execution = executions.find((item) => item.runId === message.id);
  const restoreAllowed = Boolean(message.incomplete || message.timedOut || message.interrupted);
  const resumable = Boolean(message.stopped || message.interrupted) && Boolean(message.prompt);

  const steps = (message.lines ?? []).map((line) => `· ${line}`).join("\n") || "· 没有步骤记录";
  const output = execution?.output?.trim() || message.text || "这一轮还没有写回内容。";
  const tools = message.tools ?? execution?.tools ?? [];
  const usage = execution?.usage;

  return (
    <div className="card">
      <div className="card-head">
        {stopped ? (
          <span className="chip">{interrupted ? "已中断" : "已停止"}</span>
        ) : (
          <span className="spinner" />
        )}
        <span>{message.title}</span>
        <span className="meta">· {stopped ? (interrupted ? "已中断" : "已停止") : "进行中"}</span>
      </div>
      <div className="card-lines">
        {(message.lines ?? []).map((line, index) => {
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
        })}
      </div>
      {interrupted && message.stopReason && <p className="hint">{message.stopReason}</p>}
      <ToolCards tools={message.tools} />
      <div className="card-actions">
        <button className="btn btn-ghost btn-sm" type="button" onClick={() => setLogOpen(true)}>
          看日志
        </button>
        {restoreAllowed ? <RestoreTurnButton project={project} message={message} /> : null}
        {resumable ? <ResumeRunButton projectId={project.id} message={message} /> : null}
        {!stopped ? (
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => void onAction("stop")}>
            停止运行
          </button>
        ) : null}
      </div>

      {logOpen && (
        <Modal title="运行日志" onClose={() => setLogOpen(false)}>
          <p className="modal-note">
            {message.title || "这次运行"} · {execution ? statusText(execution.status) : stopped ? "已停止" : "历史运行"}
            {execution?.step ? ` · ${execution.step}` : ""}
          </p>
          {usage && (usage.used || usage.size) ? (
            <p className="modal-note">
              上下文 {usage.used ?? "-"} / {usage.size ?? "-"}
            </p>
          ) : null}
          <div className="field">
            <label>步骤</label>
            <pre className="gateway-code">{steps}</pre>
          </div>
          {tools.length ? (
            <div className="field">
              <label>工具调用</label>
              <ToolCards tools={tools} />
            </div>
          ) : null}
          {execution?.thought ? (
            <div className="field">
              <label>思考</label>
              <pre className="gateway-code">{execution.thought}</pre>
            </div>
          ) : null}
          <div className="field">
            <label>回话 / 输出</label>
            <pre className="gateway-code">{output}</pre>
          </div>
          <div className="modal-actions">
            <button className="btn btn-ghost" type="button" onClick={() => setLogOpen(false)}>
              关闭
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
