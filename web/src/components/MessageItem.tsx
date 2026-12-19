import { useState } from "react";
import { AgentProcessModal } from "@/components/AgentProcessModal";
import { Avatar } from "@/components/Avatar";
import { HandoffModal } from "@/components/HandoffModal";
import { Icon } from "@/components/icons";
import { Prose } from "@/components/Prose";
import { QuestionCard } from "@/components/cards/QuestionCard";
import { ResultCard } from "@/components/cards/ResultCard";
import { RunCard } from "@/components/cards/RunCard";
import { SubAgentCard } from "@/components/cards/SubAgentCard";
import { timeLabel, truncNote } from "@/lib/format";
import { isSubAgentRun } from "@/lib/run";
import type { Message, Project } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

interface Props {
  message: Message;
  project: Project;
  me: string;
  onAnswer: (message: Message, optionId: string, text?: string) => void;
  onAction: (message: Message, kind: "stop" | "revert" | "resend") => void;
}

function LoginCard({ message }: { message: Message }) {
  const openOverlay = useUi((store) => store.open);
  return (
    <div className="card ask">
      <div className="card-head">
        <span className="pill-amber">
          <i />
          要先登录
        </span>
        <span className="ask-title">{message.name ?? "助手"}</span>
      </div>
      <p className="ask-text">{message.text}</p>
      <p className="ask-cons">登录一次就行，之后都在这里直接干活。</p>
      <button className="btn btn-dark" type="button" onClick={() => openOverlay("login")}>
        现在就登录
      </button>
    </div>
  );
}

export function MessageItem({ message, project, me, onAnswer, onAction }: Props) {
  const team = useApp((store) => store.data?.teamAssistant);
  const [handoff, setHandoff] = useState<"handoff" | "review" | null>(null);
  const [processOpen, setProcessOpen] = useState(false);

  if (message.kind === "login") {
    return (
      <div className="msg assistant">
        <LoginCard message={message} />
      </div>
    );
  }

  if (message.role === "system") {
    return <div className="msg system">{message.text}</div>;
  }

  if (message.role === "human") {
    const own = message.author === me;
    const member = project.members?.find((item) => item.name === message.author);
    return (
      <div className={`msg ${own ? "own" : "other"}`}>
        {own ? (
          <>
            <span className="time">{timeLabel(message.at)}</span>
            <div className="bubble">
              <Prose text={String(message.text ?? "")} />
              {truncNote(message) && <div className="truncated-note">{truncNote(message)}</div>}
            </div>
          </>
        ) : (
          <>
            <div className="who">
              <Avatar name={String(message.author ?? "成员")} color={member?.color ?? "#5b5b63"} size="sm" />
              <strong>{message.author}</strong>
              <span>{member?.role ?? ""}</span>
              <span>{timeLabel(message.at)}</span>
            </div>
            <div className="bubble">
              <Prose text={String(message.text ?? "")} />
              {truncNote(message) && <div className="truncated-note">{truncNote(message)}</div>}
            </div>
          </>
        )}
      </div>
    );
  }

  const author = String(message.author ?? "助手");
  const assistant =
    project.assistants?.find((item) => item.name === author) ??
    (message.platform || author === team?.name ? team : undefined);

  // 派活产生的子 Agent 轮次收进折叠卡；主 Agent 自己的运行/结果卡保持原样。
  if (isSubAgentRun(message)) {
    return (
      <div className="msg subagent-message">
        <SubAgentCard message={message} project={project} assistant={assistant} onAction={onAction} />
      </div>
    );
  }

  let body = (
    <>
      <Prose text={String(message.text ?? "")} />
      {truncNote(message) && <div className="truncated-note">{truncNote(message)}</div>}
    </>
  );
  if (message.kind === "question") {
    body = <QuestionCard message={message} onAnswer={(optionId, text) => Promise.resolve(onAnswer(message, optionId, text))} />;
  } else if (message.kind === "run") {
    body = <RunCard message={message} project={project} onAction={(kind) => Promise.resolve(onAction(message, kind))} />;
  } else if (message.kind === "result") {
    body = <ResultCard message={message} project={project} onRevert={() => Promise.resolve(onAction(message, "revert"))} />;
  }

  const others = (project.assistants ?? []).filter((assistant) => assistant.name !== author);
  const relay =
    message.kind === "result" && message.channel === "collab" && others.length ? (
      <div className="relay">
        <button className="relay-btn" type="button" onClick={() => setHandoff("handoff")}>
          <Icon name="send" className="size-3.5" />
          交给别人接着做
        </button>
        <button className="relay-btn" type="button" onClick={() => setHandoff("review")}>
          <Icon name="check" className="size-3.5" />
          请人复核
        </button>
      </div>
    ) : null;

  return (
    <div className="msg assistant">
      <div className="a-meta">
        <Avatar name={author} color={assistant?.color ?? "#1c1c20"} size="sm" />
        <button className="a-name" type="button" title="看它干过什么" onClick={() => setProcessOpen(true)}>
          {author}
        </button>
        {message.platform ? (
          <i className="platform-tag">平台</i>
        ) : (
          <span className="role">{assistant?.role ?? "助手"}</span>
        )}
        {message.meta ? (
          <>
            <span className="sep">·</span>
            <span>{message.meta}</span>
          </>
        ) : null}
        {message.dispatchedBy ? <span className="relay-tag">{message.dispatchedBy} 派发</span> : null}
        <span className="sep">·</span>
        <span>{timeLabel(message.at)}</span>
      </div>
      {body}
      {relay}
      {handoff && <HandoffModal project={project} message={message} mode={handoff} onClose={() => setHandoff(null)} />}
      {processOpen && (
        <AgentProcessModal
          project={project}
          agentId={String(message.agentId ?? assistant?.id ?? author)}
          agentName={author}
          onClose={() => setProcessOpen(false)}
        />
      )}
    </div>
  );
}
