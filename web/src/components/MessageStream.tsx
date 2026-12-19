import { useMemo } from "react";
import { MessageItem } from "@/components/MessageItem";
import { SubAgentCard, SubAgentGroup } from "@/components/cards/SubAgentCard";
import { buildRunTree, declaredChildrenCount, isSubAgentRun } from "@/lib/run";
import { messageIsActive } from "@/lib/runs";
import { useDispatches, useRunIndex } from "@/lib/useRuns";
import type { Message, Project } from "@/lib/types";

interface Props {
  messages: Message[];
  project: Project;
  me: string;
  onAnswer: (message: Message, optionId: string, text?: string) => void;
  onAction: (message: Message, kind: "stop" | "revert" | "resend") => void;
}

/**
 * 消息流 + 运行树。
 * - P3 精确归组：parentRunId/rootRunId/dispatchId 命中时把子卡挂到父卡下；
 * - 找不到父卡时保留孤儿卡在主流程里；
 * - 子卡锚点仍保留 `msg-<runId>`，原有“跳到某轮”不受影响。
 */
export function MessageStream({ messages, project, me, onAnswer, onAction }: Props) {
  const hasActiveRun = useMemo(() => messages.some(messageIsActive), [messages]);
  const hasRunMessage = useMemo(
    () => messages.some((message) => message.kind === "run" || message.kind === "result"),
    [messages],
  );
  const hasActiveSubAgent = useMemo(
    () => messages.some((message) => isSubAgentRun(message) && messageIsActive(message)),
    [messages],
  );
  const { runMap } = useRunIndex(project.id, hasActiveRun);
  const { dispatchMap } = useDispatches(project.id, hasActiveSubAgent, hasRunMessage);
  const tree = useMemo(() => buildRunTree(messages, dispatchMap), [messages, dispatchMap]);

  return (
    <>
      {tree.map((node) => {
        const dispatch = node.message.dispatchId ? dispatchMap.get(node.message.dispatchId) : undefined;
        const declared = Math.max(declaredChildrenCount(node.message), Number(dispatch?.childrenCount ?? 0));
        const missing = declared - node.children.length;
        const parentIsSubAgent = isSubAgentRun(node.message);

        if (node.children.length > 0 && parentIsSubAgent) {
          return (
            <div className="msg-anchor" id={`msg-${node.message.id}`} key={node.message.id}>
              <SubAgentCard
                message={node.message}
                project={project}
                run={runMap.get(node.message.id)}
                runs={runMap}
                children={node.children}
                onAction={onAction}
              />
            </div>
          );
        }

        return (
          <div className="msg-anchor" id={`msg-${node.message.id}`} key={node.message.id}>
            <div className={node.children.length > 0 ? "run-group" : undefined}>
              <MessageItem message={node.message} project={project} me={me} onAnswer={onAnswer} onAction={onAction} />
              {node.children.length > 0 ? (
                <SubAgentGroup nodes={node.children} project={project} runs={runMap} onAction={onAction} />
              ) : null}
              {missing > 0 ? <div className="run-group-missing">还有 {missing} 个子任务不在当前消息窗口</div> : null}
            </div>
          </div>
        );
      })}
    </>
  );
}
