// 数据库结构迁移：只做纯数据补齐，不读写文件、不依赖 server.mjs 的运行状态。
// version 10 的目标：给运行/派活/事件/自动配置/仓库留好字段，且不改变现有行为。

import { deriveRunStatus } from "./run-events.mjs";
import {
  addDispatchTask,
  createDispatchRecord,
  pruneDispatches,
  refreshDispatch,
} from "./dispatch.mjs";

export const SCHEMA_VERSION = 10;

const REPO_DEFAULTS = Object.freeze({
  mode: "none",
  provider: "generic",
  url: "",
  baseBranch: "main",
  branchPrefix: "arrow/",
  dir: "repo",
  credentialRef: "",
  sync: "manual",
  intervalSec: 300,
  lastFetchAt: null,
  head: "",
  remoteHead: "",
  ahead: 0,
  behind: 0,
  pr: { enabled: false, provider: "gh" },
});

function objectOrEmpty(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeRepo(project) {
  const current = objectOrEmpty(project?.repo);
  const mode = ["none", "local", "clone", "link"].includes(current.mode)
    ? current.mode
    : project?.parallel
      ? "local"
      : "none";
  return {
    ...REPO_DEFAULTS,
    ...current,
    mode,
    pr: { ...REPO_DEFAULTS.pr, ...objectOrEmpty(current.pr) },
  };
}

function normalizeRunMessage(message) {
  if (!message || (message.kind !== "run" && message.kind !== "result")) return;
  message.runId = message.runId ?? message.id ?? null;
  if (message.startedAt === undefined) message.startedAt = message.at ?? null;
  if (message.endedAt === undefined && message.kind === "result") message.endedAt = message.at ?? null;
  message.status = message.status ?? deriveRunStatus(message);
  if (message.parentRunId && !message.rootRunId) message.rootRunId = message.parentRunId;
  if (message.parentRunId && !message.dispatchId) message.dispatchId = `dp_${message.parentRunId}`;
  if (!message.parentRunId && !message.rootRunId) message.rootRunId = message.runId;
}

function timeOf(message) {
  const value = Number(message?.startedAt ?? message?.at);
  return Number.isFinite(value) ? value : null;
}

function isRunMessage(message) {
  return Boolean(message?.runId && (message.kind === "run" || message.kind === "result"));
}

/**
 * 老数据推断：先按 dispatchedBy + 时间窗补父子关系，再把同一父运行的子任务聚成派活组。
 * 只在 project.dispatches 为空时执行，避免把新数据重新洗一遍。
 */
function inferLegacyDispatches(project) {
  const messages = Array.isArray(project?.messages) ? project.messages : [];
  const runs = messages.filter(isRunMessage);
  if (!runs.length) return;

  for (const message of runs) {
    if (message.parentRunId || !message.dispatchedBy) continue;
    const at = timeOf(message);
    if (at === null) continue;
    let parent = null;
    let parentAt = -Infinity;
    for (const candidate of runs) {
      if (candidate.runId === message.runId) continue;
      if (candidate.author !== message.dispatchedBy) continue;
      const candidateAt = timeOf(candidate);
      if (candidateAt === null || candidateAt > at + 5_000) continue;
      if (at - candidateAt > 10 * 60_000) continue;
      if (candidateAt > parentAt) {
        parent = candidate;
        parentAt = candidateAt;
      }
    }
    if (!parent) continue;
    message.parentRunId = parent.runId;
    message.rootRunId = parent.rootRunId ?? parent.runId;
    message.inferred = true;
  }

  const byParent = new Map();
  for (const message of runs) {
    if (!message.parentRunId) continue;
    byParent.set(message.parentRunId, [...(byParent.get(message.parentRunId) ?? []), message]);
  }

  const runById = new Map(runs.map((message) => [message.runId, message]));
  for (const [parentId, children] of byParent) {
    children.sort((a, b) => (timeOf(a) ?? 0) - (timeOf(b) ?? 0));
    // 同一父运行隔了很久又派一批：按 2 分钟断点拆成多组，避免把两次派活合成一次。
    const clusters = [];
    for (const child of children) {
      const at = timeOf(child) ?? 0;
      const last = clusters.at(-1);
      if (last && at - last.at <= 2 * 60_000) {
        last.items.push(child);
        last.at = at;
      } else {
        clusters.push({ at, items: [child] });
      }
    }
    const parent = runById.get(parentId) ?? null;
    clusters.forEach((cluster, index) => {
      const id = index === 0 ? `dp_${parentId}` : `dp_${parentId}_${index + 1}`;
      const dispatch = createDispatchRecord({
        id,
        projectId: project.id,
        rootRunId: parent?.rootRunId ?? parentId,
        parentRunId: parentId,
        byAgentId: parent?.agentId,
        byAgentName: parent?.author ?? "",
        source: parent?.childDispatchId ? "dispatch_block" : "mention",
        at: timeOf(cluster.items[0]) ?? project.createdAt,
        inferred: true,
      });
      for (const child of cluster.items) {
        child.dispatchId = id;
        const task = addDispatchTask(dispatch, {
          agentId: child.agentId,
          agentName: child.author,
          task: child.title ?? "",
          childRunId: child.runId,
          status: child.status ?? "done",
          inferred: true,
        });
        if (task) {
          task.childRunAt = timeOf(child);
          task.childRunEndedAt = child.endedAt ?? null;
          addRunUsageToTask(task, child.usage);
        }
      }
      refreshDispatch(dispatch);
      project.dispatches.push(dispatch);
      if (parent && clusters.length === 1 && !parent.childDispatchId) parent.childDispatchId = id;
    });
  }
  pruneDispatches(project);
}

/** 把消息上的 usage 摘要写到任务上（不依赖 run-store）。 */
function addRunUsageToTask(task, usage) {
  if (!task || !usage) return;
  const total = Number(usage.tokens?.total ?? usage.tokens ?? NaN);
  if (Number.isFinite(total)) {
    task.tokens = {
      input: Number.isFinite(Number(usage.tokens?.input)) ? Number(usage.tokens.input) : null,
      output: Number.isFinite(Number(usage.tokens?.output)) ? Number(usage.tokens.output) : null,
      total,
    };
    task.usageSource = String(usage.tokens?.source ?? "provider");
  }
  task.contextUsed = Number.isFinite(Number(usage.context?.used ?? usage.used)) ? Number(usage.context?.used ?? usage.used) : null;
  task.contextSize = Number.isFinite(Number(usage.context?.size ?? usage.size)) ? Number(usage.context?.size ?? usage.size) : null;
}

/** 把 v9（或更早结构但 version 已标 9）补齐到 v10；幂等，重复调用不重置已有数据。 */
export function migrateToV10(raw) {
  if (!raw || typeof raw !== "object") return raw;
  raw.runEvents = objectOrEmpty(raw.runEvents);
  raw.runIndex = objectOrEmpty(raw.runIndex);
  raw.projects = Array.isArray(raw.projects) ? raw.projects : [];
  raw.agents = Array.isArray(raw.agents) ? raw.agents : [];

  for (const project of raw.projects) {
    if (!project || typeof project !== "object") continue;
    project.dispatches = Array.isArray(project.dispatches) ? project.dispatches : [];
    project.agentBlueprint = project.agentBlueprint ?? null;
    project.blueprintHistory = Array.isArray(project.blueprintHistory) ? project.blueprintHistory : [];
    project.repo = normalizeRepo(project);
    for (const message of Array.isArray(project.messages) ? project.messages : []) {
      normalizeRunMessage(message);
    }
    if (!project.dispatches.length) inferLegacyDispatches(project);
  }

  raw.version = SCHEMA_VERSION;
  return raw;
}
