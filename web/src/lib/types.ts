// 服务端 /api/state 返回的数据形状。
// 字段大多是可选的：服务端会持续加字段，前端按需读取，不因为多一个字段就崩。

export interface Person {
  id?: string;
  name: string;
  color?: string;
  role?: string;
  guest?: boolean;
  machine?: string;
  at?: number;
}

export interface Account {
  id: string;
  email: string;
  name: string;
  color?: string;
}

export interface Member {
  id?: string;
  name: string;
  role?: string;
  color?: string;
}

/** 远端 Agent 接入码：按人签发，Agent 连上来时服务端据此认定主人。 */
export interface AgentPair {
  code: string;
  owner: string;
  at?: number;
  by?: string;
}

export interface Assistant {
  id: string;
  name: string;
  role?: string;
  color?: string;
  capability?: string;
  instanceId?: string;
  agentId?: string;
  artifactFolder?: string;
  primary?: boolean;
  model?: string;
  online?: boolean;
  transport?: string;
  models?: Array<{ id: string; label?: string }>;
  [key: string]: unknown;
}

export interface Mention {
  name: string;
  kind?: string;
}

export interface MessageOption {
  id: string;
  letter?: string;
  label: string;
  detail?: string;
  recommend?: boolean;
}

export interface MessageAnswer {
  id?: string;
  label?: string;
  cancelled?: boolean;
}

export interface ToolCall {
  id?: string;
  kind?: string;
  name?: string;
  status?: string;
  input?: string;
  output?: string;
  duration?: number;
  [key: string]: unknown;
}

// 用量 v2：context 是上下文占用，tokens 才是供应商上报的计费 token。
export interface RunUsage {
  schema?: number;
  provider?: string;
  model?: string;
  context?: { used?: number | null; size?: number | null; at?: number | null } | null;
  tokens?: {
    input?: number | null;
    output?: number | null;
    cached?: number | null;
    reasoning?: number | null;
    total?: number | null;
    source?: "provider" | "derived" | "unknown" | string;
  };
  cost?: { amount?: number | null; currency?: string; estimated?: boolean; source?: string } | null;
  legacy?: { used?: number | null; size?: number | null } | null;
  at?: number | null;
}

export type RunStatus = "working" | "waiting" | "done" | "stopped" | "failed" | "interrupted" | "incomplete";

export interface RunEvent {
  seq: number;
  at: number;
  type: "run.start" | "status" | "text" | "thought" | "tool" | "command" | "file" | "usage" | "permission" | "artifact" | "run.end";
  step?: string;
  name?: string;
  toolId?: string;
  status?: string;
  input?: string;
  output?: string;
  text?: string;
  exitCode?: number;
  paths?: string[];
  usage?: RunUsage;
  truncated?: boolean;
}

export interface DispatchTask {
  index: number;
  agentId?: string;
  agentName: string;
  task: string;
  childRunId?: string | null;
  status?: RunStatus | string;
  tokens?: { input?: number; output?: number; total?: number } | null;
  usageSource?: string;
}

export interface DispatchSummary {
  id: string;
  projectId?: string;
  rootRunId: string;
  parentRunId: string;
  byAgentId?: string;
  byAgentName?: string;
  source?: "dispatch_block" | "mention" | "multi_mention" | "manual_handoff" | string;
  at?: number;
  status?: string;
  tasks: DispatchTask[];
  summary?: {
    children?: number;
    done?: number;
    running?: number;
    waiting?: number;
    failed?: number;
    tokens?: { input?: number; output?: number; total?: number };
    contextUsed?: number;
    contextSize?: number;
    elapsedMs?: number;
  };
}

export interface ProjectRepo {
  mode?: "none" | "local" | "clone" | "link" | string;
  provider?: string;
  providerLabel?: string;
  url?: string;
  baseBranch?: string;
  branchPrefix?: string;
  dir?: string;
  credentialRef?: string;
  credentialReady?: boolean;
  sync?: "manual" | "interval" | string;
  intervalSec?: number;
  lastFetchAt?: number | null;
  head?: string;
  remoteHead?: string;
  currentBranch?: string;
  ready?: boolean;
  dirty?: number;
  status?: string;
  error?: string;
  cloneTask?: { id?: string; status?: string; startedAt?: number | null; endedAt?: number | null; error?: string } | null;
  ahead?: number;
  behind?: number;
  pr?: { enabled?: boolean; provider?: string };
}

export interface BlueprintAgent {
  key: string;
  name: string;
  role?: string;
  why?: string;
  instanceId?: string;
  model?: string;
  capability?: string;
  artifactFolder?: string;
  primary?: boolean;
  skills?: string[];
  confidence?: number;
  available?: boolean;
  conflict?: string;
}

export interface BlueprintConfigItem {
  key?: string;
  label?: string;
  detail?: string;
  enabled?: boolean;
}

export interface BlueprintBrief {
  goal?: string;
  name?: string;
  tasks?: Array<{ title?: string; state?: string; owner?: string }>;
  members?: Array<{ name?: string; role?: string }>;
  files?: Array<{ name?: string; ext?: string; folder?: string; size?: number }>;
  repo?: { mode?: string; languages?: string[]; topDirs?: string[] };
  agents?: Array<{ name?: string; role?: string; instanceId?: string; primary?: boolean }>;
  config?: Record<string, number>;
  recent?: Array<{ author?: string; kind?: string; text?: string }>;
  [key: string]: unknown;
}

export interface AgentBlueprint {
  id: string;
  at?: number;
  source?: "rule" | "llm" | "hybrid" | string;
  model?: string;
  status?: "proposed" | "applied" | "dismissed" | "stale" | string;
  briefHash?: string;
  brief?: BlueprintBrief;
  agents?: BlueprintAgent[];
  config?: Record<string, BlueprintConfigItem[]>;
  selection?: { agents?: string[]; config?: string[] };
  warnings?: string[];
  analysisUsage?: Record<string, unknown> | null;
  llmError?: string;
  appliedAt?: number;
  createdAssistantIds?: string[];
  createdConfig?: Array<{ section?: string; id?: string; label?: string }>;
  skipped?: Array<{ key?: string; label?: string; reason?: string }>;
}

export interface Message {
  id: string;
  channel?: string;
  author?: string;
  role?: string;
  kind?: string;
  at?: number;
  text?: string;
  title?: string;
  lines?: string[];
  mentions?: Mention[];
  seenBy?: string[];
  answer?: MessageAnswer | null;
  state?: string;

  // 问答卡
  options?: MessageOption[];
  effects?: string;
  consequence?: string;
  reason?: string;
  command?: string;
  acpRequestId?: string;

  // 运行卡 / 结果卡
  stopped?: boolean;
  interrupted?: boolean;
  stopReason?: string;
  tools?: ToolCall[];
  // 过程留痕：执行期间跑过的命令与改过的文件
  activities?: Array<{ kind?: string; title?: string; status?: string; exitCode?: number | null; output?: string; at?: number }>;
  attempts?: number;
  autoContinued?: number;
  incomplete?: boolean;
  timedOut?: boolean;
  // 被中断的一轮是否已经续跑过；prompt 是原话，续跑时服务端要用。
  resumed?: boolean;
  resumedAt?: number;
  prompt?: string;
  files?: string[];
  minutes?: string;
  usage?: RunUsage & { used?: number; size?: number };
  reverted?: boolean;
  diff?: { patch?: string; untracked?: string[] };
  truncated?: boolean;
  fullBytes?: number;

  // 运行身份（v10 数据模型）：父子关系、派活组、状态与传输方式
  runId?: string;
  rootRunId?: string;
  parentRunId?: string | null;
  dispatchId?: string | null;
  childDispatchId?: string | null;
  startedAt?: number;
  endedAt?: number | null;
  status?: RunStatus | string;
  transport?: "acp" | "codex" | "custom" | "remote" | "demo" | string;
  branch?: string;

  // 助手信息
  meta?: string;
  platform?: boolean;
  dispatchedBy?: string;
  name?: string;
  instanceId?: string;

  [key: string]: unknown;
}

export interface Task {
  id: string;
  title?: string;
  state?: string;
  owner?: string;
  at?: number;
  kind?: string;
  due?: string;
  note?: string;
  source?: string;
  archived?: boolean;
  [key: string]: unknown;
}

export interface PlanItem {
  id: string;
  title?: string;
  owner?: string;
  state?: string;
  at?: number;
  archived?: boolean;
  [key: string]: unknown;
}

export interface Announcement {
  id: string;
  author?: string;
  title?: string;
  text?: string;
  at?: number;
  readBy?: string[];
  [key: string]: unknown;
}

export interface AssetFile {
  id: string;
  name?: string;
  folder?: string;
  size?: number | string;
  at?: number;
  by?: string;
  path?: string;
  key?: string;
  storage?: string;
  remoteAgent?: string;
  [key: string]: unknown;
}

export interface TypingState {
  author?: string;
  name?: string;
  until: number;
}

export interface ConfigItem {
  id: string;
  label?: string;
  detail?: string;
  command?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface Project {
  id: string;
  name: string;
  goal?: string;
  createdAt?: number;
  messages: Message[];
  members?: Member[];
  assistants?: Assistant[];
  agentPairs?: AgentPair[];
  tasks?: Task[];
  plan?: PlanItem[];
  announcements?: Announcement[];
  files?: AssetFile[];
  assetFolders?: string[];
  config?: Record<string, ConfigItem[]>;
  parallel?: boolean;
  // v10 数据模型：派活组、自动配置方案、仓库对接状态
  dispatches?: DispatchSummary[];
  agentBlueprint?: AgentBlueprint | null;
  blueprintHistory?: AgentBlueprint[];
  repo?: ProjectRepo;
  flow?: string;
  askBeforeRun?: boolean;
  typing?: TypingState;
  isAdmin?: boolean;
  mentionUnread?: number;
  hasMoreMessages?: boolean;
  [key: string]: unknown;
}

export interface Device {
  name?: string;
  machine?: string;
  ip?: string;
  at?: number;
  [key: string]: unknown;
}

export interface Execution {
  id: string;
  projectId?: string;
  projectName?: string;
  runId?: string;
  parentRunId?: string | null;
  dispatchId?: string | null;
  agentName?: string;
  status?: string;
  startedAt?: number;
  step?: string;
  files?: string[];
  output?: string;
  thought?: string;
  tools?: ToolCall[];
  usage?: RunUsage & { used?: number; size?: number };
  [key: string]: unknown;
}

// Agent 设置：全局配置里的 Agent，和本机扫描结果、模型清单。
export interface AgentConfig {
  id: string;
  name: string;
  role?: string;
  capability?: string;
  artifactFolder?: string;
  instanceId?: string;
  model?: string;
  color?: string;
  primary?: boolean;
  status?: string;
  [key: string]: unknown;
}

export interface ScanItem {
  status?: string;
  name?: string;
  message?: string;
  instanceId?: string;
  builtin?: boolean;
  [key: string]: unknown;
}

export interface ModelEntry {
  id: string;
  label?: string;
  note?: string;
  [key: string]: unknown;
}

export interface ModelProvider {
  instanceId: string;
  label?: string;
  kind?: string;
  models?: ModelEntry[];
  current?: string;
  reason?: string;
}

export interface ModelsPayload {
  providers?: ModelProvider[];
  agents?: Array<{ id: string; name?: string; instanceId?: string; providerLabel?: string; providerKind?: string; model?: string }>;
}

export interface WorktreeInfo {
  agentId: string;
  agentName?: string;
  branch?: string;
  changed?: number;
  ahead?: number;
  error?: string;
  [key: string]: unknown;
}

export interface Snapshot {
  seq: number;
  projects: Project[];
  agents: Assistant[];
  me: Person;
  needsJoin: boolean;
  needsLogin: boolean;
  auth: { required: boolean; account: Account | null };
  host: { mode: string; storage?: string; pairing?: boolean };
  online: number;
  devices: Device[];
  net: {
    code: string;
    machine: string;
    urls: string[];
    interfaces?: unknown[];
    port?: number;
  };
  mentionUnread: number;
  executions: Execution[];
  avatars?: Record<string, string>;
  teamAssistant?: Assistant;
}

export interface DeltaProject {
  id: string;
  meta: Omit<Project, "messages">;
  upserts: Message[];
  removed: string[];
  order?: string[];
}

export interface DeltaPayload {
  type?: "delta";
  seq: number;
  at?: number;
  projects?: DeltaProject[];
  removedProjects?: string[];
  online?: number;
  devices?: Device[];
  executions?: Execution[];
  reset?: boolean;
}

export interface CheckpointFile {
  path: string;
  status?: string;
  additions?: number;
  deletions?: number;
  [key: string]: unknown;
}

export interface Checkpoint {
  id: string;
  at?: number;
  label?: string;
  messageId?: string;
  agentId?: string;
  head?: string;
  files?: CheckpointFile[];
  summary?: { files?: number; additions?: number; deletions?: number };
  restorable?: boolean;
  /** 工作区正被某个任务占用：这时回滚会踩到别人，界面要置灰。 */
  leased?: boolean;
  [key: string]: unknown;
}

export interface CheckpointRestoreResult {
  ok?: boolean;
  restored?: string[];
  removed?: string[];
  conflict?: unknown[];
  [key: string]: unknown;
}

export interface ProcessActivity {
  kind?: string;
  title?: string;
  status?: string;
  exitCode?: number | null;
  output?: string;
  files?: string[];
  at?: number | null;
}

export interface ProcessFile {
  path: string;
  status?: string;
  additions?: number | null;
  deletions?: number | null;
}

export interface ProcessRun {
  id: string;
  kind: string;
  at: number | null;
  title: string;
  status: "interrupted" | "stopped" | "timedout" | "incomplete" | "working" | "done" | string;
  text: string;
  stopReason?: string;
  minutes?: string;
  usage?: { used?: number; size?: number } | null;
  activities: ProcessActivity[];
  files: ProcessFile[];
}

export interface AgentProcessPayload {
  agent: { id: string; name: string; role?: string; color?: string; instanceId?: string };
  totals: { runs: number; commands: number; reasonings: number; files: number; additions: number; deletions: number };
  totalRuns: number;
  runs: ProcessRun[];
}

export interface UsageBucket {
  turns: number;
  used: number;
  size: number;
  cost: number | null;
}

export interface UsageCovered {
  withUsage: number;
  withoutUsage: number;
  missingNumbers: number;
  noTime: number;
  noModel: number;
  unpriced: number;
}

export interface UsagePayload {
  total: UsageBucket;
  byProject: Array<UsageBucket & { projectId?: string; projectName?: string }>;
  byAgent: Array<UsageBucket & { agentName: string }>;
  byModel: Array<UsageBucket & { model: string }>;
  byDay: Array<UsageBucket & { day: string }>;
  covered: UsageCovered;
  unknownModels: string[];
  range: { from: number | null; to: number | null };
  price: { source: string; unit: string };
  estimated: boolean;
  note?: string;
}

export type ViewId =
  | "collab"
  | "team"
  | "activity"
  | "plan"
  | "tasks"
  | "related"
  | "assets";
