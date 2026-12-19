import type { Message } from "./types";

export type SubAgentTone = "running" | "done" | "warn" | "muted";

export interface SubAgentStatus {
  key: string;
  label: string;
  tone: SubAgentTone;
  spinning: boolean;
}

/**
 * P1 只用 dispatchedBy 识别子 Agent 的活。
 * 主 Agent 自己跑的轮次不带这个字段；Agent 之间接力派发的轮次也会带，和第 3 节方案一致。
 * parentRunId/dispatchId 是 P3 的精确归组字段，这里不依赖。
 */
export function isSubAgentRun(message: Message): boolean {
  return (
    message.channel === "collab" &&
    (message.kind === "run" || message.kind === "result") &&
    Boolean(message.dispatchedBy)
  );
}

/** 卡片标题优先用原任务第一行，避免把「让某某处理：」这类前缀重复显示。 */
export function subAgentTitle(message: Message): string {
  const firstLine = String(message.prompt ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const raw = firstLine || String(message.title ?? "").trim() || String(message.text ?? "").trim();
  const author = String(message.author ?? "").trim();
  const stripped = author ? raw.replace(new RegExp(`^让?${escapeRegExp(author)}处理[:：]\\s*`), "") : raw;
  const oneLine = stripped.replace(/\s+/g, " ").trim();
  if (!oneLine) return message.kind === "result" ? "这一步做完了" : "正在处理";
  return oneLine.length > 42 ? `${oneLine.slice(0, 42)}…` : oneLine;
}

/** 状态只按消息上的最终标记判断；P1 不读 executions，避免把实时态引进来。 */
export function subAgentStatus(message: Message): SubAgentStatus {
  if (message.reverted) return { key: "reverted", label: "已撤销", tone: "muted", spinning: false };
  if (message.timedOut) return { key: "timedout", label: "超时", tone: "warn", spinning: false };
  if (message.interrupted) return { key: "interrupted", label: "已中断", tone: "warn", spinning: false };
  if (message.stopped) return { key: "stopped", label: "已停止", tone: "muted", spinning: false };
  if (message.incomplete) return { key: "incomplete", label: "没动手", tone: "warn", spinning: false };
  if (message.kind === "run") return { key: "running", label: "运行中", tone: "running", spinning: true };
  return { key: "done", label: "完成", tone: "done", spinning: false };
}

/** 展开后显示「谁派的 → 谁在做」；没有 dispatchedBy 时返回空，不伪造来源。 */
export function subAgentProvenance(message: Message): string {
  const from = String(message.dispatchedBy ?? "").trim();
  const to = String(message.author ?? "").trim();
  if (!from) return "";
  return to ? `${from} → ${to}` : `${from} 派发`;
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
