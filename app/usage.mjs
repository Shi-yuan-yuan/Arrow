// 用量与成本统计：纯逻辑，零依赖，不读写任何文件，也不碰 server.mjs 的内存状态。
//
// 数据来源（形状见 server.mjs）：
//   project = { id, name, messages: [...], usage?: { used, size, at, turns } }
//   message = { author, at, kind, model?, usage?: LegacyUsage | UsageV2 }
//   LegacyUsage = { used, size, cost?, at }
//   UsageV2 = { schema: 2, context: { used, size }, tokens: { input, output, cached, reasoning, total, source }, cost? }
// 只统计消息上的 usage。project.usage.turns 是历史累加值，可能缺，不拿来算。
//
// 口径说明（重要）：
//   - used / size 是 Agent 上报的「上下文占用 / 上下文窗口」，不是账单上的计费 token。
//     旧数据（没有 tokens）继续按 used 估成本，并在报告里标明；新数据只按 tokens 估成本。
//   - 价目表支持综合单价（数字）和分项单价（{ input, output, cached }），单位「元 / 百万 token」。
//   - Agent 自己上报的 usage.cost 可能是美元等其他币种（ACP 是 { amount, currency }），
//     这里不混进估算，只按价目表算。

import {
  normalizePriceTable as normalizeV2Price,
  priceFor as priceForV2,
  costOfTokens,
  tokensTotal,
  usageFromMessage,
} from "./lib/usage-ledger.mjs";

/** 成本说明，结果和报告里都会带上，提醒这是估算。 */
export const COST_NOTE = "成本为按价目表估算的参考值（元），不是账单金额；新数据按供应商 token 估算，旧数据按上下文占用估算。";

/**
 * 默认价目表：元 / 百万 token，综合单价，粗略估算用（不是官方报价）。
 * 用默认表时除了精确匹配，还会按模型家族匹配（见 familyKey）；
 * 调用方自己传 price 时只做精确匹配，匹配不到才用 price.default。
 */
export const DEFAULT_PRICE = Object.freeze({
  "deepseek-flash": 2,
  gpt: 20,
  claude: 25,
  default: 10,
});

const MILLION = 1_000_000;
const UNKNOWN_AGENT = "（未署名）";

// 只认有限数字；null、字符串、NaN 都当缺失。
function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// from/to 允许传数字或 Date，其余一律当没传。
function toMs(value) {
  if (value instanceof Date) return num(value.getTime());
  return num(value);
}

// 浮点累加会出现 0.30000000000000004，金额统一保留 6 位小数。
function roundCost(value) {
  return value === null ? null : Math.round(value * MILLION) / MILLION;
}

// 本地时区的日期 YYYY-MM-DD（服务跑在哪台机器上就按哪台机器的时区分天）。
export function dayOf(ms) {
  const date = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// 默认价目表的家族匹配：deepseek-v4.1-flash → deepseek-flash，gpt-5.1 → gpt，claude-sonnet-4 → claude。
function familyKey(model) {
  const name = model.toLowerCase();
  if (name.startsWith("deepseek") && name.includes("flash")) return "deepseek-flash";
  if (name.startsWith("gpt")) return "gpt";
  if (name.startsWith("claude")) return "claude";
  return null;
}

// 整理价目表：只保留非负数字的条目。返回 null 表示「没有任何价目」。
function normalizePrice(price) {
  if (!price || typeof price !== "object") return null;
  const table = {};
  for (const [key, value] of Object.entries(price)) {
    const rate = num(value);
    if (rate !== null && rate >= 0) table[key] = rate;
  }
  return Object.keys(table).length ? table : null;
}

// 给一条消息找单价。known=false 表示模型名没对上（用了 default，或者连 default 也没有）。
function rateFor(model, table, useFamily) {
  if (!table) return { rate: null, known: false };
  if (model && model !== "default" && Object.hasOwn(table, model)) return { rate: table[model], known: true };
  if (model && useFamily) {
    const family = familyKey(model);
    if (family && Object.hasOwn(table, family)) return { rate: table[family], known: true };
  }
  return { rate: Object.hasOwn(table, "default") ? table.default : null, known: false };
}

function emptyBucket() {
  return { turns: 0, used: 0, size: 0, cost: null };
}

function addTo(bucket, row) {
  bucket.turns += 1;
  bucket.used += row.used;
  bucket.size += row.size;
  // 只有 v2 数据才带 tokens；旧数据不凭空补 0，避免看起来像「上报了但为 0」。
  if (row.tokens) {
    bucket.tokens ??= { input: 0, output: 0, cached: 0, reasoning: 0, total: 0 };
    for (const key of ["input", "output", "cached", "reasoning", "total"]) {
      bucket.tokens[key] += num(row.tokens[key]) ?? 0;
    }
  }
  // 只要有一条能估价就开始累加；一条都估不了时保持 null，不假装是 0 元。
  if (row.cost !== null) bucket.cost = (bucket.cost ?? 0) + row.cost;
}

function finishBucket(bucket) {
  return { ...bucket, cost: roundCost(bucket.cost) };
}

// 排序：用量多的在前，同用量按轮数，再按名字，保证输出稳定。
function byUsedDesc(nameKey) {
  return (a, b) => b.used - a.used || b.turns - a.turns || String(a[nameKey]).localeCompare(String(b[nameKey]));
}

/**
 * 汇总用量与成本。
 * @param {Array} projects 项目数组（每个项目带 messages）
 * @param {{ from?: number, to?: number, price?: object|null }} [options]
 *   from/to：毫秒时间戳，闭区间，可省略；
 *   price：每百万 token 单价表（元），如 { "gpt-5": 18, default: 10 }。
 *          省略（undefined）时用 DEFAULT_PRICE；传 null 或 {} 表示没有价目，cost 一律为 null。
 */
export function aggregateUsage(projects, options = {}) {
  const from = toMs(options?.from);
  const to = toMs(options?.to);
  const usingDefault = options?.price === undefined;
  const rawPrice = usingDefault ? DEFAULT_PRICE : options.price;
  const table = normalizePrice(rawPrice);
  // v2 价目支持 { input, output, cached }，和旧的一维表共用同一份配置。
  const v2Table = normalizeV2Price(rawPrice);
  const hasAnyPrice = Boolean(table || v2Table);

  const total = emptyBucket();
  const covered = {
    withUsage: 0, // 带 usage 的消息（= total.turns）
    withoutUsage: 0, // 运行卡（kind=run）但没有 usage 的消息
    missingNumbers: 0, // 带 usage 但 used 或 size 缺失、按 0 计的
    noTime: 0, // 没有时间戳的：设了 from/to 时被排除，没设时计入总数但不进 byDay
    noModel: 0, // 带 usage 但没标模型名的（成本按 default 估）
    unpriced: 0, // 带 usage 但找不到任何单价、没算进成本的
    tokensUnknown: 0, // v2 数据但供应商没上报 token 的
  };
  const projectMap = new Map();
  const agentMap = new Map();
  const modelMap = new Map();
  const dayMap = new Map();
  const unknownModels = new Set();

  // 一条 row 同时进总计和四个分组，避免 v2 / legacy 两条分支各写一遍。
  const recordRow = (row, meta) => {
    covered.withUsage += 1;
    addTo(total, row);
    if (!projectMap.has(meta.projectId)) projectMap.set(meta.projectId, { projectId: meta.projectId, projectName: meta.projectName, ...emptyBucket() });
    addTo(projectMap.get(meta.projectId), row);
    if (!agentMap.has(meta.agentName)) agentMap.set(meta.agentName, { agentName: meta.agentName, ...emptyBucket() });
    addTo(agentMap.get(meta.agentName), row);
    // 按模型分一次：用户要能回答「钱花在哪个模型上」，没标模型的单独一档。
    const modelName = meta.model || "未标注模型";
    if (!modelMap.has(modelName)) modelMap.set(modelName, { model: modelName, ...emptyBucket() });
    addTo(modelMap.get(modelName), row);
    if (meta.at !== null) {
      const day = dayOf(meta.at);
      if (!dayMap.has(day)) dayMap.set(day, { day, ...emptyBucket() });
      addTo(dayMap.get(day), row);
    }
  };

  for (const project of Array.isArray(projects) ? projects : []) {
    if (!project || typeof project !== "object") continue;
    const projectId = String(project.id ?? "");
    const projectName = String(project.name ?? project.id ?? "");

    for (const message of Array.isArray(project.messages) ? project.messages : []) {
      if (!message || typeof message !== "object") continue;
      const usage = message.usage && typeof message.usage === "object" ? message.usage : null;
      // 只有运行卡或确实带了 usage 的消息才算「本该有用量」，人说的话不计入覆盖率。
      if (!usage && message.kind !== "run") continue;

      const at = num(message.at) ?? num(usage?.at);
      if (at === null) {
        covered.noTime += 1;
        if (from !== null || to !== null) continue;
      } else if ((from !== null && at < from) || (to !== null && at > to)) {
        continue;
      }

      if (!usage) {
        covered.withoutUsage += 1;
        continue;
      }

      const agentName = String(message.author ?? "").trim() || UNKNOWN_AGENT;
      const rawModel = typeof message.model === "string" ? message.model : typeof usage.model === "string" ? usage.model : "";
      const model = rawModel.trim();
      if (!model) covered.noModel += 1;

      // v2：供应商 token 才是计费口径；上下文只作为 used/size 展示，不参与成本。
      const parsed = usageFromMessage(message);
      if (parsed.v2) {
        const v2 = parsed.usage;
        const used = num(v2?.context?.used);
        const size = num(v2?.context?.size);
        const totalTokens = tokensTotal(v2);
        if (used === null && size === null && totalTokens === null) covered.missingNumbers += 1;

        const { rate, known } = priceForV2(model, v2Table, { useFamily: usingDefault });
        if (model && !known && v2Table) unknownModels.add(model);
        const cost = costOfTokens(v2, rate);
        if (cost === null) covered.unpriced += 1;
        if (!v2?.tokens || v2.tokens.source === "unknown") covered.tokensUnknown += 1;

        const tokenRow = v2?.tokens && v2.tokens.source !== "unknown"
          ? {
              input: num(v2.tokens.input) ?? 0,
              output: num(v2.tokens.output) ?? 0,
              cached: num(v2.tokens.cached) ?? 0,
              reasoning: num(v2.tokens.reasoning) ?? 0,
              total: totalTokens ?? 0,
            }
          : null;
        const row = {
          used: used ?? 0,
          size: size ?? 0,
          cost,
          ...(tokenRow ? { tokens: tokenRow } : {}),
        };
        recordRow(row, { projectId, projectName, agentName, model, at });
        continue;
      }

      // legacy：没有 tokens 的旧数据，继续按上下文占用估成本，并在覆盖率里标出来。
      const used = num(usage.used);
      const size = num(usage.size);
      if (used === null || size === null) covered.missingNumbers += 1;

      const { rate, known } = rateFor(model, table, usingDefault);
      if (model && !known && table) unknownModels.add(model);
      if (rate === null) covered.unpriced += 1;

      const row = {
        used: used ?? 0,
        size: size ?? 0,
        cost: rate === null ? null : ((used ?? 0) / MILLION) * rate,
      };
      recordRow(row, { projectId, projectName, agentName, model, at });
    }
  }

  // 有价目但一条数据都没有：花费确实是 0；没有价目才是「无法估算」的 null。
  const totalOut = finishBucket(total);
  if (totalOut.turns === 0 && hasAnyPrice) totalOut.cost = 0;

  return {
    total: totalOut,
    byProject: [...projectMap.values()].map(finishBucket).sort(byUsedDesc("projectName")),
    byAgent: [...agentMap.values()].map(finishBucket).sort(byUsedDesc("agentName")),
    byModel: [...modelMap.values()].map(finishBucket).sort(byUsedDesc("model")),
    byDay: [...dayMap.values()].map(finishBucket).sort((a, b) => a.day.localeCompare(b.day)),
    covered,
    unknownModels: [...unknownModels].sort(),
    range: { from, to },
    price: { source: hasAnyPrice ? (usingDefault ? "default" : "custom") : "none", unit: "元/百万token" },
    estimated: true,
    note: COST_NOTE,
  };
}

// ---------- 给人看的文本 ----------

function fmtInt(value) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function fmtCost(value) {
  if (value === null || value === undefined) return "无法估算";
  return `约 ¥${value > 0 && value < 0.01 ? value.toFixed(4) : value.toFixed(2)}`;
}

// 日期串前后挪 n 天（按本地日历走，取中午避开夏令时那天不是 24 小时的问题）。
function shiftDay(day, delta) {
  const [y, m, d] = day.split("-").map(Number);
  return dayOf(new Date(y, m - 1, d + delta, 12).getTime());
}

/**
 * 生成中文多行报告：总览 + 前 5 名 Agent + 最近 7 天。
 * 「最近 7 天」以 to（若有）或数据里最晚的一天为终点，不读当前时间，同样输入同样输出。
 */
export function formatUsageReport(result) {
  const r = result ?? aggregateUsage([]);
  const total = r.total ?? emptyBucket();
  const covered = r.covered ?? {};
  const from = num(r.range?.from);
  const to = num(r.range?.to);
  const lines = [];

  const rangeText = from === null && to === null
    ? "全部时间"
    : `${from === null ? "最早" : dayOf(from)} ~ ${to === null ? "最新" : dayOf(to)}`;

  lines.push("【用量与成本统计】（成本为估算）");
  lines.push(`范围：${rangeText}`);
  lines.push(`总览：${total.turns} 轮，上下文占用 ${fmtInt(total.used)} / 窗口合计 ${fmtInt(total.size)}，成本 ${fmtCost(total.cost)}`);
  if (total.tokens) {
    lines.push(`计费 token：输入 ${fmtInt(total.tokens.input)}，输出 ${fmtInt(total.tokens.output)}，缓存 ${fmtInt(total.tokens.cached)}，总计 ${fmtInt(total.tokens.total)}`);
  }
  lines.push(
    `覆盖：带用量 ${covered.withUsage ?? 0} 条，运行卡缺用量 ${covered.withoutUsage ?? 0} 条` +
      (covered.missingNumbers ? `，用量数字不全 ${covered.missingNumbers} 条（按 0 计）` : "") +
      (covered.noTime ? `，无时间戳 ${covered.noTime} 条` : "") +
      (covered.tokensUnknown ? `，未上报计费 token ${covered.tokensUnknown} 条（只展示上下文）` : ""),
  );
  if (r.price?.source === "none") lines.push("价目：没有价目表，成本不估算");
  else if (r.price?.source === "custom") lines.push("价目：自定义价目表（元/百万 token）");
  else lines.push("价目：内置默认价目表（元/百万 token）");
  if (r.unknownModels?.length) lines.push(`未匹配价目的模型：${r.unknownModels.join("、")}`);
  if (covered.noModel) lines.push(`未标注模型：${covered.noModel} 条`);
  if (covered.unpriced) lines.push(`无单价、未计入成本：${covered.unpriced} 条`);

  lines.push("");
  lines.push("前 5 名 Agent（按用量）：");
  const agents = (r.byAgent ?? []).slice(0, 5);
  if (!agents.length) lines.push("  （暂无数据）");
  agents.forEach((agent, index) => {
    lines.push(
      `  ${index + 1}. ${agent.agentName}：${agent.turns} 轮，上下文 ${fmtInt(agent.used)}，` +
        (agent.tokens ? `token ${fmtInt(agent.tokens.total)}，` : "") +
        `${fmtCost(agent.cost)}`,
    );
  });

  lines.push("");
  lines.push("前 5 个模型（按用量）：");
  const models = (r.byModel ?? []).slice(0, 5);
  if (!models.length) lines.push("  （暂无数据）");
  models.forEach((model, index) => {
    lines.push(
      `  ${index + 1}. ${model.model}：${model.turns} 轮，上下文 ${fmtInt(model.used)}，` +
        (model.tokens ? `token ${fmtInt(model.tokens.total)}，` : "") +
        `${fmtCost(model.cost)}`,
    );
  });

  lines.push("");
  lines.push("最近 7 天：");
  const days = r.byDay ?? [];
  const end = to !== null ? dayOf(to) : days.at(-1)?.day;
  if (!end) {
    lines.push("  （暂无数据）");
  } else {
    const map = new Map(days.map((item) => [item.day, item]));
    for (let offset = -6; offset <= 0; offset += 1) {
      const day = shiftDay(end, offset);
      const item = map.get(day);
      lines.push(item
        ? `  ${day}  ${item.turns} 轮，${fmtInt(item.used)} token，${fmtCost(item.cost)}`
        : `  ${day}  —`);
    }
  }

  lines.push("");
  lines.push(`注：${r.note ?? COST_NOTE}`);
  return lines.join("\n");
}
