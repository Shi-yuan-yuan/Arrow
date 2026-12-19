// 运行事件与运行身份的纯函数层：只做归一化、截断、序号与容量控制，不读写文件、不碰 db。
// 具体落库由 server.mjs 调用（阶段 0 只提供函数，阶段 1 再接采集）。

export const RUN_EVENT_LIMIT = 120;
export const RUN_EVENT_TEXT_LIMIT = 2000;
export const RUN_EVENT_OUTPUT_LIMIT = 4000;
export const RUN_EVENT_PATHS_LIMIT = 20;

const EVENT_TYPES = new Set([
  "run.start",
  "status",
  "text",
  "thought",
  "tool",
  "command",
  "file",
  "usage",
  "permission",
  "artifact",
  "run.end",
]);

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 只认有限数字，其余一律当缺失；用于 seq / exitCode / at 等。 */
export function finiteNumber(value, fallback = null) {
  const parsed = num(value);
  return parsed === null ? fallback : parsed;
}

/** 截断到 max 个字符，保留尾部提示词，避免 JSON 里出现半截乱码。 */
export function truncateText(value, max = RUN_EVENT_TEXT_LIMIT) {
  const text = String(value ?? "");
  if (max <= 0 || text.length <= max) return text;
  return `${text.slice(0, max)}\n…（已截断）`;
}

function cleanType(value) {
  const type = String(value ?? "").trim();
  return EVENT_TYPES.has(type) ? type : "status";
}

function cleanPaths(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const paths = [];
  for (const item of value) {
    const path = String(item ?? "").trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    paths.push(path.slice(0, 300));
    if (paths.length >= RUN_EVENT_PATHS_LIMIT) break;
  }
  return paths;
}

function cleanUsage(value) {
  if (!value || typeof value !== "object") return null;
  const used = num(value.used ?? value.context?.used);
  const size = num(value.size ?? value.context?.size);
  if (used === null && size === null) return null;
  return {
    context: { used, size },
    ...(value.tokens && typeof value.tokens === "object" ? { tokens: value.tokens } : {}),
  };
}

/**
 * 归一化一条事件：白名单字段、统一截断、补齐 seq/at/type。
 * 未知字段丢弃，保证落库形状稳定。
 */
export function normalizeRunEvent(input, options = {}) {
  const source = input && typeof input === "object" ? input : {};
  const event = {
    seq: finiteNumber(options.seq ?? source.seq, 0),
    at: finiteNumber(options.at ?? source.at, Date.now()),
    type: cleanType(options.type ?? source.type),
  };

  for (const key of ["step", "name", "toolId", "status", "input", "output", "text"]) {
    if (source[key] === undefined || source[key] === null) continue;
    const max =
      key === "input"
        ? RUN_EVENT_TEXT_LIMIT
        : key === "output"
          ? RUN_EVENT_OUTPUT_LIMIT
          : key === "text"
            ? RUN_EVENT_TEXT_LIMIT
            : 300;
    event[key] = truncateText(source[key], max);
  }

  const exitCode = num(source.exitCode);
  if (exitCode !== null) event.exitCode = exitCode;

  const paths = cleanPaths(source.paths);
  if (paths.length) event.paths = paths;

  const usage = cleanUsage(source.usage);
  if (usage) event.usage = usage;

  if (source.truncated === true) event.truncated = true;
  return event;
}

/** 追加事件并保持上限；返回新数组，不修改入参。 */
export function appendRunEvent(events, event, options = {}) {
  const limit = Math.max(1, finiteNumber(options.limit, RUN_EVENT_LIMIT));
  const list = Array.isArray(events) ? events.slice() : [];
  list.push(event);
  return list.length > limit ? list.slice(list.length - limit) : list;
}

/** 下一条事件的序号：取现有最大 seq + 1。 */
export function nextRunEventSeq(events) {
  let max = 0;
  for (const event of Array.isArray(events) ? events : []) {
    const seq = finiteNumber(event?.seq, 0);
    if (seq > max) max = seq;
  }
  return max + 1;
}

/**
 * 运行身份关联：把调度参数变成消息上的父子/派活关系。
 * 顶层运行的 rootRunId 由 postMessage 在拿到自己的 id 后补齐。
 */
export function runLink(options = {}) {
  const parentRunId = options.parentRunId ? String(options.parentRunId) : null;
  const rootRunId = options.rootRunId ? String(options.rootRunId) : parentRunId;
  const dispatchId = options.dispatchId ? String(options.dispatchId) : parentRunId ? `dp_${parentRunId}` : null;
  return { parentRunId, rootRunId, dispatchId };
}

/** 新建一份运行记录骨架（阶段 1 落库时用，现在只供测试与迁移参考）。 */
export function emptyRunRecord(meta = {}) {
  const at = finiteNumber(meta.startedAt, Date.now());
  return {
    runId: String(meta.runId ?? ""),
    projectId: String(meta.projectId ?? ""),
    agentId: meta.agentId ? String(meta.agentId) : null,
    agentName: String(meta.agentName ?? ""),
    parentRunId: meta.parentRunId ? String(meta.parentRunId) : null,
    rootRunId: meta.rootRunId ? String(meta.rootRunId) : null,
    dispatchId: meta.dispatchId ? String(meta.dispatchId) : null,
    model: meta.model ? String(meta.model) : null,
    transport: meta.transport ? String(meta.transport) : null,
    title: meta.title ? String(meta.title).slice(0, 200) : "",
    status: "working",
    startedAt: at,
    endedAt: null,
    seq: 0,
    usage: null,
    events: [],
  };
}

/** 收尾：补状态、结束时间、最终用量，并返回新对象。 */
export function finishRunRecord(record, options = {}) {
  return {
    ...record,
    status: String(options.status ?? "done"),
    endedAt: finiteNumber(options.endedAt, Date.now()),
    usage: options.usage ?? record?.usage ?? null,
    events: Array.isArray(record?.events) ? record.events.slice() : [],
  };
}

/** 从运行卡/结果卡派生状态，供迁移与老数据读取使用。 */
export function deriveRunStatus(message) {
  if (!message || typeof message !== "object") return "unknown";
  if (message.interrupted) return "interrupted";
  if (message.stopped) return "stopped";
  if (message.timedOut) return "failed";
  if (message.incomplete) return "incomplete";
  if (message.kind === "run") return "working";
  return "done";
}
