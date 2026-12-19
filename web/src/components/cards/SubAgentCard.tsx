import { useId, useState } from "react";
import { AgentProcessModal } from "@/components/AgentProcessModal";
import { Avatar } from "@/components/Avatar";
import DiffPanel from "@/components/DiffPanel";
import { Icon } from "@/components/icons";
import { Prose } from "@/components/Prose";
import { RestoreTurnButton } from "@/components/RestoreTurnButton";
import { ResumeRunButton } from "@/components/ResumeRunButton";
import { RunEvents } from "@/components/cards/RunEvents";
import { TokenMeter } from "@/components/cards/TokenMeter";
import { ToolCards } from "@/components/cards/ToolCards";
import { formatTokens, truncNote } from "@/lib/format";
import {
  subAgentProvenance,
  subAgentStatus,
  subAgentStep,
  subAgentTitle,
  summarizeRunNodes,
  type RunNode,
} from "@/lib/run";
import { hasUsage, isRunActiveStatus, mergeUsage, messageIsActive } from "@/lib/runs";
import { useRunStream } from "@/lib/useRuns";
import type { Assistant, Message, Project, RunRecord } from "@/lib/types";
import { useApp } from "@/store/app";

interface Props {
  message: Message;
  project: Project;
  assistant?: Assistant;
  run?: RunRecord;
  runs?: Map<string, RunRecord>;
  children?: RunNode[];
  onAction: (message: Message, kind: "stop" | "revert" | "resend") => void | Promise<void>;
}

interface GroupProps {
  nodes: RunNode[];
  project: Project;
  runs?: Map<string, RunRecord>;
  onAction: Props["onAction"];
}

/**
 * 子 Agent 折叠卡（P2/P3）。
 * 折叠时用 runs 索引显示实时状态/步骤/用量；展开后按 afterSeq 增量拉取事件。
 */
export function SubAgentCard({ message, project, assistant, run, runs, children, onAction }: Props) {
  const notify = useApp((store) => store.notify);
  const [open, setOpen] = useState(false);
  const [processOpen, setProcessOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const panelId = useId();

  const author = String(message.author ?? "助手");
  const owner = assistant ?? project.assistants?.find((item) => item.name === author);
  const active = messageIsActive(message) && (!run?.status || isRunActiveStatus(run.status));
  const stream = useRunStream({ projectId: project.id, runId: message.id, enabled: open, active });
  const liveRun = stream.run ?? run;
  const status = subAgentStatus(message, liveRun);
  const title = subAgentTitle(message, liveRun);
  const step = active ? subAgentStep(message, liveRun) : "";
  const liveUsage = hasUsage(stream.usage) ? stream.usage : {};
  const usage = mergeUsage(message, liveRun, { usage: liveUsage });
  const provenance = subAgentProvenance(message);
  const prompt = String(message.prompt ?? "").trim();
  const activities = message.activities ?? [];
  const files = message.files ?? [];
  const hasDiff = Boolean(message.diff?.patch || message.diff?.untracked?.length);
  const abnormal = !message.reverted && Boolean(message.incomplete || message.timedOut);
  const restoreAllowed = Boolean(message.incomplete || message.timedOut || message.interrupted);
  const resumable = Boolean(message.stopped || message.interrupted) && Boolean(message.prompt);
  const agentId = String(message.agentId ?? owner?.id ?? author);
  const elapsed = message.minutes ?? liveRun?.minutes ?? "";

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
        <Avatar name={author} color={owner?.color ?? "#1c1c20"} size="sm" />
        <span className="subagent-heading">
          <strong className="subagent-name">
            {author}
            <span className="subagent-colon">：</span>
          </strong>
          <span className="subagent-title">{title}</span>
          {step ? (
            <span className="subagent-step" title={step}>
              {step}
            </span>
          ) : null}
        </span>
        <TokenMeter usage={usage} compact />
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
        {elapsed ? <span className="subagent-time">{elapsed}</span> : null}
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

          <TokenMeter usage={usage} />

          {message.kind === "run" ? (
            <>
              {stream.events.length > 0 ? (
                <RunEvents
                  events={stream.events}
                  loading={stream.loading}
                  error={stream.error}
                  active={active}
                />
              ) : (
                <>
                  {step ? <div className="subagent-live-step">{step}</div> : null}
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
                      <span className="subagent-muted">{stream.loading ? "正在拉取运行过程…" : "还没有步骤记录"}</span>
                    )}
                  </div>
                  {message.interrupted && message.stopReason ? <p className="hint">{message.stopReason}</p> : null}
                  <ToolCards tools={message.tools} />
                  {stream.error ? <p className="hint">运行过程加载失败：{stream.error}</p> : null}
                </>
              )}
              <div className="card-actions">
                {restoreAllowed ? <RestoreTurnButton project={project} message={message} /> : null}
                {resumable ? <ResumeRunButton projectId={project.id} message={message} /> : null}
                {active && status.tone !== "done" && status.tone !== "muted" ? (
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
              {stream.events.length > 0 ? (
                <RunEvents events={stream.events} loading={stream.loading} error={stream.error} active={active} />
              ) : null}
              {message.text ? (
                <div className="card-body">
                  <Prose text={String(message.text)} />
                  {truncNote(message) ? <div className="truncated-note">{truncNote(message)}</div> : null}
                </div>
              ) : null}
              {activities.length > 0 && stream.events.length === 0 ? (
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
              {stream.error ? <p className="hint">运行过程加载失败：{stream.error}</p> : null}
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

          {children?.length ? (
            <div className="subagent-children">
              <RunGroupSummary nodes={children} runs={runs} />
              {children.map((child) => (
                <div className="subagent-anchor" id={`msg-${child.message.id}`} key={child.message.id}>
                  <SubAgentCard
                    message={child.message}
                    project={project}
                    run={runs?.get(child.message.id)}
                    runs={runs}
                    children={child.children}
                    onAction={onAction}
                  />
                </div>
              ))}
            </div>
          ) : null}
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

/** 父卡下面的一层子 Agent 组；ChatView 只对树根使用。 */
export function SubAgentGroup({ nodes, project, runs, onAction }: GroupProps) {
  if (nodes.length === 0) return null;
  return (
    <div className="subagent-stack">
      <RunGroupSummary nodes={nodes} runs={runs} />
      {nodes.map((node) => (
        <div className="subagent-anchor" id={`msg-${node.message.id}`} key={node.message.id}>
          <SubAgentCard
            message={node.message}
            project={project}
            run={runs?.get(node.message.id)}
            runs={runs}
            children={node.children}
            onAction={onAction}
          />
        </div>
      ))}
    </div>
  );
}

function RunGroupSummary({ nodes, runs }: { nodes: RunNode[]; runs?: Map<string, RunRecord> }) {
  const summary = summarizeRunNodes(nodes, runs);
  if (summary.count === 0) return null;
  const parts = [`${summary.count} 个子 Agent`];
  if (summary.running) parts.push(`${summary.running} 运行中`);
  if (summary.waiting) parts.push(`${summary.waiting} 等你确认`);
  if (summary.done) parts.push(`${summary.done} 完成`);
  if (summary.warn) parts.push(`${summary.warn} 异常`);
  if (summary.muted) parts.push(`${summary.muted} 已停止/撤销`);
  if (summary.hasTokens && summary.tokens != null) parts.push(`tokens 合计 ${formatTokens(summary.tokens)}`);
  else parts.push("token 未上报");
  if (summary.contextPercent != null) parts.push(`上下文最高 ${summary.contextPercent}%`);
  return <div className="run-group-summary">{parts.join(" · ")}</div>;
}
