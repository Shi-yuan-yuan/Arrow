// 用量归一化与成本纯函数回归：node app/tools/usage-ledger-test.mjs
import {
  costOfTokens,
  hasTokenData,
  mergeUsage,
  normalizePriceTable,
  normalizeRate,
  normalizeUsage,
  priceFor,
  tokensTotal,
  usageFromMessage,
} from "../lib/usage-ledger.mjs";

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

// 1. ACP：只有上下文与供应商 cost
{
  const usage = normalizeUsage(
    { used: 1000, size: 200000, cost: { amount: 0.01, currency: "USD" } },
    { provider: "acp:codebuddy", model: "deepseek-v4.1-flash" },
  );
  eq("ACP：上下文", [usage.context.used, usage.context.size], [1000, 200000]);
  eq("ACP：没有 token 时来源 unknown", usage.tokens.source, "unknown");
  eq("ACP：token 总数 null", tokensTotal(usage), null);
  eq("ACP：保留供应商成本", [usage.cost.amount, usage.cost.currency], [0.01, "USD"]);
  eq("ACP：legacy 同步", usage.legacy, { used: 1000, size: 200000 });
}

// 2. OpenAI Chat Completions 形状
{
  const usage = normalizeUsage({ prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 });
  eq("OpenAI：输入/输出/总数", [usage.tokens.input, usage.tokens.output, usage.tokens.total], [1000, 200, 1200]);
  eq("OpenAI：来源 provider", usage.tokens.source, "provider");
  check("OpenAI：hasTokenData", hasTokenData(usage));
}

// 3. Codex turn.completed 形状
{
  const usage = normalizeUsage({ input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100 });
  eq("Codex：缓存与输出", [usage.tokens.input, usage.tokens.cached, usage.tokens.output], [1000, 400, 100]);
  eq("Codex：缺 total 时按输入+输出补", usage.tokens.total, 1100);
}

// 4. 远端只回一个 tokens 数字
{
  const usage = normalizeUsage({ tokens: 500, model: "remote-model" });
  eq("远端：总数", usage.tokens.total, 500);
  eq("远端：没有输入输出", [usage.tokens.input, usage.tokens.output], [null, null]);
  eq("远端：模型", usage.model, "remote-model");
}

// 5. 合并：token 累加，context 取最后一次，不修改入参
{
  const previous = normalizeUsage({ context: { used: 100, size: 1000 }, tokens: { input: 100, output: 20, total: 120 } });
  const next = normalizeUsage({ context: { used: 200, size: 1000 }, tokens: { input: 50, output: 10, total: 60 } });
  const merged = mergeUsage(previous, next);
  eq("合并：token 累加", [merged.tokens.input, merged.tokens.output, merged.tokens.total], [150, 30, 180]);
  eq("合并：context 取最后一次", [merged.context.used, merged.context.size], [200, 1000]);
  eq("合并：原对象不被打改", [previous.tokens.total, previous.context.used], [120, 100]);
  const noTokens = mergeUsage(previous, normalizeUsage({ used: 300, size: 1000 }));
  eq("合并：后一次没 token 时保留已有 token", noTokens.tokens.total, 120);
}

// 6. 价目：数字 / 对象 / 家族 / default
{
  const numeric = normalizeRate(10);
  eq("价目：数字转分项", numeric, { input: 10, output: 10, cached: 10, blended: 10 });
  const split = normalizeRate({ input: 10, output: 30, cached: 1 });
  eq("价目：对象分项", [split.input, split.output, split.cached], [10, 30, 1]);
  check("价目：非法对象被拒", normalizeRate({ input: -1 }) === null);
  check("价目：字符串被拒", normalizeRate("10") === null);

  const table = normalizePriceTable({
    "gpt-5": { input: 10, output: 30 },
    gpt: { input: 20, output: 40 },
    default: { input: 1, output: 2 },
  });
  check("价目表：精确匹配", priceFor("gpt-5", table).rate.output === 30);
  check("价目表：家族匹配", priceFor("gpt-5.2", table, { useFamily: true }).rate.output === 40);
  check("价目表：default", priceFor("mystery", table).rate.output === 2);
  check("价目表：空表返回 null", normalizePriceTable({ bad: "x" }) === null);
}

// 7. 成本：分项、缓存不重复、total 兜底、无价目
{
  const usage = normalizeUsage({ tokens: { input: 1000, cached: 400, output: 200, total: 1200 } });
  const rate = normalizeRate({ input: 10, output: 30, cached: 1 });
  // (1000-400)*10 + 400*1 + 200*30 = 12,400 / 1e6
  eq("成本：缓存不重复计费", costOfTokens(usage, rate), 0.0124);

  const totalOnly = normalizeUsage({ tokens: { total: 1000 } });
  eq("成本：只有 total 时按综合单价", costOfTokens(totalOnly, normalizeRate(10)), 0.01);
  eq("成本：没有价目返回 null", costOfTokens(usage, null), null);
  eq("成本：没有 token 返回 null", costOfTokens(normalizeUsage({ used: 1, size: 2 }), rate), null);
}

// 8. 读消息口径：legacy 与 v2
{
  eq("legacy：没有 schema/tokens", usageFromMessage({ usage: { used: 10, size: 100 } }).v2, false);
  const v2 = usageFromMessage({
    model: "gpt-5",
    at: 1,
    usage: { schema: 2, context: { used: 10, size: 100 }, tokens: { input: 1, output: 2, total: 3 } },
  });
  eq("v2：识别 schema", v2.v2, true);
  eq("v2：归一化 token", v2.usage.tokens.total, 3);
  eq("v2：模型回填", v2.usage.model, "gpt-5");
  eq("空 usage 不炸", usageFromMessage({}).v2, false);
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
