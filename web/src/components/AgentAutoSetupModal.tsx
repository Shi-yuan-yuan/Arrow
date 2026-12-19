import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { apiGet } from "@/lib/api";
import { applyBlueprint, fetchSuggestions, isMissingEndpoint, normalizeSuggestPayload } from "@/lib/agentSetup";
import {
  buildLocalSuggestions,
  executorId,
  executorLabel,
  modelForInstance,
  modelsForInstance,
  profileLabel,
  projectSignature,
  statusHint,
  usableScans,
} from "@/lib/projectProfile";
import type {
  AgentSuggestion,
  AgentSetupData,
  ModelsPayload,
  Project,
  ScanItem,
} from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

const suggestionCache = new Map<string, AgentSetupData>();
const CONFIDENCE_LABEL: Record<AgentSuggestion["confidence"], string> = {
  high: "高置信",
  medium: "中置信",
  low: "低置信",
};

interface Props {
  project: Project;
  onClose: () => void;
}

interface Failure {
  name: string;
  message: string;
}

export function AgentAutoSetupModal({ project, onClose }: Props) {
  const notify = useApp((store) => store.notify);
  const attachAssistant = useApp((store) => store.attachAssistant);
  const reload = useApp((store) => store.reload);
  const globalAgents = useApp((store) => store.data?.agents ?? []);
  const openOverlay = useUi((store) => store.open);

  const [scan, setScan] = useState<ScanItem[]>([]);
  const [models, setModels] = useState<ModelsPayload>({});
  const [data, setData] = useState<AgentSetupData | null>(null);
  const [suggestions, setSuggestions] = useState<AgentSuggestion[]>([]);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(true);
  const [applying, setApplying] = useState(false);
  const [failures, setFailures] = useState<Failure[]>([]);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const projectRef = useRef(project);
  const agentsRef = useRef(globalAgents);
  projectRef.current = project;
  agentsRef.current = globalAgents;

  const joinedAgentIds = useMemo(
    () => new Set((project.assistants ?? []).map((assistant) => assistant.agentId).filter(Boolean)),
    [project.assistants],
  );
  const joinedNames = useMemo(
    () => new Set((project.assistants ?? []).map((assistant) => assistant.name)),
    [project.assistants],
  );
  const usable = useMemo(() => usableScans(scan), [scan]);
  const unavailable = useMemo(() => scan.filter((item) => !usable.includes(item) && executorId(item) !== "demo"), [scan, usable]);
  const selectedSuggestions = useMemo(
    () => suggestions.filter((item) => selected[item.id] && !isJoined(item, joinedAgentIds, joinedNames)),
    [suggestions, selected, joinedAgentIds, joinedNames],
  );

  useEffect(() => {
    let cancelled = false;
    const force = refreshNonce > 0;

    const load = async () => {
      setLoading(true);
      setScanning(true);
      setFailures([]);
      const currentSignature = projectSignature(projectRef.current);
      const currentKey = `${projectRef.current.id}:${currentSignature}`;
      const scanItems = await safeGet<{ items?: ScanItem[] }>("/api/agents/scan", 8000).then((payload) => payload.items ?? []).catch(() => []);
      const modelPayload = await safeGet<ModelsPayload>("/api/settings/models", 8000).catch(() => ({}));
      if (cancelled) return;
      setScan(scanItems);
      setModels(modelPayload);
      setScanning(false);

      const local = buildLocalSuggestions(projectRef.current, scanItems, modelPayload, agentsRef.current);
      const cached = suggestionCache.get(currentKey);
      if (!force && cached) {
        applyData(cached);
        setLoading(false);
        return;
      }

      try {
        const payload = await fetchSuggestions(projectRef.current.id, force, currentSignature);
        const normalized = normalizeSuggestPayload(payload, local);
        suggestionCache.set(currentKey, normalized);
        if (!cancelled) applyData(normalized);
      } catch (error) {
        const message = (error as Error)?.message ?? "";
        const reason = message.includes("超时")
          ? "模型分析超时，已用本地规则"
          : isMissingEndpoint(error)
            ? "服务端建议接口未就绪，已用本地规则"
            : `服务端分析失败（${message || "未知错误"}），已用本地规则`;
        const fallback = { ...local, note: [local.note, reason].filter(Boolean).join("；") };
        suggestionCache.set(currentKey, fallback);
        if (!cancelled) applyData(fallback);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    const applyData = (next: AgentSetupData) => {
      setData(next);
      setSuggestions(next.suggestions);
      const nextSelected: Record<string, boolean> = {};
      for (const item of next.suggestions) {
        if (!isJoined(item, joinedAgentIds, joinedNames)) nextSelected[item.id] = true;
      }
      setSelected(nextSelected);
    };

    void load();
    return () => {
      cancelled = true;
    };
    // 只在项目切换/手动刷新时重新分析；SSE 更新不打断用户编辑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, refreshNonce]);

  const updateSuggestion = (id: string, patch: Partial<AgentSuggestion>) => {
    setSuggestions((list) => list.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const pickExecutor = (id: string, instanceId: string) => {
    updateSuggestion(id, { instanceId, model: instanceId ? modelForInstance(models, instanceId) : "" });
  };

  const setPrimary = (id: string, checked: boolean) => {
    setSuggestions((list) =>
      list.map((item) => ({
        ...item,
        primary: checked ? item.id === id : item.id === id ? false : item.primary,
      })),
    );
  };

  const apply = async () => {
    if (!selectedSuggestions.length) {
      notify("先勾选要接入的候选 Agent");
      return;
    }
    const primaries = selectedSuggestions.filter((item) => item.primary);
    if (primaries.length > 1) {
      notify("主 Agent 最多选一位");
      return;
    }

    setApplying(true);
    setFailures([]);
    try {
      const blueprintId = data?.blueprint?.id;
      if (blueprintId) {
        try {
          await applyBlueprint(project.id, blueprintId, selectedSuggestions);
          await reload();
          notify(`已按蓝图接入 ${selectedSuggestions.length} 位 Agent`);
          onClose();
          return;
        } catch (error) {
          if (!isMissingEndpoint(error)) throw error;
        }
      }

      const attachedNames = new Set(joinedNames);
      let ok = 0;
      const nextFailures: Failure[] = [];
      for (const item of selectedSuggestions) {
        if (attachedNames.has(item.name)) continue;
        try {
          await attachAssistant(project.id, {
            agentId: item.matchedAgentId ?? "",
            name: item.name,
            role: item.role,
            capability: item.capability,
            instanceId: item.instanceId,
            model: item.model,
            primary: Boolean(item.primary),
          });
          attachedNames.add(item.name);
          ok += 1;
        } catch (error) {
          nextFailures.push({ name: item.name, message: (error as Error).message || "接入失败" });
        }
      }
      setFailures(nextFailures);
      if (nextFailures.length) {
        notify(`已接入 ${ok} 位，${nextFailures.length} 位失败`);
      } else {
        notify(`已接入 ${ok} 位 Agent`);
        onClose();
      }
    } catch (error) {
      notify((error as Error).message || "接入失败");
    } finally {
      setApplying(false);
    }
  };

  const goAgentSettings = () => {
    openOverlay("agents");
    onClose();
  };

  return (
    <Modal title="按项目内容配置 Agent" onClose={onClose} wide>
      <div className="agent-setup">
        <div className="agent-setup-head">
          <div>
            <strong>
              <Icon name="spark" className="size-4" />
              扫描项目，先给你一版候选
            </strong>
            <p>只生成建议，不会自动创建或安装；勾选并确认后才接入项目。</p>
          </div>
          <div className="agent-setup-head-actions">
            <button className="btn btn-ghost btn-sm" type="button" disabled={loading} onClick={() => setRefreshNonce((value) => value + 1)}>
              {loading ? "分析中…" : "重新分析"}
            </button>
            <button className="btn btn-ghost btn-sm" type="button" onClick={goAgentSettings}>
              手动配置
            </button>
          </div>
        </div>

        {data ? <ProjectBasis data={data} /> : null}

        {data?.blueprint ? (
          <div className="agent-setup-blueprint">
            <div className="agent-setup-blueprint-title">
              <Icon name="spark" className="size-3.5" />
              <strong>{data.blueprint.title || "服务端蓝图预览"}</strong>
              <span className="badge">{data.blueprint.id ? "幂等应用" : "仅预览"}</span>
            </div>
            {data.blueprint.summary ? <p>{data.blueprint.summary}</p> : null}
            {toTextArray(data.blueprint.warnings).map((warning, index) => (
              <p className="hint" key={index}>
                {warning}
              </p>
            ))}
          </div>
        ) : null}

        {loading ? (
          <div className="agent-setup-loading">
            <span className="subagent-spinner" aria-hidden="true" />
            正在扫描项目并生成候选…
          </div>
        ) : null}

        <details className="agent-setup-scan">
          <summary>
            本机执行器：{scanning ? "检测中…" : `${usable.length} 个可用`}
            {unavailable.length ? ` · ${unavailable.length} 个不可用` : ""}
          </summary>
          {usable.length ? (
            <div className="agent-setup-scan-list">
              {usable.map((item) => (
                <span className="badge" key={executorId(item)}>
                  {executorLabel(item)}
                </span>
              ))}
            </div>
          ) : null}
          {unavailable.map((item) => (
            <div className="agent-setup-scan-row" key={executorId(item) || executorLabel(item)}>
              <span>{executorLabel(item)}</span>
              <span className="subagent-muted">{statusHint(item.status)}</span>
              {item.message ? <span className="subagent-muted">{String(item.message)}</span> : null}
            </div>
          ))}
          {!usable.length && !scanning ? (
            <p className="hint">
              这台机器没有可用 Agent。先去 Agent 设置完成登录/安装，再回来分析。
            </p>
          ) : null}
        </details>

        {!loading && !usable.length ? (
          <div className="agent-setup-empty">
            <span>候选已生成，但没有可用执行器，暂时不能接入。</span>
            <button className="btn btn-dark btn-sm" type="button" onClick={goAgentSettings}>
              去 Agent 设置
            </button>
          </div>
        ) : null}

        <div className="agent-setup-list">
          {suggestions.map((item) => {
            const joined = isJoined(item, joinedAgentIds, joinedNames);
            const modelList = modelsForInstance(models, item.instanceId ?? "");
            return (
              <div className={`agent-setup-card ${joined ? "is-joined" : ""}`.trim()} key={item.id}>
                <input
                  className="agent-setup-check"
                  type="checkbox"
                  checked={joined || Boolean(selected[item.id])}
                  disabled={joined || applying}
                  aria-label={`选择 ${item.name}`}
                  onChange={(event) => setSelected((value) => ({ ...value, [item.id]: event.target.checked }))}
                />
                <div className="agent-setup-card-body">
                  <div className="agent-setup-card-head">
                    <strong>{item.name}</strong>
                    <span className={`badge ${item.confidence === "high" ? "warn" : ""}`.trim()}>
                      {CONFIDENCE_LABEL[item.confidence]}
                    </span>
                    <span className="badge">{item.source === "model" ? "模型建议" : "规则建议"}</span>
                    {item.matchedAgentId ? <span className="badge">接入已有</span> : null}
                    {joined ? <span className="badge warn">已在项目</span> : null}
                  </div>

                  <div className="agent-setup-fields">
                    <label>
                      <span>名称</span>
                      <input value={item.name} disabled={applying} onChange={(event) => updateSuggestion(item.id, { name: event.target.value })} />
                    </label>
                    <label>
                      <span>身份</span>
                      <input value={item.role} disabled={applying} onChange={(event) => updateSuggestion(item.id, { role: event.target.value })} />
                    </label>
                    <label className="is-wide">
                      <span>能力</span>
                      <textarea
                        rows={2}
                        value={item.capability}
                        disabled={applying}
                        onChange={(event) => updateSuggestion(item.id, { capability: event.target.value })}
                      />
                    </label>
                  </div>

                  <p className="agent-setup-reason">{item.reason}</p>
                  {item.evidence.length ? (
                    <div className="agent-setup-evidence">
                      {item.evidence.map((evidence, index) => (
                        <span className="file-chip" key={`${evidence}-${index}`}>
                          {evidence}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <div className="agent-setup-selects">
                    <label>
                      <span>执行器</span>
                      <select
                        value={item.instanceId ?? ""}
                        disabled={applying || joined}
                        onChange={(event) => pickExecutor(item.id, event.target.value)}
                      >
                        <option value="">未指定</option>
                        {item.instanceId && !usable.some((scanItem) => executorId(scanItem) === item.instanceId) ? (
                          <option value={item.instanceId}>{item.instanceId}（未检测到）</option>
                        ) : null}
                        {usable.map((scanItem) => (
                          <option value={executorId(scanItem)} key={executorId(scanItem)}>
                            {executorLabel(scanItem)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>模型</span>
                      <select
                        value={item.model ?? ""}
                        disabled={applying || joined || !modelList.length}
                        onChange={(event) => updateSuggestion(item.id, { model: event.target.value })}
                      >
                        <option value="">跟随默认</option>
                        {item.model && !modelList.some((model) => model.id === item.model) ? (
                          <option value={item.model}>{item.model}（当前）</option>
                        ) : null}
                        {modelList.map((model) => (
                          <option value={model.id} key={model.id}>
                            {model.label || model.id}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="agent-setup-primary">
                      <input
                        type="checkbox"
                        checked={Boolean(item.primary)}
                        disabled={applying || joined}
                        onChange={(event) => setPrimary(item.id, event.target.checked)}
                      />
                      设为主 Agent
                    </label>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {failures.length ? (
          <div className="agent-setup-failures">
            <strong>以下候选接入失败，可重试：</strong>
            {failures.map((failure) => (
              <p key={failure.name}>
                {failure.name}：{failure.message}
              </p>
            ))}
          </div>
        ) : null}

        <div className="agent-setup-actions">
          <span>
            已选 {selectedSuggestions.length} 位
            {project.assistants?.length ? ` · 项目已有 ${project.assistants.length} 位` : ""}
          </span>
          <div>
            <button className="btn btn-ghost btn-sm" type="button" onClick={onClose} disabled={applying}>
              稍后再说
            </button>
            <button
              className="btn btn-dark btn-sm"
              type="button"
              disabled={applying || !selectedSuggestions.length || !usable.length}
              title={!usable.length ? "这台机器没有可用执行器" : ""}
              onClick={() => void apply()}
            >
              {applying ? "接入中…" : `接入选中 ${selectedSuggestions.length} 位`}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function ProjectBasis({ data }: { data: AgentSetupData }) {
  const basis = data.basis;
  return (
    <div className="agent-setup-basis">
      <div className="agent-setup-basis-grid">
        <span>
          <small>项目类型</small>
          <strong>{profileLabel(basis.profile)}</strong>
        </span>
        <span>
          <small>资料</small>
          <strong>{basis.files}</strong>
        </span>
        <span>
          <small>任务/计划</small>
          <strong>{basis.tasks}</strong>
        </span>
        <span>
          <small>现有 Agent</small>
          <strong>{basis.assistants}</strong>
        </span>
      </div>
      {basis.goal ? <p className="agent-setup-goal">目标：{basis.goal}</p> : null}
      <div className="agent-setup-source">
        <span className="badge">{data.source === "server" ? "服务端建议" : "本地规则"}</span>
        {data.note ? <span className="subagent-muted">{data.note}</span> : null}
      </div>
    </div>
  );
}

function isJoined(item: AgentSuggestion, ids: Set<string | undefined>, names: Set<string>) {
  return Boolean(item.matchedAgentId && ids.has(item.matchedAgentId)) || names.has(item.name);
}

function toTextArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? "").trim()).filter(Boolean);
}

async function safeGet<T>(path: string, timeout: number): Promise<T> {
  return Promise.race([
    apiGet<T>(path),
    new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error("检测超时")), timeout)),
  ]);
}
