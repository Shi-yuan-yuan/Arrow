import { create } from "zustand";
import { apiDelete, apiGet, apiPatch, apiPost } from "@/lib/api";
import { mergeDelta } from "@/lib/delta";
import type { DeltaPayload, Message, Project, Snapshot, ViewId } from "@/lib/types";

type Phase = "loading" | "ready" | "error";

interface AppStore {
  data: Snapshot | null;
  phase: Phase;
  error: string;
  lastSeq: number;
  activeId: string | null;
  view: ViewId;
  drafts: Record<string, string>;
  targetAgent: string;
  notice: string;
  live: boolean;

  bootstrap: () => Promise<void>;
  reload: () => Promise<void>;
  catchUp: () => Promise<void>;
  applyDelta: (payload: DeltaPayload) => void;
  connect: () => void;
  disconnect: () => void;
  setActive: (id: string | null) => void;
  setView: (view: ViewId) => void;
  setDraft: (key: string, value: string) => void;
  setTargetAgent: (id: string) => void;
  notify: (text: string) => void;
  clearNotice: () => void;

  createProject: (sentence: string) => Promise<Project>;
  sendMessage: (projectId: string, text: string, channel: "collab" | "team", assistantId?: string) => Promise<void>;
  loadOlder: (projectId: string) => Promise<void>;
  answerQuestion: (projectId: string, messageId: string, optionId: string, text?: string) => Promise<void>;
  messageAction: (projectId: string, messageId: string, kind: "stop" | "revert" | "resend") => Promise<void>;
  setAskBeforeRun: (projectId: string, askBeforeRun: boolean) => Promise<void>;

  attachAssistant: (
    projectId: string,
    agent: { agentId: string; name: string; role?: string; capability?: string; instanceId?: string; model?: string; color?: string; primary?: boolean },
  ) => Promise<void>;
  removeAssistant: (projectId: string, assistantId: string) => Promise<void>;
  addConfig: (projectId: string, section: string, body: { label: string; detail?: string; command?: string }) => Promise<void>;
  toggleConfig: (projectId: string, section: string, itemId: string, enabled: boolean) => Promise<void>;
  removeConfig: (projectId: string, section: string, itemId: string) => Promise<void>;

  createPlan: (projectId: string, title: string) => Promise<void>;
  togglePlan: (itemId: string, done: boolean) => Promise<void>;
  archivePlan: (itemId: string, archived: boolean) => Promise<void>;
  toggleTask: (taskId: string, done: boolean) => Promise<void>;
  archiveTask: (taskId: string, archived: boolean) => Promise<void>;
  assignTask: (projectId: string, body: { title: string; owner: string; due?: string; source?: string; note?: string }) => Promise<void>;
  publishAnnouncement: (projectId: string, title: string, text: string) => Promise<void>;
  markAnnouncementRead: (projectId: string, id: string) => Promise<void>;
  markMentionsSeen: (projectId: string) => Promise<void>;
  createFolder: (projectId: string, name: string) => Promise<void>;
  deleteFile: (projectId: string, fileId: string) => Promise<void>;
  uploadFiles: (projectId: string, folder: string, files: File[]) => Promise<number>;

  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string, name: string) => Promise<void>;
  logout: () => Promise<void>;
}

let source: EventSource | null = null;
let retryTimer: number | null = null;
let reloadTimer: number | null = null;
let catchingUp = false;
let bootPromise: Promise<void> | null = null;
const loadingOlder = new Set<string>();

function scheduleReload() {
  if (reloadTimer) return;
  reloadTimer = window.setTimeout(() => {
    reloadTimer = null;
    if (document.hidden) return;
    void useApp.getState().reload().catch(() => {});
  }, 260);
}

export const useApp = create<AppStore>((set, get) => ({
  data: null,
  phase: "loading",
  error: "",
  lastSeq: 0,
  activeId: null,
  view: "collab",
  drafts: {},
  targetAgent: "",
  notice: "",
  live: false,

  bootstrap: async () => {
    if (bootPromise) return bootPromise;
    const run = (async () => {
      set({ phase: "loading", error: "" });
      try {
        const data = await apiGet<Snapshot>("/api/state");
        set({
          data,
          lastSeq: Number(data.seq) || 0,
          phase: "ready",
        });
        if (!data.needsLogin) get().connect();
      } catch (error) {
        set({ phase: "error", error: (error as Error).message });
      }
    })();
    bootPromise = run;
    try {
      await run;
    } finally {
      bootPromise = null;
    }
  },

  reload: async () => {
    const data = await apiGet<Snapshot>("/api/state");
    // 请求发出后可能已经有更新的增量到达，别让较旧的快照把新消息盖回去。
    if (Number(data.seq) < get().lastSeq) return;
    const activeId = get().activeId;
    set({
      data,
      lastSeq: Number(data.seq) || 0,
      phase: "ready",
      error: "",
      activeId: activeId && data.projects.some((project) => project.id === activeId) ? activeId : null,
    });
    if (data.needsLogin) get().disconnect();
  },

  // 断线续传：用 ?since= 补拉断线期间的增量；服务端缓冲已滚掉时退回整包快照。
  catchUp: async () => {
    if (catchingUp) return;
    catchingUp = true;
    try {
      const data = await apiGet<DeltaPayload>(`/api/state?since=${encodeURIComponent(get().lastSeq)}`);
      if (data.reset) await get().reload();
      else if (data.type === "delta") get().applyDelta(data);
      else await get().reload();
    } catch {
      await get().reload().catch(() => {});
    } finally {
      catchingUp = false;
    }
  },

  applyDelta: (payload) => {
    const data = get().data;
    if (!data) return;
    const seq = Number(payload.seq);
    if (Number.isFinite(seq)) {
      if (seq <= get().lastSeq) return; // 重复或陈旧推送
      set({ lastSeq: seq });
    }
    const next = mergeDelta(data, payload);
    const activeId = get().activeId;
    set({
      data: next,
      activeId: activeId && next.projects.some((project) => project.id === activeId) ? activeId : null,
    });
  },

  connect: () => {
    const { data, phase } = get();
    if (!data || phase !== "ready" || data.needsLogin) return;
    if (source) return;
    const client = new EventSource("/api/events");
    source = client;
    client.onopen = () => set({ live: true });
    client.onmessage = (event) => {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return; // 忽略脏消息
      }
      if (payload.type === "delta") {
        get().applyDelta(payload as unknown as DeltaPayload);
        return;
      }
      if (payload.type === "state") {
        scheduleReload();
        return;
      }
      if (payload.type === "hello") {
        const seq = Number(payload.seq);
        if (!Number.isFinite(seq)) return;
        // 序号对不上说明断线期间有增量没收到：先按 since 补拉。
        if (get().lastSeq && seq > get().lastSeq) void get().catchUp();
        else set({ lastSeq: Math.max(get().lastSeq, seq) });
        return;
      }
      if (payload.type === "notify" && payload.kind === "mention") {
        const where = payload.channel === "team" ? "团队群" : "协作群";
        get().notify(`${String(payload.author ?? "有人")} 在${where} @ 了你`);
      }
    };
    client.onerror = () => {
      client.close();
      if (source === client) source = null;
      set({ live: false });
      // 没登录时别反复重连，登录成功后 connect 会重新建立。
      if (get().data?.needsLogin) return;
      if (retryTimer) return;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        get().connect();
      }, 3000);
    };
  },

  disconnect: () => {
    if (retryTimer) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    source?.close();
    source = null;
    set({ live: false });
  },

  setActive: (id) => set({ activeId: id }),
  setView: (view) => set({ view }),
  setDraft: (key, value) => set((state) => ({ drafts: { ...state.drafts, [key]: value } })),
  setTargetAgent: (id) => set({ targetAgent: id }),
  notify: (text) => set({ notice: text }),
  clearNotice: () => set({ notice: "" }),

  createProject: async (sentence) => {
    const { project } = await apiPost<{ project: Project }>("/api/projects", { sentence });
    set({ activeId: project.id, view: "collab" });
    await get().reload();
    set({ activeId: project.id, view: "collab" });
    return project;
  },

  sendMessage: async (projectId, text, channel, assistantId) => {
    await apiPost(`/api/projects/${encodeURIComponent(projectId)}/messages`, {
      text,
      channel,
      ...(channel === "collab" && assistantId ? { assistantId } : {}),
    });
  },

  loadOlder: async (projectId) => {
    const data = get().data;
    const project = data?.projects.find((item) => item.id === projectId);
    const first = project?.messages[0]?.id;
    if (!data || !project || !first || loadingOlder.has(projectId)) return;
    loadingOlder.add(projectId);
    try {
      const result = await apiGet<{ messages: Message[]; hasMore: boolean }>(
        `/api/projects/${encodeURIComponent(projectId)}/messages?before=${encodeURIComponent(first)}&limit=60`,
      );
      const known = new Set(project.messages.map((message) => message.id));
      const older = (result.messages ?? []).filter((message) => !known.has(message.id));
      const latest = get().data;
      if (!latest) return;
      set({
        data: {
          ...latest,
          projects: latest.projects.map((item) =>
            item.id === projectId
              ? { ...item, messages: [...older, ...item.messages], hasMoreMessages: Boolean(result.hasMore) }
              : item,
          ),
        },
      });
    } finally {
      loadingOlder.delete(projectId);
    }
  },

  answerQuestion: async (projectId, messageId, optionId, text = "") => {
    await apiPost(`/api/projects/${encodeURIComponent(projectId)}/answers`, { messageId, optionId, text });
    await get().reload();
  },

  messageAction: async (projectId, messageId, kind) => {
    await apiPost(`/api/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/${kind}`, {});
    await get().reload();
  },

  setAskBeforeRun: async (projectId, askBeforeRun) => {
    await apiPatch(`/api/projects/${encodeURIComponent(projectId)}/settings`, { askBeforeRun });
  },

  attachAssistant: async (projectId, agent) => {
    await apiPost(`/api/projects/${encodeURIComponent(projectId)}/assistants`, agent);
    await get().reload();
  },

  removeAssistant: async (projectId, assistantId) => {
    await apiDelete(`/api/projects/${encodeURIComponent(projectId)}/assistants/${encodeURIComponent(assistantId)}`, {});
    await get().reload();
  },

  addConfig: async (projectId, section, body) => {
    await apiPost(`/api/projects/${encodeURIComponent(projectId)}/config`, { section, ...body });
    await get().reload();
  },

  toggleConfig: async (projectId, section, itemId, enabled) => {
    await apiPatch(`/api/projects/${encodeURIComponent(projectId)}/config`, { section, itemId, enabled });
    await get().reload();
  },

  removeConfig: async (projectId, section, itemId) => {
    await apiDelete(`/api/projects/${encodeURIComponent(projectId)}/config`, { section, itemId });
    await get().reload();
  },

  createPlan: async (projectId, title) => {
    await apiPost(`/api/projects/${encodeURIComponent(projectId)}/plan`, { title });
    await get().reload();
  },

  togglePlan: async (itemId, done) => {
    await apiPatch(`/api/plan/${encodeURIComponent(itemId)}`, { done });
    await get().reload();
  },

  archivePlan: async (itemId, archived) => {
    await apiPatch(`/api/plan/${encodeURIComponent(itemId)}`, { archived });
    await get().reload();
  },

  toggleTask: async (taskId, done) => {
    await apiPatch(`/api/tasks/${encodeURIComponent(taskId)}`, { done });
    await get().reload();
  },

  archiveTask: async (taskId, archived) => {
    await apiPatch(`/api/tasks/${encodeURIComponent(taskId)}`, { archived });
    await get().reload();
  },

  assignTask: async (projectId, body) => {
    await apiPost(`/api/projects/${encodeURIComponent(projectId)}/tasks`, body);
    await get().reload();
  },

  publishAnnouncement: async (projectId, title, text) => {
    await apiPost(`/api/projects/${encodeURIComponent(projectId)}/announcements`, { title, text });
    await get().reload();
  },

  markAnnouncementRead: async (projectId, id) => {
    await apiPost(`/api/projects/${encodeURIComponent(projectId)}/announcements`, { readId: id });
    await get().reload();
  },

  markMentionsSeen: async (projectId) => {
    const project = get().data?.projects.find((item) => item.id === projectId);
    if (!project?.mentionUnread) return;
    try {
      await apiPost("/api/mentions/seen", { projectId });
      await get().reload();
    } catch {
      /* 下次进页面再试 */
    }
  },

  createFolder: async (projectId, name) => {
    await apiPost(`/api/projects/${encodeURIComponent(projectId)}/folders`, { name });
    await get().reload();
  },

  deleteFile: async (projectId, fileId) => {
    await apiDelete(`/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`, {});
    await get().reload();
  },

  uploadFiles: async (projectId, folder, files) => {
    let done = 0;
    const failures: string[] = [];
    for (const file of files) {
      try {
        const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/files/upload`, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "x-file-name": encodeURIComponent(file.name),
            "x-file-folder": encodeURIComponent(folder),
            "content-type": file.type || "application/octet-stream",
          },
          body: file,
        });
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        if (!response.ok) throw new Error(payload.error || "上传失败");
        done += 1;
      } catch (error) {
        failures.push(`${file.name}：${(error as Error).message}`);
      }
    }
    if (done) await get().reload();
    if (failures.length) throw new Error(failures.join("；"));
    return done;
  },

  login: async (email, password) => {
    await apiPost("/api/auth/login", { email, password });
    await get().reload();
    get().connect();
  },

  register: async (email, password, name) => {
    await apiPost("/api/auth/register", { email, password, name });
    await get().reload();
    get().connect();
  },

  logout: async () => {
    await apiPost("/api/auth/logout", {});
    get().disconnect();
    set({ data: null, phase: "loading", lastSeq: 0, activeId: null });
    await get().reload();
  },
}));
