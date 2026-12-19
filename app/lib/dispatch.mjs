// 派活组纯函数：只负责组/任务/汇总的形状与状态派生，不读写 db。
import { tokensTotal } from "./usage-ledger.mjs";

export const DISPATCH_LIMIT = 100;

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sumTokens(tasks, key) {
  let total = 0;
  let seen = false;
  for (const task of tasks) {
    const value = num(task?.tokens?.[key]);
    if (value === null) continue;
    seen = true;
    total += value;
  }
  return seen ? total : null;
}

/** 新建派遣组：tasks 由 addDispatchTask 逐个补。 */
export function createDispatchRecord(input = {}) {
  const at = num(input.at) ?? Date.now();
  return {
    id: String(input.id ?? ""),
    projectId: String(input.projectId ?? ""),
    rootRunId: input.rootRunId ? String(input.rootRunId) : null,
    parentRunId: input.parentRunId ? String(input.parentRunId) : null,
    byAgentId: input.byAgentId ? String(input.byAgentId) : null,
    byAgentName: String(input.byAgentName ?? ""),
    source: String(input.source ?? "dispatch_block"),
    at,
    status: "running",
    ...(input.inferred ? { inferred: true } : {}),
    tasks: [],
    summary: {
      children: 0,
      done: 0,
      running: 0,
      waiting: 0,
      failed: 0,
      tokens: null,
      contextUsed: 0,
      contextSize: 0,
      elapsedMs: 0,
    },
  };
}

/** 往组里加一个子任务；index 固定为加入顺序。 */
export function addDispatchTask(dispatch, input = {}) {
  if (!dispatch) return null;
  const task = {
    index: Array.isArray(dispatch.tasks) ? dispatch.tasks.length : 0,
    agentId: input.agentId ? String(input.agentId) : null,
    agentName: String(input.agentName ?? ""),
    task: String(input.task ?? "").slice(0, 500),
    childRunId: input.childRunId ? String(input.childRunId) : null,
    status: String(input.status ?? "working"),
    tokens: input.tokens ?? null,
    usageSource: input.usageSource ?? "",
    ...(input.inferred ? { inferred: true } : {}),
  };
  dispatch.tasks.push(task);
  refreshDispatch(dispatch);
  return task;
}

/** 子运行卡出现时，把它绑到同 Agent 的第一个未绑定任务上。 */
export function bindDispatchRun(dispatch, run = {}) {
  if (!dispatch || !Array.isArray(dispatch.tasks) || !run.runId) return null;
  const agentName = String(run.agentName ?? "");
  const agentId = run.agentId ? String(run.agentId) : "";
  const task =
    dispatch.tasks.find((item) => !item.childRunId && agentId && item.agentId === agentId) ??
    dispatch.tasks.find((item) => !item.childRunId && agentName && item.agentName === agentName) ??
    dispatch.tasks.find((item) => !item.childRunId);
  if (!task) return null;
  task.childRunId = String(run.runId);
  task.childRunAt = num(run.startedAt) ?? Date.now();
  task.status = String(run.status ?? "working");
  refreshDispatch(dispatch);
  return task;
}

/** 运行收尾时把状态/token 摘要写回任务；找不到任务返回 false。 */
export function applyRunToDispatch(dispatch, run = {}) {
  if (!dispatch || !Array.isArray(dispatch.tasks) || !run.runId) return false;
  const task = dispatch.tasks.find((item) => item.childRunId === String(run.runId));
  if (!task) return false;
  task.status = String(run.status ?? task.status ?? "working");
  task.childRunEndedAt = num(run.endedAt) ?? Date.now();
  const usage = run.usage ?? null;
  const total = usage ? tokensTotal(usage) : null;
  if (total !== null) {
    task.tokens = {
      input: num(usage?.tokens?.input),
      output: num(usage?.tokens?.output),
      total,
    };
    task.usageSource = String(usage?.tokens?.source ?? "");
  }
  task.contextUsed = num(usage?.context?.used);
  task.contextSize = num(usage?.context?.size);
  refreshDispatch(dispatch);
  return true;
}

/** 由子任务派生组状态与汇总；只改传入对象，返回它本身。 */
export function refreshDispatch(dispatch, options = {}) {
  if (!dispatch) return dispatch;
  const tasks = Array.isArray(dispatch.tasks) ? dispatch.tasks : [];
  const now = num(options.now) ?? Date.now();
  const count = (status) => tasks.filter((task) => task.status === status).length;
  const done = count("done");
  const running = count("working");
  const waiting = count("waiting");
  const failed = count("failed");
  const stopped = count("stopped") + count("interrupted");
  const status = waiting
    ? "partial"
    : running
      ? "running"
      : tasks.length && done === tasks.length
        ? "done"
        : failed
          ? "failed"
          : stopped
            ? "stopped"
            : tasks.length
              ? "partial"
              : "running";
  const startedAt = tasks.reduce((min, task) => {
    const at = num(task?.childRunAt ?? task?.at);
    return at === null ? min : min === null ? at : Math.min(min, at);
  }, null);
  const endedAt = tasks.every((task) => task.status !== "working" && task.status !== "waiting")
    ? tasks.reduce((max, task) => {
        const at = num(task?.childRunEndedAt ?? task?.endedAt);
        return at === null ? max : max === null ? at : Math.max(max, at);
      }, null)
    : null;
  dispatch.status = status;
  dispatch.summary = {
    children: tasks.length,
    done,
    running,
    waiting,
    failed,
    tokens: {
      input: sumTokens(tasks, "input"),
      output: sumTokens(tasks, "output"),
      total: sumTokens(tasks, "total"),
    },
    contextUsed: tasks.reduce((sum, task) => sum + (num(task?.contextUsed) ?? 0), 0),
    contextSize: tasks.reduce((max, task) => Math.max(max, num(task?.contextSize) ?? 0), 0),
    elapsedMs: startedAt === null ? 0 : Math.max(0, (endedAt ?? now) - startedAt),
  };
  return dispatch;
}

/** 每项目最多保留 100 组：优先淘汰最老的已结束组。 */
export function pruneDispatches(project, limit = DISPATCH_LIMIT) {
  if (!project || !Array.isArray(project.dispatches)) return;
  if (project.dispatches.length <= limit) return;
  const active = new Set(["running", "partial"]);
  const sorted = project.dispatches
    .map((dispatch, index) => ({ dispatch, index }))
    .sort((a, b) => {
      const aActive = active.has(a.dispatch?.status) ? 1 : 0;
      const bActive = active.has(b.dispatch?.status) ? 1 : 0;
      if (aActive !== bActive) return aActive - bActive;
      return (num(a.dispatch?.at) ?? 0) - (num(b.dispatch?.at) ?? 0);
    });
  const drop = new Set(sorted.slice(0, project.dispatches.length - limit).map((item) => item.index));
  project.dispatches = project.dispatches.filter((_, index) => !drop.has(index));
}

/** 运行结束后补 token/上下文；供 run-store 与迁移复用。 */
export function attachRunUsageToTask(task, usage) {
  if (!task) return task;
  const total = usage ? tokensTotal(usage) : null;
  if (total !== null) {
    task.tokens = {
      input: num(usage?.tokens?.input),
      output: num(usage?.tokens?.output),
      total,
    };
    task.usageSource = String(usage?.tokens?.source ?? "");
  }
  task.contextUsed = num(usage?.context?.used);
  task.contextSize = num(usage?.context?.size);
  return task;
}
