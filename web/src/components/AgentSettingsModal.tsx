import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { apiDelete, apiGet, apiPatch, apiPost } from "@/lib/api";
import type { AgentConfig, ModelsPayload, ScanItem } from "@/lib/types";
import { useApp } from "@/store/app";

interface Form {
  name: string;
  role: string;
  capability: string;
  artifactFolder: string;
  instanceId: string;
  model: string;
  primary: boolean;
}

const EMPTY: Form = { name: "", role: "", capability: "", artifactFolder: "", instanceId: "", model: "", primary: false };

function usableScans(items: ScanItem[]) {
  return items.filter((item) => {
    const id = item.instanceId ?? item.name;
    return Boolean(id) && id !== "demo" && item.status === "configured";
  });
}

const STATUS_TEXT: Record<string, string> = {
  needs_install: "需要安装",
  needs_login: "需要登录",
  not_found: "没找到",
  not_acp: "不是 ACP 接口",
  failed: "检测失败",
  unknown: "状态未知",
};

export function AgentSettingsModal({ onClose }: { onClose: () => void }) {
  const notify = useApp((store) => store.notify);
  const reload = useApp((store) => store.reload);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [scan, setScan] = useState<ScanItem[]>([]);
  const [models, setModels] = useState<ModelsPayload>({});
  const [token, setToken] = useState("");
  const [scanLoaded, setScanLoaded] = useState(false);
  const [form, setForm] = useState<Form>(EMPTY);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [rescanning, setRescanning] = useState(false);

  const load = useCallback(async () => {
    const [config, modelList, gateway] = await Promise.all([
      apiGet<{ agents?: AgentConfig[] }>("/api/settings/agents"),
      apiGet<ModelsPayload>("/api/settings/models"),
      apiGet<{ token?: string }>("/api/gateway/token"),
    ]);
    setAgents(config.agents ?? []);
    setModels(modelList ?? {});
    setToken(gateway.token ?? "");
  }, []);

  const scanOnce = useCallback(
    async (force: boolean) => {
      const scanRequest = apiGet<{ items?: ScanItem[] }>(force ? "/api/agents/scan?refresh=1" : "/api/agents/scan");
      const result = await Promise.race([
        scanRequest,
        new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error("检测超时")), 8000)),
      ]);
      const items = result.items ?? [];
      setScan(items);
      setScanLoaded(true);
      return items;
    },
    [],
  );

  useEffect(() => {
    void (async () => {
      try {
        await load();
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setLoading(false);
      }
      try {
        await scanOnce(false);
      } catch {
        setScanLoaded(true);
      }
    })();
  }, [load, scanOnce]);

  const usable = useMemo(() => usableScans(scan), [scan]);
  const providerFor = (instanceId: string) => models.providers?.find((provider) => provider.instanceId === instanceId) ?? null;
  const provider = providerFor(form.instanceId);
  const modelList = provider?.models ?? [];

  const startEdit = (agent: AgentConfig) => {
    setEditingId(agent.id);
    setForm({
      name: agent.name ?? "",
      role: agent.role ?? "",
      capability: agent.capability ?? "",
      artifactFolder: agent.artifactFolder ?? "",
      instanceId: agent.instanceId ?? "",
      model: agent.model ?? "",
      primary: Boolean(agent.primary),
    });
  };

  const pickInstance = (instanceId: string) => {
    const nextProvider = providerFor(instanceId);
    setForm((current) => ({
      ...current,
      instanceId,
      model: nextProvider?.current || nextProvider?.models?.[0]?.id || "",
    }));
  };

  const save = async () => {
    if (!form.name.trim()) {
      notify("先给 Agent 起个名字");
      return;
    }
    if (!form.instanceId) {
      notify("先选一个本机助手；没有就先装一个或添加 API 模型");
      return;
    }
    setSaving(true);
    try {
      await apiPost("/api/settings/agents", {
        ...(editingId ? { id: editingId } : {}),
        name: form.name.trim(),
        role: form.role.trim(),
        capability: form.capability.trim(),
        artifactFolder: form.artifactFolder.trim(),
        instanceId: form.instanceId,
        model: form.model,
        primary: form.primary,
      });
      if (form.model) {
        await apiPatch("/api/settings/models", { instanceId: form.instanceId, model: form.model }).catch(() => {
          /* 模型清单还没加载出来时允许先存 Agent，模型稍后再选 */
        });
      }
      await load();
      await reload();
      setForm(EMPTY);
      setEditingId(null);
      notify(editingId ? "Agent 已更新" : "Agent 已保存");
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (agent: AgentConfig) => {
    if (!window.confirm(`删除 Agent「${agent.name}」？已经派出去的活不受影响。`)) return;
    try {
      await apiDelete(`/api/settings/agents/${encodeURIComponent(agent.id)}`, {});
      await load();
      await reload();
      if (editingId === agent.id) {
        setEditingId(null);
        setForm(EMPTY);
      }
    } catch (err) {
      notify((err as Error).message);
    }
  };

  const makePrimary = async (agent: AgentConfig) => {
    try {
      await apiPost(`/api/settings/agents/${encodeURIComponent(agent.id)}/primary`, {});
      await load();
      await reload();
    } catch (err) {
      notify((err as Error).message);
    }
  };

  const rescan = async () => {
    setRescanning(true);
    setScanLoaded(false);
    try {
      const [items, modelList] = await Promise.all([
        scanOnce(true),
        apiGet<ModelsPayload>("/api/settings/models?refresh=1").then((payload) => {
          setModels(payload);
          return payload;
        }),
      ]);
      const count = (modelList.providers ?? []).reduce((sum, item) => sum + (item.models?.length ?? 0), 0);
      notify(`重新检测完成 · ${usableScans(items).length} 个助手 · 模型 ${count} 条`);
    } catch (err) {
      notify((err as Error).message || "检测失败");
    } finally {
      setScanLoaded(true);
      setRescanning(false);
    }
  };

  const rotateToken = async () => {
    try {
      const next = await apiPost<{ token?: string }>("/api/gateway/token", {});
      setToken(next.token ?? "");
      notify("token 已换新，旧的立刻失效");
    } catch (err) {
      notify((err as Error).message);
    }
  };

  const copyToken = async () => {
    try {
      await navigator.clipboard.writeText(token);
      notify("已复制 token");
    } catch {
      notify("复制失败，请手动选中复制");
    }
  };

  const modelLabelOf = (agent: AgentConfig) => {
    const info = models.agents?.find((item) => item.id === agent.id);
    const providerItem = providerFor(agent.instanceId ?? "");
    const label = providerItem?.models?.find((item) => item.id === (info?.model ?? agent.model))?.label;
    return {
      provider: info?.providerLabel || providerItem?.label || "未连接",
      model: label || info?.model || agent.model || "未选模型",
    };
  };

  const pendingHint = scan.filter((item) => (item.instanceId ?? item.name) !== "demo" && item.status !== "configured");

  return (
    <Modal title="Agent 设置" onClose={onClose} wide>
      {loading ? (
        <div className="login-wait">
          <span className="spinner" />
          <div className="login-copy">
            <b>正在读取 Agent 配置…</b>
            <p>稍等一下。</p>
          </div>
        </div>
      ) : error ? (
        <>
          <p className="modal-note">读取失败：{error}</p>
          <div className="modal-actions">
            <button className="btn btn-ghost" type="button" onClick={onClose}>
              关闭
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="modal-note">先在这里配好 Agent（身份、能力、连接哪个助手），再去项目里「接入 Agent」直接调用。每位 Agent 的模型分开设置。</p>

          <div className="agent-settings-list">
            {agents.length ? (
              agents.map((agent) => {
                const label = modelLabelOf(agent);
                return (
                  <div className={`agent-row ${editingId === agent.id ? "editing" : ""}`.trim()} key={agent.id}>
                    <div className="who">
                      <strong>
                        {agent.name}
                        {agent.primary ? <span className="badge warn">主 Agent</span> : null}
                        {agent.instanceId === "demo" ? <span className="badge">演示</span> : null}
                      </strong>
                      <span>
                        {agent.role}
                        {agent.capability ? ` · ${agent.capability}` : ""}
                      </span>
                      <span className="agent-model">
                        {label.provider} · {label.model}
                      </span>
                    </div>
                    <div className="row-actions">
                      {agent.primary ? null : (
                        <button className="btn btn-ghost btn-sm" type="button" onClick={() => void makePrimary(agent)}>
                          设为主
                        </button>
                      )}
                      <button className="btn btn-ghost btn-sm" type="button" onClick={() => startEdit(agent)}>
                        编辑
                      </button>
                      <button className="icon-btn" type="button" title="删除" onClick={() => void remove(agent)}>
                        <Icon name="x" className="size-4" />
                      </button>
                    </div>
                  </div>
                );
              })
            ) : (
              <p className="modal-note">还没有配置 Agent，用下面的表单加一个。</p>
            )}
          </div>

          <div className="agent-form">
            <div className="field">
              <label>名字</label>
              <input
                placeholder="例如：小淀"
                autoComplete="off"
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
              />
            </div>
            <div className="field">
              <label>身份</label>
              <input
                placeholder="例如：资料负责人"
                autoComplete="off"
                value={form.role}
                onChange={(event) => setForm({ ...form, role: event.target.value })}
              />
            </div>
            <div className="field">
              <label>能力</label>
              <input
                placeholder="例如：读资料、列缺口、出提纲"
                autoComplete="off"
                value={form.capability}
                onChange={(event) => setForm({ ...form, capability: event.target.value })}
              />
            </div>
            <div className="field">
              <label>产物文件夹</label>
              <input
                placeholder="例如：报表、代码（留空自动判断）"
                autoComplete="off"
                value={form.artifactFolder}
                onChange={(event) => setForm({ ...form, artifactFolder: event.target.value })}
              />
              <div className="hint">Agent 生成的文件放哪儿；项目里没有这个文件夹会自动建。</div>
            </div>

            <div className="field">
              <label>连接本机助手</label>
              <select value={form.instanceId} onChange={(event) => pickInstance(event.target.value)}>
                {!scanLoaded ? <option value="">正在检测本机助手…</option> : null}
                {scanLoaded && !usable.length ? <option value="">没有可用的执行器</option> : null}
                {form.instanceId === "demo" ? <option value="demo">Arrow 演示助手（演示，不会真干活）</option> : null}
                {usable.map((item) => {
                  const id = item.instanceId ?? item.name ?? "";
                  return (
                    <option key={id} value={id}>
                      {item.name ?? id}
                    </option>
                  );
                })}
              </select>
              <div className="hint">
                {!scanLoaded
                  ? "正在检测本机助手，稍等一下…"
                  : usable.length
                    ? "这里选的是真正干活的助手；身份和能力由上面两项决定。"
                    : "没检测到可用的本机助手。先安装或登录一个命令行 Agent，或添加 API 模型。"}
              </div>
              <button className="btn btn-ghost btn-sm" type="button" disabled={rescanning} onClick={() => void rescan()}>
                <Icon name="refresh" className="size-3.5" />
                {rescanning ? "检测中…" : "重新检测"}
              </button>
              {pendingHint.length ? (
                <div className="hint tz-dim">
                  不可用：
                  {pendingHint
                    .slice(0, 3)
                    .map((item) => `${item.name || item.instanceId}（${STATUS_TEXT[String(item.status)] ?? item.status}）`)
                    .join("、")}
                </div>
              ) : null}
              {scanLoaded && !usable.length ? (
                <div className="agent-empty">
                  <strong>这个实例没有可用的执行器</strong>
                  <p>装好任意一个本机 Agent 后点「重新检测」；也可以先保存，稍后再来选。</p>
                </div>
              ) : null}
            </div>

            <div className="field">
              <label>调用模型</label>
              <select
                value={form.model}
                disabled={!form.instanceId || !modelList.length}
                onChange={(event) => setForm({ ...form, model: event.target.value })}
              >
                <option value="">跟随默认</option>
                {modelList.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.label ?? model.id}
                  </option>
                ))}
              </select>
              {provider?.reason ? <div className="hint">{provider.reason}</div> : null}
              <div className="hint">只对这个 Agent 生效；换模型不会影响其他 Agent。</div>
            </div>

            <label className="checkline">
              <input
                type="checkbox"
                checked={form.primary}
                onChange={(event) => setForm({ ...form, primary: event.target.checked })}
              />
              设为主 Agent
            </label>
          </div>

          <div className="gateway-box">
            <div className="gateway-head">
              <strong>把 Arrow 当成一个 Agent 接入</strong>
              <span>外部脚本或别的编排器可以直接调它干活</span>
            </div>
            <div className="gateway-token">
              <code>{token || "—"}</code>
              <button className="btn btn-ghost btn-sm" type="button" onClick={() => void copyToken()}>
                复制 token
              </button>
              <button className="btn btn-ghost btn-sm" type="button" onClick={() => void rotateToken()}>
                换一个
              </button>
            </div>
            <pre className="gateway-code">{`curl -X POST http://localhost:${location.port || 4930}/api/gateway/run \\
  -H "content-type: application/json" \\
  -H "x-tongzhou-token: ${token || "TOKEN"}" \\
  -d '{"prompt":"看一下这个项目还差什么","wait":true}'`}</pre>
            <div className="hint">
              地址和 Agent 清单见 <code>/api/gateway/manifest</code>。外部调用遇到要授权写盘的动作会直接拒绝，不会偷偷改文件。
            </div>
          </div>

          <div className="modal-actions">
            {editingId ? (
              <button
                className="btn btn-ghost"
                type="button"
                onClick={() => {
                  setEditingId(null);
                  setForm(EMPTY);
                }}
              >
                取消编辑
              </button>
            ) : null}
            <button className="btn btn-ghost" type="button" onClick={onClose}>
              关闭
            </button>
            <button className="btn btn-dark" type="button" disabled={saving} onClick={() => void save()}>
              {saving ? "保存中…" : editingId ? "更新 Agent" : "保存 Agent"}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
