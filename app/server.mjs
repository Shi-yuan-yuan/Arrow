// 同舟 · 团队协作台 —— 服务端（零依赖）
// 数据落在 data/db.json，改动通过 SSE 推给所有打开的窗口。

import * as NodeHttp from "node:http";
import * as NodeFs from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { randomUUID, randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire as NodeCreateRequire } from "node:module";
import { mountRemoteAgents } from "./remote-agents.mjs";
import { parseUnifiedDiff, parseUntracked, syntheticFile, diffSummary } from "./diff.mjs";
import { aggregateUsage, formatUsageReport } from "./usage.mjs";
import { createStore, flushWrites } from "./storage.mjs";
import { createBlobs } from "./blob-storage.mjs";
import { pairCode, readCookies, signCookie, verifyCookie, hashPassword, verifyPassword } from "./lib/auth.mjs";
import { CONFIG_SECTIONS, normalizeConfig, defaultConfig } from "./lib/config.mjs";
import {
  GIT_IDENTITY,
  samePath,
  gitSync,
  gitRun,
  gitInfo,
  workspaceRepo,
  safeWorkspacePath,
  snapshotGitTree,
  listWorkspaceFiles,
  restoreCheckpoint,
  revertWorkspacePatch,
  diffAgainstTree,
} from "./lib/git.mjs";
import { createLeaseRegistry, describeLease } from "./lib/leases.mjs";
import { createWorktreeService } from "./lib/worktrees.mjs";
import { deriveRunStatus, runLink } from "./lib/run-events.mjs";
import { migrateToV10 } from "./lib/schema.mjs";
import { BLUEPRINT_SECTIONS, buildProjectBrief, briefHash, ruleBlueprint, validateBlueprint, mergeBlueprint, mergeLlmBlueprint } from "./lib/blueprint.mjs";
import { createRepoService, normalizeRepoConfig } from "./lib/repos.mjs";
import { createRunStore } from "./lib/run-store.mjs";
import { createRunEventLog } from "./lib/run-event-log.mjs";
import {
  addDispatchTask,
  applyRunToDispatch,
  bindDispatchRun,
  createDispatchRecord,
  pruneDispatches,
} from "./lib/dispatch.mjs";
import { mergeUsage, normalizeUsage, tokensTotal } from "./lib/usage-ledger.mjs";

// 工作区租约：同一目录同一时间只让一个任务写。运行中的任务重启后本来就会中断，
// 所以只放内存，不落盘，避免留下永远释放不了的幽灵锁。
const workspaceLeases = createLeaseRegistry();

// 工作区能力骨架：路由只做参数校验和调用，业务逻辑由 F1~F4 往各自函数里填。
// 骨架阶段 list/get/ensure/merge/discard 委托现有实现，已发布功能不回退。
const worktreeService = createWorktreeService({
  // —— 共用依赖：四个功能都从这里取，避免各自改 server.mjs 造成合并冲突 ——
  git: (args, cwd) => gitSync(args, cwd),
  identity: GIT_IDENTITY,
  exists: (target) => NodeFs.existsSync(target),
  projectRepo: (projectId) => ensureProjectRepo(projectId),
  projectWorkspace: (projectId) => workspaceFor(projectId),
  // 纯路径拼接：列表只读探测时不能顺带把项目工作区目录 / 项目说明.txt 建出来。
  worktreeDir: (projectId, agentId) => NodePath.join(workspaceRoot(), projectId, PARALLEL_WORKTREES, agentId),
  leaseHolder: (dir) => workspaceLeases.holder(dir),
  recordCheckpoint: (project, dir, meta) => recordCheckpoint(project, dir, meta),
  env: process.env,
  now: () => Date.now(),

  // —— 骨架阶段委托现有实现 ——
  list(project) {
    return {
      enabled: Boolean(project.parallel),
      worktrees: (project.assistants ?? []).map((agent) => {
        try {
          return worktreeInfo(project.id, agent);
        } catch (error) {
          return {
            agentId: agent.id,
            agentName: agent.name,
            branch: `agent/${agent.id}`,
            changed: 0,
            ahead: 0,
            error: String(error.message ?? error),
          };
        }
      }),
    };
  },
  get(project, agentId) {
    const agent = (project.assistants ?? []).find((item) => item.id === agentId);
    if (!agent) return { error: "没有这位 Agent", status: 404 };
    const info = worktreeInfo(project.id, agent);
    const path = NodePath.join(workspaceRoot(), project.id, PARALLEL_WORKTREES, agentId);
    const holder = workspaceLeases.holder(path);
    return {
      ...info,
      path,
      exists: NodeFs.existsSync(path),
      behind: 0,
      lastAt: null,
      sizeBytes: null,
      leased: holder ? { agentName: holder.agentName ?? "", task: holder.label ?? "", since: holder.since } : null,
      merged: false,
    };
  },
  ensure(project, agentId) {
    return { path: agentWorktree(project.id, agentId), branch: `agent/${agentId}` };
  },
  merge(project, agentId) {
    // 合并会写主工作区，丢弃会写这位 Agent 的 worktree：两边有人在跑都先拒绝。
    const busy = workspaceLeases.holder(workspaceFor(project.id)) ?? workspaceLeases.holder(agentWorktree(project.id, agentId));
    if (busy) {
      return { error: `${describeLease(busy)}正在这个工作区里干活，等这一轮结束再合并`, lease: busy, status: 409 };
    }
    try {
      return { ok: true, output: mergeAgentWorktree(project.id, agentId) };
    } catch (error) {
      return { error: `合并没成功：${String(error.stderr ?? error.message ?? error).slice(0, 400)}`, status: 409 };
    }
  },
  discard(project, agentId) {
    const busy = workspaceLeases.holder(agentWorktree(project.id, agentId));
    if (busy) {
      return { error: `${describeLease(busy)}还在这个 worktree 里干活，等这一轮结束再丢弃`, lease: busy, status: 409 };
    }
    try {
      discardAgentWorktree(project.id, agentId);
      return { ok: true };
    } catch {
      return { ok: true };
    }
  },
});

const APP_DIR = NodePath.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = NodePath.join(APP_DIR, "public");

// 项目仓库服务：clone/link/fetch/pull/push/PR 的实现都在 lib/repos.mjs，这里只注入运行环境。
const repoService = createRepoService({
  workspaceDir: (project) => NodePath.join(workspaceRoot(), project.id),
  secretFor: (project) => repoSecret(project.id),
  secretClear: (project) => clearRepoSecret(project.id),
  exists: (target) => NodeFs.existsSync(target),
  hasCommand: (command) => commandExists(command),
  fetchImpl: (input, init) => fetch(input, init),
  leaseHolder: (dir) => workspaceLeases.holder(dir),
  env: process.env,
  now: () => Date.now(),
});

// 本地/自托管配置：app/.env 里的键值补进 process.env，已经存在的环境变量优先。
// 这样不管谁启动服务（本机 node、WorkBuddy、Docker），Supabase 和主机模式都不会丢。
try {
  for (const line of NodeFs.readFileSync(NodePath.join(APP_DIR, ".env"), "utf8").split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const eq = text.indexOf("=");
    if (eq < 1) continue;
    const key = text.slice(0, eq).trim();
    let value = text.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
} catch {
  /* 没有 .env 就只用环境变量 */
}

// 部署到只读运行环境时用 DATA_DIR 指到临时目录；本地不设就还是 app/data。
const DATA_DIR = process.env.DATA_DIR ? NodePath.resolve(process.env.DATA_DIR) : NodePath.join(APP_DIR, "data");
const WORKSPACE_DIR = NodePath.join(DATA_DIR, "workspaces");
const DB_FILE = process.env.DB_FILE ? NodePath.resolve(process.env.DB_FILE) : NodePath.join(DATA_DIR, "db.json");
const AGENT_SCAN_DIR = NodePath.resolve(APP_DIR, "../tools/agent-scan");
const LOCAL_PROVIDER_SETTINGS_FILE = NodePath.join(
  process.env.USERPROFILE || process.env.HOME || "",
  ".t3",
  "dev",
  "settings.json",
);
const PORT = Number(process.env.PORT ?? 4930);
// 主机模式：local = 自己电脑/局域网当主机（配对码加入，免登录）；
// cloud = 云服务器（账号登录，数据走云端存储）。默认按环境判断，可在运行时切换。
const CLOUD_STORAGE = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY);
const DEFAULT_HOST_MODE =
  (process.env.HOST_MODE ?? "").toLowerCase() === "cloud" ||
  (!process.env.HOST_MODE && (process.env.AUTH_REQUIRED === "1" || process.env.AUTH_REQUIRED === "true" || CLOUD_STORAGE))
    ? "cloud"
    : "local";
// 运行时切换写在实例自己的数据目录里，不会串到另一台机器/另一个部署。
const HOST_MODE_FILE = NodePath.join(DATA_DIR, "host-mode.json");
let hostMode = (() => {
  try {
    const saved = JSON.parse(NodeFs.readFileSync(HOST_MODE_FILE, "utf8"));
    if (saved?.mode === "local" || saved?.mode === "cloud") return saved.mode;
  } catch {
    /* 没有保存过就按环境默认 */
  }
  return DEFAULT_HOST_MODE;
})();
// 本地和云端都要求先登录/注册：打开应用先认人，不再有「本机默认是我」的免登录入口。
const authRequired = () => true;
// 默认监听全部网卡：同一个工作区可被局域网里的其他机器打开（跨机协同）。
const HOST = process.env.HOST ?? "0.0.0.0";
const MACHINE = (process.env.TZ_MACHINE ?? NodeOs.hostname() ?? "本机").slice(0, 24);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

// ---------- 数据 ----------

const now = () => Date.now();
const uid = (prefix) => `${prefix}_${randomUUID().slice(0, 8)}`;
const minutesAgo = (m) => now() - m * 60_000;

// CodeBuddy 的官方模型清单不在这里写死：运行时从 `codebuddy --help` 里解析（见 codebuddyOfficialModels）。
// 手抄清单出过严重事故——混进过 gpt-6-astra、gemini-3.5-flash 这类 CLI 根本不认的 id，
// 选中后 CLI 静默回落 auto，悄悄花平台额度。
// 自定义模型的 id 由 CLI 自己分配（带 custom-local: 前缀），只能从它的配置里读，不能猜。
const DEFAULT_MODEL = "deepseek-v4.1-flash";

// 团队助手是平台级的：只在团队群里被 @ 时出面，不进协作群的派活列表。
const TEAM_ASSISTANT = {
  id: "ag_team",
  name: "团队助手",
  role: "总结讨论 · 研读资料 · 给建议",
  color: "#2f6f5e",
  capability: "读群里的讨论和资料区，帮你总结、分类、提建议",
  instanceId: "codebuddy",
};

const ADMIN_ROLES = ["组长", "管理员", "发起人"];

function isAdmin(project, name = db?.me?.name ?? "我") {
  const member = (project?.members ?? []).find((m) => m.name === name);
  return Boolean(member && ADMIN_ROLES.includes(String(member.role ?? "")));
}

// 谁被 @ 了还没看：「与我相关」的角标就靠这个数。
function mentionUnread(project, name) {
  if (!name) return 0;
  return (project?.messages ?? []).filter((message) => {
    if (message.author === name) return false;
    if (!(message.mentions ?? []).some((item) => item.name === name)) return false;
    return !(message.seenBy ?? []).includes(name);
  }).length;
}

function seed() {
  const me = { id: "u_me", name: "我", color: "#1c1c20" };
  return {
    version: 10,
    accounts: [],
    agents: [],
    llm: { model: DEFAULT_MODEL },
    models: { codebuddy: DEFAULT_MODEL },
    customModels: [],
    settings: { workspaceDir: null },
    gateway: { token: randomUUID().replace(/-/g, "").slice(0, 24) },
    me,
    net: { code: pairCode(), machine: MACHINE, at: Date.now() },
    people: [{ ...me, at: Date.now(), machine: MACHINE }],
    acpSessions: {},
    runEvents: {},
    runIndex: {},
    projects: [],
  };
}

function migrateDb(raw) {
  try {
    if (!raw || typeof raw !== "object") return null;
    if (raw.version === 3 || raw.version === 2) {
      raw.version = 4;
      raw.agents = Array.isArray(raw.agents) ? raw.agents : [];
    }
    if (raw.version === 4) {
      raw.version = 5;
      // 老数据升级：给两个示例项目补上公告与个人计划，免得新页签全空。
      for (const project of raw.projects ?? []) {
        if (project.id === "p_water") {
          project.announcements = project.announcements ?? [
            {
              id: "an_water_1",
              author: "我",
              title: "周四晚 8 点前交数据口径",
              text: "这周四晚 8 点前，把各自手上的数据口径发到群里。评审最认数字来源，先把这块对齐，报告骨架再往下写。",
              at: minutesAgo(300),
              readBy: ["我", "陈老师"],
            },
            {
              id: "an_water_2",
              author: "陈老师",
              title: "访谈记录统一放资料区",
              text: "访谈记录不要私发，统一放到资料区，方便助手一起读。文件名按「日期—对象—记录人」来。",
              at: minutesAgo(180),
              readBy: ["陈老师"],
            },
          ];
          project.plan = project.plan ?? [
            { id: "pl_water_1", title: "把三年水质数据核一遍", owner: "我", state: "done", at: minutesAgo(260) },
            { id: "pl_water_2", title: "读完 6 份访谈记录", owner: "我", state: "running", at: minutesAgo(120) },
            { id: "pl_water_3", title: "列出报告提纲的四个一级标题", owner: "我", state: "todo", at: minutesAgo(60) },
            { id: "pl_water_4", title: "约陈老师对一次评审要点", owner: "小赵", state: "running", at: minutesAgo(90) },
          ];
        }
        if (project.id === "p_platform") {
          project.announcements = project.announcements ?? [
            {
              id: "an_platform_1",
              author: "我",
              title: "试用只记可复现的问题",
              text: "反馈时写清操作路径和截图，说不清复现步骤的先不进清单。周五收一轮。",
              at: minutesAgo(560),
              readBy: [],
            },
          ];
          project.plan = project.plan ?? [
            { id: "pl_platform_1", title: "写一份试用任务清单", owner: "我", state: "running", at: minutesAgo(520) },
            { id: "pl_platform_2", title: "把反馈按模块归档", owner: "我", state: "todo", at: minutesAgo(300) },
          ];
        }
      }
    }
    if (raw.version === 5) {
      raw.acpSessions = raw.acpSessions ?? {};
      raw.agents = Array.isArray(raw.agents) ? raw.agents : [];
      raw.customModels = Array.isArray(raw.customModels) ? raw.customModels : [];
      raw.settings = raw.settings && typeof raw.settings === "object" ? raw.settings : { workspaceDir: null };
      raw.llm = raw.llm?.model ? raw.llm : { model: DEFAULT_MODEL };
      raw.models = raw.models && typeof raw.models === "object" ? raw.models : { codebuddy: raw.llm.model ?? DEFAULT_MODEL };
      // 旧数据里可能存着 CLI 根本不认识的模型 ID，读入时清掉。
      if (!codebuddyModels().some((model) => model.id === raw.models.codebuddy)) raw.models.codebuddy = DEFAULT_MODEL;
      for (const agent of raw.agents) {
        if (agent.instanceId === "codebuddy" && agent.model && !codebuddyModels().some((model) => model.id === agent.model)) {
          delete agent.model;
        }
      }
      raw.gateway = raw.gateway?.token ? raw.gateway : { token: randomUUID().replace(/-/g, "").slice(0, 24) };
      for (const project of raw.projects ?? []) {
        const hasConfig = Object.values(project.config ?? {}).some((list) => Array.isArray(list) && list.length);
        project.config = hasConfig ? normalizeConfig(project.config) : defaultConfig(project.id);
        project.announcements = Array.isArray(project.announcements) ? project.announcements : [];
        project.plan = Array.isArray(project.plan) ? project.plan : [];
        for (const task of project.tasks ?? []) {
          if (task.due === undefined) task.due = "";
          if (task.source === undefined) task.source = "我派的";
          if (task.kind === undefined) {
            task.kind = (project.assistants ?? []).some((a) => a.name === task.owner) ? "agent" : "human";
          }
        }
      }
      raw.version = 6;
    }
    if (raw.version === 6) {
      raw.accounts = Array.isArray(raw.accounts) ? raw.accounts : [];
      for (const project of raw.projects ?? []) {
        project.files = Array.isArray(project.files) ? project.files : [];
        project.assetFolders = Array.isArray(project.assetFolders) && project.assetFolders.length
          ? project.assetFolders
          : ["未分类"];
        for (const file of project.files) {
          if (!file.folder) file.folder = file.by === "助手" ? "Agent 产物" : "未分类";
          if (!project.assetFolders.includes(file.folder)) project.assetFolders.push(file.folder);
        }
      }
      raw.net = raw.net?.code ? raw.net : { code: pairCode(), machine: MACHINE, at: Date.now() };
      raw.people = Array.isArray(raw.people) && raw.people.length ? raw.people : [{ ...raw.me, at: Date.now(), machine: MACHINE }];
      raw.version = 7;
    }
    if (raw.version === 7) {
      // 清掉首启塞进去的演示项目和演示助手；真实项目与已配置的 Agent 不动。
      const demoProjects = new Set(["p_water", "p_platform"]);
      raw.projects = (raw.projects ?? []).filter((project) => !demoProjects.has(project.id));
      raw.agents = (raw.agents ?? []).filter((agent) => agent.instanceId !== "demo");
      raw.version = 8;
    }
    if (raw.version === 8) {
      // 归一化系统署名：之前有一版误写成「同舟」，统一还原成项目名 Arrow。
      const rename = (name) => (name === "同舟" ? "Arrow" : name);
      for (const project of raw.projects ?? []) {
        for (const message of project.messages ?? []) {
          message.author = rename(message.author);
          if (message.answer?.by) message.answer.by = rename(message.answer.by);
          for (const mention of message.mentions ?? []) mention.name = rename(mention.name);
        }
        for (const member of project.members ?? []) member.name = rename(member.name);
        for (const assistant of project.assistants ?? []) assistant.name = rename(assistant.name);
        for (const task of project.tasks ?? []) task.owner = rename(task.owner);
      }
      raw.version = 9;
    }
    if (raw.version === 9) {
      // v10：补齐运行/派活/事件/自动配置/仓库字段；只加默认值，不改已有行为。
      migrateToV10(raw);
    }
    if (raw.version === 10) return raw;
  } catch {
    return null;
  }
  return null;
}

const store = createStore({ dbFile: DB_FILE });
// 资料文件放哪儿：默认本地工作区，配了云存储就跟着走。
const blobs = createBlobs({ root: WORKSPACE_DIR });
let db = null;
let detectCache = { at: 0, data: null };

// 运行事件存储：事件写 JSONL 外置文件，db 只留摘要与索引；可用 RUN_EVENTS_JSONL=0 回退旧行为。
const RUN_EVENTS_EXTERNAL = process.env.RUN_EVENTS_JSONL !== "0";
const RUN_EVENT_LIMITS = {
  maxEvents: Math.max(10, Number(process.env.RUN_EVENT_MAX_EVENTS) || 120),
  maxBytesPerRun: Math.max(16 * 1024, Number(process.env.RUN_EVENT_MAX_BYTES) || 300 * 1024),
  maxRuns: Math.max(10, Number(process.env.RUN_STORE_MAX_RUNS) || 300),
  maxAgeMs: Math.max(60_000, Number(process.env.RUN_STORE_MAX_AGE_MS) || 30 * 24 * 60 * 60 * 1000),
  maxDiskBytes: Math.max(1024 * 1024, Number(process.env.RUN_EVENT_DISK_MAX) || 64 * 1024 * 1024),
  maxFiles: Math.max(20, Number(process.env.RUN_EVENT_MAX_FILES) || 1000),
  flushMs: Math.max(100, Number(process.env.RUN_EVENT_FLUSH_MS) || 2000),
};
const RUN_EVENT_PAGE_BYTES = Math.max(16 * 1024, Number(process.env.RUN_EVENT_PAGE_BYTES) || 256 * 1024);
const runEventLog = RUN_EVENTS_EXTERNAL
  ? createRunEventLog({ dir: NodePath.join(DATA_DIR, "run-events"), limits: RUN_EVENT_LIMITS })
  : null;
const runStore = createRunStore({
  getDb: () => db,
  save: () => save(),
  onStart: (record) => attachRunToDispatch(record),
  onFinish: (record) => syncFinishedRun(record),
  limits: RUN_EVENT_LIMITS,
  eventLog: runEventLog,
});

// 候选模型清单：人工维护的 JSON，只做下拉提示，不代表那个 Agent 一定能用。
function modelCatalog() {
  const file = NodePath.join(APP_DIR, "model-catalog.json");
  try {
    const raw = JSON.parse(NodeFs.readFileSync(file, "utf8"));
    return { updatedAt: raw.updatedAt ?? "", note: raw.note ?? "", agents: raw.agents ?? {} };
  } catch {
    return { updatedAt: "", note: "还没建 model-catalog.json", agents: {} };
  }
}

let saveTimer = null;
// 立即落盘：把 80ms 防抖里待写的那次也补上，返回写入完成的 Promise。
// 进程退出前要用它，否则最后几条消息会卡在防抖窗口里丢掉。
function saveNow(next = db) {
  clearTimeout(saveTimer);
  saveTimer = null;
  // 落盘前剥掉密钥：Key 只留在本机 secrets.local.json，不进云端快照。
  return store.save(splitSecrets(next)).catch((error) => {
    console.error("保存状态失败：", error?.message ?? error);
  });
}

function save(next = db) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    store.save(splitSecrets(next)).catch((error) => console.error("保存状态失败：", error?.message ?? error));
  }, 80);
}

// 退出前把防抖中的写入补上、等队列清空，避免 Ctrl+C 丢最后一批数据。
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    runStore.flush();
    if (saveTimer) await saveNow();
    await flushWrites();
  } catch (error) {
    console.error("退出前保存失败：", error?.message ?? error);
  }
  console.log(`已保存并退出（${signal}）`);
  process.exit(0);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => void gracefulShutdown(signal));
}
// Windows 上 SIGTERM 常常根本到不了 Node（被系统直接结束进程），
// 这时只能同步补一次盘：把防抖里待写的内容立刻写下去，不依赖队列。
process.on("exit", () => {
  if (!saveTimer || shuttingDown) return;
  try {
    store.saveSync?.(splitSecrets(db));
  } catch (error) {
    console.error("退出时补写失败：", error?.message ?? error);
  }
});

// 旧记录：助手确实把文件写进了工作区，但资产里只登记了名字，界面显示「示例」。
// 启动时补一次路径与对象存储，之后就真的能下载。
function repairLegacyAssistantFiles() {
  const findByName = (dir, name, depth = 0) => {
    if (depth > 6 || !NodeFs.existsSync(dir)) return "";
    try {
      for (const entry of NodeFs.readdirSync(dir, { withFileTypes: true })) {
        const full = NodePath.join(dir, entry.name);
        if (entry.isFile() && entry.name === name) return full;
        if (entry.isDirectory()) {
          const hit = findByName(full, name, depth + 1);
          if (hit) return hit;
        }
      }
    } catch {
      /* 忽略读不到的目录 */
    }
    return "";
  };

  for (const project of db.projects ?? []) {
    const root = workspaceFor(project.id);
    for (const file of project.files ?? []) {
      if (file.path || file.key || file.storage === "remote") continue;
      if (!["助手", "Agent", "我"].includes(file.by)) continue;
      const target = findByName(root, String(file.name ?? ""));
      if (!target) continue;
      file.path = NodePath.relative(root, target).split(NodePath.sep).join("/");
      if (blobs.mode !== "local") {
        let content = "";
        try {
          content = NodeFs.readFileSync(target, "utf8");
        } catch {
          continue;
        }
        const ascii = String(file.name).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "file";
        blobs
          .put(`${project.id}/assets/repair-${Date.now().toString(36)}-${ascii}`, Buffer.from(content, "utf8"), "application/octet-stream")
          .then((stored) => {
            file.key = stored.key;
            file.storage = blobs.mode;
            delete file.path;
            save();
            broadcast();
          })
          .catch(() => {});
      }
    }
  }
}

// 版本升级时漏掉的清理：CodeBuddy 的模型 id 里可能存着 CLI 并不认识的条目。
// 不清理的后果很隐蔽——CLI 会静默换成 auto，然后扣 CodeBuddy 官方额度。
function repairInvalidModels(state) {
  if (!state) return 0;
  const valid = new Set(codebuddyModels().map((item) => item.id));
  let fixed = 0;
  if (state.models?.codebuddy && !valid.has(state.models.codebuddy)) {
    state.models.codebuddy = DEFAULT_MODEL;
    fixed += 1;
  }
  for (const agent of state.agents ?? []) {
    if (agent.instanceId === "codebuddy" && agent.model && !valid.has(agent.model)) {
      delete agent.model;
      fixed += 1;
    }
  }
  return fixed;
}

// ---------- 密钥分离 ----------
// 自定义 API 的 Key 不能跟着 db 一起推到云端快照里，否则任何一个能读 state 表的人都能拿到。
// 做法：Key 单独落本地 secrets.local.json（不进 git、不上云），
// 写入存储前把 apiKey 剥掉，启动时再从本地文件合回来。内存里的 db 始终是完整的。
const SECRETS_FILE = NodePath.join(DATA_DIR, "secrets.local.json");

function readLocalSecrets() {
  try {
    const parsed = JSON.parse(NodeFs.readFileSync(SECRETS_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalSecrets(secrets) {
  try {
    NodeFs.mkdirSync(NodePath.dirname(SECRETS_FILE), { recursive: true });
    const tmp = `${SECRETS_FILE}.tmp`;
    NodeFs.writeFileSync(tmp, JSON.stringify(secrets, null, 2), "utf8");
    NodeFs.renameSync(tmp, SECRETS_FILE);
    // 尽力收紧权限：Windows 上 chmod 语义有限，失败不影响功能。
    try {
      NodeFs.chmodSync(SECRETS_FILE, 0o600);
    } catch {}
  } catch (error) {
    console.error("写入本地密钥文件失败：", error?.message ?? error);
  }
}

// 事件正文已经外置到 run-events/*.jsonl，db 快照只留摘要，避免 db.json 被过程事件撑大。
function stripRunEventBodies(state) {
  if (!state || !runEventLog) return state;
  const runEvents = {};
  for (const [runId, record] of Object.entries(state.runEvents ?? {})) {
    if (!record || typeof record !== "object") continue;
    const { events, eventsHydrated, ...rest } = record;
    runEvents[runId] = rest;
  }
  return { ...state, runEvents };
}

// 把 db 里出现的所有 Key 收进本地文件，返回一份「无 Key」的副本用于写盘。
function splitSecrets(state) {
  if (!state) return state;
  const secrets = { ...readLocalSecrets() };
  let changed = false;
  const stripped = Array.isArray(state.customModels)
    ? state.customModels.map((item) => {
        if (!item?.apiKey) return item;
        secrets[`custom:${item.id}`] = item.apiKey;
        changed = true;
        const { apiKey, ...rest } = item;
        return rest;
      })
    : state.customModels;
  if (changed) writeLocalSecrets(secrets);
  return stripRunEventBodies({ ...state, customModels: stripped });
}

// 启动时把本地 Key 合回内存，让业务代码照旧读 item.apiKey。
function mergeSecrets(state) {
  if (!state || !Array.isArray(state.customModels)) return state;
  const secrets = readLocalSecrets();
  state.customModels = state.customModels.map((item) => {
    if (item?.apiKey) return item; // 老数据里还带着明文，下面顺手迁走
    const key = secrets[`custom:${item?.id}`];
    return key ? { ...item, apiKey: key } : item;
  });
  return state;
}

// 仓库凭据同样只落本机 secrets.local.json：db 里只留 credentialRef（键名），不留 Token。
function repoSecret(projectId) {
  const value = readLocalSecrets()[`repo:${projectId}`];
  return value && typeof value === "object" ? value : null;
}

function setRepoSecret(projectId, secret) {
  writeLocalSecrets({ ...readLocalSecrets(), [`repo:${projectId}`]: secret });
}

function clearRepoSecret(projectId) {
  const secrets = { ...readLocalSecrets() };
  delete secrets[`repo:${projectId}`];
  writeLocalSecrets(secrets);
}

async function bootstrap() {
  let raw = null;
  try {
    raw = await store.load();
  } catch (error) {
    // 云端读失败时直接退出，避免用空数据覆盖线上状态。
    if (store.mode !== "file") throw error;
    console.error("读取状态失败：", error?.message ?? error);
  }
  db = mergeSecrets(migrateDb(raw));
  if (db) {
    const fixedModels = repairInvalidModels(db);
    if (fixedModels) {
      console.log(`清理了 ${fixedModels} 个本机 CLI 不认识的模型配置`);
      await store.save(splitSecrets(db)).catch(() => {});
    }
    // 老数据里 Key 是明文跟着 doc 走的，读上来之后这里已经移到本地文件，
    // 必须主动回写一次云端，否则明文会一直留在库里。
    const stillPlain = (raw?.customModels ?? []).some((item) => item?.apiKey);
    if (stillPlain) {
      await store.save(splitSecrets(db)).catch(() => {});
      console.log("已把云端快照里的 API Key 迁到本机 secrets.local.json");
    }
    repairLegacyAssistantFiles();
  }
  // 配对码只在缺失时生成一次，生成后立刻落库；否则每次重启都换码，别人刚记下的就失效了。
  if (raw && db && !raw.net?.code && db.net?.code) {
    await store.save(splitSecrets(db)).catch(() => {});
  }
  if (!db) {
    db = migrateDb(seed()) ?? seed();
    db.acpSessions = {};
    await store.save(splitSecrets(db));
  }
  // 服务重启后 ACP 子进程都没了：把还挂着「进行中」的运行卡标成中断，
  // 不自动重放（避免重复副作用），由用户决定要不要在卡片上重发。
  let interrupted = 0;
  for (const project of db.projects ?? []) {
    delete project.typing;
    for (const message of project.messages ?? []) {
      if (message.kind === "run" && !message.stopped) {
        message.stopped = true;
        message.interrupted = true;
        message.stopReason = "服务重启，本轮中断";
        message.lines = [];
        interrupted += 1;
      }
    }
  }
  if (interrupted) {
    await store.save(splitSecrets(db)).catch(() => {});
    console.log(`服务重启：${interrupted} 个未完成的运行已标记为中断`);
  }
  // 克隆任务只活在进程里：重启后把「克隆中」标成失败，避免前端一直转圈。
  let staleClones = 0;
  for (const project of db.projects ?? []) {
    if (project.repo?.status !== "cloning") continue;
    project.repo = normalizeRepoConfig({
      ...project.repo,
      status: "failed",
      error: "服务重启，克隆中断，请重新克隆",
      cloneTask: project.repo.cloneTask
        ? { ...project.repo.cloneTask, status: "failed", endedAt: Date.now(), error: "服务重启，克隆中断" }
        : null,
    });
    staleClones += 1;
  }
  if (staleClones) {
    await store.save(splitSecrets(db)).catch(() => {});
    console.log(`服务重启：${staleClones} 个未完成的仓库克隆已标记为失败`);
  }
  if (store.mode !== "file") console.log(`状态存储: ${store.mode}`);
  // 服务刚起来时还没有任何远端连接，把上次残留的「在线」清掉，避免名单里挂着幽灵。
  for (const project of db.projects ?? []) {
    for (const assistant of project.assistants ?? []) {
      if (assistant.transport === "remote") assistant.online = false;
    }
  }
  server.listen(PORT, HOST, () => {
    console.log(`Arrow · 团队协作台 已启动: http://localhost:${PORT}`);
    const urls = lanUrls();
    if (urls.length) {
      console.log(`同一局域网的其他机器可打开: ${urls.join("  ")}`);
      console.log(`配对码: ${db.net?.code ?? "—"}`);
    }
    console.log(`数据文件: ${DB_FILE}`);
    // 开机顺手扫一遍，用户打开 Agent 设置时就不用等子进程。
    scanAgents(true).catch(() => {});
    if (process.argv.includes("--open") && process.platform === "win32") {
      NodeChildProcess.exec(`start "" "http://localhost:${PORT}"`, { shell: "cmd.exe" });
    }
  });
}

// ---------- 身份与跨机 ----------

// 局域网地址：只列真实网卡，跳过回环与虚拟网桥里的常见干扰项。
function lanInterfaces() {
  const out = [];
  const seen = new Set();
  for (const [name, list] of Object.entries(NodeOs.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== "IPv4" || item.internal) continue;
      if (!/^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(item.address)) continue;
      if (seen.has(item.address)) continue;
      seen.add(item.address);
      out.push({ name, address: item.address, url: `http://${item.address}:${PORT}` });
    }
  }
  return out;
}

function lanUrls() {
  return lanInterfaces().map((item) => item.url);
}

// ---------- 账号与会话 ----------

function authSecret() {
  if (!db.authSecret) {
    db.authSecret = randomBytes(24).toString("hex");
    save();
  }
  return db.authSecret;
}

function accountCookieValue(account) {
  return signCookie({ id: account.id, exp: Date.now() + 30 * 24 * 60 * 60_000 }, authSecret());
}

function accountFromCookie(req) {
  const data = verifyCookie(readCookies(req).tz_auth, authSecret());
  if (!data?.id || !data?.exp || Date.now() > data.exp) return null;
  return (db.accounts ?? []).find((item) => item.id === data.id) ?? null;
}

function accountView(account) {
  if (!account) return null;
  return {
    id: account.id,
    email: account.email,
    name: account.name,
    color: account.color ?? "#1c1c20",
    createdAt: account.createdAt,
  };
}

function setAuthCookie(res, account) {
  const secure = process.env.COOKIE_SECURE === "1" ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `tz_auth=${encodeURIComponent(accountCookieValue(account))}; Path=/; Max-Age=${30 * 24 * 3600}; HttpOnly; SameSite=Lax${secure}`,
  );
}

function clearAuthCookie(res) {
  res.setHeader("Set-Cookie", "tz_auth=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
}

// 谁来访问就算谁：登录账号优先；带 cookie 的按 cookie；本机第一次来的先当成「我」；
// 局域网里没认过身份的，只能算访客，得先用配对码加入。
function personOf(req) {
  const account = accountFromCookie(req);
  if (account) {
    return { id: account.id, name: account.name, color: account.color ?? "#1c1c20", account: true };
  }
  // 云端只认账号：没登录就是访客，不存在「本机默认是我」这条兜底。
  if (authRequired()) return { id: "guest", name: "访客", color: "#6b5a45", guest: true };
  const id = readCookies(req).tz_pid;
  const found = (db.people ?? []).find((p) => p.id === id);
  if (found) return found;
  const ip = clientIp(req);
  if (!ip || ip === "127.0.0.1" || ip === "::1") return db.me ?? { id: "u_me", name: "我", color: "#1c1c20" };
  return { id: "guest", name: "访客", color: "#6b5a45", guest: true };
}

function setPersonCookie(res, id) {
  res.setHeader("Set-Cookie", `tz_pid=${encodeURIComponent(id)}; Path=/; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax`);
}

// 只有「主机本人」和「最早注册的账号」能切换运行模式，避免局域网访客或普通成员乱切。
function isLocalOperator(req) {
  if (req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"]) return false;
  const host = String(req.headers.host ?? "").toLowerCase();
  const localHost = host.startsWith("localhost") || host.startsWith("127.0.0.1") || host.startsWith("[::1]");
  const ip = String(req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  return localHost && (ip === "127.0.0.1" || ip === "::1");
}

function hostOwner() {
  const accounts = [...(db?.accounts ?? [])].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  return accounts[0] ?? null;
}

function canSwitchHost(req, account) {
  if (isLocalOperator(req)) return true;
  const owner = hostOwner();
  return Boolean(account && owner && account.id === owner.id);
}

function upsertPerson(name, ip) {
  const clean = String(name ?? "").trim().slice(0, 12);
  if (!clean) return null;
  db.people = Array.isArray(db.people) ? db.people : [];
  const found = db.people.find((p) => p.name === clean);
  if (found) {
    found.at = Date.now();
    if (ip) found.ip = ip;
    if (!found.machine) found.machine = MACHINE;
    return found;
  }
  const person = {
    id: `p_${randomUUID().replace(/-/g, "").slice(0, 8)}`,
    name: clean,
    color: "#1c1c20",
    machine: MACHINE,
    ip: ip ?? "",
    at: Date.now(),
  };
  db.people.push(person);
  return person;
}

// 老版本不登录时所有人都叫「我」。本地第一个账号注册/登录后，把这份身份接过去，
// 否则历史消息的作者、项目成员和管理员角色都会跟新账号对不上。
function adoptLocalIdentity(account) {
  if (!account?.name || account.name === "我") return false;
  if (!db?.me || db.me.name !== "我") return false;
  const from = "我";
  const to = account.name;
  const fixList = (list) => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i += 1) if (list[i] === from) list[i] = to;
  };
  for (const project of db.projects ?? []) {
    for (const member of project.members ?? []) {
      if (member.name !== from) continue;
      member.name = to;
      member.id = account.id;
      member.color = account.color ?? member.color;
    }
    for (const assistant of project.assistants ?? []) {
      if (assistant.owner === from) assistant.owner = to;
    }
    for (const message of project.messages ?? []) {
      if (message.author === from) message.author = to;
      for (const mention of message.mentions ?? []) if (mention.name === from) mention.name = to;
      fixList(message.seenBy);
    }
    for (const announcement of project.announcements ?? []) {
      if (announcement.author === from) announcement.author = to;
      fixList(announcement.readBy);
    }
    for (const item of project.plan ?? []) if (item.owner === from) item.owner = to;
    for (const task of project.tasks ?? []) if (task.owner === from) task.owner = to;
    for (const file of project.files ?? []) if (file.by === from) file.by = to;
  }
  db.avatars = db.avatars ?? {};
  if (db.avatars[from]) {
    db.avatars[to] = db.avatars[from];
    delete db.avatars[from];
  }
  db.people = Array.isArray(db.people) ? db.people : [];
  for (const person of db.people) {
    if (person.id !== db.me.id && person.name !== from) continue;
    person.id = account.id;
    person.name = to;
    person.color = account.color ?? person.color;
  }
  db.me = { ...db.me, id: account.id, name: to, color: account.color ?? db.me.color };
  return true;
}

function clientIp(req) {
  const peer = String(req.socket?.remoteAddress ?? "").replace(/^::ffff:/, "");
  // 只有明确开了反代、且对端就是本机反代时才信 X-Forwarded-For，否则谁都能自报 IP。
  const proxied = process.env.TRUST_PROXY === "1" && (peer === "127.0.0.1" || peer === "::1");
  const raw = proxied ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() : "";
  return raw || peer;
}

// 在线设备：一个窗口算一台，同一身份的多个窗口合并展示。
function devices() {
  const byPerson = new Map();
  for (const client of clients.values()) {
    const person = (db.people ?? []).find((p) => p.id === client.personId) ?? db.me;
    if (!person) continue;
    const entry = byPerson.get(person.id) ?? {
      id: person.id,
      name: person.name,
      machine: person.machine ?? MACHINE,
      ip: client.ip,
      windows: 0,
      since: client.at,
    };
    entry.windows += 1;
    entry.ip = client.ip || entry.ip;
    entry.since = Math.min(entry.since, client.at);
    byPerson.set(person.id, entry);
  }
  return [...byPerson.values()].sort((a, b) => a.since - b.since);
}

// ---------- 实时推送 ----------

const clients = new Map(); // res -> { personId, ip, at }

let broadcastTimer = null;
let pushSeq = 0; // 每次推送 +1；前端拿它判断增量是否连续
const pushedMeta = new Map(); // projectId -> 项目自身字段签名
const pushedMessages = new Map(); // projectId -> Map(messageId -> 消息签名)
// 断线续传：保留最近一段增量，前端重连时用 /api/state?since= 补拉。
const deltaLog = [];
const DELTA_LOG_MAX = 200;

/** 最近 5 分钟内的活跃执行，增量与快照共用。 */
function activityExecutions() {
  return [...executions.values()]
    .filter((ex) => ex.status === "working" || ex.status === "waiting" || now() - ex.updatedAt < 5 * 60_000)
    .sort((a, b) => b.startedAt - a.startedAt);
}

/** 项目去掉 messages 后的部分，单独比对，改名/改成员也能推出去。 */
function projectMeta(project) {
  // 检查点单独走 /api/projects/:id/checkpoints：50 个点的文件清单不该跟着每次推送走。
  const { messages, checkpoints, ...meta } = project;
  return meta;
}

/** 对比上次推送快照，算出每个项目新增/修改/删除的消息。 */
function collectDelta() {
  const changed = [];
  const alive = new Set();
  for (const project of db.projects ?? []) {
    alive.add(project.id);
    const meta = projectMeta(project);
    const metaSig = JSON.stringify(meta);
    const before = pushedMessages.get(project.id) ?? new Map();
    const after = new Map();
    const upserts = [];
    for (const message of project.messages ?? []) {
      const sig = JSON.stringify(message);
      after.set(message.id, sig);
      if (before.get(message.id) !== sig) upserts.push(message);
    }
    const removed = [...before.keys()].filter((id) => !after.has(id));
    if (pushedMeta.get(project.id) !== metaSig || upserts.length || removed.length) {
      changed.push({
        id: project.id,
        meta,
        upserts,
        removed,
        order: (project.messages ?? []).map((message) => message.id),
      });
    }
    pushedMeta.set(project.id, metaSig);
    pushedMessages.set(project.id, after);
  }
  const removedProjects = [...pushedMeta.keys()].filter((id) => !alive.has(id));
  for (const id of removedProjects) {
    pushedMeta.delete(id);
    pushedMessages.delete(id);
  }
  return { changed, removedProjects };
}

function flushDelta() {
  const { changed, removedProjects } = collectDelta();
  const seq = ++pushSeq;
  deltaLog.push({
    seq,
    projects: changed.map((item) => ({ id: item.id, upserts: item.upserts, removed: item.removed })),
    removedProjects,
  });
  if (deltaLog.length > DELTA_LOG_MAX) deltaLog.splice(0, deltaLog.length - DELTA_LOG_MAX);
  const at = now();
  const liveDevices = devices();
  const executionList = activityExecutions();
  for (const client of clients.values()) {
    const person = (db.people ?? []).find((p) => p.id === client.personId) ?? db.me;
    const name = person?.name ?? "我";
    // isAdmin / mentionUnread 是「看的人」相关的，不能算进公共增量，按人补上。
    const projects = changed.map((item) => {
      const source = db.projects.find((p) => p.id === item.id);
      return {
        ...item,
        meta: source
          ? { ...item.meta, isAdmin: isAdmin(source, name), mentionUnread: mentionUnread(source, name) }
          : item.meta,
      };
    });
    client.res.write(
      `data: ${JSON.stringify({
        type: "delta",
        seq,
        at,
        online: Math.max(liveDevices.length, 1),
        devices: liveDevices,
        executions: executionList,
        projects,
        removedProjects,
      })}\n\n`,
    );
  }
}

function broadcast() {
  if (broadcastTimer) return;
  // 一次 Agent 输出可能连着改好几次状态，合并成一次推送，避免前端跟着连刷。
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    // 没有窗口在线也必须记下增量：否则断线期间的变化没进缓冲，重连补拉就是空的。
    flushDelta();
  }, 120);
}

// 定向推送：只有被点到名字的那几个人收得到，用于 @ 和派活提醒。
function pushTo(names, payload) {
  const wanted = new Set(names.map((name) => String(name ?? "").trim()).filter(Boolean));
  if (!wanted.size) return;
  const data = `data: ${JSON.stringify({ type: "notify", at: now(), ...payload })}\n\n`;
  for (const client of clients.values()) {
    const person = (db.people ?? []).find((p) => p.id === client.personId) ?? db.me;
    if (person && wanted.has(person.name)) client.res.write(data);
  }
}

setInterval(() => {
  for (const client of clients.values()) client.res.write(": ping\n\n");
}, 25_000);

// ---------- 工具 ----------

function json(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(data);
}

function readBody(req) {
  const maxBody = Math.max(64 * 1024, Number(process.env.MAX_BODY_BYTES) || 1_000_000);
  return new Promise((resolve, reject) => {
    let raw = "";
    let rejected = false;
    req.on("data", (chunk) => {
      if (rejected) return;
      raw += chunk;
      if (raw.length > maxBody) {
        rejected = true;
        raw = "";
        const error = new Error(`内容过大（上限 ${Math.round(maxBody / 1024)}KB）`);
        error.status = 413;
        reject(error);
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("内容格式不对"));
      }
    });
    req.on("error", reject);
  });
}

function findProject(id) {
  return db.projects.find((p) => p.id === id);
}

// 用量接口的时间范围：支持毫秒时间戳，也接受 2026-12-09 这种日期串。
function usageRange(url) {
  const pick = (key) => {
    const raw = url.searchParams.get(key);
    if (!raw) return undefined;
    const asNumber = Number(raw);
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  return { from: pick("from"), to: pick("to") };
}

// 工具输入/输出可能是一整份文件内容，存库前统一截断，避免单条消息撑爆状态文件。
function shortJson(value, max = 4000) {
  if (value === undefined || value === null) return "";
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (typeof text !== "string") text = String(text);
  text = text.trim();
  return text.length > max ? `${text.slice(0, max)}\n…（已截断）` : text;
}

// Agent 回话里 @ 到别的 Agent，就接着派下去；用 chain + 深度防止互相 @ 打转。
function handoffMeta(options = {}) {
  const depth = Number(options.handoffDepth ?? 0);
  return {
    dispatchedBy: options.dispatchedBy ?? null,
    handoffDepth: Number.isFinite(depth) ? depth : 0,
    handoffChain: Array.isArray(options.handoffChain) ? options.handoffChain.map(String) : [],
  };
}

function dispatchAgentMentions(project, message) {
  if (!project || message?.role !== "assistant") return;
  if (!["text", "result"].includes(message.kind)) return;
  const depth = Number(message.handoffDepth ?? 0);
  if (depth >= 3) return;
  const chain = Array.isArray(message.handoffChain) ? message.handoffChain : [];
  const targets = (project.assistants ?? []).map((a) => ({ ...a, kind: "agent" }));
  const mentions = parseMentions(String(message.text ?? ""), targets).filter(
    (m) => m.name !== message.author && !chain.includes(m.name),
  );
  if (!mentions.length) return;
  const targetList = [];
  const seen = new Set();
  for (const target of mentions) {
    if (seen.has(target.id)) continue;
    seen.add(target.id);
    targetList.push(target);
  }
  if (!targetList.length) return;
  const dispatch = newDispatch(project, {
    rootRunId: message.rootRunId ?? message.runId ?? message.id,
    parentRunId: message.id,
    byAgentId: message.agentId,
    byAgentName: message.author,
    source: "mention",
    at: now(),
  });
  message.childDispatchId = dispatch.id;
  for (const target of targetList) {
    addDispatchTask(dispatch, {
      agentId: target.id,
      agentName: target.name,
      task: String(message.text ?? "").slice(0, 500),
    });
    scheduleRealReply(project.id, String(message.text ?? ""), target, {
      viaMention: true,
      dispatchedBy: message.author,
      parentRunId: message.id,
      rootRunId: message.rootRunId ?? message.runId ?? message.id,
      dispatchId: dispatch.id,
      handoffDepth: depth + 1,
      handoffChain: [...chain, message.author],
    });
  }
}

function isReadOnlyPermission(params) {
  // CodeBuddy 不传 message，动作类型在 toolCall.kind / rawInput 里；只看 message 会永远判成“不可自动批准”。
  const toolCall = params?.toolCall ?? params?.subject?.toolCall ?? null;
  const raw = toolCall?.rawInput ?? {};
  const pieces = [
    params?.message, params?.toolName, params?.name, params?.title, params?.description,
    toolCall?.title, toolCall?.kind, toolCall?._meta?.["codebuddy.ai/toolName"],
    raw.command, raw.cmd, raw.description, raw.file_path, raw.filePath, raw.path,
    params?.subject?.type === "command" ? params.subject.command : "",
  ];
  for (const option of params?.options ?? []) pieces.push(option.name, option.label);
  const text = pieces.filter(Boolean).join(" ").toLowerCase();
  const writeish = /写|修改|编辑|删除|移动|新建|创建|执行|运行|bash|exec|command|write|edit|delete|remove|rename|move|create|shell|terminal|patch|apply|install/;
  const readish = /读|查看|列|搜索|检索|读取|read|view|list|search|cat|ls|grep|glob|find|show|get/;
  return readish.test(text) && !writeish.test(text);
}

// CodeBuddy 的权限请求没有现成的说明文字：要干什么在 toolCall（或 subject.command）里。
// 以前只读 params.message，卡片永远显示「助手需要你确认一件事」，用户只能对着 allow / reject 盲选。
const PERMISSION_OPTION_TEXT = {
  allow_once: { label: "只允许这一次", detail: "" },
  allow_always: { label: "本次会话都允许", detail: "同类操作之后不再询问" },
  reject_once: { label: "拒绝这一次", detail: "" },
  reject_always: { label: "本次会话都拒绝", detail: "同类操作之后直接拒绝" },
};

// 把 shell 命令翻译成一句人话：正常用户不该被迫读代码才知道要不要点允许。
// 认不准就老实说「无法判断它对文件做了什么」，不要硬编一个看起来很像的解释。
function explainCommand(command = "") {
  const cmd = String(command).trim();
  if (!cmd) return null;

  // 只查哪些程序装没装：遍历若干个名字查可执行文件，不执行它们。
  if (/^(?:for\s+\w+\s+in\s+[\w\s.\-]+;\s*do\s+)?(?:command\s+-v|which|where)\b/i.test(cmd) ||
      /^Get-Command\b/i.test(cmd) ||
      (/command\s+-v|Get-Command|where\.exe/i.test(cmd) && !/\|\s*(?:rm|del|mv|cp|curl|wget)/i.test(cmd))) {
    const names = cmd.match(/\b(python3?|py|node|npm|pandoc|soffice|git|java|go|rustc|dotnet|ffmpeg)\b/gi) ?? [];
    const uniq = [...new Set(names.map((n) => n.toLowerCase()))];
    return {
      what: uniq.length ? `查看这台电脑装了哪些开发工具（${uniq.join("、")}）` : "查看这台电脑装了哪些可执行程序",
      harmless: true,
      readOnly: true,
    };
  }
  // 单纯看版本号
  if (/^\S+\s+(--version|-v|-V)$/.test(cmd) || /^(\S+)\s+--version$/i.test(cmd)) {
    return { what: `查看 ${cmd.split(/\s+/)[0]} 的版本号`, harmless: true, readOnly: true };
  }
  // 列目录
  if (/^(ls|dir|Get-ChildItem|gci)\b/i.test(cmd)) {
    return { what: "列出某个目录里有哪些文件", harmless: true, readOnly: true };
  }
  // 读文件
  if (/^(cat|type|head|tail|Get-Content|more)\b/i.test(cmd)) {
    return { what: "读取某个文件的内容", harmless: true, readOnly: true };
  }
  if (/^(grep|rg|findstr|Select-String)\b/i.test(cmd)) {
    return { what: "在文件里搜索一段文字", harmless: true, readOnly: true };
  }
  // 写 / 改 / 删：明确告诉人它会动东西
  if (/\b(rm|del|rmdir|Remove-Item|format|mkfs|dd)\b/i.test(cmd)) {
    return { what: "删除文件或目录", harmless: false, readOnly: false, danger: "会真的删掉东西，删了找不回来" };
  }
  if (/\b(mv|move|Move-Item)\b/i.test(cmd)) {
    return { what: "移动或重命名文件", harmless: false, readOnly: false, danger: "文件会被挪到别的位置" };
  }
  if (/\b(>|>>|tee|Set-Content|Out-File)\b/.test(cmd)) {
    return { what: "把内容写进文件", harmless: false, readOnly: false, danger: "目标文件会被覆盖或追加" };
  }
  if (/\b(git\s+(commit|push|reset|checkout|clean)|npm\s+(publish|install)|pip\s+install)\b/i.test(cmd)) {
    return { what: "改动代码仓库或安装依赖", harmless: false, readOnly: false, danger: "会改变仓库状态或向本机装东西" };
  }
  if (/\b(curl|wget|Invoke-WebRequest)\b/i.test(cmd)) {
    return { what: "从网上下载内容", harmless: false, readOnly: false, danger: "会联网；下载下来的东西可能被执行" };
  }
  // 认不准就别装懂
  return { what: "", harmless: null, readOnly: null };
}

function describePermissionRequest(params = {}) {
  const toolCall = params.toolCall ?? params.subject?.toolCall ?? null;
  const subjectCommand = params.subject?.type === "command" ? params.subject.command : "";
  const raw = toolCall?.rawInput ?? {};
  const meta = toolCall?._meta ?? {};
  // CodeBuddy 的 toolCall 里常常没有 title / kind：工具名藏在 _meta，动作说明藏在 rawInput。
  const toolName = String(meta["codebuddy.ai/toolName"] ?? toolCall?.title ?? params.title ?? "").trim();
  const description = String(params.description ?? raw.description ?? "").trim();
  const kind = String(toolCall?.kind ?? "").toLowerCase();
  const command = String(subjectCommand || raw.command || raw.cmd || "").trim();
  const filePath = String(
    raw.file_path ?? raw.filePath ?? raw.path ?? toolCall?.locations?.[0]?.path ?? "",
  ).trim();
  // kind 经常缺失或被标成 other（Bash 就是这样），这时按命令 / 文件反推。
  const action = command ? "execute" : filePath ? "edit" : kind === "other" ? "other" : kind;

  const explained = command ? explainCommand(command) : null;
  const target = filePath || (raw.file_path ?? raw.path ?? "");

  // 主文案说「它要干什么」，命令原文交给前端折叠，不占主视线。
  const heads = {
    execute: explained?.what ? `要${explained.what}` : "要执行一条命令",
    edit: target ? "要改一个文件" : "要改文件",
    read: target ? "要读一个文件" : "要读文件",
    fetch: "要联网获取内容",
    think: "要整理步骤",
    other: "需要你确认",
  };
  const hasTool = Boolean(toolCall || subjectCommand || toolName || command || filePath || description);
  const title = hasTool ? heads[action] ?? (toolName ? `要执行：${toolName}` : "需要你确认") : "需要你定一下";

  // 把「会做 / 不会做」说清楚，这是用户真正在意的部分。
  const effects = [];
  if (explained?.readOnly) effects.push("只读取信息，不会改任何文件");
  else if (explained?.danger) effects.push(explained.danger);
  else if (explained && explained.harmless === null) effects.push("没法自动判断它对文件做了什么，建议先看下面的原始命令");
  if (target) effects.push(`涉及文件：${target}`);

  const lines = [];
  if (explained?.what) lines.push(`它会做：${explained.what}`);
  else if (command) lines.push("它会跑一条命令，具体内容见「看原始命令」");
  if (target) lines.push(`涉及文件：${target}`);
  if (description && !lines.some((l) => l.includes(description))) lines.push(description);
  if (!lines.length) lines.push("助手没说要做什么，只给了权限选项。");

  return {
    title,
    text: lines.join("\n"),
    // 原始命令单独给，前端默认折叠。
    rawCommand: command || "",
    effects: effects.join("；"),
    allowAlways: (params.options ?? []).some((item) => {
      const k = String(item.kind ?? item.name ?? "");
      return /allow[_\s-]?always/i.test(k);
    }),
  };
}

// 单条消息正文上限 64KB：超出就截断并标记，避免一份超大输出拖垮快照、存储和推送。
const MESSAGE_MAX_BYTES = 64 * 1024;
function capMessage(message) {
  const value = message?.text;
  if (typeof value === "string") {
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes > MESSAGE_MAX_BYTES) {
      const cut = Buffer.from(value, "utf8").subarray(0, MESSAGE_MAX_BYTES).toString("utf8").replace(/\uFFFD+$/, "");
      message.text = `${cut}\n……（内容超过 64KB，已截断；完整内容见对应工作区文件）`;
      message.truncated = true;
      message.fullBytes = bytes;
    }
  }
  return message;
}

function postMessage(project, message) {
  const full = capMessage({ id: uid("m"), at: now(), ...message });
  // 运行身份：runId 与消息 id 一致；顶层运行把自己当根，子任务由调度方带 parentRunId。
  if (full.kind === "run") {
    full.runId = full.runId ?? full.id;
    full.startedAt = full.startedAt ?? full.at;
    full.status = full.status ?? "working";
    if (full.parentRunId && !full.rootRunId) full.rootRunId = full.parentRunId;
    if (!full.parentRunId) full.rootRunId = full.rootRunId ?? full.runId;
    if (full.parentRunId && !full.dispatchId) full.dispatchId = `dp_${full.parentRunId}`;
  } else if (full.kind === "result") {
    full.runId = full.runId ?? full.id;
    full.endedAt = full.endedAt ?? full.at;
    full.status = full.status ?? "done";
  }
  if (full.role === "assistant") delete project.typing;
  project.messages.push(full);
  if (project.messages.length > 400) project.messages.splice(0, project.messages.length - 400);
  save();
  broadcast();
  if (full.role === "assistant" && ["text", "result"].includes(full.kind)) {
    queueMicrotask(() => dispatchAgentMentions(project, full));
  }
  return full;
}

// ---------- 派活组与运行落库 ----------

function findDispatch(project, dispatchId) {
  if (!project || !dispatchId) return null;
  return (project.dispatches ?? []).find((dispatch) => dispatch.id === dispatchId) ?? null;
}

function newDispatch(project, input = {}) {
  project.dispatches = Array.isArray(project.dispatches) ? project.dispatches : [];
  const dispatch = createDispatchRecord({ ...input, id: input.id ?? uid("dp"), projectId: project.id });
  project.dispatches.unshift(dispatch);
  pruneDispatches(project);
  return dispatch;
}

/** 运行卡出现时，把 runId 绑到派活组里同 Agent 的第一个任务。 */
function attachRunToDispatch(record) {
  const project = findProject(record?.projectId);
  const dispatch = findDispatch(project, record?.dispatchId);
  if (!dispatch) return;
  bindDispatchRun(dispatch, {
    runId: record.runId,
    agentId: record.agentId,
    agentName: record.agentName,
    startedAt: record.startedAt,
    status: record.status,
  });
}

/** 运行收尾：把最终状态、usage 同时写回消息与派活组。 */
function syncFinishedRun(record) {
  const project = findProject(record?.projectId);
  if (!project) return;
  const message =
    (project.messages ?? []).find((item) => item.id === record.messageId) ??
    (project.messages ?? []).find((item) => item.id === record.runId);
  if (message) {
    message.status = record.status;
    message.endedAt = record.endedAt;
    if (record.usage) message.usage = record.usage;
  }
  const dispatch = findDispatch(project, record.dispatchId);
  if (dispatch) {
    applyRunToDispatch(dispatch, {
      runId: record.runId,
      status: record.status,
      usage: record.usage,
      endedAt: record.endedAt,
    });
  }
}

function setTyping(project, author) {
  project.typing = { author, until: now() + 2600 };
  save();
  broadcast();
}

function addTask(project, title, owner, state = "todo", note = "") {
  const exists = project.tasks.find((t) => t.title === title);
  if (exists) return exists;
  const task = { id: uid("t"), title, owner, state, note, at: now() };
  project.tasks.unshift(task);
  return task;
}

// ---------- 演示助手 ----------

const OPENERS = [
  "收到，我记到项目里了。",
  "这个我来接着做，有结果在这儿回你。",
  "明白。我先把手上这步做完，再跟你对下一步。",
  "好，我这就去办，需要你拍板的时候会来问你。",
];

const PLANS = {
  data: {
    runTitle: "跑「把三年水质数据拉成趋势表」",
    lines: ["已收到你的选择；正在处理", "改 数据底稿：三年水质", "改 图表：趋势表"],
    task: "把三年水质数据拉成趋势表",
    result: { title: "把三年水质数据拉成趋势表", minutes: "1 分钟", text: "趋势表已生成，缺失的两个月份用浅色标出。", files: ["水质趋势表.xlsx", "缺失值说明.txt"] },
    note: "趋势表已出，缺 2024 年 3 月、7 月两个值，已标出待补。",
  },
  interview: {
    runTitle: "跑「从访谈里提炼问题」",
    lines: ["已收到你的选择；正在处理", "改 访谈拆分：问题—原因—建议", "改 汇总：共识点"],
    task: "从 6 份访谈里提炼问题",
    result: { title: "从 6 份访谈里提炼问题", minutes: "1 分钟", text: "一线反映最集中的三个问题已列出，都带原话出处。", files: ["问题清单.xlsx", "原话出处.docx"] },
    note: "三个问题已提炼：打捞人力、夏季异味、收割后处理，每个都带原话。",
  },
  both: {
    runTitle: "跑「做数据与访谈的对照表」",
    lines: ["已收到你的选择；正在处理", "改 对照表：数据 ↔ 说法", "改 标注：冲突处"],
    task: "做数据与访谈的对照表",
    result: { title: "做数据与访谈的对照表", minutes: "2 分钟", text: "对照表已生成，冲突的地方单独列出，共 3 处。", files: ["数据与说法对照.xlsx"] },
    note: "对照表已出，3 处数据与说法不一致的地方已单独标出。",
  },
  outline: {
    runTitle: "跑「按评审关注点列提纲」",
    lines: ["已收到你的选择；正在处理", "改 提纲：现状—成因—办法—效果"],
    task: "按评审关注点列报告提纲",
    result: { title: "按评审关注点列报告提纲", minutes: "1 分钟", text: "提纲已出，四块结构，每块标了需要几张图。", files: ["调研提纲.docx"] },
    note: "提纲四块已定：现状、成因、治理办法、预期效果，每块标了要配的图。",
  },
  example: {
    runTitle: "跑「找两份同类报告并拆结构」",
    lines: ["已收到你的选择；正在处理", "改 参考：两份同类调研", "改 标注：可借与不可借"],
    task: "找两份同类报告并拆结构",
    result: { title: "找两份同类报告并拆结构", minutes: "2 分钟", text: "两份参考已拆成结构表，可借的部分和不能照搬的部分分开标了。", files: ["同类报告结构对照.xlsx"] },
    note: "两份参考已拆解：可借的是「问题—数据—办法」三段式，不能照搬的是结论口径。",
  },
};

const ASK_QUESTION = {
  title: "先做哪一步",
  text: "这件事有三条路可走，先定一条，我照着往下做。",
  consequence: "你的选择会决定后面任务和图表的顺序。",
  options: [
    { id: "data", letter: "A", label: "先把资料理清楚", detail: "我汇总现有材料，列一页事实清单", recommend: true },
    { id: "outline", letter: "B", label: "先搭报告骨架", detail: "按评审关注点列提纲，再往里填" },
    { id: "example", letter: "C", label: "先看别人怎么写的", detail: "找两份同类报告，标出可借的结构" },
  ],
  reason: "推荐 A：材料齐了再动笔，后面返工最少。",
};

function closeRunQuestions(project, runId) {
  for (const message of project.messages ?? []) {
    if (message.kind === "question" && message.runId === runId && !message.answer) {
      message.answer = { optionId: "cancelled", label: "已停止", by: "Arrow", at: now(), cancelled: true };
    }
  }
}

function scheduleAssistantReply(projectId, userText) {
  const project = findProject(projectId);
  if (!project) return;
  const primary = project.assistants[0];
  if (!primary) return;
  if (primary.instanceId) return scheduleRealReply(projectId, userText, primary);

  const flow = project.flow ?? "new";
  const shouldAsk = flow === "new" && project.askBeforeRun !== false && String(userText ?? "").length > 3;
  const localRunId = uid("lr");
  runStore.start(localRunId, {
    projectId,
    messageId: null,
    agentId: primary.id,
    agentName: primary.name,
    transport: "local",
    title: "本地演示助手",
    step: "本地演示助手",
  });

  setTyping(project, primary.name);

  setTimeout(() => {
    const live = findProject(projectId);
    if (!live) {
      runStore.finish(localRunId, { status: "stopped", error: "项目已关闭" });
      return;
    }

    if (shouldAsk) {
      const text = `我看到了。按「${live.goal}」这个目标，接下来有三条路，你定一条我就往下做。`;
      runStore.appendText(localRunId, "text", text);
      postMessage(live, {
        channel: "collab", author: primary.name, role: "assistant", kind: "text",
        meta: "看过项目目标",
        text,
      });
      setTyping(live, primary.name);
      setTimeout(() => {
        const still = findProject(projectId);
        if (!still) {
          runStore.finish(localRunId, { status: "stopped", error: "项目已关闭" });
          return;
        }
        runStore.event(localRunId, "status", { status: "waiting", step: "等你选一条路" });
        postMessage(still, {
          channel: "collab", author: primary.name, role: "assistant", kind: "question",
          ...ASK_QUESTION, answer: null,
        });
        still.flow = "asked";
        runStore.finish(localRunId, { status: "waiting" });
        save();
        broadcast();
      }, 1100);
      return;
    }

    const text = OPENERS[Math.floor(Math.random() * OPENERS.length)];
    runStore.appendText(localRunId, "text", text);
    postMessage(live, { channel: "collab", author: primary.name, role: "assistant", kind: "text", text });
    runStore.finish(localRunId, { status: "done" });
  }, 900 + Math.random() * 500);
}

// ---------- @ 提及与主 Agent 派发 ----------

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 只认带 @ 前缀的真实 Agent 名字；名字后面必须是空白、标点或结尾，避免「@小淀子」误命中「小淀」。
function parseMentions(text, targets = []) {
  const source = String(text ?? "");
  const hits = [];
  for (const target of targets) {
    const name = String(target.name ?? "").trim();
    if (!name) continue;
    const pattern = new RegExp(`@${escapeRegExp(name)}(?![\\w\\u4e00-\\u9fa5])`, "i");
    const match = pattern.exec(source);
    if (match) hits.push({ target, index: match.index });
  }
  // 兜底：用户习惯说「@主Agent」，这不是真实名字，但意图明确指向主 Agent。
  const primary = targets.find((a) => a.primary);
  if (primary && !hits.some((hit) => hit.target.id === primary.id)) {
    if (/@(主\s?Agent|主)(?![\w\u4e00-\u9fa5])/i.test(source)) hits.unshift({ target: primary, index: -1 });
  }
  return hits.sort((a, b) => a.index - b.index).map((hit) => hit.target);
}

// 主 Agent 用这个格式交派发计划；解析不出来就按普通回复处理。
function extractDispatch(text) {
  const match = String(text ?? "").match(/<dispatch>([\s\S]*?)<\/dispatch>/i);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1].trim());
    if (!Array.isArray(parsed)) return null;
    const tasks = parsed
      .map((item) => ({
        agent: String(item?.agent ?? "").trim(),
        task: String(item?.task ?? "").trim(),
      }))
      .filter((item) => item.agent && item.task);
    if (!tasks.length) return null;
    return { tasks, cleaned: String(text).replace(match[0], "").trim() };
  } catch {
    return null;
  }
}

function dispatchPrompt(userText, primary, others) {
  const roster = others
    .map((agent) => `- ${agent.name}：${agent.role}${agent.capability ? `，能${agent.capability}` : ""}`)
    .join("\n");
  return [
    "用户这句话点了你的名，你是主 Agent，需要你来分派。",
    `原话：「${userText}」`,
    "",
    "现在可以派给：",
    roster || "（项目里暂时没有别的 Agent，你自己做完就行）",
    "",
    "把这件事拆成 1-3 条彼此独立、能同时做的子任务，每条指定一个 Agent。",
    "只输出下面这个格式，不要写别的：",
    "<dispatch>",
    '[{"agent":"Codex","task":"具体要它做什么"}]',
    "</dispatch>",
    "如果你自己就能做完、不需要分派，就照常回答，不要输出 dispatch 块。",
  ].join("\n");
}

function scheduleRealReply(projectId, userText, assistant, options = {}) {
  const project = findProject(projectId);
  if (!project) {
    releaseQueuedLease(options);
    return;
  }
  // 远端 Agent：活投给它的连接，不在这台机器上起进程。
  if (assistant.transport === "remote") return scheduleRemoteReply(projectId, userText, assistant, options);
  const instanceId = assistant.instanceId || "demo";
  // Codex 的 ACP 适配器依赖 ChatGPT 登录，本机走 CLI 更稳（模型、worktree、流式都支持）。
  if (providerKind(instanceId) === "codex") return scheduleCodexReply(projectId, userText, assistant, options);
  if (providerKind(instanceId) === "custom") return scheduleCustomReply(projectId, userText, assistant, options);

  // 启用并行或已关联仓库时，每位 Agent 在自己的 git worktree 里干活，互不覆盖。
  const workspaceDir = agentWorkspace(project, assistant);
  const leaseResult = acquireWorkspaceLease(project, workspaceDir, assistant, userText, options, (token) =>
    scheduleRealReply(projectId, userText, assistant, { ...options, leaseToken: token }),
  );
  if (leaseResult.queued) return;
  const leaseToken = leaseResult.lease.token;
  setTyping(project, assistant.name);

  // 同一个 CLI 实例下的不同 Agent 各自一个 ACP 会话，避免人设和上下文互相串。
  const sessionScope = assistant.id || assistant.name || "";
  const pickedModel = agentModel(assistant);
  // 配的模型在本机不存在时，agentModel 会回落到默认模型：必须说出来，不能让人以为在用自定义模型。
  if (assistant.modelFallback) {
    const note = assistant.modelFallback;
    delete assistant.modelFallback;
    postMessage(project, {
      channel: "collab", author: "Arrow", role: "system", kind: "text",
      text: `「${assistant.name}」配的模型 ${note.from} 在本机 CodeBuddy 里不存在，这次改用 ${note.to}。`,
    });
  }
  openAcpSession(instanceId, workspaceDir, pickedModel, sessionScope, project)
    .then(async (client) => {
      const live = findProject(projectId);
      if (!live) return;

      if (client.contextRestored === false) {
        client.contextRestored = null;
        postMessage(live, {
          channel: "collab", author: "Arrow", role: "system", kind: "text",
          text: `和${assistant.name}的旧会话没能在 5 秒内接上，这轮改用新会话继续；之前的上下文可能丢了一部分。`,
        });
      }

      if (client.busy) {
        delete live.typing;
        postMessage(live, {
          channel: "collab", author: "Arrow", role: "system", kind: "text",
          text: `${assistant.name} 还在处理上一件事。等它做完，或先点「停止运行」。`,
        });
        return;
      }

      // 真协议路径也出一张运行卡，这样「停止运行」能落到真正的 ACP 会话上。
      const run = postMessage(live, {
        channel: "collab", author: assistant.name, role: "assistant", kind: "run",
        title: `让${assistant.name}处理：${String(userText).slice(0, 20)}`,
        prompt: String(userText).slice(0, 4000),
        lines: ["接收任务", "调用助手", "等待回话"], stopped: false,
        instanceId,
        model: pickedModel,
        transport: "acp",
        sessionKey: sessionKeyFor(instanceId, workspaceDir, sessionScope),
        worktree: workspaceDir,
        agentId: assistant.id,
        dispatchedBy: options.dispatchedBy ?? null,
        viaMention: Boolean(options.viaMention),
        ...runLink(options),
      });

      executions.set(run.id, {
        runId: run.id,
        projectId,
        projectName: live.name,
        agentName: assistant.name,
        instanceId,
        status: "working",
        step: "调用助手",
        output: "",
        files: [],
        startedAt: now(),
        updatedAt: now(),
      });
      runStore.start(run.id, {
        projectId,
        messageId: run.id,
        agentId: assistant.id,
        agentName: assistant.name,
        model: pickedModel,
        transport: "acp",
        parentRunId: run.parentRunId,
        rootRunId: run.rootRunId,
        dispatchId: run.dispatchId,
        startedAt: run.startedAt,
        title: run.title,
        step: "调用助手",
      });

      client.busy = true;
      client.activeRunId = run.id;
      let chunks = [];
      // 同一轮里按 toolId 合并工具调用，保留输入、输出和耗时，前端折叠成卡片。
      const toolCards = new Map();
      client.onTool = (info) => {
        const ex = executions.get(run.id);
        if (!ex) return;
        if (info.title) ex.step = info.title;
        ex.files = Array.isArray(ex.files) ? ex.files : [];
        for (const fullPath of info.paths ?? []) {
          const name = String(fullPath).split(/[\\/]/).pop();
          if (name && !ex.files.includes(name)) ex.files.push(name);
        }
        const key = info.toolId || info.name || info.title || `tool-${toolCards.size + 1}`;
        const card =
          toolCards.get(key) ??
          {
            id: key,
            name: info.name || info.title || "工具",
            kind: info.kind || "",
            status: "in_progress",
            startedAt: Date.now(),
            input: "",
            output: "",
          };
        if (info.name) card.name = info.name;
        if (info.kind) card.kind = info.kind;
        if (info.input) card.input = info.input;
        if (info.output) card.output = info.output;
        if (info.status) {
          card.status = info.status;
          if (info.status === "completed" || info.status === "failed") {
            card.finishedAt = Date.now();
            card.duration = card.finishedAt - card.startedAt;
          }
        }
        toolCards.set(key, card);
        const list = [...toolCards.values()].slice(-30);
        ex.tools = list;
        // 运行卡上也能实时看到工具清单，不用等这一轮结束。
        run.tools = list;
        ex.updatedAt = now();
        runStore.event(run.id, /command|shell|terminal|exec/i.test(`${card.kind} ${card.name}`) ? "command" : "tool", {
          toolId: card.id,
          name: card.name,
          step: info.title || card.name,
          status: card.status,
          input: card.input,
          output: card.output,
          exitCode: info.exitCode,
          paths: info.paths,
        });
        broadcast();
      };
      client.onThought = (text) => {
        const ex = executions.get(run.id);
        if (!ex) return;
        ex.thought = ((ex.thought ?? "") + text).slice(-4000);
        ex.step = "思考中";
        ex.updatedAt = now();
        runStore.appendText(run.id, "thought", text);
      };
      client.onUsage = (update) => {
        const ex = executions.get(run.id);
        if (!ex) return;
        const normalized = normalizeUsage(update, { provider: `acp:${instanceId}`, model: pickedModel, at: now() });
        ex.usage = normalized
          ? { ...normalized, used: update.used ?? null, size: update.size ?? null }
          : { used: update.used ?? null, size: update.size ?? null, cost: update.cost ?? null, at: now() };
        ex.updatedAt = now();
        if (normalized) runStore.usage(run.id, normalized);
      };
      client.onSessionInfo = (update) => {
        const ex = executions.get(run.id);
        if (!ex) return;
        if (update.title) ex.sessionTitle = String(update.title);
        ex.updatedAt = now();
        runStore.event(run.id, "status", { status: "working", step: update.title });
      };
      client.onText = (text) => {
        chunks.push(text);
        const ex = executions.get(run.id);
        if (ex) {
          ex.output = (ex.output + text).slice(-3000);
          ex.step = "写回话";
          ex.updatedAt = now();
        }
        runStore.appendText(run.id, "text", text);
      };
      client.onPermission = (params, requestId) =>
        new Promise((resolve) => {
          // 别遮蔽外层的派活 options（dispatchedBy 要从那里取）。
          const taskOptions = options;
          if (process.env.DEBUG_LOGIN) console.error("[acp permission]", JSON.stringify(params).slice(0, 1200));
          // 权限卡不能只给 allow / reject：必须说清助手要执行什么、改哪个文件。
          const ask = describePermissionRequest(params);
          runStore.event(run.id, "permission", {
            status: "pending",
            text: ask.title,
            input: ask.rawCommand,
          });
          const choices = (params.options ?? []).map((option, index) => {
            const rawKind = String(option.kind ?? "").trim();
            const name = String(option.name ?? option.label ?? "").trim();
            // 各家 CLI 传 option 的形状不一样：
            //   CodeBuddy: { kind: "allow_always", name: "Always Allow" }
            //   Trae:      { name: "allow_always" }            ← 把 kind 塞进 name，没有 kind 字段
            // 所以 kind 为空时要拿 name 去认一遍，否则界面上会直接显示 allow_always 这种裸 id。
            const kindFromName = name.replace(/\s+/g, "_").replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
            const kind = rawKind || (PERMISSION_OPTION_TEXT[kindFromName] ? kindFromName : "");
            const mapped = PERMISSION_OPTION_TEXT[kind] ?? null;
            // 只有 "Allow" / "Reject" 这类通用名才换成中文；
            // 演示助手那种「数据优先」的自定义选项要原样保留。
            const generic =
              !rawKind && mapped ? true : !name || /^(allow|always allow|reject|reject always|允许|总是允许|拒绝|总是拒绝)$/i.test(name);
            return {
              id: String(option.optionId ?? index),
              letter: String.fromCharCode(65 + index),
              label: (generic && mapped ? mapped.label : name) || mapped?.label || `选项 ${index + 1}`,
              detail: option.description ?? (generic ? mapped?.detail ?? "" : ""),
            };
          });
          // Agent 接力来的活：只读工具自动批准；写文件/执行命令仍要人确认。
          if (taskOptions.dispatchedBy && isReadOnlyPermission(params)) {
            const allowed = choices.find((item) => /allow|允许|同意|接受|yes|ok/i.test(item.label)) ?? choices[0];
            const autoEx = executions.get(run.id);
            if (autoEx) {
              autoEx.step = "只读操作已自动批准";
              autoEx.updatedAt = now();
            }
            broadcast();
            runStore.event(run.id, "permission", {
              status: "approved",
              text: `${ask.title}（只读操作自动批准）`,
              input: ask.rawCommand,
            });
            resolve({ outcome: "selected", optionId: allowed?.id ?? "allow" });
            return;
          }
          const question = postMessage(live, {
            channel: "collab",
            author: assistant.name,
            role: "assistant",
            kind: "question",
            title: ask.title,
            text: params.message ?? ask.text,
            // 命令原文单独带出来，前端折叠成「看原始命令」；effects 是「会不会动文件」的白话说明。
            command: ask.rawCommand || "",
            effects: ask.effects || "",
            consequence: ask.allowAlways
              ? "选「本次会话都允许」后，同类操作不会再问你；拿不准就选「只允许这一次」。"
              : "你的选择会直接回传给助手，后面的步骤按它继续。",
            options: choices,
            reason: "",
            answer: null,
            acpRequestId: true,
            acpRequest: requestId,
            runId: run.id,
            instanceId,
            sessionKey: sessionKeyFor(instanceId, workspaceDir, sessionScope),
            dispatchedBy: taskOptions.dispatchedBy ?? null,
          });
          const ex = executions.get(run.id);
          if (ex) {
            ex.status = "waiting";
            ex.step = "等你确认";
            ex.updatedAt = now();
          }
          const entry = {
            settle: (outcome) => {
              if (client.pendingPermissions?.get(question.id) !== entry) return;
              client.pendingPermissions.delete(question.id);
              clearTimeout(entry.timer);
              resolve(outcome);
            },
            timer: null,
            answer: (optionId) => {
              if (!optionId) return;
              const chosen = (question.options ?? []).find((item) => String(item.id) === String(optionId));
              const approved = !/拒绝|reject|deny/i.test(String(chosen?.label ?? ""));
              runStore.event(run.id, "permission", {
                status: approved ? "approved" : "rejected",
                text: `用户选择：${chosen?.label ?? optionId}`,
                input: ask.rawCommand,
              });
              if (ex) {
                ex.status = "working";
                ex.step = "按你的选择继续";
                ex.updatedAt = now();
              }
              entry.settle({ outcome: "selected", optionId });
            },
          };
          client.pendingPermissions.set(question.id, entry);
          // 参考实现把授权当成一颗持久的 turn item：人没答，这一轮就不结算，也不设超时。
          // 这里放宽到 30 分钟，只给彻底走开的会话兜底；两分钟太短，人还没看完就被取消了。
          entry.timer = setTimeout(() => {
            if (client.pendingPermissions?.get(question.id) !== entry) return;
            entry.settle({ outcome: "cancelled" });
            runStore.event(run.id, "permission", { status: "cancelled", text: "权限请求超时取消", input: ask.rawCommand });
            const latest = findProject(projectId);
            const dead = latest?.messages.find((m) => m.id === question.id);
            if (latest && dead && !dead.answer) {
              dead.answer = { cancelled: true, at: now() };
              postMessage(latest, {
                channel: "collab", author: "Arrow", role: "system", kind: "text",
                text: "这条权限请求等了 30 分钟没人处理，已经自动取消；助手这一步停了，需要的话重发一次。",
              });
            }
          }, 30 * 60_000);
        });
      client.cancelActive = () => {
        // 先把所有写回口关掉再清账，避免同一个 requestId 收到两条 JSON-RPC 响应。
        for (const write of [...client.permissionWriters.values()]) write({ outcome: "cancelled" });
        client.permissionWriters.clear();
        for (const entry of [...client.pendingPermissions.values()]) entry.settle({ outcome: "cancelled" });
      };

      // 每轮动手前先拍一个检查点：这轮要是改坏了，可以整体回到动手之前。
      const checkpoint = recordCheckpoint(live, workspaceDir, {
        label: `让${assistant.name}处理：${String(userText).slice(0, 20)}`,
        messageId: run.id,
        agentId: assistant.id,
      });

      // 跑完对照这张快照，就知道这一轮真实动过哪些文件。
      const beforeFiles = snapshotWorkspace(workspaceDir);
      const diffBase = { head: gitInfo(workspaceDir)?.head ?? "", base: checkpoint?.sha ?? "" };
      let stopReason = "end_turn";
      let promptError = "";
      try {
        const result = await client.send("session/prompt", {
          sessionId: client.sessionId,
          prompt: [{ type: "text", text: personaPreamble(assistant) + String(userText) }],
        });
        stopReason = result?.stopReason ?? "end_turn";
      } catch (error) {
        promptError = error?.message ?? String(error ?? "助手没有回应");
        if (process.env.DEBUG_LOGIN) console.error("[acp prompt error]", error);
        stopReason = "cancelled";
      } finally {
        client.busy = false;
        client.activeRunId = null;
        client.turnActive = false;
        client.cancelPending = false;
        client.onText = null;
        client.onTool = null;
        client.onPermission = null;
        client.pendingPermissions?.clear();
        client.permissionWriters?.clear();
        client.cancelActive = null;
        const ex = executions.get(run.id);
        if (ex) {
          ex.status = "done";
          ex.step = "完成";
          ex.updatedAt = now();
        }
      }

      const after = findProject(projectId);
      if (!after) return;
      const target = after.messages.find((m) => m.id === run.id);
      const text = chunks.join("").trim();
      // 用量：把这一轮的上下文占用记到运行卡和项目上，界面上能看到花了多少。
      const turnUsage = executions.get(run.id)?.usage;
      if (turnUsage) {
        if (target) target.usage = turnUsage;
        after.usage = {
          used: turnUsage.used ?? null,
          size: turnUsage.size ?? null,
          at: now(),
          turns: Number(after.usage?.turns ?? 0) + 1,
        };
      }
      // 不管文件是谁写的，以工作区快照的差集为准。
      const touched = stopReason === "cancelled" ? [] : touchedSince(workspaceDir, beforeFiles);
      const changeDiff = stopReason === "cancelled" ? null : captureTurnDiff(workspaceDir, diffBase);
      if (changeDiff) finishCheckpoint(after, checkpoint, diffFileList(changeDiff), changeDiff.truncated);

      // 把这一轮写进会话账本，服务重启后靠它恢复上下文。
      const ledger = ((db.acpSessions ??= {})[sessionKeyFor(instanceId, workspaceDir, sessionScope)] ??= { sessionId: client.sessionId, transcript: [] });
      ledger.sessionId = client.sessionId;
      ledger.transcript.push(`用户：${userText}`);
      if (text) ledger.transcript.push(`助手：${text}`);
      if (ledger.transcript.length > 40) ledger.transcript.splice(0, ledger.transcript.length - 40);

      if (!target || target.stopped || stopReason === "cancelled") {
        if (target) {
          target.status = stopReason === "cancelled" ? "failed" : "stopped";
          target.endedAt = now();
        }
        const stoppedEx = executions.get(run.id);
        if (stoppedEx) {
          stoppedEx.status = "stopped";
          stoppedEx.step = "已停止";
          stoppedEx.updatedAt = now();
        }
        if (target && stopReason === "cancelled") {
          target.stopped = true;
          closeRunQuestions(after, run.id);
          // 用户用「自定义回话」主动中止的这轮，不再补一条「没跑完」的噪音；
          // 他的话已经作为新任务转给助手了。
          if (!target.redirected) {
            const quota = /Quota exceeded|429|频率限制|使用量已超出/.test(promptError);
            postMessage(after, {
              channel: "collab",
              author: "Arrow",
              role: "system",
              kind: "text",
              text: quota
                ? "这个账号今天的用量用完了（23:59 重置），可以换模型或晚点再试。"
                : `这次没跑完：${String(promptError).slice(0, 160)}`,
            });
          }
        }
        runStore.finish(run.id, {
          status: target?.status === "failed" ? "failed" : "stopped",
          usage: turnUsage,
          error: promptError || undefined,
        });
        save();
        broadcast();
        return;
      }
      const plan = options.expectDispatch ? extractDispatch(text) : null;
      Object.assign(target, {
        kind: "result",
        status: "done",
        endedAt: now(),
        usage: turnUsage ?? target.usage,
        title: `${assistant.name}处理完了`,
        minutes: "刚刚",
        text: plan
          ? plan.cleaned || `已拆成 ${plan.tasks.length} 条派下去，下面各自开工。`
          : text ||
            (touched.length
              ? `这一轮动了 ${touched.length} 个文件：${touched.map((item) => item.name).join("、")}。`
              : "这一步做完了。"),
        files: touched.map((item) => item.name),
        diff: changeDiff,
        worktree: workspaceDir,
        dispatchedBy: options.dispatchedBy ?? null,
        ...handoffMeta(options),
      });
      delete target.lines;
      capMessage(target);
      // 结果卡要排在最后一次授权/提问之后。否则用户点完选项只看到「已回传」，
      // 真正的结论还停留在上面那张运行卡里，看起来就像「没有后续」。
      const resultIndex = after.messages.indexOf(target);
      if (resultIndex >= 0 && resultIndex !== after.messages.length - 1) {
        after.messages.splice(resultIndex, 1);
        after.messages.push(target);
      }
      queueMicrotask(() => dispatchAgentMentions(after, target));

      // 跑的过程中就弹出来的上传问题，挪到结果卡后面：先给结论，再问产物怎么放。
      for (const question of [...after.messages]) {
        if (!question.uploadPending || question.answer || question.at < target.at) continue;
        const at = after.messages.indexOf(question);
        if (at >= 0 && at < after.messages.length - 1) {
          after.messages.splice(at, 1);
          after.messages.push(question);
        }
      }

      // 产物先问后传。放在结果卡后面：先看到结论，再决定文件放哪。
      for (const item of touched) {
        queueUploadQuestion(after, {
          relPath: item.relPath,
          name: item.name,
          by: assistant.name,
          bytes: item.bytes,
          sourcePath: item.full,
        });
      }

      if (plan) {
        const deliveries = [];
        for (const item of plan.tasks) {
          const to =
            after.assistants.find((a) => a.name === item.agent) ??
            after.assistants.find((a) => a.name.toLowerCase().includes(item.agent.toLowerCase()));
          if (!to || to.id === assistant.id) continue;
          deliveries.push({ to, task: item.task });
        }
        if (deliveries.length) {
          // 一次派活一个组：子任务都挂到同一个 dispatchId 下，父结果卡留 childDispatchId 便于回查。
          const dispatch = newDispatch(after, {
            rootRunId: target.rootRunId ?? run.id,
            parentRunId: run.id,
            byAgentId: assistant.id,
            byAgentName: assistant.name,
            source: "dispatch_block",
            at: now(),
          });
          target.childDispatchId = dispatch.id;
          postMessage(after, {
            channel: "collab",
            author: "Arrow",
            role: "system",
            kind: "text",
            text: `${assistant.name} 把这件事拆成 ${deliveries.length} 条派下去了：${deliveries
              .map((delivery) => `${delivery.to.name} → ${delivery.task.slice(0, 40)}`)
              .join("；")}`,
          });
          // 子任务并行跑，各自用自己那个 Agent 的会话。
          for (const delivery of deliveries) {
            addDispatchTask(dispatch, {
              agentId: delivery.to.id,
              agentName: delivery.to.name,
              task: delivery.task,
            });
            scheduleRealReply(after.id, delivery.task, delivery.to, {
              dispatchedBy: assistant.name,
              parentRunId: run.id,
              rootRunId: target.rootRunId ?? run.id,
              dispatchId: dispatch.id,
            });
          }
        } else {
          postMessage(after, {
            channel: "collab",
            author: "Arrow",
            role: "system",
            kind: "text",
            text: `${assistant.name} 给的派发名单里没有能接的 Agent，这次没派出去。`,
          });
        }
      }

      runStore.finish(run.id, { status: "done", usage: turnUsage });
      save();
      broadcast();
    })
    .catch((error) => {
      const live = findProject(projectId);
      if (!live) return;
      const code = error?.code ?? error;
      if (code === "needs_login") {
        postMessage(live, {
          channel: "collab",
          author: "Arrow",
          role: "system",
          kind: "login",
          name: assistant.name,
          instanceId: assistant.instanceId,
          text: `${assistant.name} 需要先登录一次，登录后才能在这里接活。`,
        });
      } else {
        postMessage(live, {
          channel: "collab",
          author: "Arrow",
          role: "system",
          kind: "text",
          text: `没能启动${assistant.name}：${error?.message ?? code}`,
        });
      }
    })
    .finally(() => workspaceLeases.release(leaseToken));
}

// ---------- Codex：走本机 CLI，模型和 worktree 都能按 Agent 生效 ----------

const codexRuns = new Map();

function codexCliPath() {
  const candidates = [
    process.env.CODEX_CLI,
    "D:/npm-global/node_modules/@openai/codex/bin/codex.js",
    NodePath.join(process.env.APPDATA ?? "", "npm/node_modules/@openai/codex/bin/codex.js"),
  ].filter(Boolean);
  return candidates.find((file) => NodeFs.existsSync(file)) ?? null;
}

function scheduleCodexReply(projectId, userText, assistant, options = {}) {
  const project = findProject(projectId);
  if (!project) {
    releaseQueuedLease(options);
    return;
  }
  const cli = codexCliPath();
  if (!cli) {
    releaseQueuedLease(options);
    postMessage(project, {
      channel: "collab", author: "Arrow", role: "system", kind: "text",
      text: "没找到本机 Codex CLI，先装好 Codex 再让这位 Agent 接活。",
    });
    return;
  }
  const supported = cliModels("codex").map((item) => item.id);
  let model = agentModel(assistant) || supported[0] || "deepseek-flash";
  // 旧配置里可能存着路由已经不支持的模型；直接换成本机可用的，别让 Codex 在后台空转重试。
  if (supported.length && !supported.includes(model)) {
    model = supported.includes("deepseek-flash") ? "deepseek-flash" : supported[0];
    const profile = db.agents.find((a) => a.id === assistant.agentId) ?? db.agents.find((a) => a.instanceId === "codex");
    if (profile && profile.model !== model) {
      profile.model = model;
      save();
      broadcast();
    }
  }
  const workspaceDir = agentWorkspace(project, assistant);
  const leaseResult = acquireWorkspaceLease(project, workspaceDir, assistant, userText, options, (token) =>
    scheduleCodexReply(projectId, userText, assistant, { ...options, leaseToken: token }),
  );
  if (leaseResult.queued) return;
  const leaseToken = leaseResult.lease.token;
  const sessionKey = sessionKeyFor("codex", workspaceDir);
  for (const run of codexRuns.values()) {
    if (run.sessionKey === sessionKey && !run.stopped) {
      workspaceLeases.release(leaseToken);
      postMessage(project, {
        channel: "collab", author: "Arrow", role: "system", kind: "text",
        text: `${assistant.name} 还在处理上一件事。等它做完，或先点「停止运行」。`,
      });
      return;
    }
  }

  const run = postMessage(project, {
    channel: "collab", author: assistant.name, role: "assistant", kind: "run",
    title: `让${assistant.name}处理：${String(userText).slice(0, 20)}`,
    lines: ["接收任务", "启动 Codex", "等待回话"], stopped: false,
    instanceId: "codex", transport: "codex", sessionKey, worktree: workspaceDir, model,
    // 存下原话：中断后靠它把同一件事接着做，而不是让用户重打一遍。
    prompt: String(userText).slice(0, 4000),
    agentId: assistant.id,
    ...runLink(options),
  });
  executions.set(run.id, {
    runId: run.id, projectId, projectName: project.name, agentName: assistant.name,
    instanceId: "codex", model, status: "working", step: "启动 Codex", output: "",
    worktree: workspaceDir, activities: [], startedAt: now(), updatedAt: now(),
  });
  runStore.start(run.id, {
    projectId,
    messageId: run.id,
    agentId: assistant.id,
    agentName: assistant.name,
    model,
    transport: "codex",
    parentRunId: run.parentRunId,
    rootRunId: run.rootRunId,
    dispatchId: run.dispatchId,
    startedAt: run.startedAt,
    title: run.title,
    step: "启动 Codex",
  });
  delete project.typing;
  save();
  broadcast();

  // 每轮动手前先拍检查点，事后可以整体回到「它还没动手」的状态。
  // 自动续跑属于同一件事，只留最前面那一个，免得一次任务冒出七八条记录。
  const checkpoint = Number(options.autoContinue ?? 0) === 0
    ? recordCheckpoint(project, workspaceDir, {
        label: `让${assistant.name}处理：${String(userText).slice(0, 20)}`,
        messageId: run.id,
        agentId: assistant.id,
      })
    : null;
  const baseCheckpoint = checkpoint?.sha || String(options.baseCheckpoint ?? "");

  const saved = db.acpSessions?.[sessionKey];
  const history = (saved?.transcript ?? []).slice(-10).join("\n");
  const body = history ? `之前的对话：\n${history}\n\n现在：${userText}` : String(userText);
  const prompt = personaPreamble(assistant) + body;
  const child = NodeChildProcess.spawn(
    process.execPath,
    [cli, "exec", "--json", "--skip-git-repo-check", "-m", model, prompt],
    { cwd: workspaceDir, env: cleanAcpEnvironment(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  codexRuns.set(run.id, { child, sessionKey, stopped: false, model });
  let buffer = "";
  let stderr = "";
  let finalText = "";
  let threadId = saved?.sessionId ?? null;
  let finished = false;
  let timer = null;
  const activities = [];
  const diffBase = { head: gitInfo(workspaceDir)?.head ?? "", base: baseCheckpoint };
  // 有些模型会把「我打算先读文件」当成回答发出来就收工，一次工具都不调。
  // 这种「只说了打算」不能算完成：先自动催它动手，最多两次；仍然不动才如实标记。
  const autoContinue = Number(options.autoContinue ?? 0);
  const MAX_AUTO_CONTINUE = 2;
  let toolCount = 0;
  let timedOut = false;
  const releaseLease = () => workspaceLeases.release(leaseToken);

  const finish = (failed) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    const live = findProject(projectId);
    const target = live?.messages.find((message) => message.id === run.id);
    const ex = executions.get(run.id);
    codexRuns.delete(run.id);
    if (!live || !target) {
      releaseLease();
      return;
    }
    if (target.stopped) {
      target.status = "stopped";
      target.endedAt = now();
      if (ex) { ex.status = "stopped"; ex.step = "已停止"; ex.updatedAt = now(); }
      runStore.finish(run.id, { status: "stopped", usage: ex?.usage });
      save();
      broadcast();
      releaseLease();
      return;
    }
    const spoke = Boolean(finalText.trim());
    const changeDiff = captureTurnDiff(workspaceDir, diffBase);
    finishCheckpoint(live, checkpoint, diffFileList(changeDiff), changeDiff?.truncated);
    const acted = toolCount > 0 || Boolean(changeDiff);
    // 「我先看看有哪些资料」这种只描述计划的回复：有意图、有动作词、不是反问，
    // 但一次工具都没调。满足这些条件才认定「只说了打算」，避免把纯问答误判成偷懒。
    const planOnly = (text) => {
      const value = String(text ?? "").trim();
      if (!value || value.length > 1200) return false;
      if (/[?？]\s*$/.test(value)) return false;
      return (
        /(先|接下来|现在|马上|开始|我会|让我|准备|计划)/.test(value) &&
        /(看|读|查|打开|检查|整理|跑|执行|改|写|新建|生成|汇总)/.test(value)
      );
    };
    const looksLikePlan = !acted && !timedOut && spoke && planOnly(finalText);

    // 只说了打算：自动催它接着做，最多两次。每次单独留一条过程，便于回看。
    if (looksLikePlan && autoContinue < MAX_AUTO_CONTINUE) {
      const carry = finalText.trim().slice(-1200);
      Object.assign(target, {
        kind: "text",
        role: "system",
        author: "Arrow",
        text: `（${assistant.name} 这一轮只说了打算、没有调用任何工具，自动让它继续。第 ${autoContinue + 1} 次）`,
      });
      delete target.lines;
      if (ex) {
        ex.status = "working";
        ex.step = `自动续跑（第 ${autoContinue + 1} 次）`;
        ex.updatedAt = now();
      }
      runStore.finish(run.id, { status: "incomplete", usage: ex?.usage });
      save();
      broadcast();
      scheduleCodexReply(
        projectId,
        `你上一条回复是：\n${carry}\n\n但你只描述了打算，没有真正执行：没有任何命令执行，也没有改动任何文件。` +
          "现在直接动手：需要读就用命令读，需要改就直接改，不要再只写计划。",
        assistant,
        // 自动续跑属于同一条任务链，把租约 token 带上，不释放也不重新排队。
        { ...options, autoContinue: autoContinue + 1, leaseToken, baseCheckpoint },
      );
      return;
    }

    if (failed && !spoke) {
      target.status = "failed";
      target.endedAt = now();
      if (ex) { ex.status = "stopped"; ex.step = "没跑完"; ex.updatedAt = now(); }
      runStore.finish(run.id, { status: "failed", usage: ex?.usage, error: stderr });
      postMessage(live, {
        channel: "collab", author: "Arrow", role: "system", kind: "text",
        text: `Codex 这次没跑完：${String(stderr || "没有输出").slice(-300)}`,
      });
      save();
      broadcast();
      releaseLease();
      return;
    }
    Object.assign(target, {
      kind: "result",
      status: timedOut ? "failed" : looksLikePlan ? "incomplete" : "done",
      endedAt: now(),
      usage: ex?.usage ?? target.usage,
      title: timedOut
        ? `${assistant.name}这次没跑完（超时）`
        : looksLikePlan
          ? `${assistant.name}只说了打算，没动手`
          : `${assistant.name}处理完了`,
      minutes: "刚刚",
      text: looksLikePlan
        ? `${finalText.trim()}\n\n这一轮没有任何工具调用，也没有产生文件改动。可以直接在下面补充要求，或把任务说得更具体一点。`
        : finalText.trim() || "这一步做完了。",
      files: [],
      diff: changeDiff,
      // 过程留痕：命令与改文件记录跟着结果卡一起存下来，重开界面也能看到它做过什么。
      activities: activities.slice(-40),
      attempts: autoContinue + 1,
      autoContinued: autoContinue,
      incomplete: looksLikePlan,
      timedOut,
      worktree: workspaceDir,
      dispatchedBy: options.dispatchedBy ?? null,
      ...handoffMeta(options),
    });
    delete target.lines;
    capMessage(target);
    queueMicrotask(() => dispatchAgentMentions(live, target));
    if (ex) {
      ex.status = looksLikePlan || timedOut ? "stopped" : "done";
      ex.step = looksLikePlan ? "只说了打算" : timedOut ? "超时" : "完成";
      ex.output = finalText.slice(-3000);
      ex.activities = activities.slice(-40);
      ex.updatedAt = now();
    }
    const ledger = ((db.acpSessions ??= {})[sessionKey] ??= { sessionId: threadId, transcript: [] });
    ledger.sessionId = threadId ?? ledger.sessionId;
    ledger.transcript.push(`用户：${userText}`);
    if (finalText) ledger.transcript.push(`助手：${finalText}`);
    if (ledger.transcript.length > 40) ledger.transcript.splice(0, ledger.transcript.length - 40);
    runStore.finish(run.id, {
      status: timedOut ? "failed" : looksLikePlan ? "incomplete" : "done",
      usage: ex?.usage,
    });
    save();
    broadcast();
    releaseLease();
  };

  timer = setTimeout(() => {
    if (finished) return;
    timedOut = true;
    stderr += "；Codex 超过 90 秒没有回话，已停止。多半是模型不可用或网络问题。";
    child.kill();
    finish(true);
  }, 90_000);

  const handle = (event) => {
    const ex = executions.get(run.id);
    if (event.type === "thread.started" && event.thread_id) {
      threadId = event.thread_id;
      if (ex) { ex.step = "已连上 Codex"; ex.updatedAt = now(); }
      runStore.event(run.id, "status", { status: "working", step: "已连上 Codex" });
    }
    if (event.type === "item.completed" || event.type === "item.started") {
      const item = event.item ?? {};
      if (item.type === "agent_message" && item.text) {
        if (event.type === "item.completed") {
          finalText = finalText ? `${finalText}\n${item.text}` : item.text;
          if (ex) { ex.output = finalText.slice(-3000); ex.step = "写回话"; ex.updatedAt = now(); }
          runStore.appendText(run.id, "text", item.text);
        }
      }
      if (item.type === "command_execution") {
        const toolId = `cmd:${item.id ?? item.command ?? "run"}`;
        if (event.type === "item.started") {
          if (ex) { ex.step = `跑命令：${String(item.command ?? "").slice(0, 60)}`; ex.updatedAt = now(); }
          runStore.event(run.id, "command", {
            toolId,
            name: "执行命令",
            step: `跑命令：${String(item.command ?? "").slice(0, 60)}`,
            status: "in_progress",
            input: String(item.command ?? ""),
          });
        } else {
          toolCount += 1;
          activities.push({
            kind: "command",
            title: String(item.command ?? "").slice(0, 200),
            status: item.status ?? "completed",
            exitCode: item.exit_code,
            output: String(item.aggregated_output ?? "").slice(-800),
            at: now(),
          });
          if (ex) { ex.activities = activities.slice(-40); ex.updatedAt = now(); }
          runStore.event(run.id, "command", {
            toolId,
            name: "执行命令",
            step: `跑命令：${String(item.command ?? "").slice(0, 60)}`,
            status: item.status ?? "completed",
            input: String(item.command ?? ""),
            output: String(item.aggregated_output ?? ""),
            exitCode: item.exit_code,
          });
        }
      }
      if (item.type === "file_change" && event.type === "item.completed") {
        toolCount += 1;
        const paths = (item.changes ?? []).map((change) => change.path ?? change.file ?? "").filter(Boolean);
        runStore.event(run.id, "file", { status: item.status ?? "completed", paths });
        if (paths.length && ex) {
          ex.step = `改文件：${paths[0].split(/[\\/]/).pop()}`;
          // 本地 activities 要跟结果卡一起落库，别只记在执行态里（重启就没了）。
          activities.push({ kind: "file", title: paths.join("、"), files: paths, status: "completed", at: now() });
          ex.activities = [...(ex.activities ?? []), { kind: "file", title: paths.join("、"), at: now() }].slice(-40);
          const live = findProject(projectId);
          if (live) {
            const root = workspaceFor(projectId);
            for (const file of paths) {
              const name = String(file).split(/[\\/]/).pop();
              if (!name) continue;
              const abs = NodePath.resolve(root, String(file));
              const inside = abs.startsWith(root + NodePath.sep) && NodeFs.existsSync(abs);
              addAssetRecord(live, {
                name,
                by: "助手",
                size: "Codex 改动",
                folder: "Agent 产物",
                ...(inside ? { path: NodePath.relative(root, abs).split(NodePath.sep).join("/") } : {}),
              });
            }
          }
        }
      }
      if (item.type === "reasoning" && event.type === "item.completed") {
        // 思考也留痕：codex 有时给 text，有时只给 summary 数组，两种都收。
        const summary = Array.isArray(item.summary) ? item.summary.map((part) => part?.text ?? "").join("\n") : "";
        const thought = String(item.text ?? summary ?? "").trim();
        activities.push({ kind: "reasoning", title: thought.slice(0, 500), at: now() });
        if (ex) { ex.step = "思考中"; ex.activities = activities.slice(-40); ex.updatedAt = now(); }
        runStore.appendText(run.id, "thought", thought);
      }
    }
    if (event.type === "turn.completed") {
      const normalized = normalizeUsage(event.usage, { provider: "acp:codex", model, at: now() });
      if (normalized) {
        if (ex) ex.usage = mergeUsage(ex.usage, normalized);
        runStore.usage(run.id, normalized);
      }
      finish(false);
    }
  };

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim().startsWith("{")) continue;
      try { handle(JSON.parse(line)); } catch { /* 跳过坏行 */ }
    }
  });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  child.on("error", (error) => { stderr += `\n${error.message}`; finish(true); });
  child.on("exit", (code) => finish(code !== 0 && !finalText));
}

// ---------- 自定义模型：OpenAI 兼容 API ----------

const customRuns = new Map();

// 自定义模型能用的工具：只在自己的项目工作目录里读读写写，够它把活干完，又不会碰到别处。
const CUSTOM_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "列出项目工作目录里的文件，可传子目录",
      parameters: { type: "object", properties: { subdir: { type: "string", description: "相对子目录，留空为根目录" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "读取项目工作目录里的文本文件",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "把内容写入项目工作目录里的文件（覆盖原文件）",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  },
];

function responsesEndpoint(baseUrl) {
  const url = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!url) return "";
  if (/\/responses$/i.test(url)) return url;
  if (/\/chat\/completions$/i.test(url)) return url.replace(/\/chat\/completions$/i, "/responses");
  return `${url}/responses`;
}

async function postJson(url, headers, body, controller) {
  if (!url) throw new Error("还没填接口地址");
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  const raw = await response.text();
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    /* 非 JSON 响应 */
  }
  if (!response.ok) {
    throw new Error(data?.error?.message ?? data?.message ?? raw.slice(0, 300) ?? `HTTP ${response.status}`);
  }
  return data;
}

function extractResponsesText(data) {
  if (typeof data?.output_text === "string" && data.output_text.trim()) return data.output_text.trim();
  const parts = [];
  for (const item of data?.output ?? []) {
    if (item?.type && item.type !== "message") continue;
    for (const part of item?.content ?? []) if (part?.text) parts.push(part.text);
  }
  return parts.join("\n").trim();
}

// 输入上限：按 2 个字符≈1 token 粗算，从旧到新裁，至少留最后一条。
function trimToInputLimit(messages, inputLimit) {
  const limit = Number(inputLimit) || 0;
  if (!limit) return messages;
  let budget = limit * 2;
  const kept = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const size = String(messages[index].content ?? "").length;
    if (kept.length && budget - size < 0) break;
    budget -= size;
    kept.unshift(messages[index]);
  }
  return kept;
}

function resolveInWorkspace(workspace, relativePath) {
  if (!workspace) throw new Error("这个项目还没有工作目录");
  const root = NodePath.resolve(workspace);
  const target = NodePath.resolve(root, String(relativePath ?? ""));
  if (target !== root && !target.startsWith(root + NodePath.sep)) throw new Error("路径不在项目工作目录里");
  return target;
}

function runCustomTool(call, options = {}) {
  const name = String(call?.function?.name ?? "");
  let args = {};
  try {
    args = JSON.parse(call?.function?.arguments ?? "{}");
  } catch {
    /* 模型给了坏参数就按空对象处理 */
  }
  try {
    if (name === "list_files") {
      const dir = resolveInWorkspace(options.workspace, args.subdir ?? "");
      if (!NodeFs.existsSync(dir)) return "（工作目录还没建，写文件时会自动创建）";
      const entries = NodeFs.readdirSync(dir, { withFileTypes: true })
        .slice(0, 80)
        .map((entry) => `${entry.isDirectory() ? "[目录] " : ""}${entry.name}`);
      options.onActivity?.(`列目录 ${NodePath.relative(options.workspace, dir) || "."}`);
      return entries.join("\n") || "（空目录）";
    }
    if (name === "read_file") {
      const file = resolveInWorkspace(options.workspace, args.path ?? "");
      if (!NodeFs.existsSync(file)) return `文件不存在：${args.path ?? ""}`;
      const stat = NodeFs.statSync(file);
      if (stat.size > 200_000) return `文件太大（${Math.round(stat.size / 1024)} KB），先别整份读`;
      const content = NodeFs.readFileSync(file, "utf8");
      options.onActivity?.(`读文件 ${NodePath.basename(file)}`);
      return content.length > 20_000 ? `${content.slice(0, 20_000)}\n…（后面还有内容，已截断）` : content;
    }
    if (name === "write_file") {
      const file = resolveInWorkspace(options.workspace, args.path ?? "");
      const content = String(args.content ?? "");
      NodeFs.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFs.writeFileSync(file, content);
      const base = NodePath.basename(file);
      const project = options.projectId ? findProject(options.projectId) : null;
      if (project && base) {
        const root = workspaceFor(options.projectId);
        const record = addAssetRecord(project, {
          name: base,
          by: options.agentName ?? "助手",
          size: content.length > 1024 ? `${Math.round(content.length / 1024)} KB` : `${content.length} B`,
          folder: resolveArtifactFolder(project, base, options.artifactFolder),
          path: NodePath.relative(root, file).split(NodePath.sep).join("/"),
        });
        // 云端实例没有持久工作区，Agent 写出的文件要同步进对象存储，否则资产区只有名字、下载会失败。
        if (record && blobs.mode !== "local") {
          const ascii = String(base).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "file";
          const key = `${project.id}/assets/${Date.now().toString(36)}-${ascii}`;
          blobs
            .put(key, Buffer.from(String(content), "utf8"), "application/octet-stream")
            .then((stored) => {
              record.key = stored.key;
              record.storage = blobs.mode;
              delete record.path;
              save();
              broadcast();
            })
            .catch((error) => console.error("Agent 产物上传失败：", error?.message ?? error));
        }
      }
      options.onActivity?.(`写文件 ${base}`);
      return `已写入 ${base}（${content.length} 字符）`;
    }
    return `没有这个工具：${name}`;
  } catch (error) {
    return `工具执行失败：${error?.message ?? error}`;
  }
}

async function customChat(provider, model, messages, controller, options = {}) {
  const advanced = provider?.advanced ?? {};
  const endpoint = chatEndpoint(provider.baseUrl);
  if (!endpoint && !advanced.responses) throw new Error("还没填接口地址");
  const modelId = model || provider.model;
  const maxTokens = Math.min(Number(provider.outputLimit) || 2048, 4096);
  const headers = {
    "content-type": "application/json",
    ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
  };
  const timer = setTimeout(() => controller.abort(), 180_000);
  try {
    let convo = trimToInputLimit(messages, provider.inputLimit);
    let lastText = "";
    let totalUsage = null;
    const toolsEnabled = Boolean(advanced.tools) && !advanced.responses && options.tools !== false;
    const rounds = toolsEnabled ? 4 : 1;
    for (let round = 0; round < rounds; round += 1) {
      if (advanced.responses) {
        const data = await postJson(responsesEndpoint(provider.baseUrl), headers, {
          model: modelId,
          input: convo.map((item) => ({ role: item.role, content: item.content })),
          max_output_tokens: maxTokens,
          ...(advanced.thinking ? { reasoning: { effort: "medium" } } : {}),
        }, controller);
        const usage = normalizeUsage(data?.usage, { provider: "custom:openai", model: modelId, at: now() });
        return { text: extractResponsesText(data), usage, model: modelId };
      }
      const data = await postJson(endpoint, headers, {
        model: modelId,
        messages: convo,
        temperature: 0.4,
        max_tokens: maxTokens,
        stream: false,
        ...(advanced.thinking ? { reasoning_effort: "medium" } : {}),
        ...(toolsEnabled ? { tools: CUSTOM_TOOLS, tool_choice: "auto" } : {}),
      }, controller);
      const roundUsage = normalizeUsage(data?.usage, { provider: "custom:openai", model: modelId, at: now() });
      if (roundUsage) totalUsage = mergeUsage(totalUsage, roundUsage);
      const message = data?.choices?.[0]?.message ?? {};
      lastText = String(message.content ?? "").trim();
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls.slice(0, 4) : [];
      if (!toolsEnabled || !calls.length) return { text: lastText, usage: totalUsage, model: modelId };
      convo = [
        ...convo,
        { role: "assistant", content: message.content ?? "", tool_calls: calls },
        ...calls.map((call) => ({ role: "tool", tool_call_id: call.id, content: runCustomTool(call, options) })),
      ];
    }
    return { text: lastText || "工具调用了几轮还没收敛，先停在这里。", usage: totalUsage, model: modelId };
  } finally {
    clearTimeout(timer);
  }
}

function scheduleCustomReply(projectId, userText, assistant, options = {}) {
  const project = findProject(projectId);
  const provider = customModelForInstance(assistant.instanceId);
  if (!project || !provider) {
    releaseQueuedLease(options);
    return;
  }
  for (const running of customRuns.values()) {
    if (running.projectId === projectId && running.assistantId === assistant.id && !running.stopped) {
      releaseQueuedLease(options);
      postMessage(project, {
        channel: "collab", author: "Arrow", role: "system", kind: "text",
        text: `${assistant.name} 还在处理上一件事。等它做完，或先点「停止运行」。`,
      });
      return;
    }
  }

  const model = agentModel(assistant) || provider.model;
  const workspaceDir = agentWorkspace(project, assistant);
  const leaseResult = acquireWorkspaceLease(project, workspaceDir, assistant, userText, options, (token) =>
    scheduleCustomReply(projectId, userText, assistant, { ...options, leaseToken: token }),
  );
  if (leaseResult.queued) return;
  const leaseToken = leaseResult.lease.token;
  const sessionKey = sessionKeyFor(assistant.instanceId, workspaceDir);
  const run = postMessage(project, {
    channel: "collab", author: assistant.name, role: "assistant", kind: "run",
    title: `让${assistant.name}处理：${String(userText).slice(0, 20)}`,
    lines: ["接收任务", "调用 API", "等待回话"], stopped: false,
    instanceId: assistant.instanceId, transport: "custom", sessionKey, worktree: workspaceDir, model,
    agentId: assistant.id,
    ...runLink(options),
  });
  executions.set(run.id, {
    runId: run.id, projectId, projectName: project.name, agentName: assistant.name,
    instanceId: assistant.instanceId, model, status: "working", step: "调用 API",
    output: "", worktree: workspaceDir, activities: [], startedAt: now(), updatedAt: now(),
  });
  runStore.start(run.id, {
    projectId,
    messageId: run.id,
    agentId: assistant.id,
    agentName: assistant.name,
    model,
    transport: "custom",
    parentRunId: run.parentRunId,
    rootRunId: run.rootRunId,
    dispatchId: run.dispatchId,
    startedAt: run.startedAt,
    title: run.title,
    step: "调用 API",
  });
  const controller = new AbortController();
  customRuns.set(run.id, { projectId, assistantId: assistant.id, stopped: false, controller });
  // 自定义模型这一轮也先拍检查点：撤销和「回到动手之前」都要用它当基线。
  const checkpoint = recordCheckpoint(project, workspaceDir, {
    label: `让${assistant.name}处理：${String(userText).slice(0, 20)}`,
    messageId: run.id,
    agentId: assistant.id,
  });
  const diffBase = { head: gitInfo(workspaceDir)?.head ?? "", base: checkpoint?.sha ?? "" };
  delete project.typing;
  save();
  broadcast();

  const ledger = ((db.acpSessions ??= {})[sessionKey] ??= { sessionId: null, transcript: [] });
  const recent = (project.messages ?? [])
    .filter((message) => message.kind !== "run" && message.kind !== "question" && message.role !== "system")
    .slice(-10)
    .map((message) => `${message.author}：${String(message.text ?? "").replace(/\s+/g, " ").slice(0, 300)}`)
    .join("\n");
  const history = (ledger.transcript ?? []).slice(-10).join("\n");
  const messages = [
    {
      role: "system",
      content: `你是${assistant.name}，${assistant.role || "协作助手"}${assistant.capability ? `，擅长${assistant.capability}` : ""}。用简洁中文回答，先给结论，再给必要细节。`,
    },
    ...(project.name ? [{ role: "system", content: `项目：${project.name}${project.goal ? `，目标：${project.goal}` : ""}` }] : []),
    ...(recent ? [{ role: "system", content: `项目最近的消息：\n${recent}` }] : []),
    ...(history ? [{ role: "system", content: `你们之前的对话：\n${history}` }] : []),
    { role: "user", content: String(userText) },
  ];

  customChat(provider, model, messages, controller, {
    workspace: workspaceDir,
    projectId,
    agentName: assistant.name,
    artifactFolder: agentArtifactFolder(assistant),
    onActivity: (title) => {
      const ex = executions.get(run.id);
      if (!ex || ex.status !== "working") return;
      ex.step = title;
      ex.activities = [...(ex.activities ?? []), { kind: "tool", title, at: now() }].slice(-40);
      ex.updatedAt = now();
      runStore.event(run.id, "tool", { step: title, name: title, status: "completed" });
      broadcast();
    },
  })
    .then((result) => finishCustomRun(projectId, run.id, assistant, sessionKey, userText, result?.text ?? "", null, handoffMeta(options), diffBase, result?.usage ?? null, result?.model ?? model))
    .catch((error) => {
      const stopped = customRuns.get(run.id)?.stopped;
      finishCustomRun(projectId, run.id, assistant, sessionKey, userText, "", stopped ? null : error, handoffMeta(options), diffBase);
    })
    .finally(() => workspaceLeases.release(leaseToken));
}

function finishCustomRun(projectId, runId, assistant, sessionKey, userText, text, error, handoff = {}, diffBase = null, usage = null, model = "") {
  const live = findProject(projectId);
  const target = live?.messages.find((message) => message.id === runId);
  const ex = executions.get(runId);
  customRuns.delete(runId);
  if (!live || !target) return;
  if (target.stopped) {
    target.status = "stopped";
    target.endedAt = now();
    if (ex) { ex.status = "stopped"; ex.step = "已停止"; ex.updatedAt = now(); }
    runStore.finish(runId, { status: "stopped", usage: usage ?? ex?.usage });
    save();
    broadcast();
    return;
  }
  if (error) {
    target.status = "failed";
    target.endedAt = now();
    if (ex) { ex.status = "stopped"; ex.step = "没跑完"; ex.updatedAt = now(); }
    runStore.finish(runId, { status: "failed", usage: usage ?? ex?.usage, error: String(error?.message ?? error) });
    postMessage(live, {
      channel: "collab", author: "Arrow", role: "system", kind: "text",
      text: `${assistant.name} 调用自定义模型失败：${String(error?.message ?? error).slice(-300)}`,
    });
    save();
    broadcast();
    return;
  }
  if (usage) {
    target.usage = usage;
    if (ex) ex.usage = usage;
    runStore.usage(runId, usage);
  }
  if (model) target.model = target.model ?? model;
  Object.assign(target, {
    kind: "result",
    status: "done",
    endedAt: now(),
    usage: target.usage ?? null,
    title: `${assistant.name}处理完了`,
    minutes: "刚刚",
    text: text || "这一步做完了。",
    files: [],
    diff: captureTurnDiff(executions.get(runId)?.worktree, diffBase),
    worktree: ex?.worktree ?? executions.get(runId)?.worktree ?? null,
    ...handoff,
  });
  delete target.lines;
  capMessage(target);
  queueMicrotask(() => dispatchAgentMentions(live, target));
  if (ex) {
    ex.status = "done";
    ex.step = "完成";
    ex.output = String(text ?? "").slice(-3000);
    ex.updatedAt = now();
  }
  const ledger = ((db.acpSessions ??= {})[sessionKey] ??= { sessionId: null, transcript: [] });
  ledger.transcript.push(`用户：${userText}`);
  if (text) ledger.transcript.push(`助手：${text}`);
  if (ledger.transcript.length > 40) ledger.transcript.splice(0, ledger.transcript.length - 40);
  runStore.finish(runId, { status: "done", usage: usage ?? ex?.usage });
  save();
  broadcast();
}

// ---------- 对外网关：把同舟本身当成一个可被外部调用的 Agent ----------

const gatewayRuns = new Map();

async function runAcpOnce(instanceId, workspaceDir, prompt, onChunk) {
  if (providerKind(instanceId) === "codex") throw new Error("Codex 请从项目里发消息调用；对外网关暂不支持同步跑 Codex");
  const client = await openAcpSession(instanceId, workspaceDir);
  if (client.busy) throw new Error("这位 Agent 正在处理别的任务，稍后再试");
  client.busy = true;
  const chunks = [];
  client.onText = (text) => {
    chunks.push(text);
    onChunk?.(text);
  };
  // 外部调用时界面上没有人能拍板，需要授权的动作一律拒绝，避免越权写盘。
  client.onPermission = async () => ({ outcome: "cancelled" });
  try {
    const result = await client.send("session/prompt", {
      sessionId: client.sessionId,
      prompt: [{ type: "text", text: String(prompt) }],
    });
    return { text: chunks.join("").trim(), stopReason: result?.stopReason ?? "end_turn" };
  } finally {
    client.busy = false;
    client.onText = null;
    client.onTool = null;
    client.onPermission = null;
  }
}

// ---------- 团队助手：只在团队群被 @ 时出面 ----------

function teamDigest(project) {
  const recent = (project.messages ?? [])
    .filter((m) => m.channel === "team" && m.role !== "system")
    .slice(-24)
    .map((m) => `${m.author}：${String(m.text ?? "").replace(/\s+/g, " ").slice(0, 160)}`)
    .join("\n");
  const tasks = (project.tasks ?? [])
    .map((t) => `${t.title}（${t.owner}，${STATE_TEXT_FOR_PROMPT[t.state] ?? t.state}${t.due ? `，截止 ${t.due}` : ""}）`)
    .join("；");
  const files = (project.files ?? []).map((f) => `${f.name}（${f.by} 上传）`).join("；");
  const notes = (project.announcements ?? []).slice(-4).map((a) => `${a.author}：${a.title}`).join("；");
  return { recent, tasks, files, notes };
}

const STATE_TEXT_FOR_PROMPT = { done: "已完成", running: "进行中", todo: "待做" };

function localTeamSummary(project, userText) {
  const { recent, tasks, files } = teamDigest(project);
  const lines = [];
  const count = recent ? recent.split("\n").length : 0;
  if (count) {
    lines.push(`我把团队群最近 ${count} 条讨论过了一遍。`);
  } else {
    lines.push("团队群还没有太多讨论，我先按项目现状给你一份底。");
  }
  if (tasks) lines.push(`任务这边：${tasks}。`);
  if (files) lines.push(`资料区有：${files}。`);
  if (project.announcements?.length) {
    lines.push(`最近的公告是「${project.announcements[project.announcements.length - 1].title}」。`);
  }
  lines.push(`关于「${String(userText ?? "").slice(0, 60)}」：建议先把还没定口径的那几项在群里确认掉，再让对应的 Agent 往下做。`);
  return lines.join("\n");
}

function teamProvider() {
  const usable = customModelList().filter((item) => item && item.apiKey && item.baseUrl && item.model);
  if (!usable.length) return null;
  // 先看设置里指定的「团队模型」，没指定再退回第一个可用的。
  const picked = db.settings?.teamModelProviderId;
  if (picked) {
    const hit = usable.find((item) => item.id === picked);
    if (hit) return hit;
  }
  return usable.find((item) => /team|团队/i.test(`${item.id} ${item.name}`)) ?? usable[0];
}

function personaPreamble(assistant) {
  if (!assistant) return "";
  const bits = [];
  if (assistant.name) bits.push(`你是「${assistant.name}」。`);
  if (assistant.role) bits.push(`身份：${assistant.role}。`);
  if (assistant.capability) bits.push(`你能做：${assistant.capability}。`);
  if (bits.length < 2) return "";
  return `${bits.join("")}回答用简体中文；只做分内的事，不要冒充其他成员。\n\n`;
}

async function scheduleTeamAssistantReply(projectId, userText) {
  const project = findProject(projectId);
  if (!project) return;
  setTyping(project, TEAM_ASSISTANT.name);
  const digest = teamDigest(project);
  const prompt = [
    "你是团队里的「团队助手」，只做四件事：总结之前的讨论、给建议、整理/分类文档、研读文档。",
    "不要冒充项目里的执行 Agent，也不要承诺去改代码或写文件。",
    project.name ? `项目：${project.name}（目标：${project.goal ?? "未写"}）` : "",
    digest.recent ? `团队群最近讨论：\n${digest.recent}` : "团队群还没有讨论记录。",
    digest.tasks ? `当前任务：${digest.tasks}` : "",
    digest.files ? `资料区：${digest.files}` : "资料区还没有文件。",
    digest.notes ? `公告：${digest.notes}` : "",
    `成员刚说：${String(userText ?? "").trim()}`,
    "请用简洁的中文回答，先给结论，再列 2—4 条要点，不要超过 200 字。",
  ].filter(Boolean).join("\n\n");

  // 团队助手直连 API：用平台配置的 OpenAI 兼容模型，不再借用主机上的 CLI 登录。
  let text = "";
  let meta = "";
  const provider = teamProvider();
  if (provider) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60_000);
      const answer = await customChat(
        provider,
        provider.model,
        [
          {
            role: "system",
            content:
              "你是团队协作台里的「团队助手」：只做总结讨论、给建议、整理和研读文档。先给结论，再列 2—4 条要点，不超过 200 字，不要冒充执行 Agent。用简体中文回答。",
          },
          { role: "user", content: prompt },
        ],
        controller,
      );
      clearTimeout(timer);
      text = String(answer?.text ?? answer ?? "").trim();
      if (text) meta = `${provider.name} · ${provider.model}`;
    } catch {
      text = "";
    }
  }
  if (!text) {
    text = localTeamSummary(project, userText);
    meta = provider ? "接口没连上，已退回本机摘要" : "本机摘要（还没配 API 模型）";
  }
  const live = findProject(projectId);
  if (!live) return;
  postMessage(live, {
    channel: "team",
    author: TEAM_ASSISTANT.name,
    role: "assistant",
    kind: "text",
    text,
    meta,
    platform: true,
  });
}

function gatewayManifest() {
  return {
    name: "Arrow",
    protocol: "tongzhou.gateway.v1",
    model: db.llm?.model ?? DEFAULT_MODEL,
    endpoints: {
      run: "POST /api/gateway/run",
      status: "GET /api/gateway/runs/{runId}",
      manifest: "GET /api/gateway/manifest",
    },
    auth: "请求头 x-tongzhou-token",
    body: { prompt: "要它做的事", projectId: "可选，默认第一个项目", agentId: "可选，项目内助手 id", wait: "true 时同步等结果" },
    projects: (db.projects ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      agents: (p.assistants ?? []).map((a) => ({
        id: a.id,
        name: a.name,
        role: a.role,
        instanceId: a.instanceId ?? null,
        primary: Boolean(a.primary),
      })),
    })),
  };
}

async function startGatewayRun(body) {
  const prompt = String(body.prompt ?? "").trim();
  if (!prompt) throw new Error("prompt 不能为空");
  const project = body.projectId ? findProject(String(body.projectId)) : db.projects?.[0];
  if (!project) throw new Error("还没有可用的项目，先在界面里建一个");
  const agent =
    (body.agentId ? (project.assistants ?? []).find((a) => a.id === String(body.agentId)) : null) ??
    (project.assistants ?? []).find((a) => a.primary) ??
    (project.assistants ?? [])[0] ??
    { id: "gateway", name: "Arrow", instanceId: "demo" };
  const workspaceDir = agentWorkspace(project, agent);
  const runId = uid("gw");

  const record = {
    runId,
    status: "working",
    output: "",
    error: "",
    projectId: project.id,
    projectName: project.name,
    agentName: agent.name,
    startedAt: now(),
    updatedAt: now(),
  };
  gatewayRuns.set(runId, record);

  const task = runAcpOnce(agent.instanceId || "demo", workspaceDir, prompt, (text) => {
    record.output = (record.output + text).slice(-20_000);
    record.updatedAt = now();
  })
    .then((result) => {
      record.status = "done";
      record.output = result.text || record.output;
      record.stopReason = result.stopReason;
      record.updatedAt = now();
      return record;
    })
    .catch((error) => {
      record.status = "failed";
      record.error = String(error?.message ?? error).slice(0, 400);
      record.updatedAt = now();
      return record;
    })
    .finally(() => {
      // 跑完的记录下来方便排查，只留最近 100 条。
      if (gatewayRuns.size > 100) {
        for (const key of gatewayRuns.keys()) {
          if (gatewayRuns.size <= 100) break;
          gatewayRuns.delete(key);
        }
      }
    });

  return { record, task };
}

function applyAnswer(project, message, option, text = "") {
  // 自定义回话：用户不选现成选项，直接说一句。
  if (option.id === "custom") {
    message.answer = {
      optionId: "custom",
      label: text ? `自定义：${text.slice(0, 60)}` : "自定义回话",
      by: "我",
      at: now(),
    };
    save();
    broadcast();
    if (message.writePending) {
      const pending = pendingWrites.get(message.id);
      pendingWrites.delete(message.id);
      replyHostWrite(pending?.client, pending?.requestId, false, text ? `用户没有同意覆盖：${text.slice(0, 80)}` : "用户没有同意覆盖");
      postMessage(project, {
        channel: "collab", author: "Arrow", role: "system", kind: "text",
        text: text ? `已拒绝覆盖，备注记下了：${text}` : "已拒绝覆盖，原文件保持不变。",
      });
      return;
    }
    if (message.uploadPending) {
      pendingUploads.delete(message.id);
      postMessage(project, {
        channel: "collab", author: "Arrow", role: "system", kind: "text",
        text: text ? `已记下你的备注：${text}。这份文件先留在工作区，没有上传。` : "这份文件先留在工作区，没有上传。",
      });
      return;
    }
    const assistant = (project.assistants ?? []).find((a) => a.name === message.author) ?? null;
    const runMessage = message.runId ? project.messages.find((m) => m.id === message.runId) : null;
    const client = acpSessions.get(message.sessionKey ?? runMessage?.sessionKey ?? message.instanceId);
    if (message.acpRequestId) {
      // ACP 权限请求只接受 optionId，没有自由文本；先取消这次操作，再把用户的话当新任务发过去。
      if (runMessage) runMessage.redirected = true;
      const pendingAsk = client?.pendingPermissions?.get(message.id);
      if (pendingAsk) pendingAsk.settle({ outcome: "cancelled" });
      else if (message.acpRequest) client?.cancelPermission?.(message.acpRequest);
      postMessage(project, {
        channel: "collab", author: "Arrow", role: "system", kind: "text",
        text: `已按你的回话中止这次操作，正在转给「${message.author}」。`,
      });
    }
    if (!text) return;
    postMessage(project, {
      channel: "collab", author: "我", role: "human", kind: "text", text, seenBy: ["我"],
    });
    if (!assistant) return;
    const startedAt = now();
    const kick = () => {
      // 等被取消的那一轮真正结束，避免撞上 busy。
      if (client?.busy && now() - startedAt < 8000) {
        setTimeout(kick, 300);
        return;
      }
      scheduleRealReply(project.id, text, assistant, {});
    };
    setTimeout(kick, 300);
    return;
  }

  // 覆盖写入确认：同意后才真正落盘，再把应答回给等着的助手。
  if (message.writePending) {
    const pending = pendingWrites.get(message.id);
    pendingWrites.delete(message.id);
    message.answer = { optionId: option.id, label: option.label, by: "我", at: now() };
    save();
    broadcast();
    if (!pending) return;
    if (option.id === "overwrite") {
      let ok = false;
      try {
        landHostWrite(findProject(pending.projectId), pending.file, pending.content, pending.name, pending.by);
        ok = true;
        runStore.event(pending.client?.activeRunId, "file", {
          status: "completed",
          name: pending.name,
          paths: [String(pending.file ?? "").split(/[\\/]/).slice(-2).join("/")],
        });
      } catch {
        ok = false;
      }
      replyHostWrite(pending.client, pending.requestId, ok, "写文件失败");
      if (!ok) {
        postMessage(project, {
          channel: "collab", author: "Arrow", role: "system", kind: "text",
          text: `「${pending.name}」没能写入，工作区权限或磁盘状态有问题。`,
        });
      }
    } else {
      replyHostWrite(pending.client, pending.requestId, false, "用户不同意覆盖");
      postMessage(project, {
        channel: "collab", author: "Arrow", role: "system", kind: "text",
        text: `没有覆盖「${pending.name}」，原文件保持不变。`,
      });
    }
    return;
  }

  // 产物上传确认：同意后才登记资产 / 上传 blob。
  if (message.uploadPending) {
    const pending = pendingUploads.get(message.id);
    pendingUploads.delete(message.id);
    message.answer = { optionId: option.id, label: option.label, by: "我", at: now() };
    save();
    broadcast();
    const live = pending ? findProject(pending.projectId) : project;
    if (!live || !pending) return;
    if (option.id === "upload") {
      // 既然选了上传，之前那句「先不上传」就作废，下次改动还要再问。
      if (live.uploadSkips) delete live.uploadSkips[pending.sourcePath || pending.path];
      const folder = resolveArtifactFolder(live, pending.name, pending.folder);
      // 助手可能在自己的 worktree 里写文件，所以优先用扫描到的真实路径。
      const source = pending.sourcePath && NodeFs.existsSync(pending.sourcePath)
        ? pending.sourcePath
        : NodePath.join(workspaceFor(live.id), pending.path.split("/").join(NodePath.sep));
      if (!NodeFs.existsSync(source)) {
        postMessage(live, {
          channel: "collab", author: "Arrow", role: "system", kind: "text",
          text: `「${pending.name}」已经不在了，没法上传；让助手重新生成一次。`,
        });
        save();
        broadcast();
        return;
      }
      if (blobs.mode === "local") {
        // 和手动上传一致：复制进 assets/<文件夹>，资料区拿到的是独立副本。
        const dir = projectAssetDir(live.id, folder);
        const ext = NodePath.extname(pending.name);
        const base = NodePath.basename(pending.name, ext);
        let filename = pending.name;
        let index = 1;
        while (NodeFs.existsSync(NodePath.join(dir, filename))) {
          filename = `${base} (${index})${ext}`;
          index += 1;
        }
        const target = NodePath.join(dir, filename);
        NodeFs.copyFileSync(source, target);
        const record = addAssetRecord(live, {
          name: filename, by: pending.by, size: humanSize(NodeFs.statSync(target).size), folder,
          path: NodePath.relative(workspaceFor(live.id), target).split(NodePath.sep).join("/"),
        });
        if (record) record.bytes = NodeFs.statSync(target).size;
      } else {
        const ascii = pending.name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "file";
        let buffer = null;
        try { buffer = NodeFs.readFileSync(source); } catch { buffer = null; }
        if (buffer) {
          blobs
            .put(`${live.id}/assets/${Date.now().toString(36)}-${ascii}`, buffer, "application/octet-stream")
            .then((stored) => {
              const record = addAssetRecord(live, {
                name: pending.name, by: pending.by, size: humanSize(buffer.length), folder,
                key: stored.key, storage: blobs.mode,
              });
              if (record) record.bytes = buffer.length;
              save();
              broadcast();
            })
            .catch((error) => console.error("助手产物上传失败：", error?.message ?? error));
        }
      }
      postMessage(live, {
        channel: "collab", author: "Arrow", role: "system", kind: "text",
        text: `已上传「${pending.name}」到资料区 · ${folder}。`,
      });
    } else {
      // 记住「这份内容用户不想上传」，这一轮跑完再扫到同一个文件时不要重复问。
      live.uploadSkips = live.uploadSkips ?? {};
      live.uploadSkips[pending.sourcePath || pending.path] = pending.bytes ?? 0;
      postMessage(live, {
        channel: "collab", author: "Arrow", role: "system", kind: "text",
        text: `「${pending.name}」留在工作区，没有放进资料区。`,
      });
    }
    save();
    broadcast();
    return;
  }

  message.answer = { optionId: option.id, label: option.label, by: "我", at: now() };
  if (message.acpRequestId && message.instanceId) {
    save();
    broadcast();
    const runMessage = message.runId ? project.messages.find((m) => m.id === message.runId) : null;
    const client = acpSessions.get(message.sessionKey ?? runMessage?.sessionKey ?? message.instanceId);
    // 只有真的回传成功才说「已回传」。以前这句提示挂在 if 外面，
    // 即便助手早已不在等（进程没了 / 请求超时），界面也照样显示回传成功，
    // 用户就只能看着助手一直不吭声。
    const pendingAsk = client?.pendingPermissions?.get(message.id);
    if (pendingAsk) {
      pendingAsk.answer(option.id);
      postMessage(project, {
        channel: "collab",
        author: "Arrow",
        role: "system",
        kind: "text",
        text: `已把「${option.label}」回传给助手，它接着往下做。`,
      });
    } else {
      postMessage(project, {
        channel: "collab",
        author: "Arrow",
        role: "system",
        kind: "text",
        text: `你的选择（${option.label}）记下了，但助手这一轮已经不在等这个回答（超时、进程重启或这一轮已经结束）。重新 @ 它一次即可。`,
      });
    }
    return;
  }
  const plan = PLANS[option.id];
  const primary = project.assistants[0];
  project.flow = "planned";
  save();
  broadcast();
  if (!plan || !primary) return;

  const task = addTask(project, plan.task, primary.name, "running");
  const run = postMessage(project, {
    channel: "collab", author: primary.name, role: "assistant", kind: "run",
    title: plan.runTitle, lines: plan.lines, stopped: false,
  });

  setTimeout(() => {
    const live = findProject(project.id);
    if (!live) return;
    const target = live.messages.find((m) => m.id === run.id);
    const liveTask = live.tasks.find((t) => t.id === task.id);
    if (!target || target.stopped) return;

    Object.assign(target, {
      kind: "result",
      title: plan.result.title,
      minutes: plan.result.minutes,
      text: plan.result.text,
      files: plan.result.files,
    });
    delete target.lines;
    capMessage(target);
    if (liveTask) {
      liveTask.state = "done";
      liveTask.note = plan.note;
    }
    save();
    broadcast();
  }, 4200);
}

function stopRun(project, messageId) {
  const message = project.messages.find((m) => m.id === messageId);
  if (!message || message.kind !== "run" || message.stopped) return false;
  message.stopped = true;
  closeRunQuestions(project, messageId);

  const codex = codexRuns.get(messageId);
  if (codex) {
    codex.stopped = true;
    try { codex.child.kill(); } catch { /* 已经退了 */ }
  }

  const custom = customRuns.get(messageId);
  if (custom) {
    custom.stopped = true;
    try { custom.controller?.abort(); } catch { /* 已经结束了 */ }
  }

  // 真 ACP 运行：把取消写回助手进程，让 session/prompt 真正中断。
  if (message.instanceId) {
    const client = acpSessions.get(message.sessionKey ?? message.instanceId);
    if (client?.sessionId) {
      client.cancelActive?.();
      // 这一轮还没开始产出时，取消先记着，等助手真的动起来再发。
      client.cancelTurn?.();
    }
    // 还挂在用户确认里的写请求也一并拒掉，否则助手会一直等这个 JSON-RPC 应答。
    for (const [questionId, item] of [...pendingWrites]) {
      if (item.client !== client) continue;
      pendingWrites.delete(questionId);
      replyHostWrite(item.client, item.requestId, false, "这一轮已被用户停止");
      const question = project.messages.find((m) => m.id === questionId);
      if (question && !question.answer) {
        question.answer = { optionId: "deny", label: "本轮已停止", by: "Arrow", at: now() };
      }
    }
  }

  postMessage(project, {
    channel: "collab", author: "Arrow", role: "system", kind: "text",
    text: message.instanceId
      ? `已经让助手停下「${message.title}」，后面的步骤不再继续。`
      : `已停止「${message.title}」。需要的时候再点一次就行。`,
  });
  return true;
}

// 中断 / 停止的运行卡支持「重发」：用原来那句用户输入重新派一轮。
function resendRun(project, messageId) {
  const message = project.messages.find((m) => m.id === messageId);
  if (!message || message.kind !== "run" || !message.stopped) return false;
  const assistant = (project.assistants ?? []).find((a) => a.name === message.author);
  if (!assistant) return false;
  const prompt = String(message.prompt || message.title || "").trim();
  if (!prompt) return false;
  message.interrupted = false;
  message.resendAt = now();
  postMessage(project, {
    channel: "collab", author: "Arrow", role: "system", kind: "text",
    text: `按上次的任务重新派给「${assistant.name}」。`,
  });
  setTimeout(() => scheduleRealReply(project.id, prompt, assistant, {}), 200);
  return true;
}

function revertResult(project, messageId) {
  const message = project.messages.find((m) => m.id === messageId);
  if (!message || message.kind !== "result" || message.reverted) {
    return { ok: false, status: 400, error: "这一步现在不能这样改" };
  }
  const diff = message.diff ?? null;
  // 这一轮压根没动文件：直接标记撤销，别去碰工作区。
  if (!diff) {
    message.reverted = true;
    postMessage(project, {
      channel: "collab", author: "Arrow", role: "system", kind: "text",
      text: `已撤销「${message.title}」这一轮：这一轮没有改文件。`,
    });
    return { ok: true, restored: [], removed: [] };
  }
  if (diff?.truncated) {
    return {
      ok: false,
      status: 409,
      error: "这一轮改动太大，差异被截断，没法按差异撤销；请用「回到这一步之前」按检查点回滚。",
    };
  }
  // 老版本记下的 diff 没带基线，可能混着开工前就有的改动，不能拿来反向应用。
  if (!diff.base) {
    return {
      ok: false,
      status: 409,
      error: "这一步的记录来自旧版本，没有可靠基线，没法按差异撤销；请用「回到这一步之前」按检查点回滚。",
    };
  }
  if (diff?.headBefore && diff?.headAfter && diff.headBefore !== diff.headAfter) {
    return {
      ok: false,
      status: 409,
      error: "这一轮里助手自己提交过代码，没法按差异撤销；请用「回到这一步之前」按检查点回滚。",
    };
  }
  const dir = message.worktree || workspaceFor(project.id);
  const holder = workspaceLeases.holder(dir);
  if (holder) {
    return {
      ok: false,
      status: 409,
      error: `${describeLease(holder)}正在这个工作区里干活，等这一轮结束再撤销`,
      lease: holder,
    };
  }
  let result;
  try {
    result = revertWorkspacePatch(dir, diff?.patch ?? "", {
      untrackedFiles: diff?.untrackedFiles ?? [],
    });
  } catch (error) {
    return { ok: false, status: 409, error: String(error?.message ?? error).slice(0, 300) };
  }
  if (result.error || result.conflict?.length) {
    return {
      ok: false,
      status: 409,
      error: result.error || "这一轮之后文件又被改过，没法自动撤销",
      conflict: result.conflict ?? [],
    };
  }
  message.reverted = true;
  const parts = [];
  if (result.restored?.length) parts.push(`恢复 ${result.restored.length} 个文件`);
  if (result.removed?.length) parts.push(`清掉 ${result.removed.length} 个新增文件`);
  postMessage(project, {
    channel: "collab", author: "Arrow", role: "system", kind: "text",
    text: `已撤销「${message.title}」这一轮的改动：${parts.join("，") || "这一轮没有改文件"}。之后别人改过的内容没有动。`,
  });
  return { ok: true, restored: result.restored ?? [], removed: result.removed ?? [] };
}

// ---------- 项目工作区：助手能真正读写的文件夹 ----------

function workspaceRoot() {
  const custom = db.settings?.workspaceDir;
  return custom ? NodePath.resolve(custom) : WORKSPACE_DIR;
}

// ---------- 自动配置：项目简报、规则方案与蓝图应用 ----------

function scanWorkspaceSignals(projectId) {
  const base = NodePath.join(workspaceRoot(), String(projectId ?? ""));
  const result = { languages: [], topDirs: [] };
  if (!projectId || !NodeFs.existsSync(base)) return result;
  const skip = new Set([".git", "node_modules", "dist", "build", "public", "data", ".venv", "venv", "__pycache__", ".next", "coverage"]);
  const counts = new Map();
  let seen = 0;
  try {
    for (const entry of NodeFs.readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory() && !skip.has(entry.name) && !entry.name.startsWith(".")) result.topDirs.push(entry.name);
    }
  } catch {
    return result;
  }
  const walk = (dir, depth) => {
    if (depth > 3 || seen > 1500) return;
    let entries;
    try {
      entries = NodeFs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen > 1500) break;
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(NodePath.join(dir, entry.name), depth + 1);
        continue;
      }
      seen += 1;
      const ext = NodePath.extname(entry.name).slice(1).toLowerCase();
      if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
    }
  };
  walk(base, 1);
  const languageNames = {
    py: "python", ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript",
    go: "go", java: "java", rs: "rust", rb: "ruby", php: "php", cs: "csharp", cpp: "cpp", c: "c",
  };
  result.languages = [...counts.entries()]
    .filter(([ext]) => languageNames[ext])
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([ext]) => languageNames[ext]);
  return result;
}

function blueprintRepoBrief(project) {
  const scan = scanWorkspaceSignals(project.id);
  return {
    mode: project.repo?.mode ?? "none",
    languages: scan.languages,
    topDirs: scan.topDirs,
  };
}

function blueprintBriefFor(project) {
  return buildProjectBrief(project, { repo: blueprintRepoBrief(project) });
}

function availableExecutors() {
  const found = new Map();
  const add = (item) => {
    if (!item?.instanceId || item.instanceId === "demo" || found.has(item.instanceId)) return;
    const models = (modelCatalogFor(item.instanceId) ?? [])
      .map((model) => ({ id: String(model?.id ?? "").trim(), label: String(model?.label ?? model?.id ?? "") }))
      .filter((model) => model.id);
    const fallback = defaultModelFor(item.instanceId);
    if (!models.length && fallback) models.push({ id: fallback, label: fallback });
    found.set(item.instanceId, {
      instanceId: item.instanceId,
      name: String(item.name ?? item.instanceId),
      models,
      model: fallback ?? models[0]?.id ?? "",
      available: true,
    });
  };
  for (const item of scanCache.result?.items ?? []) {
    if (item?.instanceId === "demo") continue;
    if (item?.status === "configured" || item?.status === "ready") add(item);
  }
  for (const item of localProviderInstances()) add(item);
  for (const provider of customModelList()) {
    add({ instanceId: `api:${provider.id}`, name: provider.name });
  }
  return [...found.values()];
}

function attachAssistant(project, body = {}) {
  const name = String(body.name ?? "").trim();
  if (!name) return { error: "先给助手起个名字", status: 400 };
  const agentId = String(body.agentId ?? "").trim();
  const blueprintKey = String(body.blueprintKey ?? "").trim();
  const blueprintId = String(body.blueprintId ?? "").trim();
  const duplicate = project.assistants.find(
    (assistant) =>
      (agentId && assistant.agentId === agentId) ||
      (blueprintKey && blueprintId && assistant.blueprintId === blueprintId && assistant.blueprintKey === blueprintKey),
  );
  if (duplicate) return { assistant: duplicate, duplicate: true };
  const capability = String(body.capability ?? "").trim();
  const artifactFolder = safeFileName(String(body.artifactFolder ?? "").trim(), "");
  const assistant = {
    id: uid("a"),
    name,
    role: String(body.role ?? "协作助手"),
    owner: String(body.owner ?? "我"),
    color: String(body.color ?? "#1c1c20"),
    status: "ready",
    note: capability || "刚接入，还没有任务",
    instanceId: String(body.instanceId ?? "").trim() || undefined,
    agentId: agentId || undefined,
    model: String(body.model ?? "").trim() || undefined,
    primary: Boolean(body.primary),
    capability,
    ...(artifactFolder ? { artifactFolder } : {}),
    ...(blueprintId ? { blueprintId } : {}),
    ...(blueprintKey ? { blueprintKey } : {}),
  };
  if (assistant.primary) {
    for (const other of project.assistants) other.primary = false;
    project.assistants.unshift(assistant);
  } else {
    project.assistants.push(assistant);
  }
  return { assistant };
}

function applyConfigItems(project, section, items = []) {
  if (!BLUEPRINT_SECTIONS.includes(section)) return { added: [], skipped: [{ label: section, reason: "不支持的配置分区" }] };
  project.config = normalizeConfig(project.config);
  const added = [];
  const skipped = [];
  const existing = new Set((project.config[section] ?? []).map((item) => String(item.label ?? "").toLowerCase()));
  for (const item of Array.isArray(items) ? items : []) {
    const label = String(item?.label ?? "").trim();
    if (!label) continue;
    if (existing.has(label.toLowerCase())) {
      skipped.push({ label, reason: "已存在同名配置" });
      continue;
    }
    const row = {
      id: uid("cfg"),
      label,
      detail: String(item?.detail ?? "").trim(),
      enabled: item?.enabled !== false,
    };
    project.config[section].push(row);
    existing.add(label.toLowerCase());
    added.push(row);
  }
  return { added, skipped };
}

function parseJsonObject(text) {
  const raw = String(text ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型没有返回 JSON 对象");
  return JSON.parse(raw.slice(start, end + 1));
}

async function refineBlueprintWithLlm(brief, base, executors) {
  const provider = customModelList()[0];
  if (!provider) throw new Error("没有可用的自定义模型");
  const controller = new AbortController();
  const timeout = Math.max(500, Number(process.env.BLUEPRINT_LLM_TIMEOUT_MS ?? 60_000) || 60_000);
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const result = await customChat(
      provider,
      provider.model,
      [
        {
          role: "system",
          content:
            "你是项目配置助手。只输出 JSON，不解释，不调用工具。输出结构：{\"agents\":[{\"key\":\"data\",\"name\":\"\",\"role\":\"\",\"why\":\"\",\"instanceId\":\"\",\"model\":\"\",\"capability\":\"\",\"artifactFolder\":\"\",\"primary\":false,\"skills\":[],\"confidence\":0.8}],\"config\":{\"instructions\":[{\"label\":\"\",\"detail\":\"\"}],\"connectors\":[],\"experts\":[],\"skills\":[],\"schedules\":[]}}。角色最多 5 个，必须有一个 primary；instanceId/model 只能从 availableInstances 里选；不确定就少给，不要凑数。",
        },
        {
          role: "user",
          content: JSON.stringify({
            brief,
            availableInstances: executors,
            ruleAgents: base.agents,
          }),
        },
      ],
      controller,
      { tools: false },
    );
    const candidate = parseJsonObject(result.text);
    const merged = mergeLlmBlueprint(base, candidate, { availableInstances: executors });
    merged.model = result.model ?? provider.model;
    merged.analysisUsage = result.usage ?? null;
    return merged;
  } finally {
    clearTimeout(timer);
  }
}

async function generateBlueprint(project, body = {}) {
  const brief = blueprintBriefFor(project);
  const executors = availableExecutors();
  let blueprint = {
    ...ruleBlueprint(brief, { availableInstances: executors }),
    id: uid("bp"),
    at: now(),
    model: "",
    status: "proposed",
    briefHash: briefHash(brief),
  };
  blueprint = validateBlueprint(blueprint, { availableInstances: executors });
  const source = String(body.source ?? "rule");
  const wantsLlm = source === "llm" || (source === "auto" && body.useLLM !== false && customModelList().length > 0);
  if (wantsLlm) {
    try {
      blueprint = await refineBlueprintWithLlm(brief, blueprint, executors);
      blueprint.id = uid("bp");
      blueprint.at = now();
      blueprint.status = "proposed";
      blueprint.briefHash = briefHash(brief);
      blueprint = validateBlueprint(blueprint, { availableInstances: executors });
    } catch (error) {
      blueprint.llmError = String(error?.message ?? error).slice(0, 200);
      blueprint.warnings = [...(blueprint.warnings ?? []), "LLM 增强不可用，已回退规则方案"];
    }
  }
  const previous = project.agentBlueprint;
  if (previous) {
    project.blueprintHistory = [previous, ...(Array.isArray(project.blueprintHistory) ? project.blueprintHistory : [])]
      .filter((item) => item && item.id !== blueprint.id)
      .slice(0, 5);
  }
  project.agentBlueprint = blueprint;
  save();
  broadcast();
  return blueprint;
}

function blueprintIsStale(project, blueprint) {
  if (!project || !blueprint?.briefHash) return false;
  return briefHash(blueprintBriefFor(project)) !== blueprint.briefHash;
}

function applyBlueprint(project, blueprint, body = {}, actor = "我") {
  const agentKeys = Array.isArray(body.agentKeys)
    ? body.agentKeys
    : Array.isArray(blueprint.selection?.agents)
      ? blueprint.selection.agents
      : blueprint.agents.filter((agent) => agent.available !== false).map((agent) => agent.key);
  const configKeys = Array.isArray(body.configKeys)
    ? body.configKeys
    : Array.isArray(blueprint.selection?.config)
      ? blueprint.selection.config
      : BLUEPRINT_SECTIONS.flatMap((section) => (blueprint.config?.[section] ?? []).map((item) => item.key));

  const created = [];
  const skipped = [];
  const createdConfig = [];
  try {
    for (const key of agentKeys) {
      const agent = blueprint.agents.find((item) => item.key === key);
      if (!agent) {
        skipped.push({ key, reason: "角色不存在" });
        continue;
      }
      if (agent.available === false) {
        skipped.push({ key, reason: agent.conflict || "执行器不可用" });
        continue;
      }
      const exists = project.assistants.find(
        (assistant) =>
          assistant.name === agent.name ||
          (agent.agentId && assistant.agentId === agent.agentId) ||
          (assistant.blueprintId === blueprint.id && assistant.blueprintKey === agent.key),
      );
      if (exists) {
        skipped.push({ key, reason: "已存在同名或同来源助手" });
        continue;
      }
      const outcome = attachAssistant(project, {
        name: agent.name,
        role: agent.role,
        capability: agent.capability,
        artifactFolder: agent.artifactFolder,
        instanceId: agent.instanceId,
        model: agent.model,
        primary: agent.primary,
        blueprintId: blueprint.id,
        blueprintKey: agent.key,
        owner: actor,
      });
      if (outcome.error) {
        skipped.push({ key, reason: outcome.error });
        continue;
      }
      created.push(outcome.assistant);
      if (outcome.duplicate) skipped.push({ key, reason: "已存在" });
    }

    for (const key of configKeys) {
      const section = String(key).split(":")[0];
      if (!BLUEPRINT_SECTIONS.includes(section)) {
        skipped.push({ key, reason: "不支持的配置分区" });
        continue;
      }
      const item = (blueprint.config?.[section] ?? []).find((row) => row.key === key);
      if (!item) {
        skipped.push({ key, reason: "配置项不存在" });
        continue;
      }
      const result = applyConfigItems(project, section, [item]);
      createdConfig.push(...result.added.map((row) => ({ section, id: row.id, label: row.label })));
      skipped.push(...result.skipped.map((row) => ({ key, reason: row.reason })));
    }
  } catch (error) {
    for (const assistant of created) {
      const index = project.assistants.findIndex((item) => item.id === assistant.id);
      if (index >= 0) project.assistants.splice(index, 1);
    }
    for (const item of createdConfig) {
      const list = project.config?.[item.section] ?? [];
      const index = list.findIndex((row) => row.id === item.id);
      if (index >= 0) list.splice(index, 1);
    }
    throw error;
  }

  blueprint.status = "applied";
  blueprint.appliedAt = now();
  blueprint.createdAssistantIds = created.map((assistant) => assistant.id);
  blueprint.createdConfig = createdConfig;
  blueprint.skipped = skipped;
  blueprint.selection = { agents: agentKeys, config: configKeys };
  // 应用本身会改项目（多出助手与配置），把时效基准更新到应用后的状态，
  // 否则一应用就过期，重复应用会被 409 挡住，幂等就形同虚设。
  blueprint.briefHash = briefHash(blueprintBriefFor(project));
  recordAudit(
    {
      kind: "blueprint.apply",
      projectId: project.id,
      by: actor,
      blueprintId: blueprint.id,
      created: created.length,
      configs: createdConfig.length,
      skipped: skipped.length,
    },
    { save: false },
  );
  return { created, skipped, createdConfig, blueprint };
}

function workspaceFor(projectId) {
  const dir = NodePath.join(workspaceRoot(), projectId);
  NodeFs.mkdirSync(dir, { recursive: true });
  const project = findProject(projectId);
  const intro = NodePath.join(dir, "项目说明.txt");
  if (!NodeFs.existsSync(intro)) {
    const text = project
      ? `${project.name}\n目标：${project.goal}\n成员：${(project.members ?? []).map((m) => m.name).join("、")}\n资料：${(project.files ?? []).map((f) => f.name).join("、") || "暂无"}\n`
      : "Arrow 项目工作区。\n";
    NodeFs.writeFileSync(intro, text, "utf8");
  }
  // 关联/克隆远端仓库后，代码仓在 repo/（或关联目录），工作区根只放资料区，
  // 不再给根目录 git init，避免「根仓库 + repo 仓库」两套历史互相打架。
  if (!repoModeForcesWorktree(project)) ensureWorkspaceGit(dir);
  return dir;
}

// 排队重试时如果任务已经没条件跑了（Agent 被删、CLI 没了），要把排队拿到的租约还回去。
function releaseQueuedLease(options = {}) {
  if (options.leaseToken) workspaceLeases.release(options.leaseToken);
}

// 排队最多等多久：前一个任务卡死时不能让后来的活无限挂着。默认 30 分钟。
const LEASE_QUEUE_TIMEOUT_MS = Math.max(30, Number(process.env.TZ_LEASE_QUEUE_TIMEOUT_SEC ?? 1800) || 1800) * 1000;

// 拿到工作区租约才开始动手；已被占用就排队，前一个释放后带着同一个 token 重新调度。
function acquireWorkspaceLease(project, dir, assistant, userText, options, retry) {
  const meta = {
    kind: "run",
    projectId: project.id,
    agentId: assistant.id,
    agentName: assistant.name,
    // 主 Agent 收到的是带派活说明的长提示，但排队提示应该显示用户原话，
    // 别把「用户这句话点了你的名……」这种内部模板暴露出来。
    label: String(options.leaseLabel ?? userText ?? "").replace(/\s+/g, " ").slice(0, 80),
  };
  const got = workspaceLeases.acquire(dir, meta, { token: options.leaseToken });
  if (got.ok) return { lease: got.lease };

  const ahead = workspaceLeases.waitingCount(dir);
  postMessage(project, {
    channel: "collab", author: "Arrow", role: "system", kind: "text",
    text: `${describeLease(got.holder)}正在这个工作区里干活，${assistant.name} 这一轮先排队${ahead ? `（前面还有 ${ahead} 个）` : ""}，等它做完自动开始。`,
  });

  workspaceLeases.wait(dir, meta, { timeoutMs: LEASE_QUEUE_TIMEOUT_MS }).then((granted) => {
    const live = findProject(project.id);
    if (!granted.ok) {
      if (live) {
        postMessage(live, {
          channel: "collab", author: "Arrow", role: "system", kind: "text",
          text: `${assistant.name} 排了 ${Math.round((granted.waitedMs ?? LEASE_QUEUE_TIMEOUT_MS) / 60000)} 分钟还没等到工作区，这一轮先取消；可以稍后重发。`,
        });
      }
      return;
    }
    const release = () => workspaceLeases.release(granted.lease.token);
    const still = live && (live.assistants ?? []).some((item) => item.id === assistant.id);
    if (!still) {
      release();
      return;
    }
    try {
      retry(granted.lease.token);
    } catch (error) {
      release();
      postMessage(live, {
        channel: "collab", author: "Arrow", role: "system", kind: "text",
        text: `排队中的这一轮没能开始：${String(error?.message ?? error).slice(0, 200)}`,
      });
    }
  });
  return { queued: true };
}

// ---------- 检查点：给工作区拍快照，可按轮次回滚 ----------

// 项目工作区默认也纳入 git：diff 与检查点都靠它。已经在某个仓库里（含父目录）就不重复初始化。
// workspaceFor 调用很频繁，结果缓存起来，避免每次都 spawn 两个 git 进程。
const workspaceGitReady = new Set();

function ensureWorkspaceGit(dir) {
  const key = NodePath.resolve(dir).toLowerCase();
  if (workspaceGitReady.has(key)) return;
  try {
    const info = gitInfo(dir);
    // 工作区本身就是仓库根：直接用，不重复初始化。
    if (info && samePath(info.top, dir)) {
      workspaceGitReady.add(key);
      return;
    }
    // 工作区嵌在别的仓库里（比如数据目录放在项目仓库内）时，必须有自己的仓库，
    // 否则快照与回滚会作用到父仓库，误伤整个项目。
    if (!NodeFs.existsSync(NodePath.join(dir, ".git"))) {
      if (!commandExists("git")) {
        workspaceGitReady.add(key);
        return;
      }
      gitSync(["init", "-b", "main"], dir);
      // 还原要逐字节一致，关掉换行符自动转换，否则回滚会把 LF 变成 CRLF。
      gitSync(["config", "core.autocrlf", "false"], dir);
      const ignore = NodePath.join(dir, ".gitignore");
      if (!NodeFs.existsSync(ignore)) {
        // 不忽略的话，一次 npm install 就会让快照大到不可用。
        NodeFs.writeFileSync(ignore, "node_modules/\n.env\n.env.*\n*.log\n", "utf8");
      }
      gitSync([...GIT_IDENTITY, "add", "-A"], dir);
      gitSync([...GIT_IDENTITY, "commit", "-m", "初始化项目工作区"], dir);
    }
    workspaceGitReady.add(key);
  } catch {
    /* 没装 git 就退化成没有 diff / 检查点，不影响主流程 */
    workspaceGitReady.add(key);
  }
}

const CHECKPOINT_LIMIT = 50;

function recordCheckpoint(project, dir, meta = {}) {
  const snap = snapshotGitTree(dir);
  if (!snap) return null;
  const checkpoint = {
    id: uid("cp"),
    at: now(),
    label: String(meta.label ?? "").slice(0, 120) || "手动检查点",
    messageId: meta.messageId ?? null,
    agentId: meta.agentId ?? null,
    worktree: dir,
    sha: snap.sha,
    head: snap.head,
    files: [],
    summary: diffSummary([]),
  };
  project.checkpoints = [checkpoint, ...(project.checkpoints ?? [])].slice(0, CHECKPOINT_LIMIT);
  return checkpoint;
}

// 一轮结束后把「这一轮改了什么」补进检查点，列表上能直接看到规模。
function finishCheckpoint(project, checkpoint, files = [], truncated = false) {
  if (!project || !checkpoint) return;
  const target = (project.checkpoints ?? []).find((item) => item.id === checkpoint.id);
  if (!target) return;
  target.files = files.slice(0, 100).map((file) => ({
    path: file.path,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
  }));
  target.summary = diffSummary(files);
  target.truncated = Boolean(truncated);
}

// 把消息里存的 diff 还原成文件清单，供检查点汇总用。
function diffFileList(diff) {
  if (!diff) return [];
  const files = diff.patch ? parseUnifiedDiff(diff.patch).files : [];
  const seen = new Set(files.map((file) => file.path));
  for (const snap of diff.untrackedFiles ?? []) {
    if (seen.has(snap.path)) continue;
    seen.add(snap.path);
    files.push({ path: snap.path, status: "added", additions: 0, deletions: 0, binary: Boolean(snap.binary) });
  }
  for (const name of diff.untracked ?? []) {
    if (seen.has(name)) continue;
    seen.add(name);
    files.push({ path: name, status: "added", additions: 0, deletions: 0 });
  }
  return files;
}

function checkpointWorkspace(project, checkpoint) {
  if (checkpoint.worktree && NodeFs.existsSync(checkpoint.worktree)) return checkpoint.worktree;
  const agent = (project.assistants ?? []).find((item) => item.id === checkpoint.agentId);
  if (agent && (project.parallel || repoModeForcesWorktree(project))) return agentWorktree(project.id, agent.id);
  return workspaceFor(project.id);
}

// ---------- 资产：真实文件落到工作区 assets/<文件夹> ----------

function humanSize(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function safeFileName(name, fallback = "未命名") {
  const clean = String(name ?? "")
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .replace(/^\.+/, "");
  return clean.slice(0, 120) || fallback;
}

function projectAssetDir(projectId, folder) {
  const dir = NodePath.join(workspaceFor(projectId), "assets", safeFileName(folder, "未分类"));
  NodeFs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readRawBody(req, limit = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("文件超过 50 MB"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Agent 产物/改动统一走这里登记，自动建文件夹。
function inferArtifactFolder(name) {
  const n = String(name ?? "").toLowerCase();
  if (/\.(xlsx?|csv|pdf|pptx?)$/.test(n) || /报表|报告|数据/.test(n)) return "报表";
  if (/\.(py|js|mjs|cjs|ts|java|go|rs|cpp|sh|json|ya?ml)$/.test(n) || /代码|脚本|模块/.test(n)) return "代码";
  if (/\.(png|jpe?g|gif|webp|svg)$/.test(n)) return "图片";
  if (/\.(md|docx?|txt)$/.test(n)) return "文档";
  return "Agent 产物";
}

function resolveArtifactFolder(project, name, preferred = "") {
  const wanted = safeFileName(preferred || inferArtifactFolder(name), "Agent 产物");
  const folders = Array.isArray(project.assetFolders) && project.assetFolders.length
    ? project.assetFolders
    : ["未分类"];
  if (!folders.includes(wanted)) project.assetFolders = [...folders, wanted];
  return wanted;
}

function agentArtifactFolder(assistant) {
  const saved = db.agents?.find((a) => a.id === assistant?.agentId)?.artifactFolder ?? "";
  return String(assistant?.artifactFolder ?? saved ?? "").trim();
}

function addAssetRecord(project, { name, by, size, folder = "未分类", path = "", key = "", storage = "" }) {
  if (!project || !name) return null;
  project.files = Array.isArray(project.files) ? project.files : [];
  project.assetFolders = Array.isArray(project.assetFolders) && project.assetFolders.length
    ? project.assetFolders
    : ["未分类"];
  const targetFolder = safeFileName(folder, "未分类");
  const found = project.files.find(
    (item) => item.name === name && (item.folder ?? "未分类") === targetFolder,
  );
  if (found) return found;
  const file = {
    id: uid("f"),
    name,
    folder: targetFolder,
    by,
    at: now(),
    size,
    ...(path ? { path } : {}),
    ...(key ? { key, storage } : {}),
  };
  project.files.unshift(file);
  if (!project.assetFolders.includes(targetFolder)) project.assetFolders.push(targetFolder);
  return file;
}

// 助手可能用自己的 Write/Edit 工具直接落盘（不走 ACP 的 fs/write_text_file），
// 只拦截协议会漏掉产物。参考实现的做法是每轮结束用工作区快照算 turn diff；
// 这里同样在开跑前拍一张、跑完再拍一张，新增或改动过的文件都算这一轮的产物。
const WORKSPACE_SKIP = new Set([".git", "node_modules", "assets"]);

function snapshotWorkspace(dir) {
  const files = new Map();
  if (!dir) return files;
  const walk = (current) => {
    let entries = [];
    try { entries = NodeFs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (WORKSPACE_SKIP.has(entry.name) || entry.name.startsWith(".")) continue;
      const full = NodePath.join(current, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile()) continue;
      try {
        const stat = NodeFs.statSync(full);
        files.set(full, `${Math.round(stat.mtimeMs)}:${stat.size}`);
      } catch { /* 读不到的跳过 */ }
    }
  };
  walk(dir);
  return files;
}

function touchedSince(dir, before) {
  const touched = [];
  for (const [full, stamp] of snapshotWorkspace(dir)) {
    if (before.get(full) === stamp) continue;
    const relPath = NodePath.relative(dir, full).split(NodePath.sep).join("/");
    // 工作区初始化时自带的说明文件不算助手产物。
    if (relPath === "项目说明.txt") continue;
    let bytes = 0;
    try { bytes = NodeFs.statSync(full).size; } catch { bytes = 0; }
    touched.push({ full, relPath, name: NodePath.basename(full), bytes });
  }
  return touched;
}

// ---------- 一轮改动的 diff：跑前记 HEAD，跑完给「合并前审阅」用 ----------

function captureTurnDiff(dir, before) {
  if (!dir) return null;
  const after = gitInfo(dir);
  if (!after) return null;
  try {
    const base = before?.base || before?.head || "HEAD";
    const parts = [];
    let stat = "";
    const committed = Boolean(before?.head && before.head !== after.head);
    if (committed) {
      // 助手自己 commit 了也要能看见：先取提交之间的差异。
      parts.push(gitSync(["diff", "--no-color", "--unified=3", `${before.head}..${after.head}`], dir));
      stat = gitSync(["diff", "--stat", `${before.head}..${after.head}`], dir);
    }
    // 没提交时以开工前快照为基线，diff 只包含这一轮真正动过的文件；
    // 已提交时 HEAD 已包含提交内容，只看提交之后的工作区，避免重复。
    const workingBase = committed ? after.head : base;
    // 未提交时用临时索引对照快照取差异：新增文件算进来，快照里本就有的未跟踪文件不算删。
    const fromTree = !committed && workingBase && workingBase !== "HEAD" ? diffAgainstTree(dir, workingBase) : null;
    const working = fromTree ? fromTree.patch : gitSync(["diff", "--no-color", "--unified=3", workingBase], dir);
    if (working) {
      parts.push(working);
      stat = [stat, fromTree ? fromTree.stat : gitSync(["diff", "--stat", workingBase], dir)]
        .filter(Boolean)
        .join("\n");
    }
    const status = gitSync(["status", "--porcelain", "-uall"], dir);
    let untracked = parseUntracked(status);
    if (base && base !== "HEAD") {
      try {
        // 开工前就存在的未跟踪文件已经在快照里，不算这一轮新增的。
        const known = new Set(
          gitSync(["ls-tree", "-r", "--name-only", "-z", base], dir).split("\0").filter(Boolean),
        );
        untracked = untracked.filter((name) => !known.has(name));
      } catch {
        /* 快照读不到就退回全量，宁可多显示也不漏 */
      }
    }
    untracked = untracked.slice(0, 50);
    const patch = parts.filter(Boolean).join("\n");
    if (!patch && !untracked.length) return null;
    const cap = DIFF_PATCH_CAP;
    return {
      headBefore: before?.head ?? "",
      headAfter: after.head,
      base,
      stat: stat.trim(),
      patch: patch.length > cap ? `${patch.slice(0, cap)}\n…（diff 过长，已截断）` : patch,
      untracked,
      // 未跟踪文件没有 diff 可看，这里留一份内容快照，面板里能直接看新文件写了什么。
      untrackedFiles: snapshotUntracked(dir, untracked),
      truncated: patch.length > cap,
      at: now(),
    };
  } catch {
    return null;
  }
}

const DIFF_PATCH_CAP = 120_000;
// 存进消息记录的快照要小：db.json / /api/state 会带着它走，按需看完整内容走 diff 接口。
const DIFF_FILE_CAP = 32 * 1024;
const DIFF_SNAPSHOT_TOTAL_CAP = 256 * 1024;

// 读一小段文本用于「新文件预览」：超过上限截断，二进制只留元信息。
function readTextSnapshot(full, cap = DIFF_FILE_CAP) {
  let stat;
  try {
    stat = NodeFs.statSync(full);
  } catch {
    return null;
  }
  if (!stat.isFile()) return { bytes: stat.size, content: "", truncated: false, binary: true, note: "不是普通文件，已跳过" };
  const take = Math.min(stat.size, cap);
  let buf;
  try {
    const fd = NodeFs.openSync(full, "r");
    try {
      buf = Buffer.alloc(take);
      NodeFs.readSync(fd, buf, 0, take, 0);
    } finally {
      NodeFs.closeSync(fd);
    }
  } catch {
    return null;
  }
  if (buf.subarray(0, Math.min(buf.length, 8000)).includes(0)) {
    return { bytes: stat.size, content: "", truncated: false, binary: true, note: "二进制文件，不展开内容" };
  }
  return {
    bytes: stat.size,
    content: buf.toString("utf8"),
    truncated: stat.size > cap,
    binary: false,
    note: stat.size > cap ? `文件较大，只显示前 ${Math.round(cap / 1024)}KB` : "",
  };
}

function snapshotUntracked(dir, names) {
  const out = [];
  let total = 0;
  for (const name of names) {
    if (total >= DIFF_SNAPSHOT_TOTAL_CAP) break;
    const full = safeWorkspacePath(dir, name);
    if (!full) continue;
    const snap = readTextSnapshot(full, Math.min(DIFF_FILE_CAP, DIFF_SNAPSHOT_TOTAL_CAP - total));
    if (!snap) continue;
    total += Buffer.byteLength(snap.content);
    out.push({ path: name, ...snap });
  }
  return out;
}

// ---------- 统一 diff 接口：各类 scope 都拼成同一份结构给前端 ----------

const DIFF_API_PATCH_CAP = 2 * 1024 * 1024;
const DIFF_API_FILE_CAP = 2 * 1024 * 1024;
const DIFF_API_TOTAL_CAP = 5 * 1024 * 1024;
const DIFF_API_MAX_FILES = 400;

function untrackedNames(dir) {
  try {
    // -uall：未跟踪目录展开成具体文件，否则新建的 src/ 只会出现一个目录名。
    return parseUntracked(gitSync(["status", "--porcelain", "-uall"], dir));
  } catch {
    return [];
  }
}

function emptyDiffPayload(projectId, scope, reason) {
  return {
    projectId,
    scope,
    stat: "",
    truncated: false,
    skippedFiles: 0,
    files: [],
    summary: diffSummary([]),
    reason,
    generatedAt: now(),
  };
}

function collectDirDiff(dir, options = {}) {
  const { baseRef = "", includeWorking = false, includeUntracked = false } = options;
  const parts = [];
  let stat = "";
  if (baseRef) {
    try {
      const text = gitSync(["diff", "--no-color", "--unified=3", baseRef], dir);
      if (text) {
        parts.push(text);
        stat = gitSync(["diff", "--stat", baseRef], dir);
      }
    } catch {
      /* 分支还没建/没有差异 */
    }
  }
  if (includeWorking) {
    try {
      const text = gitSync(["diff", "--no-color", "--unified=3", "HEAD"], dir);
      if (text) {
        parts.push(text);
        stat = [stat, gitSync(["diff", "--stat", "HEAD"], dir)].filter(Boolean).join("\n");
      }
    } catch {
      /* 没有提交历史 */
    }
  }
  let patch = parts.filter(Boolean).join("\n");
  const truncated = patch.length > DIFF_API_PATCH_CAP;
  if (truncated) patch = patch.slice(0, DIFF_API_PATCH_CAP);
  const parsed = patch ? parseUnifiedDiff(patch) : { files: [] };
  const all = parsed.files ?? [];
  const files = all.slice(0, DIFF_API_MAX_FILES);
  let skippedFiles = all.length - files.length;

  if (includeUntracked) {
    let total = 0;
    for (const name of untrackedNames(dir)) {
      if (files.length >= DIFF_API_MAX_FILES || total >= DIFF_API_TOTAL_CAP) {
        skippedFiles += 1;
        continue;
      }
      const full = safeWorkspacePath(dir, name);
      if (!full) continue;
      const snap = readTextSnapshot(full, Math.min(DIFF_API_FILE_CAP, DIFF_API_TOTAL_CAP - total));
      if (!snap) {
        skippedFiles += 1;
        continue;
      }
      total += Buffer.byteLength(snap.content);
      files.push(
        syntheticFile({
          path: name,
          content: snap.content,
          bytes: snap.bytes,
          truncated: snap.truncated,
          binary: snap.binary,
          note: snap.note,
        }),
      );
    }
  }

  return { stat: stat.trim(), truncated, skippedFiles, files, summary: diffSummary(files) };
}

function buildTurnDiffPayload(project, message) {
  const diff = message.diff ?? {};
  const parsed = diff.patch ? parseUnifiedDiff(diff.patch) : { files: [] };
  const files = [...(parsed.files ?? [])];
  const seen = new Set(files.map((file) => file.path));
  if ((diff.untrackedFiles ?? []).length) {
    for (const snap of diff.untrackedFiles) {
      if (seen.has(snap.path)) continue;
      files.push(syntheticFile(snap));
    }
  } else {
    // 老记录只留了文件名，没有内容快照。
    for (const name of diff.untracked ?? []) {
      if (seen.has(name)) continue;
      files.push(syntheticFile({ path: name, note: "这条记录生成时没保存新文件内容，可到工作区查看实际文件" }));
    }
  }
  return {
    projectId: project.id,
    scope: "turn",
    messageId: message.id,
    title: message.title ?? "",
    head: diff.headAfter ?? "",
    stat: diff.stat ?? "",
    truncated: Boolean(diff.truncated),
    skippedFiles: 0,
    files,
    summary: diffSummary(files),
    at: diff.at ?? message.at ?? now(),
    generatedAt: now(),
  };
}

// 助手写完文件统一问一句：要不要放进资料区。问之前不登记资产。
// 代写落盘：写进工作区，再按既有流程问用户要不要传资料区。
function landHostWrite(project, file, content, name, by) {
  NodeFs.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFs.writeFileSync(file, content, "utf8");
  if (!project) return;
  const relPath = NodePath.relative(workspaceFor(project.id), file).split(NodePath.sep).join("/");
  queueUploadQuestion(project, { relPath, name, by, bytes: Buffer.byteLength(content), sourcePath: file });
}

// 回写 fs/write_text_file 的 JSON-RPC 应答。进程已经没了就静默丢弃。
function replyHostWrite(client, requestId, ok, message = "写文件失败") {
  try {
    client?.child?.stdin?.write(
      `${JSON.stringify(
        ok
          ? { jsonrpc: "2.0", id: requestId, result: {} }
          : { jsonrpc: "2.0", id: requestId, error: { code: -32000, message } },
      )}\n`,
    );
  } catch {
    /* 子进程已经退出 */
  }
}

function queueUploadQuestion(project, { relPath, name, by, bytes, sourcePath = "" }) {
  if (!project || !name) return null;
  const waiting = [...pendingUploads.values()].some(
    (item) =>
      item.projectId === project.id &&
      (item.path === relPath || (sourcePath && item.sourcePath === sourcePath)),
  );
  if (waiting) return null;
  // 资料区里已经有同名文件就不再重复问，避免每轮都弹。
  if ((project.files ?? []).some((item) => item.name === name)) return null;
  // 用户已经对「这一份内容」说过不上传，就别在跑完后再问一次。
  // 同一个文件在 fs 回调和快照扫描里的相对路径可能不同，用真实路径当键最稳。
  const skipKey = sourcePath || relPath;
  if (Number(project.uploadSkips?.[skipKey]) === Number(bytes)) return null;
  const folder = resolveArtifactFolder(project, name, "");
  const question = postMessage(project, {
    channel: "collab", author: by, role: "assistant", kind: "question",
    title: "要上传到资料区吗",
    text: `「${name}」已经生成。上传后会自动分类到「${folder}」，在资料区就能看到。`,
    consequence: "不上传的话只留在工作区，不占资料区。",
    options: [
      { id: "upload", letter: "A", label: "上传，自动分类", detail: `放进「${folder}」` },
      { id: "skip", letter: "B", label: "先不上传", detail: "只留在工作区" },
    ],
    reason: "", answer: null,
    uploadPending: true,
  });
  pendingUploads.set(question.id, {
    projectId: project.id, path: relPath, name, by, bytes, folder, sourcePath,
  });
  return question;
}

// ---------- worktree 并行：每个 Agent 一个独立工作区 ----------

const PARALLEL_REPO = "repo";
const PARALLEL_WORKTREES = "worktrees";

function ensureProjectRepo(projectId) {
  const project = findProject(projectId);
  const cfg = normalizeRepoConfig(project?.repo);
  const base = workspaceFor(projectId);
  if (cfg.mode === "link") {
    if (!cfg.dir || !NodeFs.existsSync(NodePath.join(cfg.dir, ".git"))) {
      throw new Error("关联的仓库目录不可用，请重新关联");
    }
    return cfg.dir;
  }
  const repo = NodePath.join(base, PARALLEL_REPO);
  if (cfg.mode === "clone" && !NodeFs.existsSync(NodePath.join(repo, ".git"))) {
    throw new Error("仓库还没克隆好，先克隆或重新关联");
  }
  if (!NodeFs.existsSync(NodePath.join(repo, ".git"))) {
    NodeFs.mkdirSync(repo, { recursive: true });
    NodeFs.writeFileSync(
      NodePath.join(repo, "README.md"),
      "# 项目工作区\n\n这是 Arrow 为项目维护的仓库。每个 Agent 在独立 worktree 里干活，确认后再合并。\n",
      "utf8",
    );
    gitSync(["init", "-b", "main"], repo);
    gitSync([...GIT_IDENTITY, "add", "-A"], repo);
    gitSync([...GIT_IDENTITY, "commit", "-m", "初始化项目仓库"], repo);
  }
  return repo;
}

// 关联/克隆远端仓库后，Agent 一律在 worktree 里干活，避免直接写共享主仓。
function repoModeForcesWorktree(project) {
  const mode = project?.repo?.mode;
  return mode === "clone" || mode === "link";
}

function agentWorkspace(project, assistant) {
  if (project.parallel || repoModeForcesWorktree(project)) return agentWorktree(project.id, assistant.id);
  return workspaceFor(project.id);
}

function agentWorktree(projectId, agentId) {
  const repo = ensureProjectRepo(projectId);
  const dir = NodePath.join(workspaceFor(projectId), PARALLEL_WORKTREES, agentId);
  const branch = `agent/${agentId}`;
  if (!NodeFs.existsSync(dir)) {
    NodeFs.mkdirSync(NodePath.dirname(dir), { recursive: true });
    try {
      gitSync(["worktree", "add", "-b", branch, dir, "HEAD"], repo);
    } catch {
      gitSync(["worktree", "add", dir, branch], repo);
    }
  }
  return dir;
}

function worktreeInfo(projectId, agent) {
  const dir = agentWorktree(projectId, agent.id);
  const branch = `agent/${agent.id}`;
  let changed = 0;
  let ahead = 0;
  try {
    const out = gitSync(["status", "--porcelain"], dir);
    changed = out ? out.split("\n").filter(Boolean).length : 0;
  } catch {
    /* 工作区还没建好 */
  }
  try {
    ahead = Number(gitSync(["rev-list", "--count", `main..${branch}`], dir)) || 0;
  } catch {
    /* 分支还没提交 */
  }
  return { agentId: agent.id, agentName: agent.name, branch, changed, ahead };
}

function mergeAgentWorktree(projectId, agentId) {
  const repo = ensureProjectRepo(projectId);
  const dir = agentWorktree(projectId, agentId);
  const branch = `agent/${agentId}`;
  // 先把工作区里的改动提交，否则合并拿不到未提交的文件。
  try {
    const pending = gitSync(["status", "--porcelain"], dir);
    if (pending) {
      gitSync([...GIT_IDENTITY, "add", "-A"], dir);
      gitSync([...GIT_IDENTITY, "commit", "-m", `提交 ${branch} 的工作`], dir);
    }
  } catch {
    /* 没有改动 */
  }
  gitSync([...GIT_IDENTITY, "checkout", "main"], repo);
  return gitSync([...GIT_IDENTITY, "merge", "--no-ff", "-m", `合并 ${branch}`, branch], repo);
}

function discardAgentWorktree(projectId, agentId) {
  const repo = ensureProjectRepo(projectId);
  const dir = NodePath.join(workspaceFor(projectId), PARALLEL_WORKTREES, agentId);
  try {
    gitSync(["worktree", "remove", "--force", dir], repo);
  } catch {
    /* 已经没了 */
  }
  try {
    gitSync(["branch", "-D", `agent/${agentId}`], repo);
  } catch {
    /* 分支已经没了 */
  }
}

// ---------- ACP 助手会话（参考实现的能力，藏在同舟后台） ----------

const acpSessions = new Map();

// 谁在干活：每个进行中的 run 一条，前端看板和「点进去看」都读这里。
const executions = new Map();
// 助手写出来的文件先挂在这里，等用户点「上传」才登记进资料区。
const pendingUploads = new Map();
// 助手要覆盖已有文件时，先把写请求挂起，等用户确认后再落盘。
const pendingWrites = new Map();

function readProviderInstance(instanceId) {
  // 演示助手：随应用自带，走真 ACP 协议，不需要登录，用来验证整条链路。
  if (instanceId === "demo") {
    return {
      config: {
        commandPath: process.execPath,
        commandArgs: [NodePath.join(APP_DIR, "tools", "demo-agent.mjs")],
      },
    };
  }
  // Codex：走本机 codex-acp 适配器，模型在 ACP 会话里切换，不依赖参考实现。
  if (instanceId === "codex") {
    return {
      config: {
        commandPath: process.execPath,
        commandArgs: [
          NodePath.resolve(APP_DIR, "../tools/codex-acp/node_modules/codex-acp/codex-acp.js"),
          "--message-streaming",
          "--defer-backend",
        ],
      },
    };
  }
  try {
    const settings = JSON.parse(NodeFs.readFileSync(LOCAL_PROVIDER_SETTINGS_FILE, "utf8"));
    return settings.providerInstances?.[instanceId] ?? null;
  } catch {
    return null;
  }
}

const CUSTOM_API_PREFIX = "api:";

function customModelList() {
  return Array.isArray(db.customModels) ? db.customModels : [];
}

function customModel(id) {
  return customModelList().find((item) => item.id === id) ?? null;
}

function customModelForInstance(instanceId) {
  const raw = String(instanceId ?? "");
  if (!raw.startsWith(CUSTOM_API_PREFIX)) return null;
  return customModel(raw.slice(CUSTOM_API_PREFIX.length));
}

function customCatalog(provider) {
  if (!provider) return [];
  return [{
    id: provider.model,
    label: provider.model,
    note: `${provider.name} · OpenAI 兼容`,
    context: provider.inputLimit ?? "",
  }];
}

function maskApiKey(key) {
  const text = String(key ?? "");
  if (!text) return "";
  if (text.length <= 8) return "••••";
  return `${text.slice(0, 3)}••••${text.slice(-4)}`;
}

function customModelView(provider) {
  return {
    id: provider.id,
    name: provider.name,
    provider: provider.provider ?? "custom",
    baseUrl: provider.baseUrl,
    model: provider.model,
    apiKeyMasked: maskApiKey(provider.apiKey),
    hasKey: Boolean(provider.apiKey),
    advanced: provider.advanced ?? {},
    inputLimit: provider.inputLimit ?? "",
    outputLimit: provider.outputLimit ?? "",
    createdAt: provider.createdAt ?? null,
    updatedAt: provider.updatedAt ?? null,
  };
}

function chatEndpoint(baseUrl) {
  const url = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!url) return "";
  if (/\/chat\/completions$/i.test(url)) return url;
  return `${url}/chat/completions`;
}

function providerKind(instanceId, instance = null) {
  if (instanceId === "codebuddy") return "codebuddy";
  if (instanceId === "codex") return "codex";
  if (instanceId === "demo") return "demo";
  if (customModelForInstance(instanceId)) return "custom";
  const config = instance?.config ?? readProviderInstance(instanceId)?.config ?? {};
  const text = `${config.commandPath ?? ""} ${(config.commandArgs ?? []).join(" ")}`.toLowerCase();
  if (text.includes("codex")) return "codex";
  if (text.includes("codebuddy")) return "codebuddy";
  return "other";
}

// Codex 的模型清单以本机 models.json 为准，不自己编。
// CLI 是 WorkBuddy 产品形态启动的，读的是 WORKBUDDY_CONFIG_DIR/models.json；
// 没有这个环境变量时才是 ~/.codebuddy/models.json。读错文件会看到一堆不存在的模型。
function codebuddyModelsFile() {
  const wb = String(process.env.WORKBUDDY_CONFIG_DIR ?? "").trim();
  const home = process.env.USERPROFILE || process.env.HOME || "";
  return wb ? NodePath.join(wb, "models.json") : NodePath.join(home, ".codebuddy", "models.json");
}

// 返回 CLI 原生 id：自定义模型在 ACP 里就带 custom-local: 前缀，原样传，绝不剥。
function codebuddyCustomModels() {
  let raw;
  try {
    raw = JSON.parse(NodeFs.readFileSync(codebuddyModelsFile(), "utf8"));
  } catch {
    return [];
  }
  const entries = Array.isArray(raw?.models)
    ? raw.models
    : Array.isArray(raw)
      ? raw
      : Object.values(raw ?? {}).filter((item) => item && typeof item === "object");
  const out = [];
  const seen = new Set();
  for (const item of entries) {
    const id = String(item?.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    if (!(item?.url || item?.baseUrl)) continue;
    if (!item?.apiKey) continue;
    seen.add(id);
    out.push({ id: `custom-local:${id}`, label: String(item.name ?? id), note: "本机自定义模型（走你自己的 Key）" });
  }
  return out;
}

// ---------- CodeBuddy 官方模型：从 CLI 自己身上问，不猜 ----------
// 以前这里是手抄的硬编码清单，混进过 gpt-6-astra、gemini-3.5-flash 这类根本不存在的 id，
// 选中后 CLI 会静默回落到 auto，悄悄花平台额度。现在改成每次读取 `codebuddy --help`
// 里 --model 的说明文本，那才是这份 CLI 真正支持的 id。
// 探一次约 1.5 秒，所以结果落盘缓存；用户点「重新检测」时才强制重探。
const CODEBUDDY_MODELS_CACHE = NodePath.join(DATA_DIR, "codebuddy-models.json");
let codebuddyModelsCache = { at: 0, ids: [], source: "" };
try {
  const saved = JSON.parse(NodeFs.readFileSync(CODEBUDDY_MODELS_CACHE, "utf8"));
  if (Array.isArray(saved?.ids) && saved.ids.length) {
    codebuddyModelsCache = { at: Number(saved.at) || 0, ids: saved.ids, source: saved.source ?? "" };
  }
} catch {
  /* 第一次还没有缓存 */
}

function codebuddyCliPath() {
  // 优先用参考实现里配好的那台（就是实际会拉起来干活的那个可执行文件），
  // 免得问了一个 CLI、干活的是另一个。
  const instance = readProviderInstance("codebuddy");
  const args = instance?.config?.commandArgs ?? [];
  const script = args.find((item) => /codebuddy(\.[cm]?js)?$/i.test(String(item)));
  if (script) return { command: instance.config.commandPath, args: [script] };
  return null;
}

function probeCodebuddyModelIds() {
  const target = codebuddyCliPath();
  if (!target?.command) return [];
  try {
    const result = NodeChildProcess.spawnSync(target.command, [...target.args, "--help"], {
      timeout: 15_000,
      windowsHide: true,
      encoding: "utf8",
      env: cleanAcpEnvironment(),
    });
    const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const matched = text.match(/Currently supported:\s*\(([^)]*)\)/i);
    if (!matched) return [];
    return matched[1]
      .split(",")
      .map((item) => item.trim())
      .filter((item) => /^[a-z0-9][a-z0-9.\-_]*$/i.test(item));
  } catch {
    return [];
  }
}

// 只用来给 id 起个好看的名字，不影响合法性判断——清单里没写到的直接显示原 id。
const CODEBUDDY_MODEL_LABELS = {
  "deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
  "hy4-preview": "混元 4 预览",
  hy3: "混元 3",
  "hy3-x": "混元 3 X",
  "glm-5.3": "GLM 5.3",
  "glm-5.3-flash": "GLM 5.3 Flash",
  "glm-5.3-flashx": "GLM 5.3 FlashX",
  "glm-5.2": "GLM 5.2",
  "glm-5.1": "GLM 5.1",
  "glm-5v-turbo": "GLM 5V Turbo",
  "kimi-k3-2": "Kimi K3.2",
  "kimi-k2.8-preview": "Kimi K2.8 预览",
  "kimi-k2.7": "Kimi K2.7",
  "kimi-k2.6": "Kimi K2.6",
  "minimax-m3-pay": "MiniMax M3",
  "minimax-m2.7": "MiniMax M2.7",
};

function refreshCodebuddyModels(force = false) {
  const stale = !codebuddyModelsCache.ids.length || now() - codebuddyModelsCache.at > 24 * 3600_000;
  if (!force && !stale) return codebuddyModelsCache;
  const ids = probeCodebuddyModelIds();
  if (!ids.length) {
    // 探不到就沿用上次的结果，实在没有就空着——宁可空，也不要编。
    console.warn("没能从 CodeBuddy CLI 读到模型清单，沿用缓存");
    return codebuddyModelsCache;
  }
  codebuddyModelsCache = {
    at: now(),
    ids,
    source: `codebuddy --help · ${new Date().toISOString()}`,
  };
  NodeFs.writeFile(CODEBUDDY_MODELS_CACHE, JSON.stringify(codebuddyModelsCache, null, 2), () => {});
  return codebuddyModelsCache;
}

function codebuddyOfficialModels() {
  const cache = refreshCodebuddyModels(false);
  return cache.ids.map((id) => ({
    id,
    label: CODEBUDDY_MODEL_LABELS[id] ?? id,
    note: id === "deepseek-v4.1-flash" ? "快、省额度，日常推荐" : cache.source ? `CLI 支持 · ${cache.source}` : "",
    ...(id === "deepseek-v4.1-flash" ? { tags: ["推荐"] } : {}),
  }));
}

function codebuddyModels() {
  const official = codebuddyOfficialModels();
  const custom = codebuddyCustomModels();
  const known = new Set(official.map((item) => item.id));
  return [...official, ...custom.filter((item) => !known.has(item.id))];
}

// 自定义模型的 ACP id 本来就带前缀，保持原样。
function codebuddyModelId(model) {
  return String(model ?? "").trim();
}

// Codex 的模型清单路径不是写死的 ~/.codex/models.json —— 它由 config.toml 里的
// model_catalog_json 指定（用户可以用 CODEX_HOME 或这个字段把清单放到别处）。
// 以前这里硬编码路径 + 读失败就返回 3 条编造的模型，等于把"没读到"伪装成"有模型"。
// 现在按 Codex 自己的配置找文件，找不到就如实说明原因，绝不编。
function codexHomeDir() {
  const envHome = String(process.env.CODEX_HOME ?? "").trim();
  if (envHome) return envHome;
  return NodePath.join(process.env.USERPROFILE || process.env.HOME || "", ".codex");
}

// 从 config.toml 里抠出 model_catalog_json（只做最小解析，不引入 toml 依赖）。
function codexCatalogPathFromConfig(homeDir) {
  const configFile = NodePath.join(homeDir, "config.toml");
  try {
    const text = NodeFs.readFileSync(configFile, "utf8");
    const matched = text.match(/^\s*model_catalog_json\s*=\s*["']([^"']+)["']/m);
    if (matched?.[1]) return { path: matched[1], reason: "" };
    return { path: "", reason: `config.toml 里没有 model_catalog_json 字段` };
  } catch (error) {
    return { path: "", reason: `读不到 ${configFile}：${error?.code === "ENOENT" ? "文件不存在" : error?.message}` };
  }
}

function codexModelCatalog() {
  const homeDir = codexHomeDir();
  if (!homeDir) {
    return { models: [], reason: "找不到用户目录（USERPROFILE/HOME 都为空），无法定位 Codex 配置" };
  }
  const fromConfig = codexCatalogPathFromConfig(homeDir);
  const candidates = [];
  if (fromConfig.path) candidates.push(fromConfig.path);
  // config 没写时按 Codex 的默认位置兜底，两者都存在就优先用 config 指的。
  candidates.push(NodePath.join(homeDir, "models.json"));
  const file = candidates.find((item) => {
    try {
      return NodeFs.statSync(item).isFile();
    } catch {
      return false;
    }
  });
  if (!file) {
    return {
      models: [],
      reason: fromConfig.reason || `没有模型清单文件：${NodePath.join(homeDir, "models.json")}`,
    };
  }
  try {
    const raw = JSON.parse(NodeFs.readFileSync(file, "utf8"));
    const entries = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
    const list = entries
      .map((model) => ({
        id: String(model?.slug ?? model?.id ?? "").trim(),
        label: String(model?.display_name ?? model?.name ?? model?.slug ?? "").trim(),
        note: String(model?.description ?? "").slice(0, 80),
        context: model?.context_window,
      }))
      .filter((model) => model.id);
    if (!list.length) {
      return { models: [], reason: `${file} 里没有可用的模型条目（需要 slug 字段）` };
    }
    return { models: list, reason: "" };
  } catch (error) {
    return { models: [], reason: `${file} 解析失败：${error?.message ?? error}` };
  }
}

function modelCatalogFor(instanceId) {
  const custom = customModelForInstance(instanceId);
  if (custom) return customCatalog(custom);
  const kind = providerKind(instanceId);
  if (kind === "codebuddy") return codebuddyModels();
  if (kind === "codex") return codexModelCatalog().models;
  return null;
}

function defaultModelFor(instanceId) {
  const custom = customModelForInstance(instanceId);
  if (custom) return custom.model;
  const kind = providerKind(instanceId);
  if (kind === "codebuddy") return db.models?.codebuddy ?? DEFAULT_MODEL;
  if (kind === "codex") return db.models?.codex ?? codexModelCatalog().models[0]?.id ?? null;
  return db.models?.[instanceId] ?? null;
}

function agentModel(agent) {
  if (!agent) return null;
  const profile = agent.agentId ? db.agents?.find((item) => item.id === agent.agentId) : null;
  const picked = profile?.model || db.models?.[agent.instanceId] || defaultModelFor(agent.instanceId);
  // CodeBuddy 只认它自己清单里的 id；传个它不认识的会被静默换成 auto，
  // 于是悄悄走 CodeBuddy 官方额度（这正是“自定义模型却提示没额度”的原因）。
  if (providerKind(agent.instanceId) === "codebuddy" && picked) {
    const realId = codebuddyModelId(picked);
    const ok = codebuddyModels().some((item) => item.id === realId);
    if (!ok) {
      const fallback = defaultModelFor(agent.instanceId);
      if (agent && !agent.modelFallback) agent.modelFallback = { from: picked, to: fallback };
      return fallback;
    }
  }
  return picked;
}

function modelLaunchArgs(instanceId, instance, model) {
  if (!model) return [];
  const kind = providerKind(instanceId, instance);
  // CodeBuddy 只认自己的模型目录；把 API 模型 id 传进 CLI 会直接 Internal error。
  if (kind === "codebuddy") {
    const realId = codebuddyModelId(model);
    const ok = codebuddyModels().some((item) => item.id === realId);
    return ok ? ["--model", realId] : [];
  }
  const template = instance?.config?.modelArgs;
  if (Array.isArray(template) && template.length) {
    return template.map((part) => String(part).replaceAll("{model}", model));
  }
  // codex-acp 的模型通过 ACP session/set_config_option 设置，不加启动参数。
  return [];
}

function providerLabel(instanceId) {
  if (instanceId === "codebuddy") return "CodeBuddy Code";
  if (instanceId === "codex") return "Codex";
  if (instanceId === "demo") return "Arrow 演示助手";
  const custom = customModelForInstance(instanceId);
  if (custom) return `API · ${custom.name}`;
  return instanceId;
}

function knownProviderIds() {
  const ids = new Set(["codebuddy"]);
  for (const provider of customModelList()) ids.add(`${CUSTOM_API_PREFIX}${provider.id}`);
  if (NodeFs.existsSync(NodePath.resolve(APP_DIR, "../tools/codex-acp/node_modules/codex-acp/codex-acp.js"))) {
    ids.add("codex");
  }
  for (const id of Object.keys(db.models ?? {})) ids.add(id);
  try {
    const settings = JSON.parse(NodeFs.readFileSync(LOCAL_PROVIDER_SETTINGS_FILE, "utf8"));
    for (const id of Object.keys(settings.providerInstances ?? {})) if (id !== "devReplay") ids.add(id);
  } catch {
    /* 没有参考实现配置也能跑 */
  }
  return [...ids];
}

function modelSettingsPayload() {
  return {
    providers: knownProviderIds().map((instanceId) => {
      // 为什么这个助手的清单是空的：把检测到的真实原因带出去，前端直接显示，
      // 不再用「跟随默认」这种含糊说法盖过去。
      const reason = providerKind(instanceId) === "codex" ? codexModelCatalog().reason : "";
      return {
        instanceId,
        label: providerLabel(instanceId),
        kind: providerKind(instanceId),
        models: modelCatalogFor(instanceId) ?? [],
        current: defaultModelFor(instanceId),
        reason,
      };
    }),
    agents: (db.agents ?? []).map((agent) => ({
      id: agent.id,
      name: agent.name,
      instanceId: agent.instanceId,
      providerLabel: providerLabel(agent.instanceId),
      providerKind: providerKind(agent.instanceId),
      model: agentModel(agent),
    })),
  };
}

function cleanAcpEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("CODEBUDDY_") || key.startsWith("CLAUDE_")) delete env[key];
  }
  return env;
}

// session/load 有的适配器会一直不回：先等 5 秒，超时就换新会话继续，别把整轮卡死。
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject({ code: "timeout", message: "等待超时" }), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// MCP 的启动命令在界面上是一行，这里按引号规则拆成 command + args。
function splitCommandLine(text) {
  const out = [];
  let current = "";
  let quote = null;
  for (const char of String(text ?? "")) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        out.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) out.push(current);
  return out;
}

// 项目里启用的 MCP 服务，开新会话时一并交给助手。
function mcpServersFor(project) {
  const list = Array.isArray(project?.config?.mcp) ? project.config.mcp : [];
  return list
    .filter((server) => server?.enabled !== false && String(server?.command ?? "").trim())
    .slice(0, 8)
    .map((server) => {
      const [command, ...args] = splitCommandLine(server.command);
      return { name: String(server.label || command).slice(0, 40), command, args, env: [] };
    });
}

function sessionKeyFor(instanceId, workspaceDir, scope = "") {
  return `${instanceId}::${workspaceDir ?? ""}${scope ? `::${scope}` : ""}`;
}

// ACP 原生模型控制：Codex 等适配器会在 session/new 返回 configOptions。
function modelOptionOf(client) {
  const options = client.configOptions;
  if (!Array.isArray(options)) return null;
  return options.find((option) => (option.id ?? option.configId ?? option.name) === "model") ?? null;
}

function applyModelToClient(client, model) {
  const option = modelOptionOf(client);
  if (option) {
    const values = (option.options ?? []).map((item) => item.value ?? item.id);
    if (values.length && !values.includes(model)) {
      return Promise.reject({ code: "model_unknown", message: `这个助手不支持模型 ${model}` });
    }
    if (option.currentValue === model) {
      client.model = model;
      return Promise.resolve(true);
    }
    return client
      .send("session/set_config_option", { sessionId: client.sessionId, configId: "model", value: model })
      .then(() => {
        option.currentValue = model;
        client.model = model;
        return true;
      });
  }
  const legacy = client.models?.availableModels;
  if (Array.isArray(legacy) && legacy.length) {
    const ids = legacy.map((item) => item.modelId ?? item.id);
    if (!ids.includes(model)) {
      return Promise.reject({ code: "model_unknown", message: `这个助手不支持模型 ${model}` });
    }
    return client.send("session/set_model", { sessionId: client.sessionId, modelId: model }).then(() => {
      client.model = model;
      return true;
    });
  }
  return Promise.resolve(false);
}

function openAcpSession(instanceId, workspaceDir = null, model = null, scope = "", project = null) {
  const cacheKey = sessionKeyFor(instanceId, workspaceDir, scope);
  const mcpServers = mcpServersFor(project);
  const wantedModel = model || defaultModelFor(instanceId);
  // 同一助手在不同工作区各起一个会话，worktree 并行时才不会串。
  const existing = acpSessions.get(cacheKey);
  if (existing) {
    if (!wantedModel || existing.model === wantedModel) return Promise.resolve(existing);
    // Codex 的模型可以在线切换；CodeBuddy 需要重启会话才能换 --model。
    if (providerKind(instanceId) === "codex") {
      return applyModelToClient(existing, wantedModel).then(() => existing).catch(() => existing);
    }
    if (existing.busy) {
      return Promise.reject({ code: "busy", message: "这个助手正在干活，等这一轮结束再换模型" });
    }
    existing.close();
  }

  const instance = readProviderInstance(instanceId);
  if (!instance?.config?.commandPath) {
    return Promise.reject({ code: "not_configured", message: "这台电脑上没有这个助手的配置" });
  }

  const pending = new Promise((resolve, reject) => {
    const acpCwd = workspaceDir || APP_DIR;
    const launchArgs = [...(instance.config.commandArgs ?? [])];
    // 只有通过启动参数选模型的助手才追加；Codex 走 ACP 会话配置。
    if (wantedModel && !launchArgs.includes("--model") && !launchArgs.includes("-m")) {
      launchArgs.push(...modelLaunchArgs(instanceId, instance, wantedModel));
    }
    const child = NodeChildProcess.spawn(
      instance.config.commandPath,
      launchArgs,
      { stdio: ["pipe", "pipe", "pipe"], shell: false, env: cleanAcpEnvironment(), windowsHide: true, cwd: acpCwd },
    );
    let buffer = "";
    let nextId = 10;
    let settled = false;
    const waiting = new Map();
    const client = {
      id: instanceId,
      child,
      sessionId: null,
      workspaceDir,
      model: wantedModel,
      configOptions: null,
      models: null,
      // 这一轮是否已经开始产出：cancel 在开始前发会被 CLI 忽略，先记着，等第一个 update 再发。
      turnActive: false,
      cancelPending: false,
      // 助手开的终端会话，按 terminalId 存。
      terminals: new Map(),
      onText: null,
      onPermission: null,
      // 按 question.id 存正在等的权限请求：一条会话里可能连着来好几个，谁被点就回谁。
      pendingPermissions: new Map(),
      // 按 JSON-RPC requestId 存写回函数。多张权限卡可能同时在场，不能共用一个槽位。
      permissionWriters: new Map(),
      cancelPermission(requestId) {
        const write = client.permissionWriters.get(requestId);
        if (!write) return false;
        write({ outcome: "cancelled" });
        return true;
      },
      // 停在「这一轮还没开始」的时候，先把取消记下来；等助手真的开始产出再发 session/cancel。
      cancelTurn() {
        if (!client.sessionId) return false;
        if (!client.turnActive) {
          client.cancelPending = true;
          return true;
        }
        client.cancelPending = false;
        client.notify("session/cancel", { sessionId: client.sessionId });
        return true;
      },
      send(method, params) {
        const id = nextId++;
        return new Promise((done, fail) => {
          waiting.set(id, { done, fail });
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });
      },
      notify(method, params) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
      },
      close() {
        for (const term of client.terminals?.values() ?? []) {
          try { term.child?.kill(); } catch { /* 已经退了 */ }
        }
        client.terminals?.clear();
        if (!child.killed) child.kill();
        acpSessions.delete(cacheKey);
      },
    };

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        child.kill();
        acpSessions.delete(cacheKey);
        reject(error);
      } else {
        acpSessions.set(cacheKey, client);
        resolve(client);
      }
    };

    const timer = setTimeout(
      () => finish({ code: "timeout", message: "助手启动超时" }, null),
      20_000,
    );

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trimStart().startsWith("{")) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
          const entry = waiting.get(message.id);
          if (!entry) continue;
          waiting.delete(message.id);
          if (message.error) entry.fail(message.error);
          else entry.done(message.result);
          continue;
        }
        if (message.method === "session/update") {
          const update = message.params?.update;
          // 助手第一次吐出 update 才算这一轮真的开始了；之前记下的取消这时才发得出去。
          if (!client.turnActive) {
            client.turnActive = true;
            if (client.cancelPending) {
              client.cancelPending = false;
              client.notify("session/cancel", { sessionId: client.sessionId });
            }
          }
          if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
            client.onText?.(update.content.text);
          } else if (update?.sessionUpdate === "agent_thought_chunk" && typeof update.content?.text === "string") {
            client.onThought?.(update.content.text);
          } else if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") {
            const paths = [];
            for (const location of update.locations ?? []) {
              if (location?.path) paths.push(String(location.path));
            }
            for (const key of ["path", "file_path", "filePath"]) {
              if (typeof update.rawInput?.[key] === "string") paths.push(update.rawInput[key]);
            }
            const name = String(update.title ?? update.kind ?? "").trim();
            client.onTool?.({
              toolId: String(update.toolCallId ?? update.toolId ?? ""),
              title: name,
              name,
              kind: String(update.kind ?? "").trim(),
              paths,
              status: update.status ?? "",
              input: shortJson(update.rawInput, 3000),
              output: shortJson(update.rawOutput, 4000),
            });
          } else if (update?.sessionUpdate === "usage_update") {
            client.onUsage?.(update);
          } else if (update?.sessionUpdate === "session_info_update") {
            client.onSessionInfo?.(update);
          } else if (update?.sessionUpdate === "available_commands_update") {
            client.availableCommands = Array.isArray(update.availableCommands)
              ? update.availableCommands
              : client.availableCommands;
          } else if (update?.sessionUpdate === "config_option_update") {
            client.configOptions = update.configOptions ?? client.configOptions;
          }
          continue;
        }
        if (message.method === "session/request_permission") {
          const requestId = message.id;
          // 每个 requestId 各有一个写回函数：一条会话里可能有多个权限请求同时等待回答，
          // 共用一个槽位会导致「点 A 却回了 B」。写完只删自己的那条。
          const write = (outcome) => {
            if (!client.permissionWriters.has(requestId)) return;
            client.permissionWriters.delete(requestId);
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: requestId, result: { outcome } })}\n`,
            );
          };
          client.permissionWriters.set(requestId, write);
          // 不能在这里清掉 onPermission：一轮里 CodeBuddy 可能连续发多个权限请求
          // （第一条命令没找到 node，它马上又试第二条）。清掉之后第二个请求找不到处理函数，
          // 会被当成 cancelled 立刻回给 CLI，整轮直接中止——表现就是用户点了允许，助手却停了。
          void Promise.resolve(client.onPermission?.(message.params, requestId)).then((outcome) => {
            write(outcome ?? { outcome: "cancelled" });
          });
          continue;
        }
        // 助手问「可用的工作区根目录有哪些」，只把当前项目工作区给它。
        if (message.method === "roots/list" && message.id !== undefined) {
          const roots = [];
          if (client.workspaceDir) {
            roots.push({
              uri: pathToFileURL(client.workspaceDir).href,
              name: NodePath.basename(client.workspaceDir) || "工作区",
            });
          }
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { roots } })}\n`);
          continue;
        }
        // 助手要用终端：在项目工作区起子进程，输出实时进运行卡里的「终端」卡片。
        if (message.method === "terminal/create" && message.id !== undefined) {
          const reply = (result) =>
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
          const fail = (text) =>
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: text } })}\n`,
            );
          const running = [...client.terminals.values()].filter((term) => !term.exitStatus).length;
          if (running >= 4) {
            fail("同时最多运行 4 个终端");
            continue;
          }
          const command = String(message.params?.command ?? "").trim();
          if (!command) {
            fail("没有给命令");
            continue;
          }
          const baseDir = client.workspaceDir || APP_DIR;
          const requested = String(message.params?.cwd ?? "").trim();
          const cwd = (requested && safeWorkspacePath(baseDir, requested)) || baseDir;
          const args = (Array.isArray(message.params?.args) ? message.params.args : []).map(String);
          const env = cleanAcpEnvironment();
          for (const pair of message.params?.env ?? []) {
            if (pair?.name) env[String(pair.name)] = String(pair.value ?? "");
          }
          const limit = Number(message.params?.outputByteLimit) > 0 ? Number(message.params.outputByteLimit) : 200_000;
          const term = {
            id: `term_${randomUUID().slice(0, 8)}`,
            label: [command, ...args].join(" "),
            output: "",
            truncated: false,
            exitStatus: null,
            waiters: [],
            child: null,
          };
          const pushCard = (status, force = false) => {
            // 输出是一块块来的，别每个 chunk 都推一次，400ms 合并一次就够看了。
            if (!force && status === "in_progress" && Date.now() - lastCardAt < 400) return;
            lastCardAt = Date.now();
            const title = `终端 · ${term.label}`.slice(0, 80);
            client.onTool?.({
              toolId: `terminal:${term.id}`,
              title,
              name: title,
              kind: "terminal",
              status,
              input: term.label.slice(0, 500),
              output: term.output.slice(-4000),
              exitCode: term.exitStatus?.exitCode ?? null,
              paths: [],
            });
          };
          let lastCardAt = 0;
          try {
            term.child = NodeChildProcess.spawn(command, args, { cwd, env, shell: false, windowsHide: true });
          } catch (error) {
            fail(error?.message ?? "终端启动失败");
            continue;
          }
          const onData = (chunk) => {
            term.output += chunk.toString();
            if (term.output.length > limit) {
              term.output = term.output.slice(-limit);
              term.truncated = true;
            }
            pushCard("in_progress");
          };
          term.child.stdout?.on("data", onData);
          term.child.stderr?.on("data", onData);
          term.child.on("error", (error) => {
            term.output += `\n${error?.message ?? "终端出错"}`;
          });
          term.child.on("exit", (code, signal) => {
            term.exitStatus = { exitCode: code ?? null, signal: signal ?? null };
            pushCard(code === 0 ? "completed" : "failed", true);
            for (const wake of term.waiters.splice(0)) wake(term.exitStatus);
          });
          client.terminals.set(term.id, term);
          pushCard("in_progress");
          reply({ terminalId: term.id });
          continue;
        }
        if (message.method === "terminal/output" && message.id !== undefined) {
          const term = client.terminals.get(String(message.params?.terminalId ?? ""));
          const body = term
            ? { jsonrpc: "2.0", id: message.id, result: { output: term.output, truncated: term.truncated, exitStatus: term.exitStatus } }
            : { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "没有这个终端" } };
          child.stdin.write(`${JSON.stringify(body)}\n`);
          continue;
        }
        if (message.method === "terminal/wait_for_exit" && message.id !== undefined) {
          const term = client.terminals.get(String(message.params?.terminalId ?? ""));
          const reply = (result) =>
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
          if (!term) {
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "没有这个终端" } })}\n`,
            );
          } else if (term.exitStatus) {
            reply(term.exitStatus);
          } else {
            term.waiters.push(reply);
          }
          continue;
        }
        if (message.method === "terminal/kill" && message.id !== undefined) {
          const term = client.terminals.get(String(message.params?.terminalId ?? ""));
          try { term?.child?.kill(); } catch { /* 已经退了 */ }
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`);
          continue;
        }
        if (message.method === "terminal/release" && message.id !== undefined) {
          const terminalId = String(message.params?.terminalId ?? "");
          const term = client.terminals.get(terminalId);
          try { term?.child?.kill(); } catch { /* 已经退了 */ }
          client.terminals.delete(terminalId);
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`);
          continue;
        }
        // 助手读文件：从项目工作区读，回 content。
        if (message.method === "fs/read_text_file" && message.id !== undefined) {
          const file = safeWorkspacePath(client.workspaceDir, message.params?.path);
          let content = "";
          if (file && NodeFs.existsSync(file)) {
            try { content = NodeFs.readFileSync(file, "utf8"); } catch { content = ""; }
          }
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content } })}\n`);
          continue;
        }
        // 助手写文件：新文件直接落盘；要覆盖已有文件时先问用户。
        // 不在写的时候直接登记资产——用户没同意之前，资料区不该多出一份文件。
        if (message.method === "fs/write_text_file" && message.id !== undefined) {
          const file = safeWorkspacePath(client.workspaceDir, message.params?.path);
          if (process.env.DEBUG_LOGIN) console.error("[fs write]", message.params?.path, "=>", file);
          const content = String(message.params?.content ?? "");
          // Windows 下 ACP 传的是反斜杠路径，只按 "/" 切会把整条绝对路径当成文件名。
          const name = String(message.params?.path ?? "").split(/[\\/]/).pop() || "新文件";
          const project = db.projects.find((p) => client.workspaceDir?.startsWith(NodePath.join(workspaceRoot(), p.id)));
          if (file && project && NodeFs.existsSync(file)) {
            let existing = null;
            try { existing = NodeFs.readFileSync(file, "utf8"); } catch { existing = null; }
            if (existing !== null && existing !== content) {
              const by = executions.get(client.activeRunId)?.agentName ?? "助手";
              const question = postMessage(project, {
                channel: "collab", author: by, role: "assistant", kind: "question",
                title: "要覆盖已有文件吗",
                text: `「${name}」已经存在，助手这次要写入新内容（${Buffer.byteLength(content)} 字节）。覆盖后原内容会被替换。`,
                consequence: "不覆盖的话这一轮写文件会失败，助手会收到「用户拒绝」。",
                options: [
                  { id: "overwrite", letter: "A", label: "覆盖写入", detail: "用助手的新内容替换" },
                  { id: "deny", letter: "B", label: "不要覆盖", detail: "保留原文件" },
                ],
                reason: "", answer: null,
                writePending: true,
              });
              pendingWrites.set(question.id, {
                client, requestId: message.id, file, content, projectId: project.id, name, by,
              });
              continue;
            }
          }
          let ok = false;
          if (file) {
            try {
              landHostWrite(project, file, content, name, executions.get(client.activeRunId)?.agentName ?? "助手");
              ok = true;
              runStore.event(client.activeRunId, "file", {
                status: "completed",
                name,
                paths: [NodePath.relative(client.workspaceDir || APP_DIR, file).split(NodePath.sep).join("/")],
              });
            } catch { ok = false; }
          }
          replyHostWrite(client, message.id, ok);
          continue;
        }
      }
    });
    child.stderr.on("data", () => {});
    child.on("error", (error) => finish({ code: "spawn", message: error.message }, null));
    child.on("exit", (code, signal) => {
      // 进程没了，还没答的权限请求再点也没意义，直接清账，别让卡片一直挂着。
      client.pendingPermissions?.clear();
      for (const [questionId, item] of [...pendingWrites]) {
        if (item.client === client) pendingWrites.delete(questionId);
      }
      for (const entry of waiting.values()) {
        entry.fail({ code: "exited", message: `助手退出（${code ?? signal}）` });
      }
      waiting.clear();
      acpSessions.delete(cacheKey);
      if (!settled) finish({ code: "exited", message: `助手退出（${code ?? signal}）` }, null);
    });

    (async () => {
      try {
        await client.send("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        });
        client.notify("notifications/initialized", {});
        const saved = db.acpSessions?.[cacheKey];
        // CodeBuddy 的模型跟会话绑死；模型变了就开新会话，避免把上次的无效模型带回来。
        const keepSaved = providerKind(instanceId) === "codebuddy" ? wantedModel === saved?.model : true;
        if (saved?.sessionId && keepSaved) {
          // 服务重启后恢复上下文：优先 session/load；5 秒没回就换新会话，别把整轮卡死。
          let resumed = null;
          try {
            resumed = await withTimeout(
              client.send("session/load", {
                sessionId: saved.sessionId,
                transcript: saved.transcript ?? [],
                cwd: acpCwd,
                mcpServers,
              }),
              5000,
            );
          } catch {
            resumed = null;
          }
          if (resumed?.sessionId) {
            client.sessionId = resumed.sessionId;
            client.contextRestored = true;
          } else {
            const fresh = await client.send("session/new", { cwd: acpCwd, mcpServers });
            client.sessionId = fresh.sessionId;
            client.configOptions = fresh.configOptions ?? null;
            client.models = fresh.models ?? null;
            client.contextRestored = false;
            db.acpSessions[cacheKey] = { sessionId: client.sessionId, model: wantedModel, transcript: [] };
            save();
          }
        } else {
          const session = await client.send("session/new", { cwd: acpCwd, mcpServers });
          client.sessionId = session.sessionId;
          client.configOptions = session.configOptions ?? null;
          client.models = session.models ?? null;
          db.acpSessions[cacheKey] = { sessionId: client.sessionId, model: wantedModel, transcript: [] };
          save();
        }
        // Codex 这类适配器在会话里选模型；CodeBuddy 已经通过 --model 启动，
        // 再发 session/set_model 会被它当成未知模型，直接 Internal error。
        if (wantedModel && providerKind(instanceId, instance) !== "codebuddy") {
          await applyModelToClient(client, wantedModel);
        }
        finish(null, client);
      } catch (error) {
        finish(
          {
            code: error?.code === -32000 ? "needs_login" : "session",
            message: error?.message ?? "助手会话创建失败",
          },
          null,
        );
      }
    })();
  });

  pending.workspaceDir = workspaceDir;
  acpSessions.set(cacheKey, pending);
  return pending;
}

// ---------- 助手登录：把 CodeBuddy Code 的命令行登录搬到同舟界面 ----------

function codeBuddyCliPath() {
  const instance = readProviderInstance("codebuddy");
  const args = instance?.config?.commandArgs ?? [];
  return args.find((arg) => typeof arg === "string" && /[\\/]codebuddy-code[\\/]bin[\\/]codebuddy$/.test(arg)) ?? null;
}

function loadPty() {
  try {
    const probeDir = NodePath.resolve(APP_DIR, "../tools/codebuddy-probe");
    return NodeCreateRequire(NodePath.join(probeDir, "package.json"))("@lydell/node-pty");
  } catch {
    return null;
  }
}

// 用一次轻量的 ACP 握手判断 CLI 是否已经登录，避免界面上写死的假状态。
let authCheckPromise = null;
let authCache = { value: null, expires: 0 };
function checkCodeBuddyAuth(force = false) {
  if (!force && authCache.value !== null && authCache.expires > now()) {
    return Promise.resolve(authCache.value);
  }
  if (authCheckPromise) return authCheckPromise;
  authCheckPromise = new Promise((resolve) => {
    const instance = readProviderInstance("codebuddy");
    const cacheFor = (ok) => {
      authCache = { value: ok, expires: now() + (ok ? 60_000 : 5_000) };
      return ok;
    };
    if (!instance?.config?.commandPath) return resolve(cacheFor(false));
    let child;
    try {
      child = NodeChildProcess.spawn(instance.config.commandPath, instance.config.commandArgs ?? [], {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        env: cleanAcpEnvironment(),
        windowsHide: true,
      });
    } catch {
      return resolve(cacheFor(false));
    }
    let buffer = "";
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve(cacheFor(ok));
    };
    const timer = setTimeout(() => done(false), 12_000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1 && message.result) {
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: APP_DIR, mcpServers: [] } })}\n`,
          );
        }
        if (message.id === 2) done(Boolean(message.result?.sessionId));
      }
    });
    child.on("error", () => done(false));
    child.on("exit", () => done(false));
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`,
    );
  }).finally(() => {
    authCheckPromise = null;
  });
  return authCheckPromise;
}

const codebuddyLogin = {
  status: "idle",
  url: "",
  message: "",
  pty: null,
  checker: null,
  timer: null,
  seen: new Set(),
};

function loginSnapshot() {
  return { status: codebuddyLogin.status, url: codebuddyLogin.url, message: codebuddyLogin.message };
}

function stopLoginProcess() {
  clearInterval(codebuddyLogin.checker);
  clearTimeout(codebuddyLogin.timer);
  codebuddyLogin.checker = null;
  codebuddyLogin.timer = null;
  try {
    codebuddyLogin.pty?.kill();
  } catch {}
  codebuddyLogin.pty = null;
}

function finishLogin(status, message) {
  if (codebuddyLogin.status === "success") return;
  stopLoginProcess();
  codebuddyLogin.status = status;
  codebuddyLogin.message = message ?? "";
}

async function startCodeBuddyLogin() {
  if (codebuddyLogin.status === "waiting") return loginSnapshot();
  if (codebuddyLogin.status === "success" && (await checkCodeBuddyAuth())) return loginSnapshot();
  stopLoginProcess();

  const pty = loadPty();
  const instance = readProviderInstance("codebuddy");
  const cli = codeBuddyCliPath();
  if (!pty) return { status: "failed", url: "", message: "这台电脑缺少登录组件，请更新 Arrow" };
  if (!instance?.config?.commandPath || !cli) {
    return { status: "failed", url: "", message: "没找到 CodeBuddy Code，请先在一键配置里添加它" };
  }

  codebuddyLogin.status = "starting";
  codebuddyLogin.url = "";
  codebuddyLogin.message = "正在准备授权页面…";
  codebuddyLogin.seen = new Set();
  authCache = { value: null, expires: 0 };

  const env = cleanAcpEnvironment();
  env.CODEBUDDY_SKIP_GIT_BASH_CHECK = "1";
  let child;
  try {
    child = pty.spawn(instance.config.commandPath, [cli], { cwd: APP_DIR, env, cols: 120, rows: 30 });
  } catch (error) {
    codebuddyLogin.status = "failed";
    codebuddyLogin.message = error?.message ?? "登录窗口启动失败";
    return loginSnapshot();
  }
  codebuddyLogin.pty = child;

  let plain = "";
  const once = (key, fn) => {
    if (codebuddyLogin.seen.has(key)) return;
    codebuddyLogin.seen.add(key);
    fn();
  };

  child.onData((chunk) => {
    plain = (
      plain + String(chunk).replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    ).slice(-200_000);
    if (process.env.DEBUG_LOGIN) {
      try {
        NodeFs.appendFileSync(NodePath.join(DATA_DIR, "pty-debug.log"), String(chunk));
      } catch {}
    }

    // 这些按键本来要用户在命令行里敲，同舟替用户点掉，界面上只留下授权链接。
    if (/Do you trust the files in this folder\?/.test(plain)) {
      once("trust", () => setTimeout(() => child.write("\r"), 1200));
    }
    if (/Tips for getting started|Recent activity/.test(plain)) {
      once("login", () => setTimeout(() => child.write("/login\r"), 1200));
    }
    if (/Select login method:/.test(plain)) {
      once("method", () => setTimeout(() => child.write("\r"), 1500));
    }

    if (!codebuddyLogin.url) {
      const match = plain.match(/https:\/\/copilot\.tencent\.com\/login\?[^\s\u001b]+/);
      if (match) {
        codebuddyLogin.url = match[0].replace(/[)\],，。]+$/, "");
        codebuddyLogin.status = "waiting";
        codebuddyLogin.message = "授权页面已打开，登录完回到这里就行";
        codebuddyLogin.checker = setInterval(async () => {
          if (await checkCodeBuddyAuth()) finishLogin("success", "登录好了，回去直接干活吧");
        }, 2500);
      }
    }
    if (/Failed to login/.test(plain)) finishLogin("failed", "授权没成功，请再试一次");
  });

  child.onExit(() => {
    if (codebuddyLogin.status === "success") return;
    if (codebuddyLogin.status === "waiting") {
      checkCodeBuddyAuth().then((ok) =>
        finishLogin(ok ? "success" : "failed", ok ? "登录好了，回去直接干活吧" : "登录窗口关了，但还没确认成功，请再试一次"),
      );
    } else if (codebuddyLogin.status !== "failed") {
      finishLogin("failed", "登录窗口意外关闭，请再试一次");
    }
  });

  codebuddyLogin.timer = setTimeout(() => {
    if (codebuddyLogin.status !== "success") finishLogin("failed", "等得有点久，请重新点一次登录");
  }, 5 * 60_000);

  return loginSnapshot();
}

function cancelCodeBuddyLogin() {
  if (codebuddyLogin.status === "success") return loginSnapshot();
  finishLogin("idle", "");
  return loginSnapshot();
}

// ---------- 助手体检 ----------

function localProviderInstances() {
  try {
    const settings = JSON.parse(NodeFs.readFileSync(LOCAL_PROVIDER_SETTINGS_FILE, "utf8"));
    return Object.entries(settings.providerInstances ?? {})
      .filter(([id]) => id !== "devReplay")
      .map(([id, instance]) => ({
        status: "configured",
        name: instance.displayName ?? id,
        message: "本机已配好",
        instanceId: id,
        path: instance?.config?.commandPath ?? "",
      }));
  } catch {
    return [];
  }
}

// 扫一次本机要拉子进程（约 3 秒），设置页一打开就要用：先返回上次结果，再在后台刷新。
const SCAN_CACHE_FILE = NodePath.join(DATA_DIR, "agent-scan.json");
let scanCache = { at: 0, result: null };
try {
  const saved = JSON.parse(NodeFs.readFileSync(SCAN_CACHE_FILE, "utf8"));
  if (saved?.result?.items?.length) scanCache = { at: Number(saved.at) || 0, result: saved.result };
} catch {
  /* 第一次还没有缓存 */
}

function scanAgents(force = false) {
  if (force) return runScan();
  if (scanCache.result) {
    if (now() - scanCache.at > 60_000) runScan().catch(() => {});
    return Promise.resolve(scanCache.result);
  }
  return runScan();
}

function commandExists(cmd) {
  try {
    const finder = process.platform === "win32" ? "where" : "which";
    const result = NodeChildProcess.spawnSync(finder, [cmd], { timeout: 4000, windowsHide: true, stdio: "ignore" });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

// Trae CLI 的「安装」和「能用」是两件事：ACP 服务不需要登录就能起来，
// 但模型清单和实际调用都挂在企业版旗舰版席位下。
// 这里问它自己一句 `traecli login status`，输出 Not logged in 就是没凭证。
// 结果缓存 5 分钟——每次扫描都拉一个进程太贵。
let traeLoginCache = { at: 0, loggedIn: false, reason: "" };
function traeLoginState(force = false) {
  if (!force && now() - traeLoginCache.at < 5 * 60_000) return traeLoginCache;
  if (!commandExists("traecli")) {
    return { at: now(), loggedIn: false, reason: "没找到 traecli 命令" };
  }
  try {
    const result = NodeChildProcess.spawnSync("traecli", ["login", "status"], {
      timeout: 15_000,
      windowsHide: true,
      encoding: "utf8",
      shell: true,
    });
    const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    // 注意它退出码永远是 0，只能看文本。
    const loggedIn = /(?:Logged in|Signed in as|已登录)/i.test(text) && !/Not logged in/i.test(text);
    traeLoginCache = {
      at: now(),
      loggedIn,
      reason: loggedIn ? "" : "仅企业版旗舰版可用；当前未登录，装了也调不了模型",
    };
  } catch (error) {
    traeLoginCache = { at: now(), loggedIn: false, reason: `probe 登录状态失败：${error?.message ?? error}` };
  }
  return traeLoginCache;
}

function runScan() {
  return new Promise((resolve) => {
    const script = NodePath.join(AGENT_SCAN_DIR, "oneclick.mjs");
    // 打包版只带 app/ 目录，oneclick.mjs 可能不在；这时不能连本机已配好的执行器一起丢掉，
    // 否则「重新检测」永远返回 0 个助手，用户明明装着 Agent 也会被告知没检测到。
    if (!NodeFs.existsSync(script)) {
      return resolve(buildScanResult("", "安装包没带 oneclick.mjs，改用内置检测", false));
    }
    NodeChildProcess.execFile(
      process.execPath,
      [script, "scan"],
      { cwd: AGENT_SCAN_DIR, timeout: 20_000, windowsHide: true },
      (error, stdout, stderr) => {
        const raw = `${stdout ?? ""}\n${stderr ?? ""}`;
        resolve(buildScanResult(String(stdout ?? ""), raw, Boolean(error && !stdout)));
      },
    );
  });
}

/** 把 oneclick scan 的输出并进内置检测结果；扫描脚本不在或跑挂时，内置检测仍然照常出结果。 */
function buildScanResult(stdout, raw, failed) {
  // 只解析 stdout 里 oneclick scan 的输出行：stderr 的告警、以及「命令:」续行都不是条目。
  const known = new Set(["configured", "ready", "needs_install", "needs_login", "not_found", "unreachable", "not_acp"]);
  const scanned = String(stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/\s{2,}/);
      return { status: parts[0] ?? "unknown", name: parts[1] ?? "", message: parts.slice(2).join("  ") };
    })
    .filter((item) => known.has(item.status) && item.name);
  // 演示助手是内置模块（不拉起任何 CLI），单独标注成「演示」，
  // 让它和真实检测到的本机助手一眼可分，而不是混在里面冒充。
  const merged = new Map();
  merged.set("Arrow 演示助手", {
    status: "demo",
    name: "Arrow 演示助手",
    message: "内置演示，不调用本机 CLI",
    instanceId: "demo",
    builtin: true,
  });
  // Codex 需要两样东西：本体的 codex 命令 + ACP 适配器。
  // 只查适配器会把「装了适配器但没装 Codex」误判成可用，选中后必然失败。
  const codexAdapter = NodePath.resolve(APP_DIR, "../tools/codex-acp/node_modules/codex-acp/codex-acp.js");
  const hasCodexCli = commandExists("codex");
  const hasCodexAdapter = NodeFs.existsSync(codexAdapter);
  if (hasCodexCli && hasCodexAdapter) {
    merged.set("Codex", {
      status: "configured",
      name: "Codex",
      message: "本机 Codex，模型按 Agent 设置切换",
      instanceId: "codex",
    });
  } else if (hasCodexCli || hasCodexAdapter) {
    merged.set("Codex", {
      status: "needs_install",
      name: "Codex",
      message: hasCodexAdapter ? "缺 Codex 本体：先装 codex 命令" : "缺 ACP 适配器：codex-acp",
      instanceId: "codex",
    });
  }
  if (commandExists("claude")) {
    merged.set("Claude Code", {
      status: "configured",
      name: "Claude Code",
      message: "本机 Claude Code",
      instanceId: "claude",
    });
  }
  for (const provider of customModelList()) {
    merged.set(provider.name, {
      status: "configured",
      name: provider.name,
      message: "OpenAI 兼容 API",
      instanceId: `${CUSTOM_API_PREFIX}${provider.id}`,
    });
  }
  for (const item of localProviderInstances()) merged.set(item.name, item);
  for (const item of scanned) {
    const found = [...merged.values()].find(
      (current) => current.name === item.name || current.instanceId === item.name,
    );
    if (found) {
      if (item.status === "configured") {
        merged.set(found.name, { ...found, ...item, instanceId: found.instanceId });
      }
      continue;
    }
    // Trae 的 ACP 服务谁都能起，所以探测一律是 ready；真正调模型要企业版旗舰版席位。
    // 不核登录状态的话，下拉里会摆着一个点了必失败的「可用」项。
    if (item.name === "Trae CLI" && item.status === "ready") {
      const login = traeLoginState();
      if (!login.loggedIn) {
        merged.set(item.name, {
          ...item,
          status: "needs_login",
          message: login.reason || "仅企业版旗舰版可用；装了也调不了模型",
        });
        continue;
      }
    }
    merged.set(item.name, item);
  }
  const result = { ok: !failed, items: [...merged.values()], raw };
  scanCache = { at: now(), result };
  try {
    NodeFs.writeFileSync(SCAN_CACHE_FILE, JSON.stringify(scanCache));
  } catch {
    /* 缓存写不进去不影响扫描结果 */
  }
  return result;
}

// 本机各家 CLI 的模型配置：格式各不相同，能读就读，读不到就留空，绝不猜。
function readTextSafe(file, limit = 200_000) {
  try {
    const info = NodeFs.statSync(file);
    if (!info.isFile() || info.size > limit) return "";
    return NodeFs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function cliModels(id) {
  const home = NodeOs.homedir();
  const found = [];
  const push = (model, source) => {
    const name = String(model ?? "").trim();
    if (!name || name.length > 80) return;
    if (!found.some((item) => item.id === name)) found.push({ id: name, label: name, source });
  };

  if (id === "codex") {
    const file = NodePath.join(home, ".codex", "config.toml");
    const raw = readTextSafe(file);
    if (raw) {
      for (const match of raw.matchAll(/^\s*model\s*=\s*["']([^"']+)["']/gm)) push(match[1], "~/.codex/config.toml");
    }
  }

  if (id === "claude") {
    for (const file of [NodePath.join(home, ".claude", "settings.json"), NodePath.join(home, ".claude.json")]) {
      const raw = readTextSafe(file);
      if (!raw) continue;
      try {
        const json = JSON.parse(raw);
        push(json.model, file.endsWith(".claude.json") ? "~/.claude.json" : "~/.claude/settings.json");
        push(json.env?.ANTHROPIC_MODEL, "环境配置 ANTHROPIC_MODEL");
      } catch {
        /* 不是合法 JSON 就别勉强 */
      }
    }
    push(process.env.ANTHROPIC_MODEL, "服务进程环境变量");
  }

  if (id === "gemini" || id === "qwen") {
    const dir = id === "gemini" ? ".gemini" : ".qwen";
    const file = NodePath.join(home, dir, "settings.json");
    const raw = readTextSafe(file);
    if (raw) {
      try {
        const json = JSON.parse(raw);
        const model = typeof json.model === "string" ? json.model : json.model?.name;
        push(model, `~/${dir}/settings.json`);
      } catch {
        /* 忽略 */
      }
    }
  }

  if (id === "aider") {
    for (const file of [NodePath.join(home, ".aider.conf.yml"), NodePath.join(APP_DIR, ".aider.conf.yml")]) {
      const raw = readTextSafe(file);
      if (!raw) continue;
      const match = raw.match(/^\s*model\s*:\s*["']?([^"'\n#]+)/m);
      if (match) push(match[1], file === NodePath.join(home, ".aider.conf.yml") ? "~/.aider.conf.yml" : ".aider.conf.yml");
    }
  }

  return found;
}

// ---------- 路由 ----------

const server = NodeHttp.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const pathname = decodeURIComponent(url.pathname);
  const account = accountFromCookie(req);
  const openApi =
    pathname.startsWith("/api/auth/") ||
    pathname === "/api/state" ||
    pathname === "/api/host" ||
    pathname === "/api/net" ||
    pathname === "/api/session/join";
  if (authRequired() && pathname.startsWith("/api/") && !openApi && !account) {
    return json(res, 401, { error: "请先登录" });
  }

  try {
    if (pathname === "/api/auth/register" && req.method === "POST") {
      const body = await readBody(req);
      const email = String(body.email ?? "").trim().toLowerCase();
      const password = String(body.password ?? "");
      const name = String(body.name ?? "").trim().slice(0, 12) || email.split("@")[0];
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(res, 400, { error: "邮箱格式不对" });
      if (password.length < 6) return json(res, 400, { error: "密码至少 6 位" });
      if (!name) return json(res, 400, { error: "给自己起个名字" });
      if ((db.accounts ?? []).some((item) => item.email === email)) {
        return json(res, 409, { error: "这个邮箱已经注册了，直接登录" });
      }
      const created = {
        id: uid("acc"),
        email,
        name,
        color: "#1c1c20",
        passHash: hashPassword(password),
        createdAt: now(),
      };
      db.accounts = [...(db.accounts ?? []), created];
      adoptLocalIdentity(created);
      save();
      setAuthCookie(res, created);
      return json(res, 200, { ok: true, account: accountView(created) });
    }

    if (pathname === "/api/auth/login" && req.method === "POST") {
      const body = await readBody(req);
      const email = String(body.email ?? "").trim().toLowerCase();
      const password = String(body.password ?? "");
      const found = (db.accounts ?? []).find((item) => item.email === email);
      if (!found || !verifyPassword(password, found.passHash)) {
        return json(res, 401, { error: "邮箱或密码不对" });
      }
      if (adoptLocalIdentity(found)) {
        save();
        broadcast();
      }
      setAuthCookie(res, found);
      return json(res, 200, { ok: true, account: accountView(found) });
    }

    if (pathname === "/api/auth/logout" && req.method === "POST") {
      clearAuthCookie(res);
      return json(res, 200, { ok: true });
    }

    if (pathname === "/api/auth/me" && req.method === "GET") {
      return json(res, 200, { ok: true, account: accountView(accountFromCookie(req)) });
    }

    if (pathname === "/api/state" && req.method === "GET") {
      // 云端没登录、局域网还没用配对码加入：都只回空壳，项目、消息、任务一概不返回。
      const me = personOf(req);
      if ((authRequired() && !account) || me.guest) {
        return json(res, 200, {
          seq: pushSeq,
          projects: [],
          agents: [],
          me,
          needsJoin: false,
          needsLogin: Boolean(authRequired() && !account),
          auth: { required: authRequired(), account: null },
          host: { mode: hostMode, storage: store.mode, pairing: false },
          online: Math.max(devices().length, 1),
          devices: devices(),
          net: { code: "", machine: MACHINE, urls: hostMode === "local" ? lanUrls() : [], port: PORT },
          mentionUnread: 0,
          executions: [],
          teamAssistant: { ...TEAM_ASSISTANT, platform: true },
        });
      }
      // 断线续传：带上 ?since=<seq> 就只回这段之后的增量；补不上（超出缓冲）才让前端重拉快照。
      const sinceText = url.searchParams.get("since");
      if (sinceText !== null) {
        const since = Number(sinceText);
        const oldest = deltaLog.length ? deltaLog[0].seq : pushSeq + 1;
        if (!Number.isFinite(since) || since < oldest - 1) {
          return json(res, 200, { reset: true, seq: pushSeq });
        }
        // 前端序号比服务端还新 = 服务重启过，补不了，让它重拉快照。
        if (since > pushSeq) return json(res, 200, { reset: true, seq: pushSeq });
        const merged = new Map();
        const dropped = new Set();
        for (const entry of deltaLog) {
          if (entry.seq <= since) continue;
          for (const id of entry.removedProjects) {
            merged.delete(id);
            dropped.add(id);
          }
          for (const item of entry.projects) {
            const slot = merged.get(item.id) ?? { upserts: new Map(), removed: new Set() };
            for (const message of item.upserts) slot.upserts.set(message.id, message);
            for (const id of item.removed) slot.removed.add(id);
            merged.set(item.id, slot);
          }
        }
        const at = now();
        const projects = [];
        for (const [id, slot] of merged) {
          const source = db.projects.find((p) => p.id === id);
          if (!source) continue;
          const live = source.typing && source.typing.until > at ? source : { ...source, typing: undefined };
          projects.push({
            id,
            meta: { ...projectMeta(live), isAdmin: isAdmin(source, me.name), mentionUnread: mentionUnread(source, me.name) },
            upserts: [...slot.upserts.values()],
            removed: [...slot.removed],
            order: (source.messages ?? []).map((message) => message.id),
          });
        }
        const live = devices();
        return json(res, 200, {
          type: "delta",
          seq: pushSeq,
          at,
          online: Math.max(live.length, 1),
          devices: live,
          executions: activityExecutions(),
          projects,
          removedProjects: [...dropped],
        });
      }
      const at = now();
      if (!me.guest && !me.account) setPersonCookie(res, me.id);
      // 有界快照：默认只回最近 80 条消息，更早的走 /api/projects/:id/messages?before= 分页。
      const wantedLimit = Number(url.searchParams.get("limit"));
      const messageLimit = Number.isFinite(wantedLimit) && wantedLimit > 0
        ? Math.min(Math.max(Math.trunc(wantedLimit), 10), 400)
        : 80;
      const projects = db.projects.map((p) => {
        const live = p.typing && p.typing.until > at ? p : { ...p, typing: undefined };
        const all = live.messages ?? [];
        const window = all.slice(-messageLimit);
        return {
          ...projectMeta(live),
          messages: window,
          hasMoreMessages: all.length > window.length,
          isAdmin: isAdmin(p, me.name),
          mentionUnread: mentionUnread(p, me.name),
        };
      });
      const executionList = activityExecutions();
      const live = devices();
      return json(res, 200, {
        seq: pushSeq,
        projects,
        agents: db.agents,
        me,
        needsJoin: false,
        needsLogin: authRequired() && !account,
        auth: { required: authRequired(), account: accountView(account) },
        host: { mode: hostMode, storage: store.mode, pairing: false },
        online: Math.max(live.length, 1),
        devices: live,
        net: { code: db.net?.code ?? "", machine: db.net?.machine ?? MACHINE, urls: hostMode === "local" ? lanUrls() : [], interfaces: hostMode === "local" ? lanInterfaces() : [], port: PORT },
        mentionUnread: projects.reduce((sum, p) => sum + (p.mentionUnread ?? 0), 0),
        executions: executionList,
        runEventsStorage: runStore.stats(),
        avatars: db.avatars ?? {},
        teamAssistant: { ...TEAM_ASSISTANT, platform: true },
      });
    }

    // 头像：存成压缩后的 dataURL，跟着名字走，人和 Agent 都能用。
    if (pathname === "/api/me/avatar" && req.method === "GET") {
      const me = personOf(req);
      return json(res, 200, { dataUrl: db.avatars?.[me.name] ?? "" });
    }

    if (pathname === "/api/me/avatar" && req.method === "POST") {
      const body = await readBody(req);
      const dataUrl = String(body.dataUrl ?? "");
      const me = personOf(req);
      if (body.clear) {
        db.avatars = db.avatars ?? {};
        delete db.avatars[me.name];
        save();
        broadcast();
        return json(res, 200, { ok: true, cleared: true });
      }
      if (!/^data:image\/(png|jpeg|webp);base64,/.test(dataUrl)) return json(res, 400, { error: "只收 png/jpeg/webp 的图片" });
      if (dataUrl.length > 400_000) return json(res, 413, { error: "图片太大，请换一张小一点的" });
      db.avatars = db.avatars ?? {};
      db.avatars[me.name] = dataUrl;
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }

    if (pathname === "/api/host" && req.method === "GET") {
      const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || (req.socket.encrypted ? "https" : "http");
      const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? `localhost:${PORT}`);
      return json(res, 200, {
        mode: hostMode,
        storage: store.mode,
        blobs: blobs.mode,
        authRequired: authRequired(),
        pairing: false,
        canSwitch: canSwitchHost(req, account),
        defaultMode: DEFAULT_HOST_MODE,
        port: PORT,
        machine: db.net?.machine ?? MACHINE,
        lanUrls: lanUrls(),
        lanInterfaces: lanInterfaces(),
        pairCode: db.net?.code ?? "",
        origin: `${proto}://${host}`,
      });
    }

    // 运行时切换主机模式：本机本人或最早注册的账号可以切；写进本实例的数据目录。
    if (pathname === "/api/host/mode" && req.method === "POST") {
      if (!canSwitchHost(req, account)) {
        return json(res, 403, { error: "只有主机本人或最早注册的账号能切换模式" });
      }
      const body = await readBody(req);
      const next = String(body.mode ?? "").toLowerCase();
      if (next !== "local" && next !== "cloud") {
        return json(res, 400, { error: "模式只能是 local 或 cloud" });
      }
      if (next === "cloud" && store.mode !== "supabase") {
        return json(res, 400, { error: "切云端前先把数据存储配成 Supabase" });
      }
      hostMode = next;
      try {
        NodeFs.mkdirSync(DATA_DIR, { recursive: true });
        NodeFs.writeFileSync(HOST_MODE_FILE, JSON.stringify({ mode: next }, null, 2));
      } catch {
        /* 临时目录不可写也不影响本次运行 */
      }
      broadcast();
      return json(res, 200, { ok: true, mode: hostMode, canSwitch: canSwitchHost(req, account) });
    }

    if (pathname === "/api/net" && req.method === "GET") {
      // 云端模式这些信息没有公开的理由：内网地址、配对码、人员名单都要收起来。
      if (authRequired() && !account) {
        return json(res, 200, { machine: MACHINE, code: "", urls: [], port: PORT, people: [], devices: [] });
      }
      return json(res, 200, {
        machine: db.net?.machine ?? MACHINE,
        code: db.net?.code ?? "",
        urls: lanUrls(),
        port: PORT,
        people: db.people ?? [],
        devices: devices(),
      });
    }

    // 换一台机器打开：凭配对码认人，认过之后靠 cookie 记住。
    if (pathname === "/api/session/join" && req.method === "POST") {
      if (hostMode === "cloud") return json(res, 403, { error: "云端主机请用账号登录加入" });
      const body = await readBody(req);
      const code = String(body.code ?? "").trim().toUpperCase();
      const name = String(body.name ?? "").trim();
      if (!code) return json(res, 400, { error: "先填配对码" });
      if (!name) return json(res, 400, { error: "先写你的名字" });
      if (code !== String(db.net?.code ?? "").toUpperCase()) return json(res, 403, { error: "配对码不对，问一下组长" });
      const person = upsertPerson(name, clientIp(req));
      if (!person) return json(res, 400, { error: "名字不合法" });
      // 被邀请进来的人如果还不在这个项目的成员里，补进去，之后才 @ 得到。
      const project = (db.projects ?? []).find((p) => p.id === body.projectId);
      if (project) {
        project.members = Array.isArray(project.members) ? project.members : [];
        if (!project.members.some((m) => m.name === person.name)) {
          project.members.push({ id: person.id, name: person.name, role: "成员", color: "#4b5a6b" });
        }
      }
      save();
      setPersonCookie(res, person.id);
      broadcast();
      return json(res, 200, { me: person, machine: db.net?.machine ?? MACHINE, projectId: project?.id ?? "" });
    }

    if (pathname === "/api/net/code" && req.method === "POST") {
      db.net = { code: pairCode(), machine: db.net?.machine ?? MACHINE, at: Date.now() };
      save();
      broadcast();
      return json(res, 200, { code: db.net.code });
    }

    // 打开「与我相关」即视为看过这些 @。
    if (pathname === "/api/mentions/seen" && req.method === "POST") {
      const me = personOf(req);
      const body = await readBody(req).catch(() => ({}));
      const only = String(body.projectId ?? "");
      for (const project of db.projects) {
        if (only && project.id !== only) continue;
        for (const message of project.messages ?? []) {
          if (message.author === me.name) continue;
          if (!(message.mentions ?? []).some((item) => item.name === me.name)) continue;
          message.seenBy = Array.isArray(message.seenBy) ? message.seenBy : [];
          if (!message.seenBy.includes(me.name)) message.seenBy.push(me.name);
        }
      }
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }

    if (pathname === "/api/events" && req.method === "GET") {
      const me = personOf(req);
      if (!me.guest) setPersonCookie(res, me.id);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ type: "hello", me: me.name, seq: pushSeq, online: devices().length })}\n\n`);
      const client = { res, personId: me.id, ip: clientIp(req), at: Date.now() };
      clients.set(res, client);
      broadcast();
      const drop = () => {
        if (!clients.has(res)) return;
        clients.delete(res);
        broadcast();
      };
      req.on("close", drop);
      res.on("close", drop);
      return;
    }

    if (pathname === "/api/projects" && req.method === "POST") {
      const body = await readBody(req);
      const sentence = String(body.sentence ?? body.name ?? "").trim();
      if (!sentence) return json(res, 400, { error: "先写一句你想做的事" });
      const name = String(body.name ?? "").trim() || sentence.slice(0, 14);
      const project = {
        id: uid("p"),
        name,
        goal: String(body.goal ?? "").trim() || sentence,
        createdAt: now(),
        askBeforeRun: true,
        config: normalizeConfig(),
        members: [{ id: db.me.id, name: db.me.name, role: "发起人", color: db.me.color }],
        assistants: [],
        flow: "new",
        tasks: [],
        files: [],
        // 阶段 0 数据模型：先留好派活/自动配置/仓库字段，行为仍由现有逻辑决定。
        dispatches: [],
        agentBlueprint: null,
        blueprintHistory: [],
        repo: { mode: "none", provider: "generic", url: "", baseBranch: "main", branchPrefix: "arrow/", dir: "repo", credentialRef: "", sync: "manual", intervalSec: 300, pr: { enabled: false, provider: "gh" } },
        messages: [
          {
            id: uid("m"), channel: "team", author: "Arrow", role: "system", kind: "text", at: now(),
            text: "项目建好了。接入一位助手，就能把这句话交给它去做。",
          },
        ],
      };
      db.projects.unshift(project);
      save();
      broadcast();
      return json(res, 201, { project });
    }

    // 续跑：把被中断的那一轮接着做完（服务重启、手动停止都算）
    const resumeMatch = pathname.match(/^\/api\/projects\/([^/]+)\/runs\/([^/]+)\/resume$/);
    if (resumeMatch && req.method === "POST") {
      const project = findProject(resumeMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const message = (project.messages ?? []).find((item) => item.id === resumeMatch[2]);
      if (!message || (message.kind !== "run" && message.kind !== "result")) {
        return json(res, 404, { error: "没有这条运行记录" });
      }
      // 中断、手动停止、超时、只说了打算没动手：这几种都算「没做完」，可以接着做。
      if (!message.interrupted && !message.stopped && !message.timedOut && !message.incomplete) {
        return json(res, 409, { error: "这一轮已经结束，不需要续跑" });
      }
      if (message.resumed) return json(res, 409, { error: "这一轮已经续跑过了" });
      const original = String(message.prompt ?? "").trim();
      if (!original) return json(res, 409, { error: "这条记录没存下原话，没法续跑" });

      const assistant =
        (project.assistants ?? []).find((item) => item.id === message.agentId) ??
        (project.assistants ?? []).find((item) => item.name === message.author) ?? {
          id: message.agentId || message.author,
          name: message.author,
          instanceId: message.instanceId || "demo",
          role: "协作助手",
        };
      const paused = message.interrupted || message.stopped;
      const reason = paused
        ? `被中断（${message.stopReason || "服务重启"}）`
        : message.timedOut
          ? "执行超时，没跑完"
          : "只说了打算，没有真正动手";
      const nextStep =
        message.incomplete && !paused && !message.timedOut
          ? "这次直接动手：需要读就用命令读，需要改就直接改，不要再只写计划。"
          : "已经完成的步骤不用重复，先把当前状态核对一遍再动手。";
      const resumeText =
        `继续上一轮没做完的事。原来的任务是：${original}\n\n` +
        `上一轮${reason}，请接着做完，不要从头重来；${nextStep}`;
      message.resumed = true;
      message.resumedAt = now();
      save();
      broadcast();
      scheduleRealReply(project.id, resumeText, assistant, { resumedFrom: message.id });
      return json(res, 202, { ok: true, runId: message.id });
    }

    // 某位 Agent 的工作进程：跨多轮聚合，回答「它到底干过什么」。
    const processMatch = pathname.match(/^\/api\/projects\/([^/]+)\/agents\/([^/]+)\/process$/);
    if (processMatch && req.method === "GET") {
      const project = findProject(processMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const key = decodeURIComponent(processMatch[2]);
      const assistants = project.assistants ?? [];
      const assistant = assistants.find((item) => item.id === key) ?? assistants.find((item) => item.name === key);
      if (!assistant) return json(res, 404, { error: "这个项目里没有这位 Agent" });
      const wanted = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.trunc(wanted), 50) : 20;
      const all = (project.messages ?? []).filter(
        (message) =>
          (message.kind === "run" || message.kind === "result") &&
          (message.agentId ? message.agentId === assistant.id : message.author === assistant.name),
      );
      const runs = all.slice(0, limit).map((message) => {
        const activities = Array.isArray(message.activities) && message.activities.length
          ? message.activities.slice(-40)
          : toolsToActivities(message.tools);
        return {
          id: message.id,
          kind: message.kind,
          at: message.at ?? null,
          title: message.title ?? "",
          status: message.interrupted
            ? "interrupted"
            : message.stopped
              ? "stopped"
              : message.timedOut
                ? "timedout"
                : message.incomplete
                  ? "incomplete"
                  : message.kind === "run"
                    ? "working"
                    : "done",
          text: String(message.text ?? "").slice(-600),
          stopReason: message.stopReason ?? "",
          minutes: message.minutes ?? "",
          usage: message.usage ?? null,
          activities,
          files: runDiffFiles(message),
        };
      });
      const totals = runs.reduce(
        (sum, run) => {
          sum.commands += run.activities.filter((item) => item.kind === "command").length;
          sum.reasonings += run.activities.filter((item) => item.kind === "reasoning").length;
          sum.files += run.files.length;
          sum.additions += run.files.reduce((n, file) => n + (file.additions ?? 0), 0);
          sum.deletions += run.files.reduce((n, file) => n + (file.deletions ?? 0), 0);
          return sum;
        },
        { runs: runs.length, commands: 0, reasonings: 0, files: 0, additions: 0, deletions: 0 },
      );
      return json(res, 200, {
        agent: {
          id: assistant.id,
          name: assistant.name,
          role: assistant.role ?? "",
          color: assistant.color ?? "",
          instanceId: assistant.instanceId ?? "",
        },
        totals,
        totalRuns: all.length,
        runs,
      });
    }

    // 工作区租约：同一时间谁在哪个目录里干活。界面上用来提前把冲突操作置灰。
    if (pathname === "/api/leases" && req.method === "GET") {
      return json(res, 200, { leases: workspaceLeases.list() });
    }

    // 用量与成本：全站汇总 / 单项目汇总。成本是估算，口径由 usage.mjs 负责。
    if (pathname === "/api/usage" && req.method === "GET") {
      const result = aggregateUsage(db.projects ?? [], usageRange(url));
      return json(res, 200, url.searchParams.get("format") === "text"
        ? { ...result, report: formatUsageReport(result) }
        : result);
    }

    const usageMatch = pathname.match(/^\/api\/projects\/([^/]+)\/usage$/);
    if (usageMatch && req.method === "GET") {
      const project = findProject(usageMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const result = aggregateUsage([project], usageRange(url));
      const body = { projectId: project.id, projectName: project.name, ...result };
      return json(res, 200, url.searchParams.get("format") === "text"
        ? { ...body, report: formatUsageReport(result) }
        : body);
    }

    // 运行列表：按项目读 runIndex + 消息，老数据没有 runIndex 也能列出来。
    const runsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/runs$/);
    if (runsMatch && req.method === "GET") {
      const project = findProject(runsMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const rootId = String(url.searchParams.get("rootId") ?? "").trim();
      const parentId = String(url.searchParams.get("parentId") ?? "").trim();
      const dispatchId = String(url.searchParams.get("dispatchId") ?? "").trim();
      const before = Number(url.searchParams.get("before"));
      const wanted = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.trunc(wanted), 200) : 50;
      const all = runSummaries(project).filter((run) => {
        if (rootId && run.rootRunId !== rootId) return false;
        if (parentId && run.parentRunId !== parentId) return false;
        if (dispatchId && run.dispatchId !== dispatchId) return false;
        if (Number.isFinite(before) && before > 0 && (run.startedAt ?? 0) >= before) return false;
        return true;
      });
      return json(res, 200, { runs: all.slice(0, limit), hasMore: all.length > limit });
    }

    // 单 run 事件分页：明细走 HTTP，SSE 只负责状态与用量摘要。
    const runEventsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/runs\/([^/]+)\/events$/);
    if (runEventsMatch && req.method === "GET") {
      const project = findProject(runEventsMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const runId = decodeURIComponent(runEventsMatch[2]);
      const record = runStore.get(runId);
      const message = (project.messages ?? []).find((item) => item.id === runId || item.runId === runId);
      if (!record && !message) return json(res, 404, { error: "没有这次运行" });
      const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0);
      const wanted = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.trunc(wanted), 200) : 50;
      const source = Array.isArray(record?.events) && record.events.length ? record.events : syntheticEventsFromMessage(message);
      const events = source.filter((event) => Number(event.seq ?? 0) > (Number.isFinite(afterSeq) ? afterSeq : 0));
      // 硬限制单页字节数：事件再多也不让一次响应撑爆内存/带宽。
      const page = [];
      let bytes = 0;
      for (const event of events.slice(0, limit)) {
        const size = JSON.stringify(event).length;
        if (page.length && bytes + size > RUN_EVENT_PAGE_BYTES) break;
        page.push(event);
        bytes += size;
      }
      return json(res, 200, {
        runId,
        events: page,
        bytes,
        nextSeq: page.at(-1)?.seq ?? (Number.isFinite(afterSeq) ? afterSeq : 0),
        hasMore: events.length > page.length,
        usage: record?.usage ?? message?.usage ?? null,
      });
    }

    // 派活组列表：只返回摘要，详细子运行走 /runs?dispatchId=。
    const dispatchesMatch = pathname.match(/^\/api\/projects\/([^/]+)\/dispatches$/);
    if (dispatchesMatch && req.method === "GET") {
      const project = findProject(dispatchesMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const before = Number(url.searchParams.get("before"));
      const wanted = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.trunc(wanted), 100) : 50;
      const all = [...(project.dispatches ?? [])]
        .filter((dispatch) => !(Number.isFinite(before) && before > 0 && (dispatch.at ?? 0) >= before))
        .sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
      return json(res, 200, { dispatches: all.slice(0, limit), hasMore: all.length > limit });
    }

    // 检查点：列出 / 手动打点 / 预览差异 / 回滚
    const checkpointMatch = pathname.match(/^\/api\/projects\/([^/]+)\/checkpoints(?:\/([^/]+))?(?:\/(diff|restore))?$/);
    if (checkpointMatch) {
      const project = findProject(checkpointMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const checkpointId = checkpointMatch[2];
      const op = checkpointMatch[3];

      if (!checkpointId && req.method === "GET") {
        const wanted = Number(url.searchParams.get("limit"));
        const limit = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.trunc(wanted), 200) : 50;
        // restorable 让界面能提前把「不可回滚」的点置灰；同一个目录只探测一次。
        const readyByDir = new Map();
        const list = (project.checkpoints ?? []).slice(0, limit).map((item) => {
          let dir = "";
          try {
            dir = checkpointWorkspace(project, item);
          } catch {
            dir = "";
          }
          if (dir && !readyByDir.has(dir)) readyByDir.set(dir, Boolean(workspaceRepo(dir)));
          return { ...item, restorable: Boolean(dir && readyByDir.get(dir)), leased: Boolean(dir && workspaceLeases.holder(dir)) };
        });
        return json(res, 200, { checkpoints: list });
      }

      if (!checkpointId && req.method === "POST") {
        const body = await readBody(req);
        const agentId = String(body.agentId ?? "");
        const dir = agentId && (project.parallel || repoModeForcesWorktree(project))
          ? agentWorktree(project.id, agentId)
          : workspaceFor(project.id);
        // 手动打点也要避开正在写的工作区：半截的文件会被拍进快照，
        // 还会和 Agent 自己的 git 命令抢 index.lock。
        const holder = workspaceLeases.holder(dir);
        if (holder) {
          return json(res, 409, {
            error: `${describeLease(holder)}正在这个工作区里干活，等这一轮结束再打检查点`,
            lease: holder,
          });
        }
        const checkpoint = recordCheckpoint(project, dir, {
          label: String(body.label ?? ""),
          agentId: agentId || null,
        });
        if (!checkpoint) return json(res, 409, { error: "这个工作区还不是 git 仓库，打不了检查点" });
        save();
        broadcast();
        return json(res, 201, { checkpoint: { ...checkpoint, restorable: true } });
      }

      const checkpoint = (project.checkpoints ?? []).find((item) => item.id === checkpointId);
      if (!checkpoint) return json(res, 404, { error: "没有这个检查点" });
      const dir = checkpointWorkspace(project, checkpoint);

      if (op === "diff" && req.method === "GET") {
        const info = workspaceRepo(dir);
        if (!info) return json(res, 200, emptyDiffPayload(project.id, "checkpoint", "这个目录还不是独立的 git 仓库，没有可对比的改动"));
        return json(res, 200, {
          projectId: project.id,
          scope: "checkpoint",
          checkpointId: checkpoint.id,
          head: info.head,
          ...collectDirDiff(dir, { baseRef: checkpoint.sha, includeUntracked: true }),
          generatedAt: now(),
        });
      }

      if (op === "restore" && req.method === "POST") {
        const body = await readBody(req);
        // 有人正在这个工作区里干活时不允许回滚：force 只表示「覆盖冲突文件」，
        // 不能拿来跨过正在跑的 Agent，否则它这一轮的改动和结论就都错位了。
        const holder = workspaceLeases.holder(dir);
        if (holder) {
          return json(res, 409, {
            error: `${describeLease(holder)}正在这个工作区里干活，等这一轮结束再回滚`,
            lease: holder,
          });
        }
        try {
          const result = restoreCheckpoint(dir, checkpoint.sha, { force: Boolean(body.force) });
          if (result.conflict.length) {
            return json(res, 409, {
              error: "有些文件在检查点之后又被改过，确认要覆盖再回滚",
              conflict: result.conflict,
            });
          }
          postMessage(project, {
            channel: "collab",
            author: "Arrow",
            role: "system",
            kind: "text",
            text: `已回滚到检查点「${checkpoint.label}」：恢复 ${result.restored.length} 个文件，清掉 ${result.removed.length} 个之后新增的文件。`,
          });
          save();
          broadcast();
          return json(res, 200, {
            ok: true,
            restored: result.restored,
            removed: result.removed,
            conflict: [],
            checkpoint: { ...checkpoint, restorable: true },
          });
        } catch (error) {
          return json(res, 409, { error: String(error.message ?? error).slice(0, 300) });
        }
      }

      return json(res, 404, { error: "没有这个操作" });
    }

    // 统一 diff 视图：一轮改动 / 当前工作区 / 某位 Agent 的 worktree / 分支对比
    const diffRoute = pathname.match(/^\/api\/projects\/([^/]+)\/diff$/);
    if (diffRoute && req.method === "GET") {
      const project = findProject(diffRoute[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const scope = String(url.searchParams.get("scope") ?? "working");
      try {
        if (scope === "turn") {
          const messageId = String(url.searchParams.get("messageId") ?? "");
          const message = (project.messages ?? []).find((item) => item.id === messageId);
          if (!message) return json(res, 404, { error: "没有这条记录" });
          return json(res, 200, buildTurnDiffPayload(project, message));
        }
        const agentId = String(url.searchParams.get("agent") ?? "");
        const fallbackAgent = agentId || (project.assistants ?? [])[0]?.id || "";
        const dir = scope === "worktree" || scope === "branch"
          ? agentWorktree(project.id, fallbackAgent || "agent")
          : repoModeForcesWorktree(project) && fallbackAgent
            ? agentWorktree(project.id, fallbackAgent)
            : workspaceFor(project.id);
        if (!dir) return json(res, 404, { error: "没有可对比的目录" });
        const info = gitInfo(dir);
        if (!info) return json(res, 200, emptyDiffPayload(project.id, scope, "这个目录还不是 git 仓库，没有可对比的改动"));
        const payload = collectDirDiff(dir, {
          baseRef: scope === "branch" ? (agentId ? `main...agent/${agentId}` : "HEAD") : "",
          includeWorking: scope !== "branch",
          includeUntracked: scope !== "branch",
        });
        return json(res, 200, {
          projectId: project.id,
          scope,
          agentId: agentId || null,
          head: info.head,
          ...payload,
          generatedAt: now(),
        });
      } catch (error) {
        return json(res, 409, { error: `读取差异失败：${String(error.stderr ?? error.message ?? error).slice(0, 300)}` });
      }
    }

    // 并行工作区：骨架路由。业务逻辑在 app/lib/worktrees.mjs，由 F1~F4 各填自己的函数。
    const worktreeMatch = pathname.match(/^\/api\/projects\/([^/]+)\/worktrees(?:\/([^/]+))?(?:\/(preview-merge|merge|discard|env))?$/);
    if (worktreeMatch) {
      const project = findProject(worktreeMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const agentId = worktreeMatch[2];
      const op = worktreeMatch[3];
      // 统一返回约定：pending → 501；带 error → 用 status（默认 409）；成功 → okStatus。
      // 允许功能函数返回 Promise（比如 F3 需要探测端口是否被占）。
      const reply = async (resultOrPromise, { okStatus = 200, persist = false } = {}) => {
        const result = await resultOrPromise;
        if (result?.pending) return json(res, 501, result);
        if (result?.error) return json(res, result.status ?? 409, result);
        if (persist) {
          save();
          broadcast();
        }
        return json(res, okStatus, result);
      };
      const fail = (error) => json(res, 409, { error: String(error.stderr ?? error.message ?? error).slice(0, 400) });

      if (!agentId && req.method === "GET") {
        return reply(worktreeService.listWorktrees(project));
      }

      if (agentId && !op && req.method === "POST") {
        try {
          const result = await worktreeService.ensureWorktree(project, agentId);
          if (result && !result.error) return reply({ ok: true, ...result }, { okStatus: 201, persist: true });
          return reply(result);
        } catch (error) {
          return fail(error);
        }
      }

      if (agentId && !op && req.method === "GET") {
        try {
          return reply(worktreeService.getWorktree(project, agentId));
        } catch (error) {
          return fail(error);
        }
      }

      if (agentId && !op && req.method === "DELETE") {
        try {
          return reply(worktreeService.gcWorktrees(project, agentId), { persist: true });
        } catch (error) {
          return fail(error);
        }
      }

      if (agentId && op === "preview-merge" && req.method === "POST") {
        try {
          return reply(worktreeService.previewMerge(project, agentId));
        } catch (error) {
          return fail(error);
        }
      }

      if (agentId && op === "env" && req.method === "GET") {
        try {
          return reply(worktreeService.worktreeEnv(project, agentId));
        } catch (error) {
          return fail(error);
        }
      }

      if (agentId && op === "merge" && req.method === "POST") {
        try {
          return reply(worktreeService.mergeWorktree(project, agentId), { persist: true });
        } catch (error) {
          return fail(error);
        }
      }

      if (agentId && op === "discard" && req.method === "POST") {
        try {
          return reply(worktreeService.discardWorktree(project, agentId), { persist: true });
        } catch (error) {
          return fail(error);
        }
      }

      return json(res, 404, { error: "没有这个操作" });
    }

    // 资产文件下载：只有真实落盘的文件才有 path。
    const fileDownload = pathname.match(/^\/api\/projects\/([^/]+)\/files\/([^/]+)\/download$/);
    if (fileDownload && req.method === "GET") {
      const project = findProject(fileDownload[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const file = (project.files ?? []).find((item) => item.id === fileDownload[2]);
      if (!file) return json(res, 404, { error: "没有这份资料" });
      if (file.key && file.storage && file.storage !== "local") {
        const got = await blobs.open(file.key);
        if (!got) return json(res, 404, { error: "文件已经不在了" });
        res.writeHead(200, {
          "Content-Type": file.mime || got.contentType || "application/octet-stream",
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          "Cache-Control": "no-store",
        });
        return got.stream.pipe(res);
      }
      if (!file.path) return json(res, 404, { error: "这是示例资料，没有真实文件" });
      const root = NodePath.resolve(workspaceFor(project.id));
      const target = NodePath.resolve(root, file.path);
      if (!target.startsWith(root + NodePath.sep) || !NodeFs.existsSync(target)) {
        return json(res, 404, { error: "文件已经不在了" });
      }
      res.writeHead(200, {
        "Content-Type": MIME[NodePath.extname(target)] ?? "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(NodePath.basename(target))}`,
        "Cache-Control": "no-store",
      });
      return NodeFs.createReadStream(target).pipe(res);
    }

    // 自动配置：生成/读取/调整/应用 blueprint。只写方案与勾选项，不自动安装执行器。
    const blueprintMatch = pathname.match(/^\/api\/projects\/([^/]+)\/agents\/blueprint(?:\/(apply))?$/);
    if (blueprintMatch) {
      const project = findProject(blueprintMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const me = personOf(req);
      const isApply = blueprintMatch[2] === "apply";
      if (!isApply && req.method === "GET") {
        const blueprint = project.agentBlueprint ?? null;
        return json(res, 200, {
          blueprint,
          stale: blueprint ? blueprintIsStale(project, blueprint) : false,
        });
      }
      if (!isAdmin(project, me.name)) return json(res, 403, { error: "只有组长或管理员能生成或应用 Agent 方案" });
      if (isApply && req.method === "POST") {
        const blueprint = project.agentBlueprint;
        if (!blueprint) return json(res, 404, { error: "还没有 Agent 方案，先生成一份" });
        const body = await readBody(req);
        if (blueprintIsStale(project, blueprint) && !body.force) {
          return json(res, 409, { error: "项目内容已经变化，方案过期了，请重新生成", stale: true });
        }
        try {
          const result = applyBlueprint(project, blueprint, body, me.name);
          save();
          broadcast();
          return json(res, 200, result);
        } catch (error) {
          return json(res, 500, { error: `应用方案失败：${String(error?.message ?? error).slice(0, 200)}` });
        }
      }
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body.includeDocText) {
          // 阶段 3 不读取资料正文；保留字段只为后续显式开关。
          body.source = body.source ?? "rule";
        }
        const blueprint = await generateBlueprint(project, body);
        return json(res, 200, { blueprint, stale: false });
      }
      if (req.method === "PATCH") {
        if (!project.agentBlueprint) return json(res, 404, { error: "还没有 Agent 方案，先生成一份" });
        const body = await readBody(req);
        let blueprint = mergeBlueprint(project.agentBlueprint, {
          ...(body.status ? { status: body.status } : {}),
          ...(Array.isArray(body.agentKeys) || Array.isArray(body.configKeys)
            ? {
                selection: {
                  agents: Array.isArray(body.agentKeys) ? body.agentKeys : project.agentBlueprint?.selection?.agents,
                  config: Array.isArray(body.configKeys) ? body.configKeys : project.agentBlueprint?.selection?.config,
                },
              }
            : {}),
          ...(Array.isArray(body.agents) ? { agents: body.agents } : {}),
        });
        blueprint = validateBlueprint(blueprint, { availableInstances: availableExecutors() });
        project.agentBlueprint = blueprint;
        save();
        broadcast();
        return json(res, 200, { blueprint });
      }
      return json(res, 405, { error: "不支持这个操作" });
    }

    const configApplyMatch = pathname.match(/^\/api\/projects\/([^/]+)\/config\/apply$/);
    if (configApplyMatch && req.method === "POST") {
      const project = findProject(configApplyMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const me = personOf(req);
      if (!isAdmin(project, me.name)) return json(res, 403, { error: "只有组长或管理员能批量应用配置" });
      const body = await readBody(req);
      const section = String(body.section ?? "");
      if (!BLUEPRINT_SECTIONS.includes(section)) return json(res, 400, { error: "没有这类配置" });
      const result = applyConfigItems(project, section, body.items);
      save();
      broadcast();
      return json(res, 200, result);
    }

    // 项目唯一仓库源：clone/link 后代码仓固定在 repo/（或关联目录），读写都在 lib/repos.mjs。
    const repoMatch = pathname.match(/^\/api\/projects\/([^/]+)\/repo(?:\/(clone|link|fetch|pull|push|pr|branches|unlink|credential))?$/);
    if (repoMatch) {
      const project = findProject(repoMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const me = personOf(req);
      const op = repoMatch[2] ?? "";
      const isMember = (project.members ?? []).some((item) => item.name === me.name) || isAdmin(project, me.name);
      const repoFail = (result) => json(res, result.status ?? 400, result);
      const auditRepo = (kind, extra = {}) =>
        recordAudit({ kind, projectId: project.id, by: me.name, ...extra }, { save: false });

      if (!op && req.method === "GET") return json(res, 200, repoService.status(project));

      if (op === "branches" && req.method === "GET") {
        const result = repoService.branches(project);
        return result.error ? repoFail(result) : json(res, 200, result);
      }

      // 只读地更新远端引用：成员可触发，不动工作区。
      if (op === "fetch" && req.method === "POST") {
        if (!isMember) return json(res, 403, { error: "只有项目成员能拉取远端引用" });
        const result = repoService.fetch(project);
        if (result.error) return repoFail(result);
        project.repo = normalizeRepoConfig({
          ...project.repo,
          lastFetchAt: result.lastFetchAt,
          head: result.head || project.repo?.head,
          remoteHead: result.remoteHead || project.repo?.remoteHead,
        });
        auditRepo("repo.fetch", { result: "ok" });
        save();
        broadcast();
        return json(res, 200, { ...result, repo: repoService.status(project) });
      }

      if (!isAdmin(project, me.name)) {
        return json(res, 403, { error: "只有组长或管理员能管理项目仓库" });
      }

      if (op === "credential") {
        if (req.method === "POST") {
          const body = await readBody(req);
          const token = String(body.token ?? "").trim();
          if (!token) return json(res, 400, { error: "先填访问令牌" });
          setRepoSecret(project.id, { token, username: String(body.username ?? "").trim(), at: now() });
          project.repo = normalizeRepoConfig({ ...project.repo, credentialRef: `repo:${project.id}` });
          auditRepo("repo.credential", { result: "saved" });
          save();
          broadcast();
          return json(res, 200, { ok: true, credentialReady: true });
        }
        if (req.method === "DELETE") {
          clearRepoSecret(project.id);
          project.repo = normalizeRepoConfig({ ...project.repo, credentialRef: "" });
          auditRepo("repo.credential", { result: "cleared" });
          save();
          broadcast();
          return json(res, 200, { ok: true, credentialReady: false });
        }
        return json(res, 405, { error: "不支持这个操作" });
      }

      if (op === "clone" && req.method === "POST") {
        const started = repoService.clone(project, await readBody(req));
        if (started.error) return repoFail(started);
        project.repo = started.repo;
        auditRepo("repo.clone", { url: started.repo.url, result: "started" });
        save();
        broadcast();
        // 克隆在后台跑，完成/失败都写回 project.repo 并推给前端。
        started.run.then((outcome) => {
          project.repo = outcome.repo;
          recordAudit({
            kind: "repo.clone",
            projectId: project.id,
            by: me.name,
            url: project.repo?.url ?? "",
            result: outcome.ok ? "ok" : "failed",
          });
          save();
          broadcast();
        });
        return json(res, 202, { ok: true, taskId: started.taskId, repo: repoService.status(project) });
      }

      if (op === "link" && req.method === "POST") {
        const result = repoService.link(project, await readBody(req));
        if (result.error) return repoFail(result);
        project.repo = result.repo;
        auditRepo("repo.link", { url: result.repo.url, result: "ok" });
        save();
        broadcast();
        return json(res, 200, { ok: true, repo: repoService.status(project) });
      }

      if (op === "pull" && req.method === "POST") {
        const result = repoService.pull(project);
        if (result.error) return repoFail(result);
        project.repo = normalizeRepoConfig({
          ...project.repo,
          head: result.head || project.repo?.head,
          remoteHead: result.remoteHead || project.repo?.remoteHead,
          lastFetchAt: result.lastFetchAt,
          ahead: 0,
          behind: 0,
        });
        auditRepo("repo.pull", { branch: result.baseBranch, result: "ok" });
        save();
        broadcast();
        return json(res, 200, { ...result, repo: repoService.status(project) });
      }

      if (op === "push" && req.method === "POST") {
        const result = repoService.push(project, await readBody(req));
        if (result.error) return repoFail(result);
        project.repo = normalizeRepoConfig({ ...project.repo, head: result.head || project.repo?.head });
        auditRepo("repo.push", { branch: result.branch, result: "ok" });
        save();
        broadcast();
        return json(res, 200, { ...result, repo: repoService.status(project) });
      }

      if (op === "pr" && req.method === "POST") {
        const body = await readBody(req);
        const result = await repoService.createPullRequest(project, body);
        if (result.error) return repoFail(result);
        auditRepo("repo.pr", { branch: String(body.branch ?? ""), result: result.ok ? "ok" : "unavailable" });
        save();
        broadcast();
        return json(res, 200, result);
      }

      if ((!op || op === "unlink") && req.method === "DELETE") {
        const result = repoService.unlink(project);
        project.repo = result.repo;
        auditRepo("repo.unlink", { result: "ok" });
        save();
        broadcast();
        return json(res, 200, { ok: true, repo: repoService.status(project) });
      }

      return json(res, 404, { error: "没有这个操作" });
    }

    const rest = pathname.match(/^\/api\/projects\/([^/]+)(?:\/([a-z-]+)(?:\/([^/]+))?)?$/);
    if (rest) {
      const project = findProject(rest[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const action = rest[2];

      if (!action && req.method === "GET") return json(res, 200, { project });

      if (action === "parallel" && req.method === "POST") {
        const body = await readBody(req);
        project.parallel = Boolean(body.enabled);
        if (project.parallel) {
          try {
            ensureProjectRepo(project.id);
            for (const agent of project.assistants ?? []) agentWorktree(project.id, agent.id);
          } catch (error) {
            project.parallel = false;
            return json(res, 500, { error: `没能建并行工作区：${String(error.message ?? error).slice(0, 200)}` });
          }
        }
        save();
        broadcast();
        return json(res, 200, { enabled: project.parallel });
      }

      // 仅调试模式：手动模拟一条 Agent 回话，用来验证 @ 接力关系。
      if (action === "debug" && rest[3] === "agent-reply" && req.method === "POST" && process.env.DEBUG_LOGIN) {
        const body = await readBody(req);
        const msg = postMessage(project, {
          channel: "collab",
          author: String(body.author ?? "模拟助手"),
          role: "assistant",
          kind: "result",
          text: String(body.text ?? ""),
          ...(body.handoffDepth !== undefined ? { handoffDepth: Number(body.handoffDepth) } : {}),
          ...(Array.isArray(body.handoffChain) ? { handoffChain: body.handoffChain.map(String) } : {}),
        });
        return json(res, 200, { ok: true, id: msg.id });
      }

      // 更早消息分页：before=<messageId> 往前取一页，避免整包重拉。
      if (action === "messages" && req.method === "GET") {
        const before = String(url.searchParams.get("before") ?? "");
        const wanted = Number(url.searchParams.get("limit"));
        const limit = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.max(Math.trunc(wanted), 10), 200) : 60;
        const all = project.messages ?? [];
        const cut = before ? all.findIndex((m) => m.id === before) : all.length;
        const end = cut < 0 ? 0 : cut;
        const start = Math.max(0, end - limit);
        return json(res, 200, { messages: all.slice(start, end), hasMore: start > 0 });
      }

      if (action === "messages" && req.method === "POST") {
        const body = await readBody(req);
        const text = String(body.text ?? "").trim();
        if (!text) return json(res, 400, { error: "说点什么再发" });
        const channel = body.channel === "team" ? "team" : "collab";
        const assistants = project.assistants ?? [];
        const humans = (project.members ?? []).map((m) => ({ ...m, kind: "human" }));
        const agentTargets = channel === "team"
          ? [{ ...TEAM_ASSISTANT, kind: "agent", platform: true }]
          : assistants.map((a) => ({ ...a, kind: "agent" }));
        const mentions = parseMentions(text, [...humans, ...agentTargets]);
        const agentMentions = mentions.filter((m) => m.kind === "agent");
        const humanMentions = mentions.filter((m) => m.kind === "human");
        const primary = assistants.find((a) => a.primary) ?? null;
        const mentionsPrimary = Boolean(primary && agentMentions.some((a) => a.id === primary.id));
        const author = personOf(req).name || String(body.author ?? "我");
        const message = postMessage(project, {
          channel,
          author,
          role: "human",
          kind: "text",
          text,
          mentions: mentions.map((m) => ({ id: m.id, name: m.name, kind: m.kind })),
          seenBy: [author],
        });

        // 按人分流：只提醒真正被 @ 到的人，别人收不到这条事件。
        const notifyNames = humanMentions.map((m) => m.name).filter((name) => name !== author);
        if (notifyNames.length) {
          pushTo(notifyNames, {
            kind: "mention",
            projectId: project.id,
            projectName: project.name,
            channel,
            author,
            text: text.slice(0, 160),
            messageId: message.id,
          });
        }
        if (channel === "collab") {
          const agentNotify = agentMentions.map((m) => m.name).filter((name) => name !== author);
          if (agentNotify.length) {
            pushTo(agentNotify, {
              kind: "mention-agent",
              projectId: project.id,
              projectName: project.name,
              author,
              text: text.slice(0, 160),
            });
          }
        }

        if (channel === "team") {
          // 团队群只给真人沟通；只有 @团队助手 才会让它出面。
          if (agentMentions.some((m) => m.id === TEAM_ASSISTANT.id)) {
            scheduleTeamAssistantReply(project.id, text);
          }
        } else if (mentionsPrimary && primary) {
          const others = assistants.filter((a) => a.id !== primary.id);
          if (!others.length) {
            // 项目里只有主 Agent 一位，没人可派，自己做完就行。
            scheduleRealReply(project.id, text, primary, { viaMention: true });
          } else {
            scheduleRealReply(project.id, dispatchPrompt(text, primary, others), primary, {
              viaMention: true,
              expectDispatch: true,
              leaseLabel: text,
            });
          }
        } else if (agentMentions.length === 1) {
          scheduleRealReply(project.id, text, agentMentions[0], { viaMention: true });
        } else if (agentMentions.length > 1) {
          const dispatch = newDispatch(project, {
            rootRunId: message.id,
            parentRunId: null,
            byAgentName: author,
            source: "multi_mention",
            at: now(),
          });
          message.childDispatchId = dispatch.id;
          postMessage(project, {
            channel: "collab",
            author: "Arrow",
            role: "system",
            kind: "text",
            text: `这条同时派给了 ${agentMentions.map((a) => a.name).join("、")}，各自做各自那份。`,
          });
          for (const target of agentMentions) {
            addDispatchTask(dispatch, {
              agentId: target.id,
              agentName: target.name,
              task: text.slice(0, 500),
            });
            scheduleRealReply(project.id, text, target, {
              viaMention: true,
              rootRunId: message.id,
              dispatchId: dispatch.id,
            });
          }
        } else if (humanMentions.length) {
          // 只 @ 了人：这就是一句通知，不触发任何 Agent。
        } else {
          const target = body.assistantId ? assistants.find((a) => a.id === body.assistantId) : null;
          if (target) scheduleRealReply(project.id, text, target);
          else scheduleAssistantReply(project.id, text);
        }
        return json(res, 201, { message, mentions: message.mentions });
      }

      // Agent 之间交接与互审：由用户点按发起，服务端把上下文打包给接手方。
      if (action === "handoff" && req.method === "POST") {
        const body = await readBody(req);
        const mode = body.mode === "review" ? "review" : "handoff";
        const rawTo = String(body.toId ?? "");
        const memberName = rawTo.startsWith("member:") ? rawTo.slice(7) : "";
        const to = memberName ? null : project.assistants.find((a) => a.id === rawTo);
        if (!to && !memberName) return json(res, 400, { error: "先选一位接手的人或 Agent" });
        const toName = to?.name ?? memberName;
        const from = project.assistants.find((a) => a.id === body.fromId) ?? null;
        const fromName = from?.name ?? (String(body.fromName ?? "").trim() || "上一位");
        const source = body.sourceMessageId
          ? project.messages.find((m) => m.id === body.sourceMessageId)
          : null;
        const note = String(body.note ?? "").trim();
        const brief = String(source?.text ?? "").trim().slice(0, 1500);
        const headline = mode === "review" ? `复核 ${fromName} 的产出` : `交给 ${toName} 接着做`;

        // 协作群里靠 @ 派活：消息里必须带 @名字，人和 Agent 一样。
        postMessage(project, {
          channel: "collab",
          author: "Arrow",
          role: "system",
          kind: "text",
          text: `@${toName} ${headline}${note ? `：${note}` : ""}`,
        });

        if (from) {
          from.note = mode === "review" ? `等${toName}复核` : `已交给${toName}`;
        }

        if (!to) {
          // 交给真人：只发 @ 消息，不派给 Agent。
          save();
          broadcast();
          return json(res, 201, { ok: true, mode, target: "member" });
        }

        to.note = mode === "review" ? `正在复核${fromName}` : `接手${fromName}的活`;

        const prompt = mode === "review"
          ? [
              `${fromName} 交了一份产出，请你复核。`,
              brief ? `产出内容：\n${brief}` : "",
              note ? `复核重点：${note}` : "",
              "请逐条指出问题（哪一处、为什么是问题、怎么改）；没有问题就直接说通过。不要重写整份。",
            ].filter(Boolean).join("\n\n")
          : [
              `${fromName} 把这件事交给你继续。`,
              note ? `交接说明：${note}` : "",
              brief ? `上一位的产出：\n${brief}` : "",
              "接着往下做，做完说清楚你改了什么、还差什么。",
            ].filter(Boolean).join("\n\n");

        save();
        broadcast();
        const dispatch = newDispatch(project, {
          rootRunId: source?.rootRunId ?? source?.runId ?? source?.id ?? null,
          parentRunId: source?.runId ?? null,
          byAgentId: from?.id,
          byAgentName: fromName,
          source: "manual_handoff",
          at: now(),
        });
        addDispatchTask(dispatch, { agentId: to.id, agentName: to.name, task: prompt });
        scheduleRealReply(project.id, prompt, to, {
          parentRunId: source?.runId ?? null,
          rootRunId: source?.rootRunId ?? source?.runId ?? source?.id ?? null,
          dispatchId: dispatch.id,
        });
        return json(res, 201, { ok: true, mode });
      }

      if (action === "tasks" && req.method === "POST") {
        const body = await readBody(req);
        const title = String(body.title ?? "").trim();
        if (!title) return json(res, 400, { error: "写一句要做的事" });
        const owner = String(body.owner ?? "我").trim() || "我";
        const task = addTask(project, title, owner, "todo");
        task.due = String(body.due ?? "").trim();
        task.source = String(body.source ?? "我派的").trim() || "我派的";
        task.kind = (project.assistants ?? []).some((a) => a.name === owner) ? "agent" : "human";
        task.note = String(body.note ?? "").trim();
        task.updatedAt = now();
        save();
        broadcast();
        return json(res, 201, { task });
      }

      // 公告：给成员看的，不是给 Agent 的留言；只有组长/管理员能发。
      if (action === "announcements" && req.method === "POST") {
        const body = await readBody(req);
        if (body.readId) {
          const announcement = (project.announcements ?? []).find((a) => a.id === body.readId);
          if (!announcement) return json(res, 404, { error: "没有这条公告" });
          const reader = personOf(req).name ?? "我";
          announcement.readBy = Array.isArray(announcement.readBy) ? announcement.readBy : [];
          if (!announcement.readBy.includes(reader)) announcement.readBy.push(reader);
          save();
          broadcast();
          return json(res, 200, { announcement });
        }
        if (!isAdmin(project, personOf(req).name)) return json(res, 403, { error: "只有组长或管理员能发公告" });
        const title = String(body.title ?? "").trim();
        const text = String(body.text ?? "").trim();
        if (!title || !text) return json(res, 400, { error: "标题和内容都写上" });
        const author = personOf(req).name || "我";
        const announcement = {
          id: uid("an"),
          author,
          title,
          text,
          at: now(),
          readBy: [author],
        };
        project.announcements = Array.isArray(project.announcements) ? project.announcements : [];
        project.announcements.unshift(announcement);
        save();
        broadcast();
        return json(res, 201, { announcement });
      }

      // 个人计划：只列给自己的事，别人看得到进度。
      if (action === "plan" && req.method === "POST") {
        const body = await readBody(req);
        const title = String(body.title ?? "").trim();
        if (!title) return json(res, 400, { error: "写一句计划" });
        const item = {
          id: uid("pl"),
          title,
          owner: personOf(req).name || "我",
          state: "todo",
          at: now(),
        };
        project.plan = Array.isArray(project.plan) ? project.plan : [];
        project.plan.unshift(item);
        save();
        broadcast();
        return json(res, 201, { item });
      }

      // 真实上传：文件二进制放 body，文件名/文件夹放请求头，落到工作区 assets/<文件夹>。
      if (action === "files" && rest[3] === "upload" && req.method === "POST") {
        const me = personOf(req);
        let name = "未命名";
        let folder = "未分类";
        try {
          name = safeFileName(decodeURIComponent(String(req.headers["x-file-name"] ?? "")), "未命名");
          folder = safeFileName(decodeURIComponent(String(req.headers["x-file-folder"] ?? "")), "未分类");
        } catch {
          return json(res, 400, { error: "文件名编码不对" });
        }
        const buffer = await readRawBody(req);
        if (!buffer.length) return json(res, 400, { error: "文件是空的" });
        const ext = NodePath.extname(name);
        const base = NodePath.basename(name, ext);
        let filename = name;
        let file = null;

        if (blobs.mode === "local") {
          const dir = projectAssetDir(project.id, folder);
          let index = 1;
          while (NodeFs.existsSync(NodePath.join(dir, filename))) {
            filename = `${base} (${index})${ext}`;
            index += 1;
          }
          const target = NodePath.join(dir, filename);
          NodeFs.writeFileSync(target, buffer);
          file = addAssetRecord(project, {
            name: filename,
            folder,
            by: me.name,
            size: humanSize(buffer.length),
            path: NodePath.relative(workspaceFor(project.id), target).split(NodePath.sep).join("/"),
          });
        } else {
          // Supabase Storage 只收 ASCII key：中文文件夹/文件名换成短码，显示名仍用原名。
          const asciiPart = (value, prefix) => {
            const cleaned = String(value ?? "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
            return cleaned || `${prefix}-${Buffer.from(String(value ?? "")).toString("hex").slice(0, 10)}`;
          };
          const asciiExt = /^\.[A-Za-z0-9]+$/.test(ext) ? ext : "";
          const objectKey = `${project.id}/assets/${asciiPart(folder, "folder")}/${asciiPart(base, "file")}-${Date.now().toString(36)}${asciiExt}`;
          try {
            const stored = await blobs.put(objectKey, buffer, req.headers["content-type"]);
            file = addAssetRecord(project, {
              name,
              folder,
              by: me.name,
              size: humanSize(buffer.length),
              key: stored.key,
              storage: blobs.mode,
            });
          } catch (error) {
            return json(res, 502, { error: String(error?.message ?? "上传失败").slice(0, 200) });
          }
        }
        if (file) {
          file.bytes = buffer.length;
          file.mime = String(req.headers["content-type"] ?? "");
        }
        save();
        broadcast();
        return json(res, 201, { file });
      }

      if (action === "folders" && req.method === "POST") {
        const body = await readBody(req);
        const name = safeFileName(body.name, "");
        if (!name) return json(res, 400, { error: "写上文件夹名" });
        project.assetFolders = Array.isArray(project.assetFolders) && project.assetFolders.length
          ? project.assetFolders
          : ["未分类"];
        if (!project.assetFolders.includes(name)) project.assetFolders.push(name);
        save();
        broadcast();
        return json(res, 201, { name });
      }

      if (action === "files" && rest[3] && req.method === "DELETE") {
        const index = (project.files ?? []).findIndex((item) => item.id === rest[3]);
        if (index < 0) return json(res, 404, { error: "没有这份资料" });
        const [file] = project.files.splice(index, 1);
        if (file.key && file.storage && file.storage !== "local") {
          try {
            await blobs.remove(file.key);
          } catch {
            /* 删不掉就先留着，下次清理 */
          }
        }
        if (file.path) {
          const root = NodePath.resolve(workspaceFor(project.id));
          const target = NodePath.resolve(root, file.path);
          if (target.startsWith(root + NodePath.sep)) {
            try {
              NodeFs.rmSync(target, { force: true });
            } catch {
              /* 文件可能已经被手动删了 */
            }
          }
        }
        save();
        broadcast();
        return json(res, 200, { ok: true });
      }

      if (action === "files" && req.method === "POST") {
        const body = await readBody(req);
        const name = String(body.name ?? "").trim();
        if (!name) return json(res, 400, { error: "写上资料名" });
        const file = { id: uid("f"), name, by: "我", at: now(), size: String(body.size ?? "本地文件") };
        project.files.unshift(file);
        save();
        broadcast();
        return json(res, 201, { file });
      }

      // 远端 Agent 接入码：按「人」签发，Agent 连上来时主人由服务端决定，不靠自报。
      if (action === "agents" && rest[3] === "pair" && req.method === "POST") {
        const me = personOf(req);
        if (!isAdmin(project, me.name)) return json(res, 403, { error: "只有组长或管理员能签发 Agent 接入码" });
        const body = await readBody(req);
        const owner = String(body.owner ?? "").trim();
        if (!(project.members ?? []).some((member) => member.name === owner)) {
          return json(res, 400, { error: "这个人还不在项目成员里，先把他加进来" });
        }
        project.agentPairs = Array.isArray(project.agentPairs) ? project.agentPairs : [];
        project.agentPairs = project.agentPairs.filter((pair) => pair.owner !== owner);
        const code = randomBytes(3).toString("hex").toUpperCase();
        project.agentPairs.push({ code, owner, at: now(), by: me.name });
        save();
        return json(res, 201, { code, owner, projectId: project.id });
      }

      if (action === "agents" && rest[3] === "pair" && req.method === "DELETE") {
        const me = personOf(req);
        if (!isAdmin(project, me.name)) return json(res, 403, { error: "只有组长或管理员能撤销" });
        const code = String(url.searchParams.get("code") ?? "").toUpperCase();
        if (!code) return json(res, 400, { error: "没给接入码" });
        project.agentPairs = (project.agentPairs ?? []).filter((pair) => pair.code !== code);
        save();
        return json(res, 200, { ok: true });
      }

      if (action === "assistants" && req.method === "POST") {
        const body = await readBody(req);
        const outcome = attachAssistant(project, { ...body, owner: personOf(req).name });
        if (outcome.error) return json(res, outcome.status ?? 400, { error: outcome.error });
        save();
        broadcast();
        return json(res, outcome.duplicate ? 200 : 201, outcome.duplicate ? { assistant: outcome.assistant, duplicate: true } : { assistant: outcome.assistant });
      }

      const assistantMatch = rest[3];
      if (action === "assistants" && assistantMatch && req.method === "DELETE") {
        const index = project.assistants.findIndex((a) => a.id === assistantMatch);
        if (index < 0) return json(res, 404, { error: "没找到这位助手" });
        project.assistants.splice(index, 1);
        save();
        broadcast();
        return json(res, 200, { ok: true });
      }

      if (action === "answers" && req.method === "POST") {
        const body = await readBody(req);
        const message = project.messages.find((m) => m.id === body.messageId);
        if (!message || message.kind !== "question") return json(res, 404, { error: "没找到这个问题" });
        if (message.answer) return json(res, 409, { error: "这个问题已经回答过了" });
        const text = String(body.text ?? "").trim();
        const option = (message.options ?? []).find((o) => o.id === body.optionId);
        if (!option && !(body.optionId === "custom" && text)) {
          return json(res, 400, { error: "没有这个选项" });
        }
        applyAnswer(project, message, option ?? { id: "custom", label: "自定义回话" }, text);
        return json(res, 200, { ok: true });
      }

      if (action === "config" && req.method === "POST") {
        const body = await readBody(req);
        const section = String(body.section ?? "");
        if (!CONFIG_SECTIONS.includes(section)) return json(res, 400, { error: "没有这类配置" });
        const label = String(body.label ?? "").trim();
        if (!label) return json(res, 400, { error: "先写上名称" });
        project.config = normalizeConfig(project.config);
        const item = {
          id: uid("cfg"),
          label,
          detail: String(body.detail ?? "").trim(),
          enabled: true,
        };
        if (section === "mcp") {
          // MCP 服务靠启动命令跑起来，没有命令留着也没有意义。
          const command = String(body.command ?? "").trim();
          if (!command) return json(res, 400, { error: "MCP 服务要写启动命令" });
          item.command = command;
        }
        project.config[section].push(item);
        save();
        broadcast();
        return json(res, 201, { item });
      }

      if (action === "config" && req.method === "DELETE") {
        const body = await readBody(req);
        const section = String(body.section ?? "");
        if (!CONFIG_SECTIONS.includes(section)) return json(res, 400, { error: "没有这类配置" });
        const list = project.config?.[section] ?? [];
        const index = list.findIndex((item) => item.id === body.itemId);
        if (index < 0) return json(res, 404, { error: "没找到这项配置" });
        list.splice(index, 1);
        save();
        broadcast();
        return json(res, 200, { ok: true });
      }

      if (action === "config" && req.method === "PATCH") {
        const body = await readBody(req);
        const section = String(body.section ?? "");
        if (!CONFIG_SECTIONS.includes(section)) return json(res, 400, { error: "没有这类配置" });
        const item = (project.config?.[section] ?? []).find((row) => row.id === body.itemId);
        if (!item) return json(res, 404, { error: "没找到这项配置" });
        if (typeof body.enabled === "boolean") item.enabled = body.enabled;
        save();
        broadcast();
        return json(res, 200, { item });
      }

      if (action === "settings" && req.method === "PATCH") {
        const body = await readBody(req);
        if (typeof body.askBeforeRun === "boolean") project.askBeforeRun = body.askBeforeRun;
        save();
        broadcast();
        return json(res, 200, { ok: true });
      }
    }

    const messageMatch = pathname.match(/^\/api\/projects\/([^/]+)\/messages\/([^/]+)\/(stop|revert|resend)$/);
    if (messageMatch && req.method === "POST") {
      const project = findProject(messageMatch[1]);
      if (!project) return json(res, 404, { error: "没有这个项目" });
      const outcome =
        messageMatch[3] === "stop"
          ? { ok: stopRun(project, messageMatch[2]) }
          : messageMatch[3] === "resend"
            ? { ok: resendRun(project, messageMatch[2]) }
            : revertResult(project, messageMatch[2]);
      if (!outcome.ok) {
        return json(res, outcome.status ?? 400, {
          error: outcome.error ?? "这一步现在不能这样改",
          ...(outcome.conflict ? { conflict: outcome.conflict } : {}),
          ...(outcome.lease ? { lease: outcome.lease } : {}),
        });
      }
      save();
      broadcast();
      return json(res, 200, {
        ok: true,
        ...(outcome.restored ? { restored: outcome.restored } : {}),
        ...(outcome.removed ? { removed: outcome.removed } : {}),
      });
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && req.method === "PATCH") {
      const body = await readBody(req);
      for (const project of db.projects) {
        const task = project.tasks.find((t) => t.id === taskMatch[1]);
        if (!task) continue;
        // 只有负责人能勾完成/取消：别人（包括组长）替他勾，等于替别人交作业。
        if ((typeof body.done === "boolean" || typeof body.state === "string") && task.owner !== personOf(req).name) {
          return json(res, 403, { error: `这活是派给 ${task.owner} 的，得 ${task.owner} 自己勾。` });
        }
        if (typeof body.done === "boolean") task.state = body.done ? "done" : "todo";
        if (typeof body.archived === "boolean") task.archived = body.archived;
        if (typeof body.state === "string" && ["todo", "running", "done"].includes(body.state)) task.state = body.state;
        if (typeof body.owner === "string" && body.owner.trim()) {
          task.owner = body.owner.trim();
          task.kind = (project.assistants ?? []).some((a) => a.name === task.owner) ? "agent" : "human";
        }
        if (typeof body.due === "string") task.due = body.due.trim();
        if (typeof body.source === "string" && body.source.trim()) task.source = body.source.trim();
        task.updatedAt = now();
        save();
        broadcast();
        return json(res, 200, { task });
      }
      return json(res, 404, { error: "没找到这件事" });
    }

    const planMatch = pathname.match(/^\/api\/plan\/([^/]+)$/);
    if (planMatch && req.method === "PATCH") {
      const body = await readBody(req);
      for (const project of db.projects) {
        const item = (project.plan ?? []).find((row) => row.id === planMatch[1]);
        if (!item) continue;
        // 计划是自己的清单：别人不能勾，也看不到明细。
        if (item.owner !== personOf(req).name) {
          return json(res, 403, { error: "这是别人的计划，只有本人能改。" });
        }
        if (typeof body.done === "boolean") item.state = body.done ? "done" : "todo";
        if (typeof body.archived === "boolean") item.archived = body.archived;
        if (typeof body.title === "string" && body.title.trim()) item.title = body.title.trim();
        item.updatedAt = now();
        save();
        broadcast();
        return json(res, 200, { item });
      }
      return json(res, 404, { error: "没找到这条计划" });
    }

    // 自定义 OpenAI 兼容模型：存本机、可测试、可被 Agent 选用。
    // 团队助手用哪个模型：团队级设置，谁 @ 它都走这一个。
    if (pathname === "/api/settings/team" && req.method === "GET") {
      return json(res, 200, {
        providerId: db.settings?.teamModelProviderId ?? "",
        providers: customModelList()
          .filter((item) => item && item.baseUrl && item.model)
          .map((item) => ({ id: item.id, name: item.name, model: item.model, hasKey: Boolean(item.apiKey) })),
      });
    }

    if (pathname === "/api/settings/team" && req.method === "POST") {
      const body = await readBody(req);
      const providerId = String(body.providerId ?? "").trim();
      if (providerId && !customModelList().some((item) => item.id === providerId)) {
        return json(res, 400, { error: "没有这个模型" });
      }
      db.settings = { ...(db.settings ?? {}), teamModelProviderId: providerId };
      save();
      broadcast();
      return json(res, 200, { ok: true, providerId });
    }

    if (pathname === "/api/settings/custom-models" && req.method === "GET") {
      return json(res, 200, { items: customModelList().map(customModelView) });
    }

    if (pathname === "/api/settings/custom-models" && req.method === "POST") {
      const body = await readBody(req);
      const existing = body.id ? customModel(String(body.id)) : null;
      if (body.id && !existing) return json(res, 404, { error: "没找到这个模型" });
      const name = String(body.name ?? "").trim() || "自定义模型";
      const baseUrl = String(body.baseUrl ?? "").trim();
      const model = String(body.model ?? "").trim();
      if (!/^https?:\/\//i.test(baseUrl)) return json(res, 400, { error: "接口地址要以 http:// 或 https:// 开头" });
      if (!model) return json(res, 400, { error: "先填模型名称" });
      const rawKey = body.apiKey === undefined ? "" : String(body.apiKey).trim();
      const apiKey = rawKey || existing?.apiKey || "";
      const advanced = body.advanced && typeof body.advanced === "object" ? {
        tools: Boolean(body.advanced.tools),
        image: Boolean(body.advanced.image),
        thinking: Boolean(body.advanced.thinking),
        protocol: Boolean(body.advanced.protocol),
        responses: Boolean(body.advanced.responses),
      } : {};
      const nowText = now();
      const provider = {
        id: existing?.id ?? `cm_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
        name,
        provider: String(body.provider ?? existing?.provider ?? "custom").slice(0, 40),
        baseUrl,
        apiKey,
        model,
        advanced,
        inputLimit: String(body.inputLimit ?? existing?.inputLimit ?? ""),
        outputLimit: String(body.outputLimit ?? existing?.outputLimit ?? ""),
        createdAt: existing?.createdAt ?? nowText,
        updatedAt: nowText,
      };
      db.customModels = existing
        ? customModelList().map((item) => (item.id === provider.id ? provider : item))
        : [...customModelList(), provider];
      save();
      broadcast();
      return json(res, 200, { ok: true, item: customModelView(provider) });
    }

    if (pathname === "/api/settings/custom-models/test" && req.method === "POST") {
      const body = await readBody(req);
      const stored = body.id ? customModel(String(body.id)) : null;
      const baseUrl = String(body.baseUrl ?? stored?.baseUrl ?? "").trim();
      const apiKey = String(body.apiKey ?? "").trim() || stored?.apiKey || "";
      const model = String(body.model ?? stored?.model ?? "").trim();
      if (!/^https?:\/\//i.test(baseUrl)) return json(res, 200, { ok: false, message: "接口地址要以 http:// 或 https:// 开头" });
      if (!model) return json(res, 200, { ok: false, message: "先填模型名称" });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      const started = Date.now();
      try {
        const response = await fetch(chatEndpoint(baseUrl), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "请只回复 ok" }],
            max_tokens: 16,
            stream: false,
          }),
          signal: controller.signal,
        });
        const raw = await response.text();
        let data = null;
        try { data = JSON.parse(raw); } catch { /* 非 JSON */ }
        const latency = Date.now() - started;
        if (!response.ok) {
          return json(res, 200, {
            ok: false, latency, status: response.status,
            message: String(data?.error?.message ?? data?.message ?? raw.slice(0, 240) ?? `HTTP ${response.status}`),
          });
        }
        return json(res, 200, { ok: true, latency, status: response.status, message: "连接成功" });
      } catch (error) {
        return json(res, 200, {
          ok: false,
          latency: Date.now() - started,
          message: error?.name === "AbortError" ? "连接超时（15 秒）" : String(error?.message ?? error),
        });
      } finally {
        clearTimeout(timer);
      }
    }

    if (pathname.startsWith("/api/settings/custom-models/") && req.method === "DELETE") {
      const id = pathname.split("/").pop();
      const provider = customModel(id);
      if (!provider) return json(res, 404, { error: "没找到这个模型" });
      db.customModels = customModelList().filter((item) => item.id !== id);
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }

    // 存储：缓存目录、工作区路径、磁盘占用。
    if (pathname === "/api/settings/storage" && req.method === "GET") {
      let disk = null;
      try {
        const stats = NodeFs.statfsSync(DATA_DIR);
        const total = stats.bsize * stats.blocks;
        const free = stats.bsize * stats.bavail;
        disk = { total, free, used: total - free };
      } catch {
        /* 某些平台不支持 statfs */
      }
      return json(res, 200, {
        cacheDir: DATA_DIR,
        workspaceDir: workspaceRoot(),
        defaultWorkspaceDir: WORKSPACE_DIR,
        dbFile: DB_FILE,
        disk,
        platform: process.platform,
      });
    }

    if (pathname === "/api/settings/storage/open" && req.method === "POST") {
      const body = await readBody(req);
      const target = body.which === "workspace" ? workspaceRoot() : DATA_DIR;
      NodeFs.mkdirSync(target, { recursive: true });
      const opener = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
      try {
        NodeChildProcess.spawn(opener, [target], { detached: true, stdio: "ignore", windowsHide: true }).unref();
      } catch (error) {
        return json(res, 500, { error: error?.message ?? "打不开目录" });
      }
      return json(res, 200, { ok: true, path: target });
    }

    if (pathname === "/api/settings/storage/workspace" && req.method === "POST") {
      const body = await readBody(req);
      const raw = String(body.path ?? "").trim();
      if (!raw) return json(res, 400, { error: "先填一个目录" });
      const target = NodePath.resolve(raw);
      try {
        NodeFs.mkdirSync(target, { recursive: true });
      } catch (error) {
        return json(res, 400, { error: `这个目录不可写：${error?.message ?? error}` });
      }
      db.settings = { ...(db.settings ?? {}), workspaceDir: target };
      save();
      broadcast();
      return json(res, 200, { ok: true, workspaceDir: target });
    }

    // 模型跟着助手/Agent 走，不再是一个全局开关。
    // ?refresh=1 是「重新检测」按钮来的：重探一次 CLI 的真实清单 + 现读 models.json，
    // 别让页面拿着打开时的旧数据。
    if (pathname === "/api/settings/models" && req.method === "GET") {
      const force = ["1", "true", "yes"].includes(String(url.searchParams.get("refresh") ?? "").toLowerCase());
      if (force) refreshCodebuddyModels(true);
      return json(res, 200, modelSettingsPayload());
    }

    if (pathname === "/api/settings/models" && req.method === "PATCH") {
      const body = await readBody(req);
      const agentId = String(body.agentId ?? "").trim();
      const agent = agentId ? db.agents.find((item) => item.id === agentId) : null;
      if (agentId && !agent) return json(res, 404, { error: "没找到这个 Agent" });
      const instanceId = String(agent?.instanceId || body.instanceId || "").trim();
      if (!instanceId) return json(res, 400, { error: "先选这个 Agent 连接哪个助手" });
      const model = String(body.model ?? "").trim();
      if (!model) return json(res, 400, { error: "先选一个模型" });
      const catalog = modelCatalogFor(instanceId);
      if (catalog && !catalog.some((item) => item.id === model)) {
        return json(res, 400, { error: "这个助手不支持这个模型；请从清单里选" });
      }
      try {
        if (providerKind(instanceId) === "codex") {
          for (const [key, client] of acpSessions) {
            if (!key.startsWith(`${instanceId}::`)) continue;
            if (client?.busy) return json(res, 409, { error: "这个助手正在干活，等这一轮结束再换模型" });
            if (client?.sessionId) await applyModelToClient(client, model);
          }
        } else {
          for (const [key, client] of acpSessions) {
            if (!key.startsWith(`${instanceId}::`)) continue;
            if (client?.busy) return json(res, 409, { error: "这个助手正在干活，等这一轮结束再换模型" });
            client?.close?.();
            acpSessions.delete(key);
          }
        }
      } catch (error) {
        return json(res, 409, { error: error?.message ?? "换模型失败" });
      }
      db.models = { ...(db.models ?? {}), [instanceId]: model };
      if (agent) agent.model = model;
      save();
      broadcast();
      return json(res, 200, { ok: true, agent: agent ?? null, instanceId, model, settings: modelSettingsPayload() });
    }

    // 旧接口保留，默认改的是 CodeBuddy 的模型。
    if (pathname === "/api/settings/llm" && req.method === "GET") {
      return json(res, 200, { models: codebuddyModels(), current: db.models?.codebuddy ?? DEFAULT_MODEL });
    }

    if (pathname === "/api/settings/llm" && req.method === "PATCH") {
      const body = await readBody(req);
      const model = String(body.model ?? "").trim();
      if (!codebuddyModels().some((m) => m.id === model)) return json(res, 400, { error: "这个助手不支持这个模型" });
      for (const [key, client] of acpSessions) {
        if (!key.startsWith("codebuddy::")) continue;
        if (client?.busy) return json(res, 409, { error: "这个助手正在干活，等这一轮结束再换模型" });
        client?.close?.();
        acpSessions.delete(key);
      }
      db.models = { ...(db.models ?? {}), codebuddy: model };
      db.llm = { ...(db.llm ?? {}), model };
      save();
      broadcast();
      return json(res, 200, { ok: true, current: model });
    }

    if (pathname === "/api/settings/agents" && req.method === "GET") {
      return json(res, 200, { agents: db.agents });
    }



    // 候选模型清单：只给界面做下拉提示，不改任何 Agent 的实际配置。
    if (pathname === "/api/models/catalog" && req.method === "GET") {
      return json(res, 200, modelCatalog());
    }

    // 本机到底装了哪些 Agent：逐个探一遍命令行，别把演示名单当真的。
    if (pathname === "/api/agents/detect" && req.method === "GET") {
      const targets = [
        { id: "codex", label: "Codex CLI", cmd: "codex" },
        { id: "claude", label: "Claude Code", cmd: "claude" },
        { id: "gemini", label: "Gemini CLI", cmd: "gemini" },
        { id: "aider", label: "Aider", cmd: "aider" },
        { id: "cursor", label: "Cursor Agent", cmd: "cursor-agent" },
        { id: "qwen", label: "Qwen Code", cmd: "qwen" },
      ];
      if (!detectCache.data || now() - detectCache.at > 30_000) {
        const run = (cmd, argv) =>
          new Promise((resolve) => {
            NodeChildProcess.execFile(cmd, argv, { timeout: 2500, windowsHide: true, shell: process.platform === "win32" }, (error, stdout) => {
              resolve(error ? "" : String(stdout ?? ""));
            });
          });
        const found = await Promise.all(
          targets.map(async (target) => {
            const registeredAgent = db.agents.find((a) => a.instanceId === target.id) ?? null;
            const registered = Boolean(registeredAgent);
            const where = await run(process.platform === "win32" ? "where" : "which", [target.cmd]);
            const path = where.split(/\r?\n/).filter(Boolean)[0]?.trim() ?? "";
            if (!path) return { ...target, found: false, registered };
            const out = await run(target.cmd, ["--version"]);
            const version = out.split(/\r?\n/).filter(Boolean)[0]?.trim().slice(0, 60) ?? "";
            const models = cliModels(target.id);
            return {
              ...target,
              found: true,
              path,
              version,
              registered,
              agentId: registeredAgent?.id ?? "",
              savedName: registeredAgent?.name ?? "",
              savedModel: registeredAgent?.model ?? "",
              models,
              configuredModel: models[0]?.id ?? "",
              modelSource: models[0]?.source ?? "",
            };
          }),
        );
        // 参考实现配置里已经配好的执行器（CodeBuddy Code 等）同样算「本机有」：
        // 它们不靠 PATH 找命令，只查 where 会漏掉，设置页就会说没检测到。
        for (const item of localProviderInstances()) {
          if (found.some((current) => current.id === item.instanceId)) continue;
          const registeredAgent = db.agents.find((a) => a.instanceId === item.instanceId) ?? null;
          const models = cliModels(item.instanceId);
          found.push({
            id: item.instanceId,
            label: item.name,
            cmd: item.instanceId,
            found: true,
            path: item.path ?? "",
            version: "",
            registered: Boolean(registeredAgent),
            agentId: registeredAgent?.id ?? "",
            savedName: registeredAgent?.name ?? "",
            savedModel: registeredAgent?.model ?? "",
            models,
            configuredModel: models[0]?.id ?? "",
            modelSource: models[0]?.source ?? "",
          });
        }
        detectCache = { at: now(), data: found };
      }
      return json(res, 200, { agents: detectCache.data, checkedAt: detectCache.at });
    }

    if (pathname === "/api/settings/agents" && req.method === "POST") {
      const body = await readBody(req);
      const name = String(body.name ?? "").trim();
      if (!name) return json(res, 400, { error: "给 Agent 起个名字" });
      const existing = body.id ? db.agents.find((a) => a.id === body.id) : null;
      const instanceId = String(body.instanceId ?? "").trim();
      if (!instanceId || instanceId === "demo") {
        return json(res, 400, { error: "演示助手不能作为真实执行器，请先选本机 Agent 或 API 模型" });
      }
      const model = String(
        body.model ?? (existing?.instanceId === instanceId ? existing?.model : "") ?? "",
      ).trim();
      const artifactFolder = safeFileName(String(body.artifactFolder ?? "").trim(), "");
      const agent = {
        id: existing?.id ?? uid("ag"),
        name,
        role: String(body.role ?? "协作助手").trim() || "协作助手",
        capability: String(body.capability ?? "").trim(),
        ...(artifactFolder ? { artifactFolder } : {}),
        instanceId,
        model: model || undefined,
        color: existing?.color ?? "#1c1c20",
        primary: Boolean(body.primary),
        status: existing?.status ?? "ready",
      };
      if (agent.primary) for (const other of db.agents) other.primary = false;
      if (existing) Object.assign(existing, agent);
      else db.agents.push(agent);
      detectCache = { at: 0, data: null }; // 接入/改模型后，探测结果要重算，别拿旧缓存当准
      save();
      broadcast();
      return json(res, 200, { agent });
    }

    const agentMatch = pathname.match(/^\/api\/settings\/agents\/([^/]+)$/);
    if (agentMatch && req.method === "DELETE") {
      const index = db.agents.findIndex((a) => a.id === agentMatch[1]);
      if (index < 0) return json(res, 404, { error: "没找到这个 Agent" });
      db.agents.splice(index, 1);
      detectCache = { at: 0, data: null };
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }

    const primaryMatch = pathname.match(/^\/api\/settings\/agents\/([^/]+)\/primary$/);
    if (primaryMatch && req.method === "POST") {
      const target = db.agents.find((a) => a.id === primaryMatch[1]);
      if (!target) return json(res, 404, { error: "没找到这个 Agent" });
      for (const agent of db.agents) agent.primary = agent.id === target.id;
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }

    if (pathname === "/api/agents/scan" && req.method === "GET") {
      // refresh=1 是用户点「重新检测」：跳过缓存真扫一遍，别拿 60 秒前的旧结果糊弄。
      const force = ["1", "true", "yes"].includes(String(url.searchParams.get("refresh") ?? "").toLowerCase());
      const result = await scanAgents(force);
      return json(res, 200, result);
    }

    if (pathname === "/api/agents/codebuddy/login/start" && req.method === "POST") {
      return json(res, 200, await startCodeBuddyLogin());
    }

    if (pathname === "/api/agents/codebuddy/login/status" && req.method === "GET") {
      return json(res, 200, loginSnapshot());
    }

    if (pathname === "/api/agents/codebuddy/login/cancel" && req.method === "POST") {
      return json(res, 200, cancelCodeBuddyLogin());
    }

    if (pathname === "/api/agents/codebuddy/auth" && req.method === "GET") {
      return json(res, 200, { loggedIn: await checkCodeBuddyAuth() });
    }

    if (pathname === "/api/reset" && req.method === "POST") {
      db = seed();
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }

    // 对外网关：外部编排器/脚本把同舟当成一个 Agent 来调用。
    if (pathname === "/api/gateway/manifest" && req.method === "GET") {
      return json(res, 200, gatewayManifest());
    }

    if (pathname === "/api/gateway/token" && req.method === "GET") {
      return json(res, 200, { token: db.gateway?.token ?? "" });
    }

    if (pathname === "/api/gateway/token" && req.method === "POST") {
      db.gateway = { token: randomUUID().replace(/-/g, "").slice(0, 24) };
      save();
      return json(res, 200, { token: db.gateway.token });
    }

    if (pathname === "/api/gateway/run" && req.method === "POST") {
      const body = await readBody(req);
      const token = String(req.headers["x-tongzhou-token"] ?? body.token ?? "");
      if (!token || token !== db.gateway?.token) return json(res, 401, { error: "token 不对" });
      let started;
      try {
        started = await startGatewayRun(body);
      } catch (error) {
        return json(res, 400, { error: String(error?.message ?? error) });
      }
      const wantWait = body.wait === true || body.wait === 1 || body.wait === "true";
      if (!wantWait) {
        return json(res, 202, { runId: started.record.runId, status: "working" });
      }
      const limit = Math.min(Math.max(Number(body.timeout ?? 600_000) || 600_000, 5_000), 600_000);
      const done = await Promise.race([
        started.task,
        new Promise((resolve) => setTimeout(() => resolve(null), limit)),
      ]);
      if (!done) {
        return json(res, 202, {
          runId: started.record.runId,
          status: "working",
          hint: `还在跑，用 GET /api/gateway/runs/${started.record.runId} 取结果`,
        });
      }
      return json(res, done.status === "failed" ? 500 : 200, {
        runId: done.runId,
        status: done.status,
        output: done.output,
        error: done.error,
      });
    }

    const gatewayRunMatch = pathname.match(/^\/api\/gateway\/runs\/([^/]+)$/);
    if (gatewayRunMatch && req.method === "GET") {
      const record = gatewayRuns.get(gatewayRunMatch[1]);
      if (!record) return json(res, 404, { error: "没有这次调用的记录" });
      return json(res, 200, record);
    }

    if (req.method === "GET") return serveStatic(pathname, res);
    return json(res, 404, { error: "没有这个地址" });
  } catch (error) {
    const status = Number(error?.status);
    return json(res, Number.isFinite(status) && status >= 400 && status < 600 ? status : 500, {
      error: error?.message ?? "服务器出了点问题",
    });
  }
});

// ---------- 远端 Agent（别人的电脑上的 Agent 连进来） ----------

const remoteTasks = new Map();

const remoteHub = mountRemoteAgents(server, {
  // 接入码按人签发：连上来用哪张码，服务端就认谁，不听 hello 里的自报。
  authorize: (token) => {
    const code = String(token ?? "").toUpperCase();
    if (!code) return { ok: false };
    for (const project of db.projects ?? []) {
      const pair = (project.agentPairs ?? []).find((item) => item.code === code);
      if (pair) return { ok: true, owner: pair.owner, projectId: project.id };
    }
    // 兼容旧的网关 token：能连，但主人只能靠自报，仅建议本机/受信场景使用。
    if (token === db.gateway?.token) return { ok: true, legacy: true };
    return { ok: false };
  },
  onOnline: (link) => {
    // 规则一：Agent 的权限跟着主人走。主人不在这个项目的成员里，它就不该被派活。
    let admitted = 0;
    for (const project of db.projects ?? []) {
      if (link.projects.length && !link.projects.includes(project.id)) continue;
      const isMember = (project.members ?? []).some((member) => member.name === link.owner);
      if (!isMember) continue;
      project.assistants = Array.isArray(project.assistants) ? project.assistants : [];
      const existing = project.assistants.find((a) => a.transport === "remote" && a.remoteId === link.agentId);
      if (existing) {
        existing.online = true;
        existing.name = link.name;
        existing.owner = link.owner || existing.owner;
        if (Array.isArray(link.models) && link.models.length) {
          existing.models = link.models;
          existing.model = link.defaultModel || existing.model || link.models[0].id;
        }
        admitted += 1;
        continue;
      }
      project.assistants.push({
        id: `r_${link.agentId}`.slice(0, 40),
        name: link.name,
        role: "远端 Agent",
        owner: link.owner || "同事",
        color: "#4b5a6b",
        status: "ready",
        note: "跑在别人的电脑上",
        transport: "remote",
        remoteId: link.agentId,
        online: true,
        models: Array.isArray(link.models) ? link.models : [],
        model: link.defaultModel || link.models?.[0]?.id || "",
      });
      admitted += 1;
    }
    if (!admitted) {
      remoteHub.send(link.agentId, {
        type: "error",
        code: "not_a_member",
        message: `「${link.owner || "这位"}」不在这些项目的成员里，先让组长把人加进来，再接 Agent。`,
      });
    }
    save();
    broadcast();
  },
  onOffline: ({ agentId }) => {
    for (const project of db.projects ?? []) {
      for (const assistant of project.assistants ?? []) {
        if (assistant.transport === "remote" && assistant.remoteId === agentId) assistant.online = false;
      }
    }
    save();
    broadcast();
  },
  onMessage: (message, link) => {
    const entry = remoteTasks.get(message.taskId);
    if (!entry) return;
    const project = findProject(entry.projectId);
    if (!project) return;

    if (message.type === "message.delta") {
      const chunk = String(message.text ?? "");
      entry.text += chunk;
      runStore.appendText(entry.runId, "text", chunk);
      return;
    }
    if (message.type === "task.done") {
      remoteTasks.delete(message.taskId);
      delete project.typing;
      const usage = normalizeUsage(message.usage, {
        provider: "remote",
        model: message.model ?? entry.model ?? "",
        at: now(),
      });
      if (usage) runStore.usage(entry.runId, usage);
      runStore.finish(entry.runId, { status: "done", usage });
      postMessage(project, {
        channel: entry.channel,
        author: link.name,
        role: "assistant",
        kind: "text",
        text: entry.text || String(message.summary ?? "（没有回话）"),
        viaRemote: true,
        runId: entry.runId,
        rootRunId: entry.rootRunId ?? entry.runId,
        status: "done",
        endedAt: now(),
        usage,
        dispatchedBy: entry.dispatchedBy ?? null,
        parentRunId: entry.parentRunId ?? null,
        dispatchId: entry.dispatchId ?? null,
        handoffDepth: entry.handoffDepth ?? 0,
        handoffChain: entry.handoffChain ?? [],
      });
      // 远端交回的产物按规则分类，谁交的写在 by 上。
      const artifactNames = [];
      const artifactAssistant = (project.assistants ?? []).find(
        (a) => a.transport === "remote" && a.remoteId === link.agentId,
      );
      for (const artifact of Array.isArray(message.artifacts) ? message.artifacts : []) {
        const name = safeFileName(typeof artifact === "string" ? artifact : artifact?.name, "");
        if (!name) continue;
        const record = addAssetRecord(project, {
          name,
          by: link.name,
          size: String(artifact?.size ?? "远端产物").slice(0, 20),
          folder: resolveArtifactFolder(project, name, artifact?.folder || agentArtifactFolder(artifactAssistant)),
        });
        // 文件本体在对方的机器上，这里只登记名字与主人，别让人误以为是本机文件。
        if (record) {
          record.storage = "remote";
          record.remoteAgent = link.name;
          record.remoteOwner = link.owner;
        }
        artifactNames.push(name);
      }
      recordAudit({
        projectId: entry.projectId,
        taskId: message.taskId,
        agentId: link.agentId,
        agentName: link.name,
        owner: link.owner,
        channel: entry.channel,
        dispatchedBy: entry.dispatchedBy,
        tokens: tokensTotal(usage) ?? (Number(message.usage?.tokens ?? 0) || null),
        chars: (entry.text || "").length,
        artifacts: artifactNames,
        status: "done",
      });
      return;
    }
    if (message.type === "task.error") {
      remoteTasks.delete(message.taskId);
      delete project.typing;
      runStore.finish(entry.runId, {
        status: "failed",
        error: String(message.message ?? message.code ?? ""),
      });
      postMessage(project, {
        channel: entry.channel,
        author: "Arrow",
        role: "system",
        kind: "text",
        runId: entry.runId,
        rootRunId: entry.rootRunId ?? entry.runId,
        status: "failed",
        endedAt: now(),
        text: `${link.name} 那边出错了：${message.message ?? message.code ?? "未知原因"}`,
      });
      recordAudit({
        projectId: entry.projectId,
        taskId: message.taskId,
        agentId: link.agentId,
        agentName: link.name,
        owner: link.owner,
        channel: entry.channel,
        dispatchedBy: entry.dispatchedBy,
        chars: (entry.text || "").length,
        status: "error",
        error: String(message.message ?? message.code ?? "").slice(0, 120),
      });
    }
  },
});

// 规则四：审计只记事实，不记正文。谁派的、谁干的、花了多少。
function recordAudit(entry, options = {}) {
  db.audits = Array.isArray(db.audits) ? db.audits : [];
  db.audits.unshift({ id: uid("au"), at: now(), ...entry });
  if (db.audits.length > 200) db.audits.length = 200;
  if (options.save !== false) save();
}

// 规则二：一句话里出现「写/保存/导出」这类动作，就要求 write 能力；要看文件要 read。
function requiredCapabilities(text) {
  const need = new Set(["chat"]);
  const raw = String(text ?? "");
  if (/写|保存|导出|生成文件|改文件|修改文件/.test(raw)) need.add("write");
  if (/读一下|读取|看看这份|打开附件|查文件|资料/.test(raw)) need.add("read");
  return [...need];
}

// 远端 Agent 领活：投递出去，等它流式回话；超时就把话说清楚，别一直转圈。
// 秒数可用 TZ_REMOTE_TIMEOUT_SEC 调，默认 60 秒。
const REMOTE_TIMEOUT_MS = Math.max(5, Number(process.env.TZ_REMOTE_TIMEOUT_SEC ?? 60) || 60) * 1000;

function scheduleRemoteReply(projectId, userText, assistant, options = {}) {
  const project = findProject(projectId);
  if (!project) return;
  const channel = options.channel === "team" ? "team" : "collab";
  const online = remoteHub.list().find((item) => item.agentId === assistant.remoteId && item.online);
  if (!online) {
    postMessage(project, {
      channel,
      author: "Arrow",
      role: "system",
      kind: "text",
      text: `${assistant.name} 现在不在线（它跑在 ${assistant.owner || "别人"} 的电脑上），等它连上来再叫它。`,
    });
    return;
  }

  // 规则二：没声明对应能力的活不派，并说清楚缺哪一项。
  const required = requiredCapabilities(userText);
  const have = new Set(online.capabilities ?? []);
  const missing = required.filter((cap) => !have.has(cap));
  if (missing.length) {
    postMessage(project, {
      channel,
      author: "Arrow",
      role: "system",
      kind: "text",
      text: `${assistant.name} 没有「${missing.join("、")}」能力（只声明了 ${[...have].join("、") || "无"}），这活先不派给它。`,
    });
    return;
  }

  setTyping(project, assistant.name);
  const taskId = uid("rt");
  const lastHuman = [...(project.messages ?? [])].reverse().find((m) => m.role === "human");
  const link = runLink(options);
  remoteTasks.set(taskId, {
    projectId,
    channel,
    text: "",
    runId: taskId,
    agentName: assistant.name,
    model: assistant.model ?? "",
    agentId: assistant.remoteId,
    dispatchedBy: options.dispatchedBy ?? lastHuman?.author ?? "我",
    ...handoffMeta(options),
    ...link,
  });
  const sent = remoteHub.assign(assistant.remoteId, {
    taskId,
    projectId,
    channel,
    text: personaPreamble(assistant) + String(userText),
    requiredCapabilities: required,
    folders: [...(project.assetFolders ?? [])],
    artifactFolder: agentArtifactFolder(assistant),
    context: (project.messages ?? []).slice(-6).map((m) => ({ author: m.author, text: String(m.text ?? "").slice(0, 300) })),
    permissions: { canWrite: required.includes("write") },
  });
  if (!sent) {
    remoteTasks.delete(taskId);
    delete project.typing;
    save();
    broadcast();
    return;
  }
  runStore.start(taskId, {
    projectId,
    messageId: null,
    agentId: assistant.id,
    agentName: assistant.name,
    model: assistant.model ?? "",
    transport: "remote",
    parentRunId: link.parentRunId,
    rootRunId: link.rootRunId,
    dispatchId: link.dispatchId,
    title: `远端 Agent：${assistant.name}`,
    step: "已投递给远端 Agent",
  });

  setTimeout(() => {
    if (!remoteTasks.has(taskId)) return;
    remoteTasks.delete(taskId);
    const live = findProject(projectId);
    if (!live) return;
    delete live.typing;
    runStore.finish(taskId, { status: "failed", error: "远端 Agent 超时未回话" });
    postMessage(live, {
      channel,
      author: "Arrow",
      role: "system",
      kind: "text",
      runId: taskId,
      rootRunId: link.rootRunId ?? taskId,
      status: "failed",
      endedAt: now(),
      text: `${assistant.name} ${Math.round(REMOTE_TIMEOUT_MS / 1000)} 秒没有回话，可能卡住了。可以再叫一次，或让它重连。`,
    });
  }, REMOTE_TIMEOUT_MS);
}

// 把 ACP 的工具调用映射成和 Codex 活动一样的行，老记录也能看过程。
function toolsToActivities(tools) {
  return (tools ?? []).slice(-40).map((tool) => {
    const terminal =
      /terminal|execute|command|shell/i.test(String(tool?.kind ?? "")) || /终端|命令/.test(String(tool?.name ?? ""));
    return {
      kind: terminal ? "command" : "tool",
      title: String(tool?.input || tool?.name || "工具").slice(0, 200),
      status: tool?.status ?? "completed",
      output: String(tool?.output ?? "").slice(-800),
      at: tool?.at ?? null,
    };
  });
}

// 这一轮的改文件清单：优先用落库的 patch，没有就退回未跟踪文件列表。
function runDiffFiles(message) {
  const files = [];
  const patch = message?.diff?.patch;
  if (patch) {
    try {
      for (const file of parseUnifiedDiff(patch).files) {
        files.push({ path: file.path, status: file.status, additions: file.additions, deletions: file.deletions });
      }
    } catch {
      /* 坏 patch 就当没有 */
    }
  }
  for (const path of message?.diff?.untracked ?? []) files.push({ path, status: "added", additions: null, deletions: null });
  const seen = new Set();
  return files.filter((file) => {
    if (!file.path || seen.has(file.path)) return false;
    seen.add(file.path);
    return true;
  });
}

// ---------- 运行 / 派活接口的读模型 ----------

function runStatusOf(message) {
  return String(message?.status ?? deriveRunStatus(message));
}

function runSummaryFromMessage(message, childCount = 0) {
  const usage = message?.usage ?? null;
  return {
    runId: message?.runId ?? message?.id ?? "",
    messageId: message?.id ?? null,
    parentRunId: message?.parentRunId ?? null,
    rootRunId: message?.rootRunId ?? message?.runId ?? message?.id ?? null,
    dispatchId: message?.dispatchId ?? null,
    agentId: message?.agentId ?? null,
    agentName: String(message?.author ?? ""),
    status: runStatusOf(message),
    title: String(message?.title ?? message?.text ?? "").slice(0, 200),
    startedAt: message?.startedAt ?? message?.at ?? null,
    endedAt: message?.endedAt ?? (message?.kind === "result" ? message?.at ?? null : null),
    usage,
    tokensTotal: tokensTotal(usage),
    contextUsed: usage?.context?.used ?? usage?.used ?? null,
    contextSize: usage?.context?.size ?? usage?.size ?? null,
    childrenCount: childCount,
  };
}

function runSummaryFromIndex(index) {
  return {
    runId: index.runId,
    messageId: index.messageId ?? null,
    parentRunId: index.parentRunId ?? null,
    rootRunId: index.rootRunId ?? null,
    dispatchId: index.dispatchId ?? null,
    agentId: index.agentId ?? null,
    agentName: index.agentName ?? "",
    status: index.status ?? "working",
    title: String(index.title ?? ""),
    startedAt: index.startedAt ?? null,
    endedAt: index.endedAt ?? null,
    usage: null,
    tokensTotal: index.tokensTotal ?? null,
    contextUsed: index.contextUsed ?? null,
    contextSize: index.contextSize ?? null,
    childrenCount: 0,
  };
}

function runSummaries(project) {
  const byId = new Map();
  const childCount = new Map();
  for (const message of project?.messages ?? []) {
    if (message?.parentRunId) childCount.set(message.parentRunId, (childCount.get(message.parentRunId) ?? 0) + 1);
    if (message?.kind !== "run" && message?.kind !== "result") continue;
    const summary = runSummaryFromMessage(message, 0);
    byId.set(summary.runId, summary);
  }
  for (const index of Object.values(db.runIndex ?? {})) {
    if (index.projectId !== project?.id) continue;
    const current = byId.get(index.runId);
    if (current) {
      const merged = {
        ...runSummaryFromIndex(index),
        ...current,
        status: current.status ?? index.status,
        parentRunId: current.parentRunId ?? index.parentRunId ?? null,
        rootRunId: current.rootRunId ?? index.rootRunId ?? null,
        dispatchId: current.dispatchId ?? index.dispatchId ?? null,
        tokensTotal: current.tokensTotal ?? index.tokensTotal ?? null,
        contextUsed: current.contextUsed ?? index.contextUsed ?? null,
        contextSize: current.contextSize ?? index.contextSize ?? null,
      };
      byId.set(index.runId, merged);
    } else {
      byId.set(index.runId, runSummaryFromIndex(index));
    }
  }
  return [...byId.values()]
    .map((summary) => ({ ...summary, childrenCount: childCount.get(summary.runId) ?? 0 }))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

function syntheticEventsFromMessage(message) {
  if (!message) return [];
  const events = [];
  let seq = 0;
  const push = (type, at, payload = {}) => {
    seq += 1;
    events.push({ seq, at: at ?? message.at ?? Date.now(), type, ...payload });
  };
  push("run.start", message.startedAt ?? message.at, { step: "运行卡", status: "working" });
  for (const activity of message.activities ?? []) {
    const type = activity.kind === "command" ? "command" : activity.kind === "file" ? "file" : activity.kind === "reasoning" ? "thought" : "tool";
    push(type, activity.at, {
      step: activity.title,
      text: activity.kind === "reasoning" ? activity.title : undefined,
      name: activity.title,
      status: activity.status,
      output: activity.output,
      exitCode: activity.exitCode,
      paths: activity.files,
    });
  }
  if (message.usage) push("usage", message.endedAt ?? message.at, { usage: message.usage });
  if (message.kind === "result" || message.endedAt) {
    push("run.end", message.endedAt ?? message.at, { status: runStatusOf(message) });
  }
  return events;
}

function serveStatic(pathname, res) {
  // 根路径托管 React 构建产物；没有扩展名的路径交给前端路由回退到 index.html。
  const root = PUBLIC_DIR;
  let relative = pathname;
  if (!relative || relative === "/") relative = "/index.html";
  const filePath = NodePath.join(root, NodePath.normalize(relative).replace(/^([/\\])+/, ""));
  if (!filePath.startsWith(root)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  NodeFs.readFile(filePath, (error, data) => {
    if (error) {
      if (!NodePath.extname(relative)) {
        NodeFs.readFile(NodePath.join(root, "index.html"), (fallbackError, html) => {
          if (fallbackError) {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("页面不存在");
            return;
          }
          res.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-store" }).end(html);
        });
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("页面不存在");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[NodePath.extname(filePath)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(data);
  });
}

bootstrap().catch((error) => {
  console.error("启动失败：", error?.stack ?? error);
  process.exit(1);
});
