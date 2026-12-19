import { contextPercent, normalizeUsage, realTokenTotal, runStatusLabel } from "./runs";
import type { DispatchRecord, Message, RunRecord, RunUsage } from "./types";

export type SubAgentTone = "running" | "done" | "warn" | "muted";

export interface SubAgentStatus {
  key: string;
  label: string;
  tone: SubAgentTone;
  spinning: boolean;
}

export interface RunNode {
  message: Message;
  children: RunNode[];
}

export interface RunSummary {
  count: number;
  running: number;
  waiting: number;
  done: number;
  warn: number;
  muted: number;
  tokens: number | null;
  hasTokens: boolean;
  contextPercent: number | null;
}

/**
 * P3 起优先用结构化字段识别：
 * parentRunId / rootRunId 指向别的运行卡 → 子 Agent；
 * 只有旧服务端没有这两个字段时，才回退 dispatchedBy（兼容 P1 数据）。
 */
export function isSubAgentRun(message: Message): boolean {
  if (message.channel !== "collab" || (message.kind !== "run" && message.kind !== "result")) return false;
  if (message.parentRunId && message.parentRunId !== message.id) return true;
  if (message.rootRunId && message.rootRunId !== message.id) return true;
  return Boolean(message.dispatchedBy);
}

/** 卡片标题优先用原任务第一行，避免把「让某某处理：」这类前缀重复显示。 */
export function subAgentTitle(message: Message, run?: RunRecord): string {
  const firstLine = String(message.prompt ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const raw =
    firstLine ||
    String(run?.title ?? "").trim() ||
    String(message.title ?? "").trim() ||
    String(message.text ?? "").trim();
  const author = String(message.author ?? "").trim();
  const stripped = author ? raw.replace(new RegExp(`^让?${escapeRegExp(author)}处理[:：]\\s*`), "") : raw;
  const oneLine = stripped.replace(/\s+/g, " ").trim();
  if (!oneLine) return message.kind === "result" ? "这一步做完了" : "正在处理";
  return oneLine.length > 42 ? `${oneLine.slice(0, 42)}…` : oneLine;
}

function statusFromRun(status?: string | null): SubAgentStatus | null {
  const value = String(status ?? "").toLowerCase();
  const label = runStatusLabel(value);
  if (!label) return null;
  if (["running", "working", "queued", "pending", "in_progress", "in-progress"].includes(value)) {
    return { key: value, label, tone: "running", spinning: true };
  }
  if (value === "waiting") return { key: value, label, tone: "warn", spinning: true };
  if (["done", "completed", "success"].includes(value)) {
    return { key: value, label, tone: "done", spinning: false };
  }
  if (["failed", "error", "interrupted", "timedout", "timed-out", "incomplete"].includes(value)) {
    return { key: value, label, tone: "warn", spinning: false };
  }
  if (["stopped", "cancelled", "canceled"].includes(value)) {
    return { key: value, label, tone: "muted", spinning: false };
  }
  return null;
}

/** 消息终态优先；没有终态时才用 runs 索引里的实时 status。 */
export function subAgentStatus(message: Message, run?: RunRecord): SubAgentStatus {
  if (message.reverted) return { key: "reverted", label: "已撤销", tone: "muted", spinning: false };
  if (message.timedOut) return { key: "timedout", label: "超时", tone: "warn", spinning: false };
  if (message.interrupted) return { key: "interrupted", label: "已中断", tone: "warn", spinning: false };
  if (message.stopped) return { key: "stopped", label: "已停止", tone: "muted", spinning: false };
  if (message.incomplete) return { key: "incomplete", label: "没动手", tone: "warn", spinning: false };

  const fromRun = statusFromRun(run?.status);
  if (message.kind === "result") {
    if (fromRun && fromRun.key !== "waiting" && fromRun.tone === "warn") return fromRun;
    return { key: "done", label: "完成", tone: "done", spinning: false };
  }
  if (fromRun) return fromRun;
  return { key: "running", label: "运行中", tone: "running", spinning: true };
}

/** 当前步骤：优先 runs 索引，其次消息里的最后一行进度。 */
export function subAgentStep(message: Message, run?: RunRecord): string {
  const step = String(run?.step ?? "").trim();
  if (step) return step;
  const lines = message.lines ?? [];
  return String(lines[lines.length - 1] ?? "").trim();
}

/** 展开后显示「谁派的 → 谁在做」；没有 dispatchedBy 时返回空，不伪造来源。 */
export function subAgentProvenance(message: Message): string {
  const from = String(message.dispatchedBy ?? "").trim();
  const to = String(message.author ?? "").trim();
  if (!from) return "";
  return to ? `${from} → ${to}` : `${from} 派发`;
}

export function subAgentUsage(message: Message, run?: RunRecord): RunUsage {
  return normalizeUsage(run ?? message);
}

/** 服务端声明的子任务数可能大于当前消息窗口里的数量，用于提示“还有 N 个不在窗口”。 */
export function declaredChildrenCount(message: Message): number {
  const count = Number(message.childrenCount);
  if (Number.isFinite(count) && count >= 0) return count;
  return message.dispatch?.children?.length ?? 0;
}

/**
 * 精确归组：只认 parentRunId / rootRunId / dispatchId→派发记录；
 * 不按 dispatchedBy 猜父子。找不到父卡的消息保持独立展示（孤儿卡）。
 */
export function buildRunTree(messages: Message[], dispatchMap?: Map<string, DispatchRecord>): RunNode[] {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const parentOf = new Map<string, string>();

  for (const message of messages) {
    if (message.kind !== "run" && message.kind !== "result") continue;
    const parentId = resolveParentId(message, byId, dispatchMap);
    if (parentId) parentOf.set(message.id, parentId);
  }

  // 防御环状数据：任何成环的节点退化为孤儿卡，避免递归死循环。
  for (const [childId] of parentOf) {
    let cursor = parentOf.get(childId);
    const seen = new Set([childId]);
    while (cursor) {
      if (seen.has(cursor)) {
        parentOf.delete(childId);
        break;
      }
      seen.add(cursor);
      cursor = parentOf.get(cursor);
    }
  }

  const childrenOf = new Map<string, Message[]>();
  for (const [childId, parentId] of parentOf) {
    const child = byId.get(childId);
    if (!child) continue;
    const list = childrenOf.get(parentId) ?? [];
    list.push(child);
    childrenOf.set(parentId, list);
  }

  const build = (message: Message, depth: number): RunNode => ({
    message,
    children:
      depth >= 8
        ? []
        : (childrenOf.get(message.id) ?? []).map((child) => build(child, depth + 1)),
  });

  return messages.filter((message) => !parentOf.has(message.id)).map((message) => build(message, 0));
}

function resolveParentId(
  message: Message,
  byId: Map<string, Message>,
  dispatchMap?: Map<string, DispatchRecord>,
): string | null {
  const info = message.dispatchId && dispatchMap ? dispatchMap.get(message.dispatchId) : undefined;
  const candidates = [message.parentRunId, message.rootRunId, info?.parentRunId, info?.rootRunId];
  for (const candidate of candidates) {
    if (!candidate || candidate === message.id) continue;
    if (byId.has(candidate)) return candidate;
  }
  return null;
}

export function flattenRunNodes(nodes: RunNode[]): RunNode[] {
  const output: RunNode[] = [];
  const walk = (items: RunNode[]) => {
    for (const item of items) {
      output.push(item);
      walk(item.children);
    }
  };
  walk(nodes);
  return output;
}

export function summarizeRunNodes(nodes: RunNode[], runMap?: Map<string, RunRecord>): RunSummary {
  const all = flattenRunNodes(nodes);
  let running = 0;
  let waiting = 0;
  let done = 0;
  let warn = 0;
  let muted = 0;
  let tokens: number | null = null;
  let context: number | null = null;

  for (const node of all) {
    const run = runMap?.get(node.message.id);
    const status = subAgentStatus(node.message, run);
    if (status.key === "waiting") waiting += 1;
    else if (status.tone === "running") running += 1;
    else if (status.tone === "done") done += 1;
    else if (status.tone === "warn") warn += 1;
    else muted += 1;

    const usage = subAgentUsage(node.message, run);
    const total = realTokenTotal(usage);
    if (total != null) tokens = (tokens ?? 0) + total;
    const percent = contextPercent(usage);
    if (percent != null) context = Math.max(context ?? 0, percent);
  }

  return { count: all.length, running, waiting, done, warn, muted, tokens, hasTokens: tokens != null, contextPercent: context };
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
