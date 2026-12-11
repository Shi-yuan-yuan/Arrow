import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { apiDelete, apiGet, apiPost } from "@/lib/api";
import type { AgentConfig, ModelsPayload, ScanItem } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

type Tab = "appearance" | "models" | "agent" | "storage" | "host" | "notify" | "about";

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "appearance", label: "外观" },
  { id: "models", label: "模型" },
  { id: "agent", label: "Agent" },
  { id: "storage", label: "存储" },
  { id: "host", label: "主机" },
  { id: "notify", label: "通知" },
  { id: "about", label: "关于" },
];

const THEME_KEY = "tongzhou-theme";
const SIZE_KEY = "tongzhou-ui-size";
const NOTIFY_KEY = "tz.notify";

type ThemeMode = "light" | "dark" | "system";
const THEMES: Array<{ id: ThemeMode; label: string; desc: string }> = [
  { id: "light", label: "浅色", desc: "明亮背景" },
  { id: "dark", label: "深色", desc: "低光环境" },
  { id: "system", label: "跟随系统", desc: "随电脑切换" },
];

const SIZES = [
  { id: "compact", label: "紧凑", desc: "内容更多" },
  { id: "default", label: "标准", desc: "100%" },
  { id: "large", label: "宽松", desc: "106%" },
  { id: "xlarge", label: "大", desc: "112%" },
];

function resolvedTheme(mode: ThemeMode): "light" | "dark" {
  if (mode !== "system") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === "light" || saved === "system" ? saved : "dark";
  });
  const mediaRef = useRef<MediaQueryList | null>(null);

  useEffect(() => {
    const apply = () => {
      document.documentElement.dataset.theme = resolvedTheme(mode);
    };
    apply();
    localStorage.setItem(THEME_KEY, mode);
    if (mode === "system") {
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      mediaRef.current = media;
      media.addEventListener("change", apply);
      return () => media.removeEventListener("change", apply);
    }
    return undefined;
  }, [mode]);

  return { mode, setMode };
}

interface TeamPayload {
  providers?: Array<{ id: string; name?: string; model?: string; hasKey?: boolean }>;
  providerId?: string;
}

interface CustomModel {
  id: string;
  name?: string;
  model?: string;
  baseUrl?: string;
  provider?: string;
  hasKey?: boolean;
  apiKeyMasked?: string;
  inputLimit?: string | number;
  outputLimit?: string | number;
}

interface CustomForm {
  id?: string;
  provider: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  inputLimit: string;
  outputLimit: string;
}

const EMPTY_MODEL: CustomForm = { provider: "custom", name: "", baseUrl: "", apiKey: "", model: "", inputLimit: "", outputLimit: "" };

interface StoragePayload {
  cacheDir?: string;
  workspaceDir?: string;
  defaultWorkspaceDir?: string;
  dbFile?: string;
  disk?: { total: number; free: number; used: number };
}

interface HostPayload {
  mode?: string;
  storage?: string;
  authRequired?: boolean;
  pairing?: boolean;
  canSwitch?: boolean;
  origin?: string;
  lanUrls?: string[];
  pairCode?: string;
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

const STATUS_TEXT: Record<string, string> = {
  configured: "可用",
  ready: "可用",
  demo: "演示",
  needs_install: "需要安装",
  needs_login: "需要登录",
  not_found: "没找到",
  not_acp: "不是 ACP 接口",
  failed: "检测失败",
  unknown: "状态未知",
};

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const notify = useApp((store) => store.notify);
  const reload = useApp((store) => store.reload);
  const openOverlay = useUi((store) => store.open);
  const closeOverlay = useUi((store) => store.close);

  const [tab, setTab] = useState<Tab>("appearance");
  const { mode, setMode } = useTheme();
  const [size, setSize] = useState(() => localStorage.getItem(SIZE_KEY) ?? "default");

  useEffect(() => {
    document.documentElement.dataset.uiSize = size;
    localStorage.setItem(SIZE_KEY, size);
  }, [size]);

  // 外观：头像
  const avatarInput = useRef<HTMLInputElement>(null);
  const [avatar, setAvatar] = useState("");
  const [avatarDraft, setAvatarDraft] = useState("");
  const [avatarStatus, setAvatarStatus] = useState("");

  // 模型
  const [team, setTeam] = useState<TeamPayload>({});
  const [customList, setCustomList] = useState<CustomModel[]>([]);
  const [customForm, setCustomForm] = useState<CustomForm | null>(null);
  const [modelStatus, setModelStatus] = useState("");
  const [modelBusy, setModelBusy] = useState(false);

  // Agent
  const [scan, setScan] = useState<ScanItem[]>([]);
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [models, setModels] = useState<ModelsPayload>({});
  const [agentLoading, setAgentLoading] = useState(false);

  // 存储 / 主机
  const [storage, setStorage] = useState<StoragePayload>({});
  const [workspaceInput, setWorkspaceInput] = useState("");
  const [storageStatus, setStorageStatus] = useState("");
  const [host, setHost] = useState<HostPayload>({});
  const [hostStatus, setHostStatus] = useState("");

  // 通知
  const [notifyState, setNotifyState] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem(NOTIFY_KEY) || "{}");
    } catch {
      return {};
    }
  });

  const loadAvatar = useCallback(async () => {
    try {
      const data = await apiGet<{ dataUrl?: string }>("/api/me/avatar");
      setAvatar(data.dataUrl ?? "");
    } catch {
      /* 拿不到就显示首字 */
    }
  }, []);

  const loadModels = useCallback(async () => {
    const [teamData, custom] = await Promise.all([
      apiGet<TeamPayload>("/api/settings/team"),
      apiGet<{ items?: CustomModel[] }>("/api/settings/custom-models"),
    ]);
    setTeam(teamData ?? {});
    setCustomList(custom.items ?? []);
  }, []);

  const loadAgents = useCallback(async () => {
    setAgentLoading(true);
    try {
      const [config, modelList, detected] = await Promise.all([
        apiGet<{ agents?: AgentConfig[] }>("/api/settings/agents"),
        apiGet<ModelsPayload>("/api/settings/models"),
        apiGet<{ items?: ScanItem[] }>("/api/agents/scan").catch(() => ({ items: [] as ScanItem[] })),
      ]);
      setAgents(config.agents ?? []);
      setModels(modelList ?? {});
      setScan(detected.items ?? []);
    } finally {
      setAgentLoading(false);
    }
  }, []);

  const loadStorage = useCallback(async () => {
    try {
      const data = await apiGet<StoragePayload>("/api/settings/storage");
      setStorage(data);
      setWorkspaceInput(data.workspaceDir ?? "");
    } catch (error) {
      setStorageStatus(`读取存储信息失败：${(error as Error).message}`);
    }
  }, []);

  const loadHost = useCallback(async () => {
    try {
      setHost(await apiGet<HostPayload>("/api/host"));
    } catch (error) {
      setHostStatus(`读取主机信息失败：${(error as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void loadAvatar();
  }, [loadAvatar]);

  useEffect(() => {
    if (tab === "models") void loadModels().catch((error: Error) => setModelStatus(`读取失败：${error.message}`));
    if (tab === "agent") void loadAgents().catch((error: Error) => notify(error.message));
    if (tab === "storage") void loadStorage();
    if (tab === "host") void loadHost();
  }, [tab, loadModels, loadAgents, loadStorage, loadHost, notify]);

  // 头像：选图后裁成 128×128，再上传。
  const pickAvatar = (file: File | undefined) => {
    if (!file) return;
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 128;
      canvas.height = 128;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const scale = Math.max(128 / image.width, 128 / image.height);
      const width = image.width * scale;
      const height = image.height * scale;
      ctx.drawImage(image, (128 - width) / 2, (128 - height) / 2, width, height);
      setAvatarDraft(canvas.toDataURL("image/png"));
      setAvatarStatus("确定后点「保存头像」");
    };
    image.onerror = () => setAvatarStatus("这张图读不出来，换一张试试");
    image.src = URL.createObjectURL(file);
  };

  const saveAvatar = async () => {
    if (!avatarDraft) return;
    try {
      await apiPost("/api/me/avatar", { dataUrl: avatarDraft });
      setAvatar(avatarDraft);
      setAvatarDraft("");
      setAvatarStatus("已保存，各处会立刻换成新头像");
      await reload();
    } catch (error) {
      setAvatarStatus(`保存失败：${(error as Error).message}`);
    }
  };

  const clearAvatar = async () => {
    try {
      await apiPost("/api/me/avatar", { clear: true });
      setAvatar("");
      setAvatarDraft("");
      setAvatarStatus("已恢复成文字头像");
      await reload();
    } catch (error) {
      setAvatarStatus(`清除失败：${(error as Error).message}`);
    }
  };

  const saveTeam = async (providerId: string) => {
    try {
      await apiPost("/api/settings/team", { providerId });
      await loadModels();
    } catch (error) {
      notify((error as Error).message);
    }
  };

  const openModelForm = (item: CustomModel | null) => {
    setModelStatus("");
    if (!item) {
      setCustomForm({ ...EMPTY_MODEL });
      return;
    }
    setCustomForm({
      id: item.id,
      provider: item.provider ?? "custom",
      name: item.name ?? "",
      baseUrl: item.baseUrl ?? "",
      apiKey: "",
      model: item.model ?? "",
      inputLimit: String(item.inputLimit ?? ""),
      outputLimit: String(item.outputLimit ?? ""),
    });
  };

  const testModel = async () => {
    if (!customForm) return;
    if (!/^https?:\/\//i.test(customForm.baseUrl)) {
      setModelStatus("接口地址要以 http:// 或 https:// 开头");
      return;
    }
    if (!customForm.model) {
      setModelStatus("先填模型名称");
      return;
    }
    setModelBusy(true);
    setModelStatus("正在测试连接…");
    try {
      const result = await apiPost<{ ok?: boolean; latency?: number; message?: string }>("/api/settings/custom-models/test", {
        id: customForm.id,
        baseUrl: customForm.baseUrl,
        apiKey: customForm.apiKey,
        model: customForm.model,
      });
      setModelStatus(result.ok ? `连接成功 · ${result.latency}ms` : `连接失败：${result.message ?? "未知原因"}`);
    } catch (error) {
      setModelStatus(`连接失败：${(error as Error).message}`);
    } finally {
      setModelBusy(false);
    }
  };

  const saveModel = async () => {
    if (!customForm) return;
    if (!/^https?:\/\//i.test(customForm.baseUrl)) {
      setModelStatus("接口地址要以 http:// 或 https:// 开头");
      return;
    }
    if (!customForm.model) {
      setModelStatus("先填模型名称");
      return;
    }
    setModelBusy(true);
    try {
      await apiPost("/api/settings/custom-models", {
        ...(customForm.id ? { id: customForm.id } : {}),
        provider: customForm.provider,
        name: customForm.name || customForm.model,
        baseUrl: customForm.baseUrl,
        apiKey: customForm.apiKey,
        model: customForm.model,
        inputLimit: customForm.inputLimit,
        outputLimit: customForm.outputLimit,
      });
      setCustomForm(null);
      setModelStatus("");
      await loadModels();
      notify("模型已保存");
    } catch (error) {
      setModelStatus(`保存失败：${(error as Error).message}`);
    } finally {
      setModelBusy(false);
    }
  };

  const removeModel = async (item: CustomModel) => {
    if (!window.confirm("删除这个模型？已接入它的 Agent 需要重新连接。")) return;
    try {
      await apiDelete(`/api/settings/custom-models/${encodeURIComponent(item.id)}`, {});
      await loadModels();
    } catch (error) {
      setModelStatus(`删除失败：${(error as Error).message}`);
    }
  };

  const openStorageDir = async (which: "cache" | "workspace") => {
    try {
      await apiPost("/api/settings/storage/open", { which });
    } catch (error) {
      setStorageStatus(`打不开目录：${(error as Error).message}`);
    }
  };

  const saveWorkspace = async () => {
    const path = workspaceInput.trim();
    if (!path) {
      setStorageStatus("先填一个目录");
      return;
    }
    try {
      const result = await apiPost<{ workspaceDir?: string }>("/api/settings/storage/workspace", { path });
      const saved = result?.workspaceDir || path;
      setStorageStatus(`已保存，新任务会写到：${saved}`);
      await loadStorage();
    } catch (error) {
      setStorageStatus(`更改失败：${(error as Error).message}`);
    }
  };

  const resetWorkspace = async () => {
    const fallback = storage.defaultWorkspaceDir;
    if (!fallback) return;
    setWorkspaceInput(fallback);
    try {
      const result = await apiPost<{ workspaceDir?: string }>("/api/settings/storage/workspace", { path: fallback });
      setStorageStatus(`已恢复到默认目录：${result?.workspaceDir || fallback}`);
      await loadStorage();
    } catch (error) {
      setStorageStatus(`恢复失败：${(error as Error).message}`);
    }
  };

  const switchHost = async (next: "local" | "cloud") => {
    if (host.mode === next) return;
    if (next === "cloud" && !window.confirm("切到账号模式后必须登录才能访问，确定切换？")) return;
    const localHost = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(location.hostname);
    if (next === "local" && !localHost && !window.confirm("当前不是本机地址，切到配对码模式会关闭登录，拿到配对码的人都能进，确定切换？")) {
      return;
    }
    try {
      await apiPost("/api/host/mode", { mode: next });
      location.reload();
    } catch (error) {
      setHostStatus((error as Error).message);
    }
  };

  const toggleNotify = (key: string) => {
    const next = { ...notifyState, [key]: !notifyState[key] };
    setNotifyState(next);
    localStorage.setItem(NOTIFY_KEY, JSON.stringify(next));
  };

  const modelLabel = (agent: AgentConfig) => {
    const info = models.agents?.find((item) => item.id === agent.id);
    const provider = models.providers?.find((item) => item.instanceId === agent.instanceId);
    const current = info?.model ?? agent.model ?? "";
    return `${info?.providerLabel || provider?.label || "未连接"} · ${
      provider?.models?.find((item) => item.id === current)?.label || current || "未选模型"
    }`;
  };

  const disk = storage.disk;
  const percent = disk && disk.total ? Math.max(0, Math.min(100, (disk.used / disk.total) * 100)) : 0;

  return (
    <Modal title="设置" onClose={onClose} wide>
      <div className="set-layout">
        <nav className="set-nav">
          {TABS.map((item) => (
            <button key={item.id} className={item.id === tab ? "on" : ""} type="button" onClick={() => setTab(item.id)}>
              {item.label}
            </button>
          ))}
        </nav>

        <div className="set-panes">
          {tab === "appearance" && (
            <>
              <section className="set-section">
                <p className="set-label">我的头像</p>
                <div className="set-avatar-row">
                  <span className="set-avatar-preview">
                    {avatarDraft || avatar ? <img src={avatarDraft || avatar} alt="" /> : "我"}
                  </span>
                  <div className="set-avatar-tools">
                    <input
                      ref={avatarInput}
                      type="file"
                      accept="image/*"
                      hidden
                      onChange={(event) => pickAvatar(event.target.files?.[0])}
                    />
                    <button className="btn btn-ghost btn-sm" type="button" onClick={() => avatarInput.current?.click()}>
                      选择图片
                    </button>
                    <button className="btn btn-dark btn-sm" type="button" disabled={!avatarDraft} onClick={() => void saveAvatar()}>
                      保存头像
                    </button>
                    <button className="btn btn-ghost btn-sm" type="button" onClick={() => void clearAvatar()}>
                      清除
                    </button>
                    {avatarStatus ? <span className="set-status">{avatarStatus}</span> : null}
                  </div>
                </div>
              </section>

              <section className="set-section">
                <p className="set-label">主题</p>
                <div className="set-choices">
                  {THEMES.map((item) => (
                    <button
                      key={item.id}
                      className={`set-choice ${mode === item.id ? "on" : ""}`.trim()}
                      type="button"
                      onClick={() => setMode(item.id)}
                    >
                      <strong>{item.label}</strong>
                      <small>{item.desc}</small>
                    </button>
                  ))}
                </div>
              </section>

              <section className="set-section">
                <p className="set-label">界面大小</p>
                <p className="set-desc">只保存在本机。</p>
                <div className="set-choices">
                  {SIZES.map((item) => (
                    <button
                      key={item.id}
                      className={`set-choice ${size === item.id ? "on" : ""}`.trim()}
                      type="button"
                      onClick={() => setSize(item.id)}
                    >
                      <strong>{item.label}</strong>
                      <small>{item.desc}</small>
                    </button>
                  ))}
                </div>
              </section>
            </>
          )}

          {tab === "models" && (
            <>
              <section className="set-section">
                <p className="set-label">团队助手用哪个模型</p>
                <p className="set-desc">@ 团队助手时用它；不选只用本机摘要。</p>
                <select className="set-select" value={team.providerId ?? ""} onChange={(event) => void saveTeam(event.target.value)}>
                  <option value="">不配置（只用本机摘要）</option>
                  {(team.providers ?? []).map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name || item.model}
                      {item.hasKey ? "" : "（缺 Key）"}
                    </option>
                  ))}
                </select>
              </section>

              <section className="set-section">
                <div className="set-section-head">
                  <div>
                    <p className="set-label">自定义模型</p>
                    <p className="set-desc">OpenAI 兼容接口；保存后在 Agent 设置里选。</p>
                  </div>
                  <button className="btn btn-dark btn-sm" type="button" onClick={() => openModelForm(null)}>
                    添加模型
                  </button>
                </div>
                <div className="set-model-list">
                  {customList.length ? (
                    customList.map((item) => (
                      <div className="set-model-item" key={item.id}>
                        <div className="set-model-copy">
                          <strong>{item.name}</strong>
                          <small>
                            {item.model} · {item.baseUrl}
                          </small>
                        </div>
                        <span className="set-model-key">{item.hasKey ? item.apiKeyMasked : "无 Key"}</span>
                        <div className="row-actions">
                          <button className="btn btn-ghost btn-sm" type="button" onClick={() => openModelForm(item)}>
                            编辑
                          </button>
                          <button className="btn btn-ghost btn-sm" type="button" onClick={() => void removeModel(item)}>
                            删除
                          </button>
                        </div>
                      </div>
                    ))
                  ) : (
                    <p className="set-desc">还没有自定义模型。</p>
                  )}
                </div>
              </section>

              {customForm && (
                <section className="set-section">
                  <p className="set-label">{customForm.id ? "编辑模型" : "添加模型"}</p>
                  <div className="field">
                    <label>供应商（仅支持 OpenAI 兼容协议 API）</label>
                    <select
                      value={customForm.provider}
                      onChange={(event) => setCustomForm({ ...customForm, provider: event.target.value })}
                    >
                      <option value="custom">自定义</option>
                      <option value="openai">OpenAI</option>
                      <option value="deepseek">DeepSeek</option>
                    </select>
                  </div>
                  <div className="field">
                    <label>接口地址</label>
                    <input
                      placeholder="https://api.example.com/v1/chat/completions"
                      autoComplete="off"
                      value={customForm.baseUrl}
                      onChange={(event) => setCustomForm({ ...customForm, baseUrl: event.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>API Key</label>
                    <input
                      type="password"
                      placeholder={customForm.id ? "已保存，留空不修改" : "输入你的 API Key"}
                      autoComplete="off"
                      value={customForm.apiKey}
                      onChange={(event) => setCustomForm({ ...customForm, apiKey: event.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>模型名称</label>
                    <input
                      placeholder="例如 gpt-4o 或 openai/gpt-4o"
                      autoComplete="off"
                      value={customForm.model}
                      onChange={(event) => setCustomForm({ ...customForm, model: event.target.value })}
                    />
                  </div>
                  <div className="field-row">
                    <div className="field">
                      <label>显示名称（可选）</label>
                      <input
                        placeholder="不填就用模型名"
                        autoComplete="off"
                        value={customForm.name}
                        onChange={(event) => setCustomForm({ ...customForm, name: event.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label>输入上限</label>
                      <select
                        value={customForm.inputLimit}
                        onChange={(event) => setCustomForm({ ...customForm, inputLimit: event.target.value })}
                      >
                        <option value="">使用提供商默认值</option>
                        <option value="32000">32K</option>
                        <option value="64000">64K</option>
                        <option value="128000">128K</option>
                        <option value="256000">256K</option>
                      </select>
                    </div>
                    <div className="field">
                      <label>输出上限</label>
                      <select
                        value={customForm.outputLimit}
                        onChange={(event) => setCustomForm({ ...customForm, outputLimit: event.target.value })}
                      >
                        <option value="">使用提供商默认值</option>
                        <option value="8000">8K</option>
                        <option value="16000">16K</option>
                        <option value="32000">32K</option>
                        <option value="64000">64K</option>
                      </select>
                    </div>
                  </div>
                  {modelStatus ? <div className="set-status">{modelStatus}</div> : null}
                  <div className="modal-actions">
                    <button className="btn btn-ghost" type="button" disabled={modelBusy} onClick={() => void testModel()}>
                      测试连接
                    </button>
                    <button className="btn btn-ghost" type="button" onClick={() => setCustomForm(null)}>
                      取消
                    </button>
                    <button className="btn btn-dark" type="button" disabled={modelBusy} onClick={() => void saveModel()}>
                      保存
                    </button>
                  </div>
                </section>
              )}
            </>
          )}

          {tab === "agent" && (
            <>
              <section className="set-section">
                <div className="set-section-head">
                  <div>
                    <p className="set-label">本机检测到的 Agent</p>
                    <p className="set-desc">还要配好模型才能用。</p>
                  </div>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => void loadAgents()}>
                    <Icon name="refresh" className="size-3.5" />
                    {agentLoading ? "检测中…" : "重新检测"}
                  </button>
                </div>
                <div className="set-detect-list">
                  {scan.length ? (
                    scan.map((item) => (
                      <div className="set-detect-item" key={item.instanceId ?? item.name}>
                        <strong>{item.name}</strong>
                        <span className={`set-tag ${item.status === "configured" ? "ok" : ""}`.trim()}>
                          {STATUS_TEXT[String(item.status)] ?? item.status}
                        </span>
                        <small>{item.message}</small>
                      </div>
                    ))
                  ) : (
                    <p className="set-desc">{agentLoading ? "正在扫描…" : "没有检测到本机 Agent。"}</p>
                  )}
                </div>
              </section>

              <section className="set-section">
                <p className="set-label">每位 Agent 独立模型</p>
                <p className="set-desc">每个 Agent 单独选模型，互不影响。</p>
                <div className="set-model-list">
                  {agents.length ? (
                    agents.map((agent) => (
                      <div className="set-model-item" key={agent.id}>
                        <div className="set-model-copy">
                          <strong>
                            {agent.name}
                            {agent.primary ? <span className="badge warn">主 Agent</span> : null}
                          </strong>
                          <small>
                            {agent.role} · {modelLabel(agent)}
                          </small>
                        </div>
                      </div>
                    ))
                  ) : (
                    <p className="set-desc">还没有配置 Agent。</p>
                  )}
                </div>
                <div className="modal-actions">
                  <button
                    className="btn btn-dark btn-sm"
                    type="button"
                    onClick={() => {
                      closeOverlay();
                      openOverlay("agents");
                    }}
                  >
                    打开 Agent 设置
                  </button>
                </div>
              </section>
            </>
          )}

          {tab === "storage" && (
            <>
              <section className="set-section">
                <p className="set-label">系统缓存目录</p>
                <div className="set-path-row">
                  <code>{storage.cacheDir ?? "读取中…"}</code>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => void openStorageDir("cache")}>
                    打开目录
                  </button>
                </div>
                <div className="set-disk">
                  <span className="set-disk-track">
                    <i style={{ width: `${percent.toFixed(1)}%` }} />
                  </span>
                  <span className="set-disk-copy">
                    {disk ? `已用 ${formatBytes(disk.used)} / 共 ${formatBytes(disk.total)} · 可用 ${formatBytes(disk.free)}` : "磁盘占用读取中…"}
                  </span>
                </div>
              </section>
              <section className="set-section">
                <p className="set-label">工作空间存储路径</p>
                <p className="set-desc">只影响新任务，已有数据不动。</p>
                <div className="set-path-row">
                  <code>{storage.workspaceDir ?? "读取中…"}</code>
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => void openStorageDir("workspace")}>
                    打开目录
                  </button>
                </div>
                <div className="set-path-edit">
                  <input
                    placeholder="例如：D:\\workbuddy"
                    autoComplete="off"
                    value={workspaceInput}
                    onChange={(event) => setWorkspaceInput(event.target.value)}
                  />
                  <button className="btn btn-dark btn-sm" type="button" onClick={() => void saveWorkspace()}>
                    更改
                  </button>
                  <button
                    className="btn btn-ghost btn-sm"
                    type="button"
                    disabled={!storage.defaultWorkspaceDir || storage.workspaceDir === storage.defaultWorkspaceDir}
                    onClick={() => void resetWorkspace()}
                  >
                    恢复默认
                  </button>
                </div>
                {storageStatus ? <div className="set-status">{storageStatus}</div> : null}
              </section>
            </>
          )}

          {tab === "host" && (
            <>
              <section className="set-section">
                <p className="set-label">当前模式</p>
                <div className="set-row">
                  <div className="set-row-copy">
                    <strong>{host.mode === "cloud" ? "账号模式（需登录）" : "配对码模式（免登录）"}</strong>
                    <small>{host.mode === "cloud" ? "所有人用账号登录" : "凭配对码加入，不用注册"}</small>
                  </div>
                  <span className="set-tag ok">{host.mode === "cloud" ? "需登录" : "免登录"}</span>
                </div>
                <div className="set-row">
                  <div className="set-row-copy">
                    <strong>登录方式</strong>
                    <small>切换后立即生效</small>
                  </div>
                  <div className="set-seg">
                    <button
                      className={host.mode !== "cloud" ? "on" : ""}
                      type="button"
                      disabled={!host.canSwitch}
                      onClick={() => void switchHost("local")}
                    >
                      配对码
                    </button>
                    <button
                      className={host.mode === "cloud" ? "on" : ""}
                      type="button"
                      disabled={!host.canSwitch}
                      onClick={() => void switchHost("cloud")}
                    >
                      账号
                    </button>
                  </div>
                </div>
                <div className="set-host-grid">
                  <div>
                    <span>数据存放</span>
                    <strong>{host.storage === "supabase" ? "云端 Postgres" : "本地 db.json"}</strong>
                  </div>
                  <div>
                    <span>登录要求</span>
                    <strong>{host.authRequired ? "必须登录" : "可不登录"}</strong>
                  </div>
                  <div>
                    <span>配对码</span>
                    <strong>{host.pairing ? "启用" : "停用"}</strong>
                  </div>
                  <div>
                    <span>访问地址</span>
                    <strong className="mono">{host.origin ?? "—"}</strong>
                  </div>
                </div>
                {host.lanUrls?.length ? (
                  <>
                    <p className="set-desc">同一网络内可访问：</p>
                    <div className="set-lan-list">
                      {host.lanUrls.map((url) => (
                        <code key={url}>{url}</code>
                      ))}
                    </div>
                  </>
                ) : null}
                {hostStatus ? <div className="set-status">{hostStatus}</div> : null}
              </section>
              <section className="set-section">
                <p className="set-label">两种登录方式</p>
                <p className="set-desc">配对码适合自用或局域网；账号适合公网、多人。放到公网就一定开着登录。</p>
              </section>
            </>
          )}

          {tab === "notify" && (
            <section className="set-section">
              <p className="set-label">协作提醒</p>
              {[
                { key: "mention", label: "@ 提及提醒", desc: "有人或 Agent 在消息里 @ 我时提醒。" },
                { key: "task", label: "任务完成提醒", desc: "自己或 Agent 的任务完成时提醒。" },
                { key: "sound", label: "声音", desc: "提醒时播放一声轻提示。" },
              ].map((item) => (
                <div className="set-row" key={item.key}>
                  <div className="set-row-copy">
                    <strong>{item.label}</strong>
                    <small>{item.desc}</small>
                  </div>
                  <button
                    className={`set-switch ${notifyState[item.key] ? "on" : ""}`.trim()}
                    type="button"
                    role="switch"
                    aria-checked={Boolean(notifyState[item.key])}
                    onClick={() => toggleNotify(item.key)}
                  />
                </div>
              ))}
              <p className="set-desc">只保存在本机；系统权限由浏览器管。</p>
            </section>
          )}

          {tab === "about" && (
            <section className="set-section">
              <p className="set-label">关于</p>
              <dl className="set-about">
                <div>
                  <dt>应用</dt>
                  <dd>Arrow · 团队协作台</dd>
                </div>
                <div>
                  <dt>版本</dt>
                  <dd>v{__APP_VERSION__}（React）</dd>
                </div>
                <div>
                  <dt>数据</dt>
                  <dd>{host.storage === "supabase" ? "云端 Postgres" : "本地 db.json"}</dd>
                </div>
                <div>
                  <dt>发送消息</dt>
                  <dd>Enter 发送，Shift + Enter 换行</dd>
                </div>
                <div>
                  <dt>提及</dt>
                  <dd>输入 @ 选择人或 Agent</dd>
                </div>
              </dl>
            </section>
          )}
        </div>
      </div>
      <div className="modal-actions">
        <button className="btn btn-dark" type="button" onClick={onClose}>
          完成
        </button>
      </div>
    </Modal>
  );
}
