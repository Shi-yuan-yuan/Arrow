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
  return withTimeout(
    apiPost<AgentSuggestPayload>(`/api/projects/${encodeURIComponent(projectId)}/agents/suggest`, {
      refresh,
      signature,
    }),
    8000,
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
  return apiPost(`/api/projects/${encodeURIComponent(projectId)}/agents/apply`, {
    blueprintId,
    suggestionIds: selections.map((item) => item.id),
    selections: selections.map((item) => ({
      id: item.id,
      name: item.name,
      role: item.role,
      capability: item.capability,
      instanceId: item.instanceId,
      model: item.model,
      primary: Boolean(item.primary),
      matchedAgentId: item.matchedAgentId,
    })),
  });
}

export function normalizeSuggestPayload(payload: AgentSuggestPayload, local: AgentSetupData): AgentSetupData {
  const blueprint = payload?.blueprint ?? payload?.plan;
  const rawSuggestions = firstNonEmptyArray(payload?.suggestions, payload?.agents, blueprint?.suggestions, blueprint?.agents, blueprint?.items);
  if (!rawSuggestions.length) return local;

  const seen = new Set<string>();
  const suggestions = rawSuggestions
    .map((item, index) => normalizeSuggestion(item, index, local.suggestions[index]))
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
    generatedAt: numberOr(payload?.generatedAt) ?? Date.now(),
    note: noteBits.length ? noteBits.join("；") : local.note,
    source: "server",
    blueprint: fallbackBlueprint,
  };
}

export function isMissingEndpoint(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  return status === 404 || status === 405;
}

function normalizeSuggestion(raw: unknown, index: number, fallback?: AgentSuggestion): AgentSuggestion {
  const record = isRecord(raw) ? raw : {};
  const nested = isRecord(record.agent) ? record.agent : {};
  const source = { ...nested, ...record };
  const executor = source.executor;
  const executorId =
    stringOr(source.instanceId) ||
    (isRecord(executor) ? stringOr(executor.instanceId) : stringOr(executor)) ||
    fallback?.instanceId ||
    "";
  const confidence = String(source.confidence ?? fallback?.confidence ?? "low").toLowerCase();
  const sourceKind = String(source.source ?? fallback?.source ?? "rule").toLowerCase();
  const evidence = toTextArray(source.evidence ?? source.signals ?? source.reasons);
  return {
    ...fallback,
    id: stringOr(source.id) || fallback?.id || `s${index + 1}`,
    name: stringOr(source.name ?? source.title) || fallback?.name || `候选 ${index + 1}`,
    role: stringOr(source.role) || fallback?.role || "协作助手",
    capability: stringOr(source.capability ?? source.ability) || fallback?.capability || "",
    reason: stringOr(source.reason ?? source.why) || fallback?.reason || "",
    evidence: evidence.length ? evidence : (fallback?.evidence ?? []),
    confidence: confidence === "high" || confidence === "medium" || confidence === "low" ? confidence : "low",
    source: sourceKind === "rule" ? "rule" : "model",
    instanceId: executorId || undefined,
    model: stringOr(source.model) || fallback?.model || undefined,
    primary: Boolean(source.primary ?? fallback?.primary),
    matchedAgentId: stringOr(source.matchedAgentId ?? source.agentId) || fallback?.matchedAgentId,
  };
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
