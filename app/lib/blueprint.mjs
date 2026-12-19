// 项目内容 → Agent 候选方案。只做纯数据变换，不碰 db、不创建助手、不读文件正文。
import { createHash } from "node:crypto";

export const BLUEPRINT_AGENT_LIMIT = 5;
export const BLUEPRINT_CONFIG_LIMIT = 10;
export const BLUEPRINT_BRIEF_LIMIT = 8 * 1024;
export const BLUEPRINT_SECTIONS = ["instructions", "connectors", "experts", "skills", "schedules"];
const SENSITIVE_FILE = /(^|\/)(?:\.env|secrets?\.local\.json|id_rsa|id_ed25519|.*\.(?:key|pem|p12|pfx))$/i;
const TABLE_EXT = new Set(["csv", "tsv", "xlsx", "xls", "json", "parquet", "ods"]);
const DOC_EXT = new Set(["docx", "doc", "pdf", "md", "txt", "pptx", "ppt"]);
const CODE_EXT = new Set(["py", "ts", "tsx", "js", "jsx", "go", "java", "rs", "rb", "php", "cs", "cpp", "c"]);

const ROLE_LIBRARY = {
  primary: {
    name: "主 Agent",
    role: "统筹拆解、派活与验收",
    capability: "拆任务、分派给子 Agent、汇总结果",
    skills: ["任务拆解", "派活与验收", "进度汇总"],
    artifactFolder: "协作产物",
  },
  data: {
    name: "数据 Agent",
    role: "数据清洗、指标计算与图表",
    capability: "读写表格、跑分析脚本、核对口径",
    skills: ["数据清洗", "指标计算", "缺失值说明"],
    artifactFolder: "数据产物",
  },
  dev: {
    name: "开发 Agent",
    role: "实现代码、接口与页面",
    capability: "改代码、跑测试、说明改动",
    skills: ["代码实现", "接口联调", "改动说明"],
    artifactFolder: "代码产物",
  },
  test: {
    name: "测试 Agent",
    role: "编写用例、跑回归与缺陷复现",
    capability: "设计用例、执行回归、记录复现步骤",
    skills: ["用例设计", "回归测试", "缺陷复现"],
    artifactFolder: "测试产物",
  },
  doc: {
    name: "写作 Agent",
    role: "资料梳理、提纲与正文",
    capability: "读资料、列提纲、写正文并标注引用",
    skills: ["资料梳理", "提纲撰写", "引用核对"],
    artifactFolder: "文档产物",
  },
  research: {
    name: "调研 Agent",
    role: "资料检索、对比与结论",
    capability: "检索资料、做对比表、给出结论与依据",
    skills: ["资料检索", "对比分析", "结论汇总"],
    artifactFolder: "调研产物",
  },
  review: {
    name: "评审 Agent",
    role: "口径、质量与合规评审",
    capability: "检查口径、质量与风险，给出修改意见",
    skills: ["口径核对", "质量评审", "风险清单"],
    artifactFolder: "评审产物",
  },
  ops: {
    name: "运维 Agent",
    role: "部署、发布与监控",
    capability: "检查环境、执行发布、整理监控项",
    skills: ["发布检查", "环境排查", "监控说明"],
    artifactFolder: "运维产物",
  },
};

const clampText = (value, max) => String(value ?? "").trim().slice(0, max);
const clampNumber = (value, min, max, fallback = 0) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
};
const extOf = (name) => {
  const match = String(name ?? "").toLowerCase().match(/\.([a-z0-9]+)$/);
  return match ? match[1] : "";
};
const unique = (list) => [...new Set(list.filter(Boolean))];
const byteLength = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value)
    .sort()
    .reduce((result, key) => {
      result[key] = stable(value[key]);
      return result;
    }, {});
}

/** 项目资料文件名过滤：密钥、环境文件、证书等不进入 brief。 */
export function isSensitiveFileName(name) {
  return SENSITIVE_FILE.test(String(name ?? "").replace(/\\/g, "/").trim());
}

/**
 * 抽取可发给规则引擎/模型的项目简报。默认只含元数据，不含文件正文。
 */
export function buildProjectBrief(project = {}, options = {}) {
  const repoInput = options.repo && typeof options.repo === "object" ? options.repo : project.repo ?? {};
  const files = (Array.isArray(project.files) ? project.files : [])
    .filter((file) => !isSensitiveFileName(file?.name))
    .slice(0, 50)
    .map((file) => ({
      name: clampText(file?.name, 160),
      ext: extOf(file?.name),
      folder: clampText(file?.folder ?? file?.folderName, 80),
      size: Math.max(0, Number(file?.size) || 0),
    }))
    .filter((file) => file.name);

  const tasks = (Array.isArray(project.tasks) ? project.tasks : [])
    .slice(0, 20)
    .map((task) => ({
      title: clampText(task?.title ?? task?.name, 160),
      state: clampText(task?.status ?? task?.state, 24),
      owner: clampText(task?.owner, 40),
    }))
    .filter((task) => task.title);

  const members = (Array.isArray(project.members) ? project.members : [])
    .slice(0, 10)
    .map((member) => ({ name: clampText(member?.name, 40), role: clampText(member?.role, 40) }))
    .filter((member) => member.name);

  const agents = (Array.isArray(project.assistants) ? project.assistants : [])
    .slice(0, 8)
    .map((agent) => ({
      name: clampText(agent?.name, 60),
      role: clampText(agent?.role, 80),
      instanceId: clampText(agent?.instanceId, 80),
      primary: Boolean(agent?.primary),
    }))
    .filter((agent) => agent.name);

  const config = project.config && typeof project.config === "object" ? project.config : {};
  const recent = (Array.isArray(project.messages) ? project.messages : [])
    .filter((message) => message?.kind === "text" || message?.kind === "result")
    .slice(-10)
    .map((message) => ({
      author: clampText(message?.author, 40),
      kind: clampText(message?.kind, 16),
      text: clampText(message?.text ?? message?.summary, 120),
    }))
    .filter((message) => message.text);

  const repo = {
    mode: clampText(repoInput?.mode ?? "none", 20),
    languages: unique((Array.isArray(repoInput?.languages) ? repoInput.languages : []).map((item) => clampText(item, 24))).slice(0, 8),
    topDirs: unique((Array.isArray(repoInput?.topDirs) ? repoInput.topDirs : []).map((item) => clampText(item, 40))).slice(0, 12),
  };

  const brief = {
    goal: clampText(project.goal ?? project.name, 300),
    name: clampText(project.name, 100),
    tasks,
    members,
    files,
    repo,
    agents,
    config: {
      instructions: (config.instructions ?? []).length,
      skills: (config.skills ?? []).length,
      mcp: (config.mcp ?? []).length,
    },
    recent,
  };

  // 兼容调用方显式传入正文：只有 includeDocText 为 true 才收，且总长仍受 8KB 限制。
  if (options.includeDocText && Array.isArray(options.docTexts)) {
    brief.docTexts = options.docTexts
      .slice(0, 5)
      .map((item) => ({
        name: clampText(item?.name, 120),
        text: clampText(item?.text, 2000),
      }))
      .filter((item) => item.name && item.text);
  }

  while (byteLength(brief) > BLUEPRINT_BRIEF_LIMIT) {
    if (brief.recent.length) brief.recent.pop();
    else if (brief.files.length > 1) brief.files.pop();
    else if (brief.tasks.length > 1) brief.tasks.pop();
    else if (brief.docTexts?.length) brief.docTexts.pop();
    else {
      brief.goal = brief.goal.slice(0, Math.max(20, Math.floor(brief.goal.length / 2)));
      if (brief.goal.length <= 20) break;
    }
  }
  return brief;
}

export function briefHash(brief) {
  const digest = createHash("sha1").update(JSON.stringify(stable(brief))).digest("hex");
  return `sha1:${digest}`;
}

function evidenceLine(parts) {
  const seen = unique(parts.map((part) => String(part ?? "").trim()).filter(Boolean));
  return seen.join("；");
}

function confidenceFor(score, evidenceCount) {
  return Math.min(0.95, 0.45 + score * 0.07 + (evidenceCount > 1 ? 0.05 : 0));
}

function pickExecutor(availableInstances = []) {
  return (Array.isArray(availableInstances) ? availableInstances : []).find(
    (item) => item && item.instanceId && item.available !== false,
  ) ?? null;
}

function agentFromTemplate(key, options = {}) {
  const template = ROLE_LIBRARY[key] ?? ROLE_LIBRARY.research;
  return {
    key,
    name: options.name ?? template.name,
    role: options.role ?? template.role,
    why: options.why ?? "",
    instanceId: options.instanceId ?? "",
    model: options.model ?? "",
    capability: options.capability ?? template.capability,
    artifactFolder: options.artifactFolder ?? template.artifactFolder,
    primary: Boolean(options.primary),
    skills: Array.isArray(options.skills) ? options.skills.slice(0, 8) : template.skills,
    confidence: options.confidence ?? 0.5,
    available: options.available ?? false,
    conflict: options.conflict ?? "",
  };
}

/**
 * 规则引擎：根据 brief 打分，生成 1 个主 Agent + 1~4 个执行 Agent。
 * 不联网，不选模型名之外的任何运行参数。
 */
export function ruleBlueprint(brief = {}, options = {}) {
  const text = [
    brief.goal,
    ...(brief.tasks ?? []).map((task) => task.title),
    ...(brief.recent ?? []).map((item) => item.text),
  ].join("\n");
  const files = Array.isArray(brief.files) ? brief.files : [];
  const repo = brief.repo && typeof brief.repo === "object" ? brief.repo : {};
  const languages = Array.isArray(repo.languages) ? repo.languages : [];
  const topDirs = Array.isArray(repo.topDirs) ? repo.topDirs : [];
  const extCount = new Map();
  for (const file of files) extCount.set(file.ext, (extCount.get(file.ext) ?? 0) + 1);
  const tableFiles = files.filter((file) => TABLE_EXT.has(file.ext));
  const docFiles = files.filter((file) => DOC_EXT.has(file.ext));
  const codeFiles = files.filter((file) => CODE_EXT.has(file.ext));
  const hasTestsDir = topDirs.some((dir) => /^(test|tests|spec|__tests__)$/i.test(dir));
  const words = (patterns) => unique(patterns.filter((pattern) => pattern.test(text)).map((pattern) => pattern.source.replace(/[\\^$.*+?()[\]{}|]/g, "")));
  const dataWords = words([/数据/, /统计/, /趋势/, /指标/, /报表/, /分析/, /可视化/]);
  const devWords = words([/开发/, /接口/, /页面/, /脚本/, /功能/, /实现/, /后端/, /前端/]);
  const testWords = words([/测试/, /用例/, /验收/, /自动化/]);
  const docWords = words([/报告/, /论文/, /提纲/, /综述/, /文档/, /写作/]);
  const researchWords = words([/调研/, /对比/, /资料/, /访谈/, /竞品/, /研究/]);
  const reviewWords = words([/评审/, /合规/, /质量/, /审核/]);
  const opsWords = words([/部署/, /发布/, /监控/, /运维/, /上线/]);

  const scored = [];
  const pushScore = (key, score, evidence) => {
    if (score <= 0) return;
    scored.push({ key, score, evidence: evidence.filter(Boolean) });
  };

  pushScore(
    "data",
    Math.min(6, tableFiles.length * 2) + dataWords.length * 2,
    [
      tableFiles.length ? `资料区有 ${tableFiles.length} 份表格（${tableFiles.slice(0, 3).map((file) => file.name).join("、")}）` : "",
      dataWords.length ? `目标或任务里出现「${dataWords.slice(0, 3).join("、")}」` : "",
    ],
  );
  pushScore(
    "dev",
    (languages.length ? 3 : 0) + (codeFiles.length ? 2 : 0) + devWords.length,
    [
      languages.length ? `仓库语言：${languages.slice(0, 4).join("、")}` : "",
      codeFiles.length ? `工作区有 ${codeFiles.length} 个代码文件` : "",
      devWords.length ? `目标或任务里出现「${devWords.slice(0, 3).join("、")}」` : "",
    ],
  );
  pushScore(
    "test",
    (hasTestsDir ? 3 : 0) + testWords.length * 2 + (languages.length ? 1 : 0),
    [
      hasTestsDir ? `仓库有测试目录（${topDirs.filter((dir) => /^(test|tests|spec|__tests__)$/i.test(dir)).join("、")}）` : "",
      testWords.length ? `目标或任务里出现「${testWords.slice(0, 3).join("、")}」` : "",
      languages.length && !hasTestsDir ? `仓库有 ${languages.slice(0, 3).join("、")} 代码，建议补测试角色` : "",
    ],
  );
  pushScore(
    "doc",
    Math.min(4, docFiles.length * 2) + docWords.length * 2,
    [
      docFiles.length ? `资料区有 ${docFiles.length} 份文档（${docFiles.slice(0, 3).map((file) => file.name).join("、")}）` : "",
      docWords.length ? `目标或任务里出现「${docWords.slice(0, 3).join("、")}」` : "",
    ],
  );
  pushScore(
    "research",
    researchWords.length * 2,
    [researchWords.length ? `目标或任务里出现「${researchWords.slice(0, 3).join("、")}」` : ""],
  );
  pushScore(
    "review",
    reviewWords.length * 2,
    [reviewWords.length ? `目标或任务里出现「${reviewWords.slice(0, 3).join("、")}」` : ""],
  );
  pushScore(
    "ops",
    opsWords.length * 2,
    [opsWords.length ? `目标或任务里出现「${opsWords.slice(0, 3).join("、")}」` : ""],
  );

  scored.sort((a, b) => b.score - a.score);
  const picked = scored.filter((item) => item.score >= 2).slice(0, BLUEPRINT_AGENT_LIMIT - 1);
  if (!picked.length) {
    picked.push({
      key: "research",
      score: 1,
      evidence: ["项目还没有明确的执行信号，先用调研 Agent 摸清资料与约束"],
    });
  }

  const executor = pickExecutor(options.availableInstances);
  const instanceId = executor?.instanceId ?? "";
  const model = executor?.models?.[0]?.id ?? executor?.model ?? "";
  const available = Boolean(executor);
  const conflict = available ? "" : "本机没有检测到可用执行器，先保存角色建议，去设置里接入后再应用";

  const agents = [
    agentFromTemplate("primary", {
      why: evidenceLine([
        brief.goal ? `项目目标：${clampText(brief.goal, 80)}` : "",
        (brief.tasks ?? []).length ? `已有 ${brief.tasks.length} 条任务` : "",
      ]) || "项目需要一个统筹角色来拆解与验收",
      instanceId,
      model,
      primary: true,
      confidence: 0.9,
      available,
      conflict,
    }),
    ...picked.map((item) =>
      agentFromTemplate(item.key, {
        why: evidenceLine(item.evidence),
        instanceId,
        model,
        confidence: confidenceFor(item.score, item.evidence.length),
        available,
        conflict,
      }),
    ),
  ];

  const config = { instructions: [], connectors: [], experts: [], skills: [], schedules: [], mcp: [] };
  const addItem = (section, label, detail) => {
    const key = `${section}:${config[section].length}`;
    config[section].push({ key, label: clampText(label, 100), detail: clampText(detail, 300), enabled: true });
  };
  addItem("instructions", "每轮结束说明改了什么", "列出改动的文件、结论和下一步，便于主 Agent 汇总。");
  if (agents.some((agent) => agent.key === "data")) {
    addItem("instructions", "结论前先给数据来源", "涉及数字时先说明数据来自哪份资料、哪个字段。");
    addItem("skills", "数据清洗", "处理缺失值、重复值和单位换算，并说明处理口径。");
  }
  if (agents.some((agent) => agent.key === "dev")) {
    addItem("instructions", "改动前先跑现有测试", "先确认基线，再改代码；失败时保留复现步骤。");
    addItem("skills", "代码实现", "按任务拆分提交，改完说明影响范围。");
  }
  if (agents.some((agent) => agent.key === "test")) addItem("skills", "回归测试", "覆盖主路径、边界与失败分支。");
  if (agents.some((agent) => agent.key === "doc")) addItem("skills", "资料梳理", "先列资料缺口，再写提纲与正文。");
  if (agents.some((agent) => agent.key === "research")) addItem("skills", "对比分析", "用表格列维度、来源与结论。");
  if ((brief.files ?? []).length) addItem("connectors", "项目资料库", "统一从资料区取文件，避免各 Agent 各存一份。");
  if (agents.some((agent) => ["data", "review"].includes(agent.key))) {
    addItem("experts", "数据口径评审", "检查指标定义、样本范围与结论是否匹配。");
  }

  return {
    source: "rule",
    brief,
    agents: agents.slice(0, BLUEPRINT_AGENT_LIMIT),
    config,
    warnings: [],
  };
}

/** 校验并收敛方案：角色上限、主 Agent 唯一、实例/模型存在、配置去重。 */
export function validateBlueprint(blueprint = {}, options = {}) {
  const warnings = Array.isArray(blueprint.warnings) ? [...blueprint.warnings] : [];
  const instances = Array.isArray(options.availableInstances) ? options.availableInstances : null;
  const seenKeys = new Set();
  const rawAgents = Array.isArray(blueprint.agents) ? blueprint.agents : [];
  const agents = rawAgents.slice(0, BLUEPRINT_AGENT_LIMIT).map((agent, index) => {
    let key = clampText(agent?.key, 32).toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!key || seenKeys.has(key)) key = `agent${index + 1}`;
    seenKeys.add(key);
    const next = {
      key,
      name: clampText(agent?.name, 60) || `Agent ${index + 1}`,
      role: clampText(agent?.role, 120),
      why: clampText(agent?.why, 300),
      instanceId: clampText(agent?.instanceId, 80),
      model: clampText(agent?.model, 120),
      capability: clampText(agent?.capability, 300),
      artifactFolder: clampText(agent?.artifactFolder, 80),
      primary: Boolean(agent?.primary),
      skills: unique((Array.isArray(agent?.skills) ? agent.skills : []).map((skill) => clampText(skill, 40))).slice(0, 8),
      confidence: clampNumber(agent?.confidence, 0, 1, 0.5),
      available: agent?.available !== false,
      conflict: clampText(agent?.conflict, 200),
    };
    if (instances) {
      const found = next.instanceId ? instances.find((item) => item.instanceId === next.instanceId) : null;
      if (!found) {
        if (next.instanceId) warnings.push(`执行器 ${next.instanceId} 不在本机清单，已清空`);
        next.instanceId = "";
        next.model = "";
        next.available = false;
        next.conflict = next.conflict || "本机未检测到该执行器";
      } else {
        const models = Array.isArray(found.models) ? found.models : [];
        if (next.model && models.length && !models.some((model) => model.id === next.model)) {
          warnings.push(`${next.name} 的模型 ${next.model} 不在本机清单，已回退`);
          next.model = models[0]?.id ?? found.model ?? "";
          next.conflict = "模型不在本机清单，已回退到默认模型";
        }
        if (!next.model) next.model = models[0]?.id ?? found.model ?? "";
        next.available = true;
        if (!next.conflict || next.conflict.includes("未检测到")) next.conflict = "";
      }
    }
    if (!instances && !next.instanceId) next.available = false;
    return next;
  });

  if (!agents.length) {
    agents.push(
      agentFromTemplate("primary", {
        primary: true,
        why: "方案里没有可用角色，先保留一个主 Agent 兜底",
        confidence: 0.4,
        available: false,
        conflict: "本机没有可用执行器",
      }),
    );
  }
  let primarySeen = false;
  for (const agent of agents) {
    if (agent.primary && !primarySeen) primarySeen = true;
    else if (agent.primary) {
      agent.primary = false;
      warnings.push("只保留一个主 Agent，其余改为执行 Agent");
    }
  }
  if (!primarySeen) agents[0].primary = true;

  const config = {};
  for (const section of BLUEPRINT_SECTIONS) {
    const seenLabels = new Set();
    const items = (Array.isArray(blueprint.config?.[section]) ? blueprint.config[section] : [])
      .slice(0, BLUEPRINT_CONFIG_LIMIT)
      .map((item, index) => ({
        key: `${section}:${index}`,
        label: clampText(item?.label, 100),
        detail: clampText(item?.detail, 300),
        enabled: item?.enabled !== false,
      }))
      .filter((item) => {
        if (!item.label) return false;
        const label = item.label.toLowerCase();
        if (seenLabels.has(label)) {
          warnings.push(`配置「${item.label}」重复，已跳过`);
          return false;
        }
        seenLabels.add(label);
        return true;
      });
    config[section] = items;
  }
  if (Array.isArray(blueprint.config?.mcp) && blueprint.config.mcp.length) {
    warnings.push("方案不生成 MCP 启动命令，mcp 建议已忽略");
  }

  const agentKeys = agents.map((agent) => agent.key);
  const configKeys = BLUEPRINT_SECTIONS.flatMap((section) => (config[section] ?? []).map((item) => item.key));
  const selection = {
    agents: (Array.isArray(blueprint.selection?.agents) ? blueprint.selection.agents : agents.filter((agent) => agent.available !== false).map((agent) => agent.key))
      .filter((key) => agentKeys.includes(key)),
    config: (Array.isArray(blueprint.selection?.config) ? blueprint.selection.config : configKeys)
      .filter((key) => configKeys.includes(key)),
  };

  return {
    ...blueprint,
    source: ["rule", "llm", "hybrid"].includes(blueprint.source) ? blueprint.source : "rule",
    status: ["proposed", "applied", "dismissed", "stale"].includes(blueprint.status) ? blueprint.status : "proposed",
    agents,
    config,
    selection,
    warnings: unique(warnings),
  };
}

/** 合并选择/局部修改；按 key 合并不重建，保证幂等。 */
export function mergeBlueprint(base = {}, patch = {}) {
  const next = {
    ...base,
    agents: Array.isArray(base.agents) ? base.agents.map((agent) => ({ ...agent, skills: [...(agent.skills ?? [])] })) : [],
    config: {},
    selection: {
      agents: Array.isArray(base.selection?.agents) ? [...base.selection.agents] : [],
      config: Array.isArray(base.selection?.config) ? [...base.selection.config] : [],
    },
  };
  for (const section of BLUEPRINT_SECTIONS) {
    next.config[section] = Array.isArray(base.config?.[section])
      ? base.config[section].map((item) => ({ ...item }))
      : [];
  }
  for (const key of ["status", "source", "model", "appliedAt", "dismissedAt"]) {
    if (patch[key] !== undefined) next[key] = patch[key];
  }
  if (Array.isArray(patch.agents)) {
    for (const item of patch.agents) {
      const target = next.agents.find((agent) => agent.key === item?.key);
      if (!target) continue;
      for (const field of ["name", "role", "why", "instanceId", "model", "capability", "artifactFolder", "primary", "available", "conflict"]) {
        if (item[field] !== undefined) target[field] = item[field];
      }
      if (item.confidence !== undefined) target.confidence = clampNumber(item.confidence, 0, 1, target.confidence);
      if (Array.isArray(item.skills)) target.skills = item.skills.map((skill) => clampText(skill, 40)).slice(0, 8);
    }
  }
  if (patch.selection && typeof patch.selection === "object") {
    if (Array.isArray(patch.selection.agents)) {
      next.selection.agents = patch.selection.agents.filter((key) => next.agents.some((agent) => agent.key === key));
    }
    if (Array.isArray(patch.selection.config)) {
      const keys = BLUEPRINT_SECTIONS.flatMap((section) => (next.config[section] ?? []).map((item) => item.key));
      next.selection.config = patch.selection.config.filter((key) => keys.includes(key));
    }
  }
  return next;
}

/** 把模型返回的方案并入规则方案；失败时保留规则结果。 */
export function mergeLlmBlueprint(rule = {}, llm = {}, options = {}) {
  const base = validateBlueprint(rule, options);
  if (!llm || !Array.isArray(llm.agents) || !llm.agents.length) return base;
  const checked = validateBlueprint({
    ...base,
    ...llm,
    source: "hybrid",
    brief: base.brief,
    status: base.status,
  }, options);
  if (!checked.agents.length) return base;
  // 模型若漏掉主 Agent，用规则的主 Agent 补回，避免方案没有协调者。
  if (!checked.agents.some((agent) => agent.primary)) {
    const primary = base.agents.find((agent) => agent.primary);
    if (primary) checked.agents.unshift({ ...primary, primary: true });
  }
  for (const agent of checked.agents) {
    const fallback = base.agents.find((item) => item.key === agent.key);
    if (!fallback) continue;
    if (!agent.capability) agent.capability = fallback.capability;
    if (!agent.artifactFolder) agent.artifactFolder = fallback.artifactFolder;
    if (!agent.skills?.length) agent.skills = fallback.skills;
    if (!agent.why) agent.why = fallback.why;
  }
  checked.source = "hybrid";
  checked.warnings = unique([...(base.warnings ?? []), ...(checked.warnings ?? [])]);
  return validateBlueprint(checked, options);
}
