// 阶段 1 回归：run-store 的节流/上限/保留，以及派活组状态与 token 汇总。
// 单独跑：node app/tools/run-store-test.mjs
import { createRunStore } from "../lib/run-store.mjs";
import {
  addDispatchTask,
  applyRunToDispatch,
  bindDispatchRun,
  createDispatchRecord,
  pruneDispatches,
  refreshDispatch,
} from "../lib/dispatch.mjs";

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  if (!ok) failed += 1;
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(name, a === b, `期望 ${b}，实际 ${a}`);
}

// ---------- 一、run-store ----------
{
  const db = { runEvents: {}, runIndex: {} };
  let saves = 0;
  const store = createRunStore({
    getDb: () => db,
    save: () => { saves += 1; },
    limits: { flushMs: 5, textFlushMs: 5, maxRuns: 2, maxEvents: 6 },
  });
  const record = store.start("r1", { projectId: "p1", agentName: "Codex", transport: "codex", startedAt: 100 });
  eq("启动写入 run.start", [record.status, record.events[0].type], ["working", "run.start"]);
  check("启动生成索引", Boolean(db.runIndex.r1) && db.runIndex.r1.agentName === "Codex");

  store.event("r1", "command", { toolId: "cmd1", status: "in_progress", input: "ls" });
  store.event("r1", "command", { toolId: "cmd1", status: "completed", output: "a.txt", exitCode: 0 });
  const commandEvents = db.runEvents.r1.events.filter((event) => event.type === "command");
  eq("同一 toolId 只保留一条并更新", [commandEvents.length, commandEvents[0].status, commandEvents[0].exitCode], [1, "completed", 0]);

  store.appendText("r1", "text", "第一段");
  store.appendText("r1", "text", "第二段");
  store.flush();
  const textEvents = db.runEvents.r1.events.filter((event) => event.type === "text");
  eq("文本按 500ms 合并成一条", [textEvents.length, textEvents[0].text], [1, "第一段第二段"]);

  store.usage("r1", {
    schema: 2,
    context: { used: 5000, size: 200000 },
    tokens: { input: 600, output: 400, total: 1000, source: "provider" },
  });
  eq("用量写回索引", [db.runIndex.r1.tokensTotal, db.runIndex.r1.contextUsed], [1000, 5000]);
  const usageEvents = db.runEvents.r1.events.filter((event) => event.type === "usage");
  eq("用量事件只保留一条", usageEvents.length, 1);

  const finished = store.finish("r1", { status: "done" });
  eq("收尾状态与结束时间", [finished.status, typeof finished.endedAt], ["done", "number"]);
  eq("run.end 写入", finished.events.at(-1).type, "run.end");
  const again = store.finish("r1", { status: "failed" });
  eq("重复收尾不覆盖", again.status, "done");
  check("收尾触发落库", saves > 0);

  // 单 run 事件上限
  const cap = store.start("r_cap", { projectId: "p1", agentName: "Cap" });
  for (let i = 0; i < 20; i += 1) store.event("r_cap", "status", { step: `步骤 ${i}` });
  eq("单 run 事件不超过上限", cap.events.length, 6);
  eq("保留最新事件", cap.events.at(-1).step, "步骤 19");

  // 全局保留：只留最近 2 个 run
  for (const id of ["r2", "r3", "r4"]) {
    store.start(id, { projectId: "p1", agentName: id, startedAt: Date.now() + Number(id.slice(1)) });
    store.finish(id, { status: "done" });
  }
  const left = Object.keys(db.runEvents);
  eq("全局只保留最近 2 个 run", left.length, 2);
  check("事件与索引同步", Object.keys(db.runIndex).every((id) => left.includes(id)), left.join(","));
  eq("索引同步淘汰", Object.keys(db.runIndex).length, 2);
}

// ---------- 二、派活组 ----------
{
  const dispatch = createDispatchRecord({
    id: "dp1",
    projectId: "p1",
    rootRunId: "r_root",
    parentRunId: "r_root",
    byAgentName: "主 Agent",
    source: "dispatch_block",
    at: 100,
  });
  eq("新组状态", [dispatch.status, dispatch.tasks.length], ["running", 0]);

  addDispatchTask(dispatch, { agentId: "a1", agentName: "Codex", task: "清洗数据" });
  addDispatchTask(dispatch, { agentId: "a2", agentName: "Claude", task: "写报告" });
  eq("任务序号与初始状态", dispatch.tasks.map((task) => [task.index, task.status]), [[0, "working"], [1, "working"]]);

  bindDispatchRun(dispatch, { runId: "r1", agentId: "a1", agentName: "Codex", startedAt: 110 });
  bindDispatchRun(dispatch, { runId: "r2", agentId: "a2", agentName: "Claude", startedAt: 120 });
  eq("子运行绑定", dispatch.tasks.map((task) => task.childRunId), ["r1", "r2"]);

  applyRunToDispatch(dispatch, {
    runId: "r1",
    status: "done",
    endedAt: 210,
    usage: { context: { used: 4000, size: 200000 }, tokens: { input: 600, output: 400, total: 1000, source: "provider" } },
  });
  applyRunToDispatch(dispatch, {
    runId: "r2",
    status: "done",
    endedAt: 320,
    usage: { context: { used: 2000, size: 200000 }, tokens: { input: 200, output: 100, total: 300, source: "provider" } },
  });
  eq("组状态由子任务派生", dispatch.status, "done");
  eq("组 token 汇总", dispatch.summary.tokens, { input: 800, output: 500, total: 1300 });
  eq("组上下文汇总", [dispatch.summary.contextUsed, dispatch.summary.contextSize], [6000, 200000]);
  eq("组耗时", dispatch.summary.elapsedMs, 210);
  eq("完成数", dispatch.summary.done, 2);

  applyRunToDispatch(dispatch, { runId: "r2", status: "waiting" });
  eq("有等待任务时为 partial", dispatch.status, "partial");
  refreshDispatch(dispatch, { now: 400 });
  eq("等待数", dispatch.summary.waiting, 1);

  const project = { dispatches: [] };
  for (let i = 0; i < 105; i += 1) {
    project.dispatches.push({ id: `dp${i}`, at: i, status: i % 2 ? "done" : "running" });
  }
  pruneDispatches(project, 100);
  eq("每项目最多保留 100 组", project.dispatches.length, 100);
  check("优先淘汰最老的已结束组", !project.dispatches.some((item) => item.id === "dp1"), project.dispatches.map((item) => item.id).slice(0, 5).join(","));
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
