import { formatCost, formatTokens } from "@/lib/format";
import { contextPercent, hasUsage, normalizeUsage, realTokenTotal } from "@/lib/runs";
import type { RunUsage } from "@/lib/types";

interface Props {
  usage?: RunUsage;
  tokensTotal?: number | null;
  contextUsed?: number | null;
  contextSize?: number | null;
  compact?: boolean;
}

/**
 * 用量展示统一口径：
 * - 上下文占用：used / size；
 * - 真实 token：input / output / total（tokensTotal）；
 * - ACP 只有 used/size 时只显示上下文，不冒充 token 消耗。
 */
export function TokenMeter({ usage, tokensTotal, contextUsed, contextSize, compact }: Props) {
  const normalized = normalizeUsage({ usage, tokensTotal, contextUsed, contextSize });
  const percent = contextPercent(normalized);
  const total = realTokenTotal(normalized);

  if (!hasUsage(normalized)) {
    return compact ? null : <p className="subagent-muted">Agent 未上报用量</p>;
  }

  if (compact) {
    if (total != null) return <span className="token-compact">{formatTokens(total)} tokens</span>;
    if (percent != null) return <span className="token-compact">上下文 {percent}%</span>;
    return null;
  }

  const hasInput = typeof normalized.input === "number";
  const hasOutput = typeof normalized.output === "number";
  const hasRealToken = total != null || hasInput || hasOutput;

  return (
    <div className="token-meter">
      <div className="token-head">
        <span>上下文占用</span>
        <strong>
          {normalized.used != null ? formatTokens(normalized.used) : "—"}
          {normalized.size != null ? ` / ${formatTokens(normalized.size)}` : ""}
          {percent != null ? ` · ${percent}%` : ""}
        </strong>
      </div>
      {percent != null ? (
        <div className="token-bar" aria-hidden="true">
          <span style={{ width: `${percent}%` }} />
        </div>
      ) : null}

      <div className="token-grid">
        <span>输入</span>
        <b>{hasInput ? formatTokens(normalized.input) : "未上报"}</b>
        <span>输出</span>
        <b>{hasOutput ? formatTokens(normalized.output) : "未上报"}</b>
        <span>合计</span>
        <b>{total != null ? formatTokens(total) : "未上报"}</b>
      </div>

      {typeof normalized.cost === "number" ? <div className="token-cost">{formatCost(normalized.cost)}（估算）</div> : null}
      {!hasRealToken ? (
        <p className="token-note">Agent 只上报了上下文占用，没有 token 消耗数据。</p>
      ) : null}
    </div>
  );
}
