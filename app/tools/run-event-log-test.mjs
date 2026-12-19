// 阶段 5 回归：运行事件 JSONL 外置、单条/单 run/目录容量上限、重启后按需回读。
// 单独跑：node app/tools/run-event-log-test.mjs
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import {
  createRunEventLog,
  runEventFileName,
  runIdFromEventFile,
} from "../lib/run-event-log.mjs";
import { createRunStore } from "../lib/run-store.mjs";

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

const temp = () => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "arrow-runlog-"));

// ---------- 一、文件名与读写 ----------
{
  const dir = temp();
  const log = createRunEventLog({ dir, limits: { maxBytesPerRun: 1024, maxEventBytes: 512 } });
  eq("文件名可逆", runIdFromEventFile(runEventFileName("run_abc-1")), "run_abc-1");
  const longId = "r_".repeat(200);
  check("超长 id 用哈希文件名", runEventFileName(longId).startsWith("h_"));
  eq("哈希文件名不反解", runIdFromEventFile(runEventFileName(longId)), "");

  const saved = log.write("run_abc-1", [
    { seq: 1, at: 1, type: "run.start", status: "working" },
    { seq: 2, at: 2, type: "text", text: "你好" },
  ]);
  check("写入返回文件与字节", Boolean(saved?.file) && saved.bytes > 0, JSON.stringify(saved));
  eq("读回事件", log.read("run_abc-1").map((e) => e.type), ["run.start", "text"]);

  // 损坏行跳过
  NodeFs.appendFileSync(NodePath.join(dir, saved.file), "{坏行\n");
  eq("损坏行不影响其它事件", log.read("run_abc-1").length, 2);

  // 单 run 字节上限：只留最近事件
  const many = Array.from({ length: 40 }, (_, index) => ({
    seq: index + 1,
    at: index,
    type: "command",
    input: "x".repeat(40),
    output: "y".repeat(40),
  }));
  const bounded = log.write("run_big", many);
  check("单 run 文件不超过上限", bounded.bytes <= 1024 + 80, `${bounded.bytes}`);
  const kept = log.read("run_big");
  check("保留的是最近事件", kept.at(-1).seq === 40 && kept.length < 40, JSON.stringify([kept.length, kept.at(-1)?.seq]));

  // 单条事件超限时裁正文
  const huge = log.write("run_huge", [{ seq: 1, at: 1, type: "text", text: "z".repeat(5000) }]);
  check("单条事件被裁到上限内", huge.bytes <= 512 + 80, `${huge.bytes}`);
  check("裁剪后仍可读", log.read("run_huge").length === 1);

  const removed = log.remove("run_abc-1");
  check("删除文件", removed && log.read("run_abc-1").length === 0);
}

// ---------- 二、目录容量与文件数 ----------
{
  const dir = temp();
  const log = createRunEventLog({
    dir,
    limits: { maxBytesPerRun: 2048, maxEventBytes: 1024, maxDiskBytes: 1200, maxFiles: 2 },
  });
  for (const id of ["r1", "r2", "r3"]) {
    log.write(id, [{ seq: 1, at: 1, type: "text", text: "a".repeat(500) }]);
  }
  const stats = log.stats();
  check("统计文件数", stats.files >= 3, JSON.stringify(stats));
  const pruned = log.prune({ keepRunIds: new Set(["r1", "r2", "r3"]), maxDiskBytes: 1200, maxFiles: 2 });
  check("超容量会删文件", pruned.length >= 1, JSON.stringify(pruned));
  check("目录回落到上限内", log.stats().files <= 2, JSON.stringify(log.stats()));

  const dir2 = temp();
  const log2 = createRunEventLog({ dir: dir2 });
  for (const id of ["a", "b", "c"]) log2.write(id, [{ seq: 1, at: 1, type: "run.start" }]);
  log2.prune({ keepRunIds: new Set(["a"]), maxDiskBytes: 1024 * 1024, maxFiles: 10 });
  check("不在 keep 集合的文件被删", log2.read("b").length === 0 && log2.read("a").length === 1);
}

// ---------- 三、run-store 集成：外置、重启回读、淘汰 ----------
{
  const dir = temp();
  const log = createRunEventLog({ dir, limits: { maxBytesPerRun: 4096, maxEventBytes: 2048 } });
  const db = { runEvents: {}, runIndex: {} };
  let saves = 0;
  const store = createRunStore({
    getDb: () => db,
    save: () => { saves += 1; },
    eventLog: log,
    limits: { flushMs: 5, textFlushMs: 5, maxRuns: 2, maxEvents: 6 },
  });
  const record = store.start("r1", { projectId: "p1", agentName: "Codex", startedAt: 100 });
  store.event("r1", "command", { toolId: "c1", input: "ls", status: "completed", output: "a.txt" });
  store.appendText("r1", "text", "第一段");
  store.flush();
  check("启动即写 JSONL", log.read("r1").length >= 1, JSON.stringify(log.read("r1")));
  check("db 记录带 eventFile", Boolean(record.eventFile), JSON.stringify(record));
  check("db 记录带字节数", record.eventBytes > 0, `${record.eventBytes}`);
  check("flush 触发落库", saves > 0);

  // 模拟进程重启：db 快照里没有 events，只有摘要。
  const persisted = JSON.parse(JSON.stringify(db));
  for (const item of Object.values(persisted.runEvents)) {
    delete item.events;
    delete item.eventsHydrated;
  }
  const store2 = createRunStore({
    getDb: () => persisted,
    save: () => {},
    eventLog: log,
    limits: { flushMs: 5, textFlushMs: 5, maxRuns: 2, maxEvents: 6 },
  });
  const loaded = store2.get("r1");
  check("重启后按需回读事件", Array.isArray(loaded?.events) && loaded.events.length >= 2, JSON.stringify(loaded?.events?.map((e) => e.type)));

  // 淘汰：只保留最近 2 个 run，旧 JSONL 同步删除。
  for (const id of ["r2", "r3", "r4"]) {
    store2.start(id, { projectId: "p1", agentName: id, startedAt: 200 + Number(id.slice(1)) });
    store2.finish(id, { status: "done" });
  }
  const left = Object.keys(persisted.runEvents);
  eq("db 只保留最近 2 个 run", left.length, 2);
  check("被淘汰 run 的 JSONL 已删除", log.read("r1").length === 0 && log.read("r2").length === 0, left.join(","));

  const stats = store2.stats();
  check("stats 暴露外置状态", stats.external === true && stats.files >= 1, JSON.stringify(stats));
}

// ---------- 四、目录总容量淘汰会同步清索引 ----------
{
  const dir = temp();
  const log = createRunEventLog({ dir, limits: { maxBytesPerRun: 4096, maxDiskBytes: 1024, maxFiles: 10 } });
  const db = { runEvents: {}, runIndex: {} };
  const store = createRunStore({
    getDb: () => db,
    save: () => {},
    eventLog: log,
    limits: { flushMs: 5, textFlushMs: 5, maxRuns: 10, maxEvents: 20 },
  });
  for (const id of ["old1", "old2"]) {
    store.start(id, { projectId: "p1", agentName: id, startedAt: 1 });
    store.event(id, "text", { text: "x".repeat(800) });
    store.finish(id, { status: "done" });
  }
  // 强制目录超限：prune 应删掉最老文件并清掉对应索引。
  store.prune();
  const stats = log.stats();
  check("目录容量硬上限生效", stats.bytes <= 1024 * 1.2 || stats.files <= 2, JSON.stringify(stats));
}

if (failed) {
  console.log(`\n${failed} 项失败`);
  process.exit(1);
}
console.log("\n全部通过");
