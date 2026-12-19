// 阶段 3 回归：项目简报、规则方案、校验与合并。纯函数，不启动服务。
// 单独跑：node app/tools/blueprint-test.mjs
import {
  buildProjectBrief,
  briefHash,
  ruleBlueprint,
  validateBlueprint,
  mergeBlueprint,
  mergeLlmBlueprint,
  isSensitiveFileName,
} from "../lib/blueprint.mjs";

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  if (!ok) failed += 1;
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(name, a === b, `期望 ${b}，实际 ${a}`);
}

const baseProject = (patch = {}) => ({
  id: "p_test",
  name: "水质趋势",
  goal: "做水质趋势分析",
  tasks: [{ title: "生成趋势表", status: "todo", owner: "我" }],
  members: [{ name: "我", role: "发起人" }],
  files: [],
  assistants: [],
  config: {},
  messages: [],
  repo: { mode: "none" },
  ...patch,
});

// ---------- 一、brief ----------
{
  const project = baseProject({
    files: [
      { name: "三年水质.csv", folder: "数据", size: 120000 },
      { name: "说明.pdf", folder: "资料", size: 8000 },
      { name: ".env", folder: "", size: 10 },
      { name: "secrets.local.json", folder: "", size: 10 },
      { name: "server.pem", folder: "", size: 10 },
    ],
    messages: [
      { author: "我", kind: "text", text: "先看趋势" },
      { author: "Agent", kind: "result", summary: "做完了" },
      { author: "Arrow", kind: "run", title: "不该进 brief" },
    ],
    repo: { mode: "local", languages: ["python"], topDirs: ["src", "tests"], url: "git@secret" },
  });
  const brief = buildProjectBrief(project);
  eq("资料只保留非敏感文件", brief.files.map((file) => file.name), ["三年水质.csv", "说明.pdf"]);
  check("敏感文件名被识别", isSensitiveFileName(".env") && isSensitiveFileName("a/server.pem") && !isSensitiveFileName("data.csv"));
  eq("brief 只收文本与结果消息", brief.recent.map((item) => item.kind), ["text", "result"]);
  check("brief 不含仓库地址", !JSON.stringify(brief).includes("git@secret"));
  check("brief 不含文件正文", !JSON.stringify(brief).includes("正文内容"));
  const hash1 = briefHash(brief);
  const hash2 = briefHash(buildProjectBrief(project));
  eq("briefHash 稳定", hash1, hash2);
  check("briefHash 随目标变化", hash1 !== briefHash(buildProjectBrief({ ...project, goal: "换一个目标" })));
}

{
  const files = Array.from({ length: 80 }, (_, index) => ({ name: `很长的资料名字_${index}_${"x".repeat(120)}.csv`, size: 1 }));
  const brief = buildProjectBrief(baseProject({ files, goal: "目".repeat(3000) }));
  check("brief 总长不超过 8KB", Buffer.byteLength(JSON.stringify(brief), "utf8") <= 8 * 1024);
  check("brief 文件数不超过 50", brief.files.length <= 50);
}

// ---------- 二、规则方案 ----------
{
  const brief = buildProjectBrief(baseProject({ goal: "做一个能用的产品" }));
  const bp = ruleBlueprint(brief, { availableInstances: [] });
  check("空项目至少 1 主 Agent + 1 角色", bp.agents.length >= 2 && bp.agents.some((agent) => agent.primary));
  check("空项目也有 why", bp.agents.every((agent) => agent.why));
  check("无执行器时 instanceId 为空", bp.agents.every((agent) => !agent.instanceId && agent.available === false));
}

{
  const project = baseProject({
    goal: "做水质趋势分析并生成趋势表",
    files: [
      { name: "2023.csv", size: 1 },
      { name: "2024.csv", size: 1 },
      { name: "2025.csv", size: 1 },
    ],
  });
  const brief = buildProjectBrief(project);
  const bp = ruleBlueprint(brief, { availableInstances: [] });
  const data = bp.agents.find((agent) => agent.key === "data");
  check("3 份 CSV + 趋势 → 数据 Agent", Boolean(data), JSON.stringify(bp.agents.map((agent) => agent.key)));
  check("数据 Agent confidence > 0.7", (data?.confidence ?? 0) > 0.7, String(data?.confidence));
  check("数据 Agent why 引用具体信号", /csv|表格|趋势|数据/i.test(data?.why ?? ""), data?.why);
}

{
  const project = baseProject({
    goal: "把 Python 仓库补上接口和测试",
    repo: { mode: "local", languages: ["python"], topDirs: ["src", "tests"] },
  });
  const bp = ruleBlueprint(buildProjectBrief(project), { availableInstances: [] });
  const keys = bp.agents.map((agent) => agent.key);
  check("Python 仓库 → 开发角色", keys.includes("dev"), keys.join(","));
  check("Python 仓库 → 测试角色", keys.includes("test"), keys.join(","));
  check("角色总数不超过 5", bp.agents.length <= 5, String(bp.agents.length));
}

{
  const brief = buildProjectBrief(baseProject());
  const bp = ruleBlueprint(brief, {
    availableInstances: [{ instanceId: "codex", name: "Codex", models: [{ id: "gpt-5.2" }] }],
  });
  check("有执行器时写入 instanceId", bp.agents.every((agent) => agent.instanceId === "codex"));
  check("有执行器时模型来自清单", bp.agents.every((agent) => agent.model === "gpt-5.2"));
  check("有执行器时 available 为 true", bp.agents.every((agent) => agent.available === true));
}

// ---------- 三、校验与合并 ----------
{
  const checked = validateBlueprint({
    agents: [
      { key: "primary", name: "主", primary: true, instanceId: "nope", model: "x", confidence: 2 },
      { key: "primary", name: "重复", primary: true, instanceId: "codex", model: "unknown" },
      { key: "a", name: "A" },
      { key: "b", name: "B" },
      { key: "c", name: "C" },
      { key: "d", name: "D" },
    ],
    config: {
      instructions: [{ label: "同名" }, { label: "同名" }, { label: "" }],
      mcp: [{ label: "不要生成命令" }],
    },
  }, { availableInstances: [{ instanceId: "codex", models: [{ id: "gpt-5.2" }] }] });
  check("角色上限 5", checked.agents.length === 5, String(checked.agents.length));
  check("主 Agent 唯一", checked.agents.filter((agent) => agent.primary).length === 1);
  check("未知执行器被清空", checked.agents[0].instanceId === "" && checked.agents[0].available === false);
  check("未知模型回退清单首项", checked.agents[1].model === "gpt-5.2", checked.agents[1].model);
  check("配置按 label 去重", checked.config.instructions.length === 1);
  check("mcp 被忽略并提示", !checked.config.mcp && checked.warnings.some((item) => item.includes("MCP")));
}

{
  const base = ruleBlueprint(buildProjectBrief(baseProject()), { availableInstances: [] });
  const merged = mergeBlueprint(base, { status: "dismissed", selection: { agents: ["data"], config: [] } });
  eq("PATCH 只调整选择", merged.selection.agents, ["data"]);
  eq("PATCH 改状态", merged.status, "dismissed");
  const llm = mergeLlmBlueprint(base, { agents: [{ key: "data", name: "LLM 数据", why: "模型判断", confidence: 0.88 }] }, { availableInstances: [] });
  eq("LLM 合并来源", llm.source, "hybrid");
  check("LLM 漏主 Agent 时补回", llm.agents.some((agent) => agent.primary));
}

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
