// 自检：node app/tools/usage-test.mjs
// 覆盖用量统计的常见情形，任何一条不符合预期就以非 0 退出。

import { aggregateUsage, formatUsageReport, DEFAULT_PRICE } from "../usage.mjs";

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

// 用本地日历造时间戳，分天结果不受机器时区影响。
const t = (day, hour = 10) => new Date(2026, 11, day, hour).getTime();
const M = 1_000_000;

// 运行卡消息的简写。
function run(author, at, usage, extra = {}) {
  return { id: `m_${Math.random().toString(36).slice(2, 8)}`, kind: "run", role: "assistant", author, at, ...(usage ? { usage } : {}), ...extra };
}

// 1. 空输入
{
  const r = aggregateUsage([]);
  eq("空数组：总计", r.total, { turns: 0, used: 0, size: 0, cost: 0 });
  eq("空数组：分组都为空", [r.byProject.length, r.byAgent.length, r.byModel.length, r.byDay.length], [0, 0, 0, 0]);
  eq("空数组：覆盖为 0", [r.covered.withUsage, r.covered.withoutUsage], [0, 0]);
  eq("undefined 输入不炸", aggregateUsage(undefined).total.turns, 0);
  eq("项目没有 messages 不炸", aggregateUsage([{ id: "p1" }, null]).total.turns, 0);
  const text = formatUsageReport(aggregateUsage([]));
  check("空数组：报告提示暂无数据", text.includes("（暂无数据）"), text);
}

// 2. 单项目多消息：人话不计入，project.usage.turns 不参与累加
{
  const project = {
    id: "p1",
    name: "论文项目",
    usage: { used: 999, size: 999, turns: 99 },
    messages: [
      { kind: "text", role: "human", author: "我", at: t(1), text: "开始" },
      run("Codex", t(1), { used: 1000, size: 200000, at: t(1) }),
      run("Codex", t(2), { used: 3000, size: 200000, at: t(2) }),
      run("Codex", t(2, 15), { used: 6000, size: 200000, at: t(2, 15) }),
    ],
  };
  const r = aggregateUsage([project], { price: null });
  eq("单项目：轮数按消息数", r.total.turns, 3);
  eq("单项目：used/size 合计", [r.total.used, r.total.size], [10000, 600000]);
  eq("单项目：byProject", r.byProject, [{ projectId: "p1", projectName: "论文项目", turns: 3, used: 10000, size: 600000, cost: null }]);
  eq("单项目：byDay 升序且按天合并", r.byDay.map((d) => [d.day, d.turns, d.used]), [["2026-12-01", 1, 1000], ["2026-12-02", 2, 9000]]);
}

// 3. 多 Agent、多项目：按用量降序
{
  const projects = [
    { id: "a", name: "A", messages: [run("Codex", t(3), { used: 2 * M, size: 0 }), run("Claude", t(3), { used: 5 * M, size: 0 })] },
    { id: "b", name: "B", messages: [run("Codex", t(4), { used: 4 * M, size: 0 }), run("DeepSeek", t(4), { used: M, size: 0 })] },
  ];
  const r = aggregateUsage(projects, { price: { default: 10 } });
  eq("多 Agent：排序与合计", r.byAgent.map((a) => [a.agentName, a.turns, a.used]), [["Codex", 2, 6 * M], ["Claude", 1, 5 * M], ["DeepSeek", 1, M]]);
  eq("多 Agent：按 default 估成本", r.byAgent.map((a) => a.cost), [60, 50, 10]);
  eq("多项目：排序", r.byProject.map((p) => [p.projectId, p.used]), [["a", 7 * M], ["b", 5 * M]]);
  eq("多项目：总成本", r.total.cost, 120);
  eq("多 Agent：没标模型归到未标注", r.byModel.map((row) => [row.model, row.turns]), [["未标注模型", 4]]);
}

// 3.1 按模型分组：同模型合并，没标模型的单独一档
{
  const msgs = [
    run("A", t(3), { used: 2 * M, size: 0 }, { model: "gpt-5" }),
    run("B", t(3), { used: 3 * M, size: 0 }, { model: "gpt-5" }),
    run("B", t(3), { used: M, size: 0 }),
  ];
  const r = aggregateUsage([{ id: "m", name: "M", messages: msgs }], { price: { "gpt-5": 10, default: 1 } });
  eq("按模型：合并与排序", r.byModel.map((row) => [row.model, row.turns, row.used]), [["gpt-5", 2, 5 * M], ["未标注模型", 1, M]]);
  eq("按模型：各自算成本", r.byModel.map((row) => row.cost), [50, 1]);
  check("按模型：报告里有模型段", formatUsageReport(r).includes("前 5 个模型"), formatUsageReport(r).slice(0, 120));
}

// 4. 时间过滤：from/to 闭区间
{
  const project = {
    id: "p", name: "P",
    messages: [
      run("X", t(1), { used: 1, size: 1 }),
      run("X", t(2), { used: 10, size: 1 }),
      run("X", t(3), { used: 100, size: 1 }),
      run("X", t(4), { used: 1000, size: 1 }),
    ],
  };
  eq("时间过滤：from/to 含边界", aggregateUsage([project], { from: t(2), to: t(3) }).total.used, 110);
  eq("时间过滤：只给 from", aggregateUsage([project], { from: t(3) }).total.used, 1100);
  eq("时间过滤：只给 to", aggregateUsage([project], { to: t(1) }).total.used, 1);
  eq("时间过滤：区间外为空", aggregateUsage([project], { from: t(10) }).total.turns, 0);
  eq("时间过滤：接受 Date 对象", aggregateUsage([project], { from: new Date(t(4)) }).total.used, 1000);
  // 消息没有 at 时退回 usage.at
  const fallback = { id: "q", messages: [{ kind: "run", author: "Y", usage: { used: 5, size: 5, at: t(2) } }] };
  eq("时间过滤：退回 usage.at", aggregateUsage([fallback], { from: t(2), to: t(2) }).total.used, 5);
}

// 5. 缺字段：没有 usage、usage 数字不全、没署名、没时间
{
  const project = {
    id: "p", name: "P",
    messages: [
      run("Codex", t(5), null), // 运行卡但没 usage
      run("Codex", t(5), { size: 1000 }), // 缺 used
      run("Codex", t(5), { used: "abc", size: null }), // 非数字
      run("", t(5), { used: 50, size: 100 }), // 没署名
      { kind: "run", author: "Codex", usage: { used: 7, size: 7 } }, // 没时间
      { kind: "text", role: "assistant", author: "Codex", at: t(5), text: "普通回复" }, // 不计入覆盖率
    ],
  };
  const r = aggregateUsage([project]);
  eq("缺字段：轮数只算带 usage 的", r.total.turns, 4);
  eq("缺字段：缺失按 0 计", [r.total.used, r.total.size], [57, 1107]);
  eq("缺字段：covered", [r.covered.withUsage, r.covered.withoutUsage, r.covered.missingNumbers, r.covered.noTime], [4, 1, 2, 1]);
  check("缺字段：没署名归到（未署名）", r.byAgent.some((a) => a.agentName === "（未署名）" && a.used === 50));
  eq("缺字段：没时间的不进 byDay", r.byDay.map((d) => [d.day, d.turns]), [["2026-12-05", 3]]);
  eq("缺字段：设了区间时排除没时间的", aggregateUsage([project], { from: 0 }).total.turns, 3);
}

// 6. 价目表缺失：cost 是 null，不是 0
{
  const project = { id: "p", messages: [run("Codex", t(6), { used: M, size: M }, { model: "gpt-5" })] };
  for (const [label, price] of [["null", null], ["空对象", {}], ["全是无效值", { "gpt-5": "贵", default: -1 }]]) {
    const r = aggregateUsage([project], { price });
    eq(`无价目（${label}）：总成本 null`, r.total.cost, null);
    eq(`无价目（${label}）：分组成本 null`, [r.byProject[0].cost, r.byAgent[0].cost, r.byDay[0].cost], [null, null, null]);
    eq(`无价目（${label}）：来源标记 none`, r.price.source, "none");
  }
  const r = aggregateUsage([project], { price: null });
  eq("无价目：unpriced 计数", r.covered.unpriced, 1);
  eq("无价目：不报未知模型", r.unknownModels, []);
  eq("无价目：空数据总成本也是 null", aggregateUsage([], { price: null }).total.cost, null);
  const text = formatUsageReport(r);
  check("无价目：报告写无法估算", text.includes("无法估算") && text.includes("没有价目表"), text);
}

// 7. 未知模型
{
  const project = {
    id: "p", name: "P",
    messages: [
      run("Codex", t(7), { used: M, size: 0 }, { model: "gpt-5" }),
      run("Codex", t(7), { used: M, size: 0 }, { model: "mystery-x" }),
      run("Codex", t(7), { used: M, size: 0 }, { model: "mystery-x" }),
      run("Codex", t(7), { used: M, size: 0 }, { model: "zeta-1" }),
      run("Codex", t(7), { used: M, size: 0 }), // 没标模型
    ],
  };
  // 自定义价目：精确匹配，对不上用 default
  const custom = aggregateUsage([project], { price: { "gpt-5": 18, default: 10 } });
  eq("未知模型：列出且去重排序", custom.unknownModels, ["mystery-x", "zeta-1"]);
  eq("未知模型：用 default 估价", custom.total.cost, 18 + 10 * 4);
  eq("未知模型：没标模型单独计数", custom.covered.noModel, 1);
  eq("自定义价目：只做精确匹配", aggregateUsage([project], { price: { gpt: 18, default: 10 } }).unknownModels, ["gpt-5", "mystery-x", "zeta-1"]);
  // 自定义价目没有 default：对不上的不计入成本，但已知部分照算
  const partial = aggregateUsage([project], { price: { "gpt-5": 18 } });
  eq("无 default：只算能匹配的", partial.total.cost, 18);
  eq("无 default：unpriced 计数", partial.covered.unpriced, 4);
  const onlyUnknown = aggregateUsage([{ id: "q", messages: [run("Z", t(7), { used: M, size: 0 }, { model: "zeta-1" })] }], { price: { "gpt-5": 18 } });
  eq("无 default：全对不上时成本为 null", onlyUnknown.total.cost, null);
  // 默认价目表：按家族匹配
  const fam = aggregateUsage([{ id: "f", messages: [
    run("A", t(7), { used: M, size: 0 }, { model: "deepseek-v4.1-flash" }),
    run("B", t(7), { used: M, size: 0 }, { model: "claude-sonnet-4" }),
    run("C", t(7), { used: M, size: 0 }, { model: "gpt-5.1-codex" }),
    run("D", t(7), { used: M, size: 0 }, { model: "qwen-max" }),
  ] }]);
  eq("默认价目：家族匹配", fam.byAgent.map((a) => [a.agentName, a.cost]).sort(), [["A", DEFAULT_PRICE["deepseek-flash"]], ["B", DEFAULT_PRICE.claude], ["C", DEFAULT_PRICE.gpt], ["D", DEFAULT_PRICE.default]]);
  eq("默认价目：未知模型", fam.unknownModels, ["qwen-max"]);
  eq("默认价目：来源标记 default", fam.price.source, "default");
  check("结果注明是估算", fam.estimated === true && fam.note.includes("估算"));
  const text = formatUsageReport(custom);
  check("未知模型：报告里列出", text.includes("mystery-x、zeta-1"), text);
}

// 8. 报告：前 5 名 Agent、最近 7 天
{
  const messages = [];
  for (let i = 1; i <= 6; i += 1) messages.push(run(`Agent${i}`, t(i), { used: i * 1000, size: 100 }));
  messages.push(run("Agent6", t(9), { used: 1234567, size: 100 }));
  const r = aggregateUsage([{ id: "p", name: "P", messages }]);
  const text = formatUsageReport(r);
  console.log("\n----- 报告样例 -----");
  console.log(text);
  console.log("----- 报告结束 -----\n");
  check("报告：有总览", text.includes("总览：7 轮"));
  check("报告：千分位", text.includes("1,255,567"));
  check("报告：只列前 5 名", text.includes("5. Agent2") && !text.includes("Agent1："), text);
  check("报告：第一名是用量最多的", text.includes("1. Agent6"));
  const dayLines = text.split("\n").filter((line) => /^ {2}\d{4}-\d{2}-\d{2}/.test(line));
  eq("报告：最近 7 天按数据最后一天往前推", dayLines.map((line) => line.trim().slice(0, 10)), ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09"]);
  check("报告：空白日显示 —", dayLines[5].includes("—"));
  check("报告：注明估算", text.includes("估算"));
  const ranged = formatUsageReport(aggregateUsage([{ id: "p", messages }], { from: t(1), to: t(4) }));
  check("报告：有区间时以 to 为终点", ranged.includes("2026-12-04  1 轮") && !ranged.includes("2026-12-05"), ranged);
  check("报告：结果缺省也不炸", typeof formatUsageReport(undefined) === "string");
}

// 9. v2 口径：token 来自供应商，上下文只展示，不参与成本
{
  const v2run = (author, at, usage, extra = {}) => ({
    id: `v2_${Math.random().toString(36).slice(2, 8)}`,
    kind: "run",
    role: "assistant",
    author,
    at,
    usage: { schema: 2, ...usage },
    ...extra,
  });
  const price = { "gpt-5": { input: 10, output: 30, cached: 2 }, default: { input: 10, output: 30, cached: 2 } };
  const project = {
    id: "p_v2",
    name: "V2 项目",
    messages: [
      v2run("Codex", t(10), {
        context: { used: 5000, size: 200000 },
        tokens: { input: 1000, cached: 200, output: 300, total: 1300 },
      }, { model: "gpt-5" }),
      v2run("Codex", t(10, 11), {
        context: { used: 7000, size: 200000 },
        tokens: { input: 2000, output: 500, total: 2500 },
      }, { model: "gpt-5" }),
    ],
  };
  const r = aggregateUsage([project], { price });
  eq("v2：上下文按 used/size 累加", [r.total.used, r.total.size], [12000, 400000]);
  eq("v2：token 分项累加", r.total.tokens, { input: 3000, output: 800, cached: 200, reasoning: 0, total: 3800 });
  // 第一轮：(1000-200)*10 + 200*2 + 300*30 = 17,400；第二轮：2000*10 + 500*30 = 35,000
  eq("v2：成本按 token 分项算，缓存不重复计费", r.total.cost, 0.0524);
  eq("v2：按 Agent 也带 token", r.byAgent[0].tokens.total, 3800);
  eq("v2：价目来源 custom", r.price.source, "custom");

  // 只有上下文、没有 token：成本无法估算，但上下文照常展示。
  const unknown = v2run("OnlyContext", t(11), { context: { used: 100, size: 1000 } });
  const missing = aggregateUsage([{ id: "p_unknown", messages: [unknown] }], { price: { default: 10 } });
  eq("v2：没 token 时不补 0", missing.total.tokens, undefined);
  eq("v2：没 token 成本为 null", missing.total.cost, null);
  eq("v2：没 token 计数", missing.covered.tokensUnknown, 1);
  eq("v2：没 token 计入 unpriced", missing.covered.unpriced, 1);
  eq("v2：上下文仍然展示", missing.total.used, 100);
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
