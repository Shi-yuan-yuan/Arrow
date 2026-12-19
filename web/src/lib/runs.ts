import { apiGet } from "@/lib/api";
import type {
  DispatchRecord,
  DispatchesPayload,
  Message,
  RunEvent,
  RunEventsPayload,
  RunRecord,
  RunUsage,
  RunsPayload,
} from "@/lib/types";

export interface RunsQuery {
  rootId?: string;
  parentId?: string;
  dispatchId?: string;
  limit?: number;
  before?: string | number;
}

interface UsageSource {
  usage?: RunUsage;
  tokensTotal?: number | null;
  contextUsed?: number | null;
  contextSize?: number | null;
}

export async function fetchRuns(projectId: string, query: RunsQuery = {}, signal?: AbortSignal) {
  const params = new URLSearchParams();
  if (query.rootId) params.set("rootId", query.rootId);
  if (query.parentId) params.set("parentId", query.parentId);
  if (query.dispatchId) params.set("dispatchId", query.dispatchId);
  params.set("limit", String(query.limit ?? 50));
  if (query.before != null && query.before !== "") params.set("before", String(query.before));
  return apiGet<RunsPayload>(`/api/projects/${encodeURIComponent(projectId)}/runs?${params.toString()}`, { signal });
}

export async function fetchRunEvents(
  projectId: string,
  runId: string,
  afterSeq = 0,
  limit = 50,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ afterSeq: String(afterSeq), limit: String(limit) });
  return apiGet<RunEventsPayload>(
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/events?${params.toString()}`,
    { signal },
  );
}

export async function fetchDispatches(
  projectId: string,
  limit = 50,
  before?: string | number,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (before != null && before !== "") params.set("before", String(before));
  return apiGet<DispatchesPayload>(
    `/api/projects/${encodeURIComponent(projectId)}/dispatches?${params.toString()}`,
    { signal },
  );
}

function arrayOf<T>(payload: unknown, keys: string[]): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value as T[];
  }
  return [];
}

export function pickRuns(payload: RunsPayload | null | undefined): RunRecord[] {
  return arrayOf<RunRecord>(payload, ["runs", "items", "list", "data"]);
}

export function pickEvents(payload: RunEventsPayload | null | undefined): RunEvent[] {
  return arrayOf<RunEvent>(payload, ["events", "items", "list", "data"]);
}

export function pickDispatches(payload: DispatchesPayload | null | undefined): DispatchRecord[] {
  return arrayOf<DispatchRecord>(payload, ["dispatches", "items", "list", "data"]);
}

export function runKey(run: RunRecord): string {
  return String(run.id ?? run.runId ?? "");
}

export function eventSeq(event: RunEvent, fallback: number): number {
  const seq = Number(event.seq);
  return Number.isFinite(seq) ? seq : fallback;
}

export function nextEventSeq(payload: RunEventsPayload | null | undefined, events: RunEvent[], afterSeq: number): number {
  const next = Number(payload?.nextSeq);
  if (Number.isFinite(next)) return next;
  const max = events.reduce((value, event, index) => Math.max(value, eventSeq(event, afterSeq + index + 1)), afterSeq);
  return max + 1;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 统一 usage 口径：
 * - used/size 只代表上下文占用；
 * - tokensTotal 代表真实 token 合计（服务端有才给）；
 * - 不从上下文占用推算 token，也不补 0。
 */
export function normalizeUsage(source?: UsageSource | null): RunUsage {
  const usage =
    source?.usage && typeof source.usage === "object" && !Array.isArray(source.usage) ? source.usage : {};
  return {
    ...usage,
    used: asNumber(source?.contextUsed) ?? asNumber(usage.used),
    size: asNumber(source?.contextSize) ?? asNumber(usage.size),
    total: asNumber(source?.tokensTotal) ?? asNumber(usage.total),
    input: asNumber(usage.input),
    output: asNumber(usage.output),
    cost: asNumber(usage.cost),
  };
}

export function hasUsage(usage?: RunUsage | null): boolean {
  if (!usage) return false;
  return [usage.used, usage.size, usage.total, usage.input, usage.output, usage.cost].some(
    (value) => typeof value === "number" && Number.isFinite(value),
  );
}

/** 按顺序合并多份 usage；后面的非空字段覆盖前面的，null 不覆盖已有值。 */
export function mergeUsage(...sources: Array<UsageSource | null | undefined>): RunUsage {
  const result: RunUsage = {};
  const target = result as Record<string, unknown>;
  for (const source of sources) {
    const normalized = normalizeUsage(source);
    for (const key of Object.keys(normalized) as Array<keyof RunUsage>) {
      const value = normalized[key];
      if (value != null) target[key as string] = value;
    }
  }
  return result;
}

export function realTokenTotal(usage?: RunUsage | null): number | null {
  if (!usage) return null;
  if (typeof usage.total === "number") return usage.total;
  if (typeof usage.input === "number" || typeof usage.output === "number") {
    return (usage.input ?? 0) + (usage.output ?? 0);
  }
  return null;
}

export function contextPercent(usage?: RunUsage | null): number | null {
  if (!usage || typeof usage.used !== "number" || typeof usage.size !== "number" || usage.size <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((usage.used / usage.size) * 100)));
}

export function isRunActiveStatus(status?: string | null): boolean {
  const value = String(status ?? "").toLowerCase();
  return ["running", "working", "waiting", "queued", "pending", "in_progress", "in-progress"].includes(value);
}

export function runStatusLabel(status?: string | null): string {
  const value = String(status ?? "").toLowerCase();
  const labels: Record<string, string> = {
    running: "运行中",
    working: "运行中",
    waiting: "等你确认",
    queued: "排队中",
    pending: "排队中",
    in_progress: "运行中",
    "in-progress": "运行中",
    done: "完成",
    completed: "完成",
    success: "完成",
    failed: "失败",
    error: "失败",
    stopped: "已停止",
    cancelled: "已取消",
    canceled: "已取消",
    interrupted: "已中断",
    timedout: "超时",
    "timed-out": "超时",
    incomplete: "没动手",
  };
  return labels[value] ?? "";
}

export function messageIsActive(message: Message): boolean {
  if (message.kind !== "run") return false;
  return !(message.stopped || message.interrupted || message.timedOut || message.incomplete || message.reverted);
}

export function dispatchKey(dispatch: DispatchRecord): string {
  return String(dispatch.dispatchId ?? dispatch.id ?? "");
}

export function dispatchInfoMap(dispatches: DispatchRecord[]): Map<string, DispatchRecord> {
  const map = new Map<string, DispatchRecord>();
  for (const dispatch of dispatches) {
    const key = dispatchKey(dispatch);
    if (key) map.set(key, dispatch);
  }
  return map;
}
