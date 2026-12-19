// 数据库结构迁移：只做纯数据补齐，不读写文件、不依赖 server.mjs 的运行状态。
// version 10 的目标：给运行/派活/事件/自动配置/仓库留好字段，且不改变现有行为。

import { deriveRunStatus } from "./run-events.mjs";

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
  }

  raw.version = SCHEMA_VERSION;
  return raw;
}
