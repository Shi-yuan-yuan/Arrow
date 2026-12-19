import { apiPost } from "@/lib/api";
import type {
  AgentBlueprint,
  AgentSetupBasis,
  AgentSetupData,
  AgentSuggestion,
  AgentSuggestPayload,
} from "@/lib/types";

export async function fetchSuggestions(
  projectId: string,
  refresh: boolean,
  signature: string,
): Promise<AgentSuggestPayload> {
  // 服务端阶段 3 的实际接口是 /agents/blueprint：规则优先，auto 在有自定义模型时才走 LLM。
  return withTimeout(
    apiPost<AgentSuggestPayload>(`/api/projects/${encodeURIComponent(projectId)}/agents/blueprint`, {
      source: "auto",
      useLLM: refresh,
      signature,
    }),
    30000,
    "模型分析超时",
  );
}

/**
 * 蓝图应用接口：服务端就绪时走这条幂等路径；404/405 时由调用方回退到逐条 /assistants。
 */
export async function applyBlueprint(
  projectId: string,
  blueprintId: string,
  selections: AgentSuggestion[],
): Promise<unknown> {
  // 服务端按 agentKeys 应用；配置项由蓝图页单独勾选，这里只创建勾选的 Agent。
  return apiPost(`/api/projects/${encodeURIComponent(projectId)}/agents/blueprint/apply`, {
    blueprintId,
    agentKeys: selections.map((item) => item.id),
    configKeys: [],
  });
}

export function normalizeSuggestPayload(payload: AgentSuggestPayload, local: AgentSetupData): AgentSetupData {
  const blueprint = payload?.blueprint ?? payload?.plan;
  const rawSuggestions = firstNonEmptyArray(payload?.suggestions, payload?.agents, blueprint?.suggestions, blueprint?.agents, blueprint?.items);
  if (!rawSuggestions.length) return local;

  const seen = new Set<string>();
  const defaultSource: "rule" | "model" = ["llm", "hybrid"].includes(String(blueprint?.source ?? "").toLowerCase())
    ? "model"
    : "rule";
  const suggestions = rawSuggestions
    .map((item, index) => normalizeSuggestion(item, index, local.suggestions[index], defaultSource))
    .filter((item): item is AgentSuggestion => Boolean(item))
    .map((item, index) => {
      let id = item.id || `s${index + 1}`;
      while (seen.has(id)) id = `${id}-${index + 1}`;
      seen.add(id);
      return { ...item, id };
    });
  if (!suggestions.length) return local;

  const noteBits = [
    payload?.note,
    blueprint?.note,
    ...toTextArray(payload?.warnings),
    ...toTextArray(blueprint?.warnings),
  ].filter(Boolean);
  const fallbackBlueprint: AgentBlueprint | undefined = blueprint
    ? blueprint
    : payload?.blueprintId
      ? { id: payload.blueprintId }
      : undefined;

  return {
    basis: mergeBasis(local.basis, payload?.basis ?? blueprint?.basis),
    suggestions,
    generatedAt: numberOr(payload?.generatedAt) ?? numberOr(blueprint?.at) ?? Date.now(),
    note: noteBits.length ? noteBits.join("；") : local.note,
    source: "server",
    blueprint: fallbackBlueprint,
  };
}

export function isMissingEndpoint(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  return status === 404 || status === 405;
}

function normalizeSuggestion(
  raw: unknown,
  index: number,
  fallback: AgentSuggestion | undefined,
  defaultSource: "rule" | "model",
): AgentSuggestion {
  const record = isRecord(raw) ? raw : {};
  const nested = isRecord(record.agent) ? record.agent : {};
  const source = { ...nested, ...record };
  const executor = source.executor;
  const executorId =
    stringOr(source.instanceId) ||
    (isRecord(executor) ? stringOr(executor.instanceId) : stringOr(executor)) ||
    fallback?.instanceId ||
    "";
  const confidence = normalizeConfidence(source.confidence ?? fallback?.confidence);
  const sourceKind = String(source.source ?? fallback?.source ?? defaultSource).toLowerCase();
  const evidence = toTextArray(source.evidence ?? source.signals ?? source.reasons ?? source.why);
  return {
    ...fallback,
    id: stringOr(source.id) || stringOr(source.key) || fallback?.id || `s${index + 1}`,
    name: stringOr(source.name ?? source.title) || fallback?.name || `候选 ${index + 1}`,
    role: stringOr(source.role) || fallback?.role || "协作助手",
    capability: stringOr(source.capability ?? source.ability) || fallback?.capability || "",
    reason: stringOr(source.reason ?? source.why) || fallback?.reason || "",
    evidence: evidence.length ? evidence : (fallback?.evidence ?? []),
    confidence,
    source: sourceKind === "rule" ? "rule" : sourceKind === "model" || sourceKind === "llm" || sourceKind === "hybrid" ? "model" : defaultSource,
    instanceId: executorId || undefined,
    model: stringOr(source.model) || fallback?.model || undefined,
    primary: Boolean(source.primary ?? fallback?.primary),
    matchedAgentId: stringOr(source.matchedAgentId ?? source.agentId) || fallback?.matchedAgentId,
  };
}

/** 服务端 confidence 是 0~1 的数；前端徽标用 high/medium/low。 */
function normalizeConfidence(value: unknown): "high" | "medium" | "low" {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value >= 0.75) return "high";
    if (value >= 0.55) return "medium";
    return "low";
  }
  const text = String(value ?? "").toLowerCase();
  return text === "high" || text === "medium" || text === "low" ? text : "low";
}

function mergeBasis(local: AgentSetupBasis, raw: unknown): AgentSetupBasis {
  if (!isRecord(raw)) return local;
  return {
    ...local,
    goal: stringOr(raw.goal) || local.goal,
    files: numberOr(raw.files) ?? local.files,
    tasks: numberOr(raw.tasks) ?? local.tasks,
    assistants: numberOr(raw.assistants) ?? local.assistants,
    signature: stringOr(raw.signature) || local.signature,
    profile: stringOr(raw.profile) || local.profile,
  };
}

function firstNonEmptyArray(...values: unknown[]): unknown[] {
  for (const value of values) {
    if (Array.isArray(value) && value.length) return value;
  }
  return [];
}

function toTextArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : isRecord(item) ? stringOr(item.text ?? item.title) : ""))
    .filter(Boolean);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringOr(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function numberOr(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      window.setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}
