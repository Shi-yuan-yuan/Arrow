import type { RunUsage } from "@/lib/types";

export function timeLabel(ts?: number) {
  if (!ts) return "";
  const date = new Date(ts);
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (date.toDateString() === now.toDateString()) return `${hh}:${mm}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`;
}

export function initial(name: string) {
  const text = String(name ?? "").trim();
  if (!text) return "?";
  return text.length <= 2 ? text : text.slice(0, 1);
}

export function formatTokens(value?: number | null) {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function formatCost(value?: number | null) {
  if (value == null || !Number.isFinite(value)) return "未知";
  if (value > 0 && value < 0.01) return `约 ¥${value.toFixed(4)}`;
  return `约 ¥${value.toFixed(2)}`;
}

export function usageLabel(message: { usage?: RunUsage }) {
  const usage = message?.usage;
  if (!usage || (usage.used == null && usage.size == null)) return "";
  return ` · 上下文 ${usage.used ?? "-"} / ${usage.size ?? "-"}`;
}

export function truncNote(message: { truncated?: boolean; fullBytes?: number }) {
  if (!message?.truncated) return "";
  const size = message.fullBytes ? `（原 ${Math.round(message.fullBytes / 1024)}KB）` : "";
  return `内容超过 64KB，已截断保存${size}，完整内容见工作区文件`;
}
