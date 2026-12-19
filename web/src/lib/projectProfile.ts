import type {
  AgentSetupBasis,
  AgentSetupData,
  AgentSuggestion,
  Assistant,
  ModelEntry,
  ModelsPayload,
  Project,
  ScanItem,
} from "@/lib/types";

export type ProjectProfile = "coding" | "research" | "data" | "ops" | "mixed";

export interface ProjectAnalysis {
  profile: ProjectProfile;
  profileLabel: string;
  basis: AgentSetupBasis;
  signals: string[];
}

interface RoleRule {
  id: string;
  name: string;
  role: string;
  capability: string;
  profile: ProjectProfile;
  keywords: string[];
  extensions: string[];
}

const RULES: RoleRule[] = [
  {
    id: "frontend",
    name: "前端工程师",
    role: "前端开发",
    capability: "页面、组件、样式、交互与前端构建",
    profile: "coding",
    keywords: ["前端", "页面", "界面", "组件", "样式", "交互", "web", "ui", "ux"],
    extensions: [".tsx", ".jsx", ".vue", ".svelte", ".css", ".scss", ".html"],
  },
  {
    id: "backend",
    name: "服务端工程师",
    role: "服务端开发",
    capability: "接口、服务、数据存储、部署与稳定性",
    profile: "coding",
    keywords: ["后端", "服务端", "接口", "api", "协议", "数据库", "部署", "服务", "node", "java", "go", "python"],
    extensions: [".mjs", ".js", ".ts", ".py", ".go", ".java", ".sql", ".rs"],
  },
  {
    id: "data",
    name: "数据分析师",
    role: "数据分析",
    capability: "数据清洗、统计口径、指标与报表",
    profile: "data",
    keywords: ["数据", "统计", "分析", "报表", "口径", "指标", "csv", "excel", "大屏"],
    extensions: [".csv", ".xlsx", ".xls", ".json", ".parquet"],
  },
  {
    id: "research",
    name: "资料研究员",
    role: "资料研究",
    capability: "读资料、列缺口、提炼结论与出提纲",
    profile: "research",
    keywords: ["调研", "研究", "资料", "访谈", "文献", "整理", "报告", "竞品", "研读"],
    extensions: [".doc", ".docx", ".pdf", ".md", ".txt", ".ppt", ".pptx"],
  },
  {
    id: "coord",
    name: "项目协调",
    role: "项目协调",
    capability: "拆任务、排期、跟进、评审与验收",
    profile: "ops",
    keywords: ["排期", "跟进", "评审", "验收", "协调", "计划", "里程碑", "任务"],
    extensions: [],
  },
];

const PROFILE_LABEL: Record<ProjectProfile, string> = {
  coding: "工程研发",
  research: "调研资料",
  data: "数据分析",
  ops: "项目协作",
  mixed: "综合项目",
};

export function profileLabel(profile?: string): string {
  return PROFILE_LABEL[profile as ProjectProfile] ?? String(profile || "综合项目");
}

export function projectSignature(project: Project): string {
  const files = (project.files ?? [])
    .map((file) => `${file.folder ?? ""}/${file.name ?? file.id}`)
    .sort()
    .join("|");
  const tasks = (project.tasks ?? [])
    .map((task) => `${task.title ?? ""}:${task.note ?? ""}:${task.state ?? ""}`)
    .sort()
    .join("|");
  const plan = (project.plan ?? []).map((item) => item.title ?? "").sort().join("|");
  const assistants = (project.assistants ?? [])
    .map((assistant) => `${assistant.id}:${assistant.name}:${assistant.agentId ?? ""}`)
    .sort()
    .join("|");
  return hashText([project.name, project.goal ?? "", files, tasks, plan, assistants].join("||"));
}

export function analyzeProject(project: Project, globalAgents: Assistant[] = []): ProjectAnalysis {
  const goalText = `${project.name ?? ""} ${project.goal ?? ""}`.toLowerCase();
  const taskText = [
    ...(project.tasks ?? []).map((task) => `${task.title ?? ""} ${task.note ?? ""}`),
    ...(project.plan ?? []).map((item) => item.title ?? ""),
  ]
    .join(" ")
    .toLowerCase();
  const fileStats = countExtensions(project);
  const scores = RULES.map((rule) => scoreRule(rule, goalText, taskText, fileStats, globalAgents));
  const profile = pickProfile(scores);
  const basis: AgentSetupBasis = {
    goal: String(project.goal ?? "").trim().slice(0, 160),
    files: (project.files ?? []).length,
    tasks: (project.tasks ?? []).length + (project.plan ?? []).length,
    assistants: (project.assistants ?? []).length,
    signature: projectSignature(project),
    profile,
  };

  const signals: string[] = [PROFILE_LABEL[profile]];
  if (basis.files) signals.push(`${basis.files} 份资料`);
  if (basis.tasks) signals.push(`${basis.tasks} 个任务/计划`);
  if (basis.assistants) signals.push(`${basis.assistants} 位 Agent`);
  const codeFiles = fileStats["coding"] ?? 0;
  if (codeFiles) signals.push(`${codeFiles} 份代码文件`);
  if (!basis.goal && !basis.files && !basis.tasks) signals.push("信息不足");

  return { profile, profileLabel: PROFILE_LABEL[profile], basis, signals };
}

export function buildLocalSuggestions(
  project: Project,
  executors: ScanItem[],
  models: ModelsPayload,
  globalAgents: Assistant[] = [],
): AgentSetupData {
  const analysis = analyzeProject(project, globalAgents);
  const usable = usableScans(executors);
  const defaultExecutor = usable[0] ? executorId(usable[0]) : "";
  const defaultModel = defaultExecutor ? modelForInstance(models, defaultExecutor) : "";
  const goalText = `${project.name ?? ""} ${project.goal ?? ""}`.toLowerCase();
  const taskText = [
    ...(project.tasks ?? []).map((task) => `${task.title ?? ""} ${task.note ?? ""}`),
    ...(project.plan ?? []).map((item) => item.title ?? ""),
  ]
    .join(" ")
    .toLowerCase();
  const fileStats = countExtensions(project);

  const scored = RULES.map((rule) => {
    const goalHits = rule.keywords.filter((keyword) => goalText.includes(keyword));
    const taskHits = rule.keywords.filter((keyword) => taskText.includes(keyword));
    const extHits = rule.extensions
      .map((ext) => ({ ext, count: fileStats[ext] ?? 0 }))
      .filter((item) => item.count > 0);
    const matchedAgent = globalAgents.find((agent) => agentMatches(agent, rule));
    const score =
      goalHits.length * 3 +
      taskHits.length * 2 +
      Math.min(3, extHits.reduce((sum, item) => sum + item.count, 0)) +
      (matchedAgent ? 4 : 0);
    return { rule, goalHits, taskHits, extHits, matchedAgent, score };
  })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  const suggestions: AgentSuggestion[] = [];
  const seen = new Set<string>();
  for (const item of scored.slice(0, 5)) {
    const key = item.matchedAgent?.id || item.rule.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const evidence: string[] = [];
    if (item.goalHits[0]) evidence.push(`目标含「${item.goalHits[0]}」`);
    if (item.taskHits[0]) evidence.push(`任务/计划含「${item.taskHits[0]}」`);
    const ext = item.extHits[0];
    if (ext) evidence.push(`资料含 ${ext.count} 份 ${ext.ext} 文件`);
    if (item.matchedAgent) evidence.push(`全局已有 Agent「${item.matchedAgent.name}」可复用`);
    if (!evidence.length) continue;

    const confidence: AgentSuggestion["confidence"] = item.score >= 6 ? "high" : item.score >= 3 ? "medium" : "low";
    const capability = item.matchedAgent?.capability || item.rule.capability;
    const instanceId = item.matchedAgent?.instanceId || defaultExecutor;
    suggestions.push({
      id: `rule-${item.rule.id}`,
      name: item.matchedAgent?.name || item.rule.name,
      role: item.matchedAgent?.role || item.rule.role,
      capability,
      reason: item.matchedAgent
        ? `全局已有「${item.matchedAgent.name}」，可以直接接入当前项目，不必新建。`
        : `项目${evidence.slice(0, 2).join("，")}，适合配置${item.rule.name}。`,
      evidence: evidence.slice(0, 4),
      confidence,
      source: "rule",
      instanceId,
      model: item.matchedAgent?.model || (instanceId ? modelForInstance(models, instanceId) : defaultModel),
      primary: false,
      matchedAgentId: item.matchedAgent?.id,
    });
    if (suggestions.length >= 3) break;
  }

  if (!suggestions.length) {
    suggestions.push({
      id: "rule-general",
      name: "协作助手",
      role: "协作",
      capability: "理解目标、拆解任务、协调进度",
      reason: "项目信息还少，先接一位通用助手；补充目标或资料后重新分析会更准。",
      evidence: [`当前有 ${analysis.basis.files} 份资料、${analysis.basis.tasks} 个任务/计划`],
      confidence: "low",
      source: "rule",
      instanceId: defaultExecutor,
      model: defaultModel,
      primary: false,
    });
  }

  if (!analysis.basis.assistants) suggestions[0].primary = true;
  return {
    basis: analysis.basis,
    suggestions,
    generatedAt: Date.now(),
    note:
      analysis.basis.files + analysis.basis.tasks === 0
        ? "项目信息还少，补充目标或资料后重新分析会更准。"
        : undefined,
    source: "rule",
  };
}

export function usableScans(items: ScanItem[]): ScanItem[] {
  return items.filter((item) => {
    const id = executorId(item);
    return Boolean(id) && id !== "demo" && (item.status === "configured" || item.status === "ready");
  });
}

export function executorId(item: ScanItem): string {
  return String(item.instanceId ?? item.name ?? "");
}

export function executorLabel(item: ScanItem): string {
  return String(item.name || item.instanceId || "执行器");
}

export function modelsForInstance(models: ModelsPayload, instanceId: string): ModelEntry[] {
  const provider = models.providers?.find((item) => item.instanceId === instanceId);
  return provider?.models ?? [];
}

export function modelForInstance(models: ModelsPayload, instanceId: string): string {
  const provider = models.providers?.find((item) => item.instanceId === instanceId);
  if (!provider) return "";
  return String(provider.current || provider.models?.[0]?.id || "");
}

export function statusHint(status?: string): string {
  const map: Record<string, string> = {
    configured: "可用",
    ready: "可用",
    needs_login: "需要登录",
    needs_install: "还没安装",
    needs_license: "需要授权",
    not_acp: "不支持 ACP",
    not_found: "没找到",
    failed: "检测失败",
    unknown: "状态未知",
  };
  return map[String(status ?? "")] ?? String(status ?? "状态未知");
}

function scoreRule(
  rule: RoleRule,
  goalText: string,
  taskText: string,
  fileStats: Record<string, number>,
  globalAgents: Assistant[],
) {
  const goalHits = rule.keywords.filter((keyword) => goalText.includes(keyword));
  const taskHits = rule.keywords.filter((keyword) => taskText.includes(keyword));
  const extCount = rule.extensions.reduce((sum, ext) => sum + (fileStats[ext] ?? 0), 0);
  const matchedAgent = globalAgents.find((agent) => agentMatches(agent, rule));
  return {
    rule,
    score: goalHits.length * 3 + taskHits.length * 2 + Math.min(3, extCount) + (matchedAgent ? 4 : 0),
  };
}

function pickProfile(scores: Array<{ rule: RoleRule; score: number }>): ProjectProfile {
  const sorted = [...scores].sort((a, b) => b.score - a.score);
  if (!sorted[0] || sorted[0].score <= 0) return "mixed";
  if (sorted[1] && sorted[1].score > 0 && sorted[1].score >= sorted[0].score - 1) return "mixed";
  return sorted[0].rule.profile;
}

function agentMatches(agent: Assistant, rule: RoleRule): boolean {
  const text = `${agent.name ?? ""} ${agent.role ?? ""} ${agent.capability ?? ""}`.toLowerCase();
  return text.includes(rule.name) || text.includes(rule.role) || rule.keywords.some((keyword) => text.includes(keyword));
}

function countExtensions(project: Project): Record<string, number> {
  const stats: Record<string, number> = { coding: 0 };
  for (const file of project.files ?? []) {
    const name = String(file.name ?? file.id ?? "").toLowerCase();
    const dot = name.lastIndexOf(".");
    const ext = dot >= 0 ? name.slice(dot) : "";
    if (!ext) continue;
    stats[ext] = (stats[ext] ?? 0) + 1;
    if (RULES.some((rule) => rule.profile === "coding" && rule.extensions.includes(ext))) stats.coding += 1;
  }
  return stats;
}

function hashText(text: string): string {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 33) ^ text.charCodeAt(index);
  }
  return (hash >>> 0).toString(36);
}
