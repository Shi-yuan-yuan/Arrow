// 运行事件存储：负责节流落库、单 run 上限、全局保留与文本合并。
// 纯函数在 run-events.mjs / usage-ledger.mjs；这里只做有状态的编排。
import {
  RUN_EVENT_LIMIT,
  appendRunEvent,
  emptyRunRecord,
  normalizeRunEvent,
} from "./run-events.mjs";
import { mergeUsage, tokensTotal } from "./usage-ledger.mjs";

export const RUN_STORE_DEFAULTS = {
  maxEvents: RUN_EVENT_LIMIT,
  maxBytesPerRun: 300 * 1024,
  maxRuns: 300,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  maxDiskBytes: 64 * 1024 * 1024,
  maxFiles: 1000,
  flushMs: 2000,
  textFlushMs: 500,
};

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function eventBytes(event) {
  try {
    return JSON.stringify(event).length;
  } catch {
    return 0;
  }
}

export function createRunStore({ getDb, save, onStart, onFinish, limits = {}, now = Date.now, eventLog = null }) {
  const cfg = { ...RUN_STORE_DEFAULTS, ...limits };
  let timer = null;
  let dirty = false;
  const dirtyRuns = new Set();
  const textBuffers = new Map(); // "runId:type" -> { runId, type, text, timer }

  const ensure = () => {
    const db = getDb();
    if (!db) return null;
    db.runEvents ??= {};
    db.runIndex ??= {};
    return db;
  };

  const indexOf = (record) => ({
    runId: record.runId,
    messageId: record.messageId ?? record.runId,
    projectId: record.projectId,
    agentId: record.agentId ?? null,
    agentName: record.agentName ?? "",
    parentRunId: record.parentRunId ?? null,
    rootRunId: record.rootRunId ?? null,
    dispatchId: record.dispatchId ?? null,
    model: record.model ?? null,
    transport: record.transport ?? null,
    title: record.title ?? "",
    status: record.status ?? "working",
    startedAt: record.startedAt ?? null,
    endedAt: record.endedAt ?? null,
    eventCount: Array.isArray(record.events) ? record.events.length : 0,
    eventFile: record.eventFile ?? null,
    eventBytes: num(record.eventBytes) ?? 0,
    tokensTotal: tokensTotal(record.usage),
    contextUsed: num(record.usage?.context?.used),
    contextSize: num(record.usage?.context?.size),
    updatedAt: record.updatedAt ?? record.startedAt ?? null,
  });

  const touch = (record) => {
    const db = ensure();
    if (!db) return;
    record.updatedAt = now();
    db.runIndex[record.runId] = indexOf(record);
    dirtyRuns.add(record.runId);
  };

  const persistRun = (record) => {
    if (!eventLog || !record?.runId) return;
    const saved = eventLog.write(record.runId, Array.isArray(record.events) ? record.events : []);
    if (!saved) return;
    record.eventFile = saved.file;
    record.eventBytes = saved.bytes;
    record.eventCount = saved.count;
    record.eventsHydrated = true;
  };

  const flushDirty = () => {
    if (!eventLog || !dirtyRuns.size) return;
    const db = ensure();
    if (!db) return;
    for (const runId of [...dirtyRuns]) {
      const record = db.runEvents?.[runId];
      if (record) persistRun(record);
      dirtyRuns.delete(runId);
    }
  };

  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flushDirty();
      if (!dirty) return;
      dirty = false;
      save();
    }, cfg.flushMs);
    timer.unref?.();
  };

  const markDirty = () => {
    dirty = true;
    schedule();
  };

  const trimRecord = (record) => {
    const events = Array.isArray(record.events) ? record.events : [];
    let bytes = events.reduce((sum, event) => sum + eventBytes(event), 0);
    while (events.length > cfg.maxEvents || (bytes > cfg.maxBytesPerRun && events.length > 1)) {
      const removed = events.shift();
      bytes -= eventBytes(removed);
      record.truncated = true;
    }
    record.events = events;
    record.bytes = bytes;
  };

  const append = (record, type, payload = {}) => {
    const seq = (num(record.seq) ?? 0) + 1;
    const event = normalizeRunEvent(
      { ...payload, type },
      { seq, at: num(payload.at) ?? now() },
    );
    record.events = appendRunEvent(record.events, event, { limit: cfg.maxEvents });
    record.seq = seq;
    trimRecord(record);
    return event;
  };

  const flushText = (key) => {
    const entry = textBuffers.get(key);
    if (!entry) return;
    textBuffers.delete(key);
    clearTimeout(entry.timer);
    const record = ensure()?.runEvents?.[entry.runId];
    if (!record || !entry.text) return;
    append(record, entry.type, { text: entry.text.slice(-2000) });
    touch(record);
    markDirty();
  };

  const flushAllText = () => {
    for (const key of [...textBuffers.keys()]) flushText(key);
  };

  const start = (runId, meta = {}) => {
    const db = ensure();
    if (!db || !runId) return null;
    if (db.runEvents[runId]) {
      const existing = db.runEvents[runId];
      if (eventLog && !existing.eventsHydrated) {
        const events = eventLog.read(runId);
        if (events.length) {
          existing.events = events;
          existing.seq = Math.max(num(existing.seq) ?? 0, ...events.map((item) => num(item.seq) ?? 0));
        }
        existing.eventsHydrated = true;
      }
      return existing;
    }
    const record = {
      ...emptyRunRecord({ ...meta, runId }),
      messageId: meta.messageId ?? runId,
      rootRunId: meta.rootRunId ?? meta.parentRunId ?? runId,
    };
    db.runEvents[runId] = record;
    append(record, "run.start", { step: meta.step ?? "接收任务", status: "working" });
    touch(record);
    persistRun(record);
    markDirty();
    onStart?.(record);
    return record;
  };

  const event = (runId, type, payload = {}) => {
    const record = ensure()?.runEvents?.[runId];
    if (!record) return null;
    const nextType = String(type ?? "status");
    const toolId = payload?.toolId ? String(payload.toolId) : "";
    if (toolId && (nextType === "tool" || nextType === "command")) {
      const existing = record.events.find(
        (item) => (item.type === "tool" || item.type === "command") && item.toolId === toolId,
      );
      if (existing) {
        const merged = normalizeRunEvent(
          { ...existing, ...payload, type: nextType },
          { seq: existing.seq, at: existing.at },
        );
        Object.assign(existing, merged);
        trimRecord(record);
        touch(record);
        markDirty();
        return existing;
      }
    }
    const saved = append(record, nextType, payload);
    touch(record);
    markDirty();
    return saved;
  };

  const appendText = (runId, type, text) => {
    const record = ensure()?.runEvents?.[runId];
    if (!record || !text) return;
    const key = `${runId}:${type}`;
    const entry = textBuffers.get(key) ?? { runId, type, text: "", timer: null };
    entry.text = (entry.text + String(text)).slice(-4000);
    if (!entry.timer) {
      entry.timer = setTimeout(() => flushText(key), cfg.textFlushMs);
      entry.timer.unref?.();
    }
    textBuffers.set(key, entry);
  };

  const usage = (runId, nextUsage) => {
    const record = ensure()?.runEvents?.[runId];
    if (!record || !nextUsage) return null;
    record.usage = mergeUsage(record.usage, nextUsage);
    // 用量更新很密集，只保留一条 usage 事件，避免把 120 条上限挤爆。
    const existing = [...record.events].reverse().find((item) => item.type === "usage");
    if (existing) {
      existing.usage = record.usage;
      existing.at = now();
    } else {
      append(record, "usage", { usage: record.usage });
    }
    touch(record);
    markDirty();
    return record.usage;
  };

  const prune = () => {
    const db = ensure();
    if (!db) return;
    const cutoff = now() - cfg.maxAgeMs;
    const entries = Object.values(db.runIndex ?? {});
    const alive = entries
      .filter((item) => (num(item.endedAt) ?? num(item.startedAt) ?? 0) >= cutoff)
      .sort((a, b) => (num(b.endedAt) ?? num(b.startedAt) ?? 0) - (num(a.endedAt) ?? num(a.startedAt) ?? 0));
    const keep = new Set(alive.slice(0, cfg.maxRuns).map((item) => item.runId));
    for (const runId of Object.keys(db.runEvents ?? {})) {
      if (!keep.has(runId)) delete db.runEvents[runId];
    }
    for (const runId of Object.keys(db.runIndex ?? {})) {
      if (!keep.has(runId)) delete db.runIndex[runId];
    }
    const removed = eventLog?.prune?.({ keepRunIds: keep, maxDiskBytes: cfg.maxDiskBytes, maxFiles: cfg.maxFiles }) ?? [];
    for (const runId of removed) {
      delete db.runEvents?.[runId];
      delete db.runIndex?.[runId];
      dirtyRuns.delete(runId);
    }
  };

  const finish = (runId, options = {}) => {
    const record = ensure()?.runEvents?.[runId];
    if (!record) return null;
    if (record.endedAt) return record;
    flushText(`${runId}:text`);
    flushText(`${runId}:thought`);
    if (options.usage) record.usage = options.usage;
    record.status = String(options.status ?? "done");
    record.endedAt = num(options.endedAt) ?? now();
    append(record, "run.end", {
      status: record.status,
      text: options.error ? String(options.error).slice(-2000) : undefined,
      usage: record.usage ?? undefined,
    });
    touch(record);
    persistRun(record);
    prune();
    dirty = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    save();
    onFinish?.(record);
    return record;
  };

  const flush = () => {
    flushAllText();
    flushDirty();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (dirty) {
      dirty = false;
      save();
    }
  };

  const get = (runId) => {
    const record = ensure()?.runEvents?.[runId] ?? null;
    if (!record) return null;
    if (eventLog && !record.eventsHydrated) {
      const events = eventLog.read(runId);
      if (events.length) record.events = events;
      record.eventsHydrated = true;
    }
    return record;
  };
  const index = (runId) => ensure()?.runIndex?.[runId] ?? null;

  const stats = () => ({
    ...(eventLog?.stats?.() ?? { dir: "", files: 0, bytes: 0 }),
    runs: Object.keys(ensure()?.runEvents ?? {}).length,
    external: Boolean(eventLog),
    maxRuns: cfg.maxRuns,
    maxEventsPerRun: cfg.maxEvents,
    maxBytesPerRun: cfg.maxBytesPerRun,
    maxDiskBytes: cfg.maxDiskBytes,
  });

  return { start, event, appendText, usage, finish, flush, prune, get, index, stats };
}
