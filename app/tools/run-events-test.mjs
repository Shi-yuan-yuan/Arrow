// 运行事件与运行身份纯函数回归：node app/tools/run-events-test.mjs
import {
  RUN_EVENT_LIMIT,
  RUN_EVENT_OUTPUT_LIMIT,
  appendRunEvent,
  deriveRunStatus,
  emptyRunRecord,
  finishRunRecord,
  nextRunEventSeq,
  normalizeRunEvent,
  runLink,
  truncateText,
} from "../lib/run-events.mjs";

let failed = 0;
function check(name, ok, detail = "") {
  if (ok) {
    console.log(`  ok   ${name}`);
    return;
  }
  failed += 1;
  console.log(`  FAIL ${name}${detail ? ` —— ${detail}` : ""}`);
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(name, a === b, `期望 ${b}，实际 ${a}`);
}

// 1. 截断
{
  check("短文本不截断", truncateText("abc", 10) === "abc");
  const cut = truncateText("abcdefghij", 5);
  check("超长文本截断并标注", cut.startsWith("abcde") && cut.includes("截断"), cut);
  check("空值变空串", truncateText(null, 10) === "");
}

// 2. 事件归一化：白名单、seq、类型兜底、路径去重
{
  const event = normalizeRunEvent(
    {
      type: "command",
      step: "跑命令",
      input: "x".repeat(5000),
      output: "y".repeat(5000),
      exitCode: 0,
      paths: ["a.txt", "a.txt", "b.txt", 3],
      usage: { used: 10, size: 100 },
      secret: "不要落库",
    },
    { seq: 7, at: 123 },
  );
  eq("事件保留 seq/at/type", [event.seq, event.at, event.type], [7, 123, "command"]);
  check("未知字段被丢弃", event.secret === undefined);
  check("输入被截断", event.input.length < 2100 && event.input.includes("截断"), String(event.input.length));
  check("输出按更大上限截断", event.output.length <= RUN_EVENT_OUTPUT_LIMIT + 20, String(event.output.length));
  eq("路径去重并过滤非字符串", event.paths, ["a.txt", "b.txt", "3"]);
  eq("usage 只留上下文", event.usage, { context: { used: 10, size: 100 } });
  eq("exitCode 保留", event.exitCode, 0);
  const fallback = normalizeRunEvent({ type: "不认识的类型" }, { seq: 1, at: 1 });
  eq("未知类型兜底为 status", fallback.type, "status");
}

// 3. 追加与上限
{
  let events = [];
  for (let i = 1; i <= RUN_EVENT_LIMIT + 5; i += 1) {
    events = appendRunEvent(events, normalizeRunEvent({ type: "text", text: `第 ${i} 条` }, { seq: i, at: i }), { limit: RUN_EVENT_LIMIT });
  }
  eq("事件数组不超过上限", events.length, RUN_EVENT_LIMIT);
  eq("保留的是最新一条", events.at(-1).seq, RUN_EVENT_LIMIT + 5);
  eq("下一条序号", nextRunEventSeq(events), RUN_EVENT_LIMIT + 6);
  const original = [normalizeRunEvent({ type: "text" }, { seq: 1, at: 1 })];
  const next = appendRunEvent(original, normalizeRunEvent({ type: "text" }, { seq: 2, at: 2 }));
  check("不修改入参数组", original.length === 1 && next.length === 2);
  eq("空数组下一条序号为 1", nextRunEventSeq([]), 1);
}

// 4. 运行身份：顶层 / 子任务 / 显式 dispatch
{
  eq("顶层没有父与 dispatch", runLink({}), { parentRunId: null, rootRunId: null, dispatchId: null });
  eq("子任务继承父并生成组 id", runLink({ parentRunId: "m_parent" }), {
    parentRunId: "m_parent",
    rootRunId: "m_parent",
    dispatchId: "dp_m_parent",
  });
  eq("显式 root/dispatch 优先", runLink({ parentRunId: "m_child", rootRunId: "m_root", dispatchId: "dp_x" }), {
    parentRunId: "m_child",
    rootRunId: "m_root",
    dispatchId: "dp_x",
  });
  eq("非字符串父运行不认", runLink({ parentRunId: 123 }).parentRunId, "123");
}

// 5. 运行记录骨架与收尾
{
  const record = emptyRunRecord({ runId: "r1", projectId: "p1", agentName: "Codex", model: "gpt-5" });
  eq("运行记录初始状态", [record.status, record.seq, record.events.length], ["working", 0, 0]);
  const finished = finishRunRecord({ ...record, events: [{ seq: 1 }] }, { status: "done", endedAt: 999, usage: { schema: 2 } });
  eq("收尾写入状态与结束时间", [finished.status, finished.endedAt], ["done", 999]);
  eq("收尾保留事件", finished.events.length, 1);
  check("收尾不修改原记录", record.status === "working" && record.endedAt === null);
}

// 6. 状态派生
{
  eq("运行中", deriveRunStatus({ kind: "run" }), "working");
  eq("完成", deriveRunStatus({ kind: "result" }), "done");
  eq("停止", deriveRunStatus({ kind: "result", stopped: true }), "stopped");
  eq("中断", deriveRunStatus({ kind: "result", interrupted: true }), "interrupted");
  eq("超时", deriveRunStatus({ kind: "result", timedOut: true }), "failed");
  eq("只说不做", deriveRunStatus({ kind: "result", incomplete: true }), "incomplete");
  eq("空值", deriveRunStatus(null), "unknown");
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
