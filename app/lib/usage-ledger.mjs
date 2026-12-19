// 用量归一化与成本估算：纯函数，零依赖，不读写文件。
//
// 口径（重要）：
//   context = Agent 上报的「上下文占用 / 上下文窗口」，只用于展示，不参与成本估算；
//   tokens  = 供应商上报的计费 token（输入/输出/缓存/推理），没有就是 unknown，绝不写 0；
//   cost    = 优先用供应商上报值，否则按价目表估算，并显式标注 estimated。

const MILLION = 1_000_000;

export const TOKEN_NOTE = "token 来自供应商上报；未上报时显示 unknown，不按 0 计，也不拿上下文占用冒充计费 token。";

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function firstNum(...values) {
  for (const value of values) {
    const parsed = num(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function roundCost(value) {
  return value === null ? null : Math.round(value * MILLION) / MILLION;
}

/** 模型家族匹配，和 usage.mjs 保持同一套规则。 */
export function familyKey(model) {
  const name = String(model ?? "").toLowerCase();
  if (name.startsWith("deepseek") && name.includes("flash")) return "deepseek-flash";
  if (name.startsWith("gpt")) return "gpt";
  if (name.startsWith("claude")) return "claude";
  return null;
}

function tokenBlock(input, output, cached, reasoning, total, source) {
  const known = [input, output, cached, reasoning, total].some((value) => value !== null);
  const finalTotal = total ?? (input !== null || output !== null ? (input ?? 0) + (output ?? 0) : null);
  return {
    input,
    output,
    cached,
    reasoning,
    total: finalTotal,
    source: known ? source || "provider" : "unknown",
  };
}

/**
 * 把一条供应商/ACP/远端上报的用量归一化成 v2 形状。
 * 支持：
 *   ACP:    { used, size, cost:{amount,currency} }
 *   Codex:  { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens }
 *   OpenAI: { prompt_tokens, completion_tokens, total_tokens }
 *   远端:   { tokens: 2000 } 或 { usage: {...} }
 */
export function normalizeUsage(raw, options = {}) {
  if (!raw || typeof raw !== "object") return null;
  const nested = raw.tokens && typeof raw.tokens === "object" ? raw.tokens : {};
  const inner = raw.usage && typeof raw.usage === "object" ? raw.usage : {};
  const contextRaw = raw.context && typeof raw.context === "object" ? raw.context : raw;

  const used = firstNum(contextRaw.used, raw.used);
  const size = firstNum(contextRaw.size, raw.size);
  const at = firstNum(options.at, raw.at, raw.context?.at);

  const input = firstNum(
    raw.input,
    raw.inputTokens,
    raw.input_tokens,
    raw.promptTokens,
    raw.prompt_tokens,
    nested.input,
    nested.inputTokens,
    nested.input_tokens,
    inner.input_tokens,
    inner.inputTokens,
    inner.prompt_tokens,
  );
  const output = firstNum(
    raw.output,
    raw.outputTokens,
    raw.output_tokens,
    raw.completionTokens,
    raw.completion_tokens,
    nested.output,
    nested.outputTokens,
    nested.output_tokens,
    inner.output_tokens,
    inner.outputTokens,
    inner.completion_tokens,
  );
  const cached = firstNum(
    raw.cached,
    raw.cachedInputTokens,
    raw.cachedTokens,
    raw.cached_tokens,
    raw.cached_input_tokens,
    nested.cached,
    nested.cachedInputTokens,
    nested.cached_input_tokens,
    inner.cached_input_tokens,
  );
  const reasoning = firstNum(
    raw.reasoning,
    raw.reasoningTokens,
    raw.reasoning_output_tokens,
    nested.reasoning,
    inner.reasoning_output_tokens,
  );
  // 远端可能只回一个 tokens 数字。
  const remoteTotal = typeof raw.tokens === "number" ? num(raw.tokens) : null;
  const total = firstNum(
    raw.total,
    raw.totalTokens,
    raw.total_tokens,
    nested.total,
    nested.total_tokens,
    inner.total_tokens,
    remoteTotal,
  );

  const tokens = tokenBlock(
    input,
    output,
    cached,
    reasoning,
    total,
    String(nested.source ?? raw.tokenSource ?? raw.source ?? ""),
  );

  let cost = null;
  if (raw.cost && typeof raw.cost === "object") {
    const amount = num(raw.cost.amount);
    if (amount !== null) {
      cost = {
        amount,
        currency: String(raw.cost.currency ?? "USD").slice(0, 8),
        estimated: raw.cost.estimated !== false,
        source: String(raw.cost.source ?? "provider"),
      };
    }
  } else if (num(raw.cost) !== null) {
    cost = { amount: num(raw.cost), currency: "USD", estimated: true, source: "provider" };
  }

  if (used === null && size === null && tokens.source === "unknown" && !cost) return null;

  return {
    schema: 2,
    provider: String(options.provider ?? raw.provider ?? "").slice(0, 60),
    model: String(options.model ?? raw.model ?? "").slice(0, 80),
    context: used === null && size === null ? null : { used, size, at },
    tokens,
    cost,
    legacy: used === null && size === null ? null : { used, size },
    at,
  };
}

function addTokenField(previous, next) {
  const a = num(previous);
  const b = num(next);
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

/**
 * 合并同一轮内的多次用量：context 取最后一次，tokens 累加（供应商每轮上报的是增量）。
 * 不修改入参。
 */
export function mergeUsage(previous, next) {
  if (!previous) return next ?? null;
  if (!next) return previous;
  const prevTokens = previous.tokens ?? null;
  const nextTokens = next.tokens ?? null;
  let tokens = prevTokens;
  if (nextTokens && nextTokens.source !== "unknown") {
    tokens = {
      input: addTokenField(prevTokens?.input, nextTokens.input),
      output: addTokenField(prevTokens?.output, nextTokens.output),
      cached: addTokenField(prevTokens?.cached, nextTokens.cached),
      reasoning: addTokenField(prevTokens?.reasoning, nextTokens.reasoning),
      total: addTokenField(prevTokens?.total, nextTokens.total),
      source: "provider",
    };
    if (tokens.total === null && (tokens.input !== null || tokens.output !== null)) {
      tokens.total = (tokens.input ?? 0) + (tokens.output ?? 0);
    }
  } else if (!tokens && nextTokens) {
    tokens = nextTokens;
  }

  const context = next.context ?? previous.context ?? null;
  const legacy = context ? { used: context.used ?? null, size: context.size ?? null } : previous.legacy ?? null;
  return {
    ...previous,
    ...next,
    schema: 2,
    context,
    tokens,
    legacy,
    cost: next.cost ?? previous.cost ?? null,
  };
}

/** 计费 token 总数：优先 total，其次 input + output。 */
export function tokensTotal(usage) {
  if (!usage) return null;
  const total = num(usage.tokens?.total);
  if (total !== null) return total;
  const input = num(usage.tokens?.input);
  const output = num(usage.tokens?.output);
  if (input === null && output === null) return null;
  return (input ?? 0) + (output ?? 0);
}

/** 是否真的有供应商 token（unknown 不算）。 */
export function hasTokenData(usage) {
  return Boolean(usage?.tokens && usage.tokens.source !== "unknown" && tokensTotal(usage) !== null);
}

function nonNegative(value) {
  const parsed = num(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

/** 价目：数字 = 综合单价；对象 = 分项单价（元/百万 token）。 */
export function normalizeRate(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return { input: value, output: value, cached: value, blended: value };
  }
  if (!value || typeof value !== "object") return null;
  const input = nonNegative(value.input);
  const output = nonNegative(value.output);
  const cached = nonNegative(value.cached);
  const blended = nonNegative(value.blended) ?? input ?? output;
  if (input === null && output === null && cached === null && blended === null) return null;
  return {
    input: input ?? blended,
    output: output ?? blended,
    cached: cached ?? input ?? blended,
    blended: blended ?? ((input ?? 0) + (output ?? 0)) / 2,
  };
}

export function normalizePriceTable(price) {
  if (!price || typeof price !== "object") return null;
  const table = {};
  for (const [key, value] of Object.entries(price)) {
    const rate = normalizeRate(value);
    if (rate) table[key] = rate;
  }
  return Object.keys(table).length ? table : null;
}

/** 找模型单价：精确 → 家族 → default。known=false 表示用了 default。 */
export function priceFor(model, table, options = {}) {
  if (!table) return { rate: null, known: false };
  const name = String(model ?? "");
  if (name && name !== "default" && Object.hasOwn(table, name)) return { rate: table[name], known: true };
  if (name && options.useFamily) {
    const family = familyKey(name);
    if (family && Object.hasOwn(table, family)) return { rate: table[family], known: true };
  }
  return { rate: Object.hasOwn(table, "default") ? table.default : null, known: false };
}

/**
 * 按 token 算成本（元）。缓存 token 已包含在 input 里，先扣掉再按缓存价算，避免重复计费。
 * 没有可用的 token 拆分时，退回 total × 综合单价。
 */
export function costOfTokens(usage, rate) {
  if (!rate) return null;
  const tokens = usage?.tokens;
  if (!tokens) return null;
  const input = num(tokens.input);
  const output = num(tokens.output);
  const cached = Math.max(0, num(tokens.cached) ?? 0);
  const total = num(tokens.total);
  const inputRate = rate.input ?? rate.blended;
  const outputRate = rate.output ?? rate.blended;
  const cachedRate = rate.cached ?? inputRate;

  if (input !== null || output !== null) {
    let cost = 0;
    let priced = false;
    if (input !== null && inputRate !== null) {
      const cachedPart = Math.min(cached, input);
      cost += Math.max(0, input - cachedPart) * inputRate;
      cost += cachedPart * (cachedRate ?? inputRate);
      priced = true;
    } else if (cached > 0 && cachedRate !== null) {
      cost += cached * cachedRate;
      priced = true;
    }
    if (output !== null && outputRate !== null) {
      cost += output * outputRate;
      priced = true;
    }
    return priced ? roundCost(cost / MILLION) : null;
  }
  if (total !== null && rate.blended !== null) return roundCost((total * rate.blended) / MILLION);
  return null;
}

/** 读消息上的用量：显式 schema:2 / tokens / context 才算 v2，其余走旧口径。 */
export function usageFromMessage(message) {
  const usage = message?.usage;
  if (!usage || typeof usage !== "object") return { v2: false, usage: null };
  const v2 = usage.schema === 2 || Boolean(usage.tokens) || Boolean(usage.context);
  if (!v2) return { v2: false, usage };
  return {
    v2: true,
    usage: normalizeUsage(usage, { model: message?.model ?? "", at: message?.at }),
  };
}
