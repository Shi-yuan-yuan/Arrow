// 阶段 3 接口回归：自动配置方案的生成 / 预览 / 调整 / 幂等应用 / LLM 回退。
// 单独跑：node app/tools/blueprint-api-test.mjs
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const ENTRY = path.join(ROOT, "app", "server.mjs");

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  if (!ok) failed += 1;
};
const eq = (name, actual, expected) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(name, a === b, `期望 ${b}，实际 ${a}`);
};

function freePort() {
  return new Promise((resolve, reject) => {
    const tester = net.createServer();
    tester.once("error", reject);
    tester.listen(0, "127.0.0.1", () => {
      const { port } = tester.address();
      tester.close(() => resolve(port));
    });
  });
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-blueprint-api-"));
const DATA = path.join(sandbox, "data");
const HOME = path.join(sandbox, "home");
const EMPTY_BIN = path.join(sandbox, "empty-bin");
for (const dir of [DATA, HOME, EMPTY_BIN]) fs.mkdirSync(dir, { recursive: true });

let BASE = "";
let cookie = "";
function startServer(port) {
  const child = spawn(process.execPath, [ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: DATA,
      HOST_MODE: "local",
      STORE_BACKEND: "file",
      SUPABASE_URL: "",
      SUPABASE_SERVICE_KEY: "",
      // 隔离本机执行器与用户配置：这一跑只认测试里显式创建的实例。
      HOME,
      USERPROFILE: HOME,
      PATH: EMPTY_BIN,
      BLUEPRINT_LLM_TIMEOUT_MS: "500",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));
  return child;
}
async function ready() {
  for (let i = 0; i < 80; i += 1) {
    try {
      if ((await fetch(`${BASE}/api/state`)).ok) return;
    } catch {
      /* 等启动 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("服务没起来");
}
async function call(pathname, init = {}) {
  const headers = { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) };
  const res = await fetch(BASE + pathname, { ...init, headers });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((item) => item.split(";")[0]).join("; ");
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
async function stop(child) {
  child.kill();
  await new Promise((r) => setTimeout(r, 700));
}

const post = (pathname, body) => call(pathname, { method: "POST", body: JSON.stringify(body ?? {}) });
const patch = (pathname, body) => call(pathname, { method: "PATCH", body: JSON.stringify(body ?? {}) });
// 数据角色的 key 固定是 data；兜底取第二个角色，避免断言写成固定字符串。
const dataKeyOf = (blueprint) =>
  (blueprint.agents ?? []).find((agent) => agent.key === "data")?.key ?? (blueprint.agents ?? [])[1]?.key;

const port = await freePort();
BASE = `http://127.0.0.1:${port}`;
const child = startServer(port);

try {
  await ready();
  await post("/api/auth/register", { email: "blueprint@test.local", password: "123456", name: "蓝图回归" });

  // ---------- 项目内容：3 份 CSV + 敏感文件 + Python 仓库 ----------
  const created = await post("/api/projects", { sentence: "把销售 CSV 整理成趋势报表，用 Python 脚本做统计" });
  const projectId = created.body.project?.id;
  check("建项目", Boolean(projectId), JSON.stringify(created.body).slice(0, 160));

  const projectDir = path.join(DATA, "workspaces", projectId);
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(projectDir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "main.py"), "print('hello')\n", "utf8");
  fs.writeFileSync(path.join(projectDir, "src", "stats.py"), "def total(rows):\n    return sum(rows)\n", "utf8");
  fs.writeFileSync(path.join(projectDir, "tests", "test_stats.py"), "def test_total():\n    assert True\n", "utf8");

  for (const name of ["sales_2024.csv", "sales_2025.csv", "sales_2026.csv", ".env", "口径说明.docx"]) {
    await post(`/api/projects/${projectId}/files`, { name });
  }

  // ---------- 规则方案：无执行器 ----------
  const generated = await post(`/api/projects/${projectId}/agents/blueprint`, { source: "rule" });
  eq("生成方案返回 200", generated.status, 200);
  const blueprint = generated.body.blueprint ?? {};
  const keys = (blueprint.agents ?? []).map((agent) => agent.key);
  check("方案带 id 与 briefHash", Boolean(blueprint.id) && /^sha1:/.test(blueprint.briefHash ?? ""), JSON.stringify({ id: blueprint.id, hash: blueprint.briefHash }));
  check("至少主 Agent + 一个匹配角色", keys.includes("primary") && keys.length >= 2, keys.join(","));
  eq("主 Agent 唯一", (blueprint.agents ?? []).filter((agent) => agent.primary).length, 1);
  check("每个角色都有依据", (blueprint.agents ?? []).every((agent) => agent.why), JSON.stringify((blueprint.agents ?? []).map((agent) => agent.why)));

  const dataAgent = (blueprint.agents ?? []).find((agent) => agent.key === "data");
  check("3 份 CSV + 趋势表 → 数据角色", Boolean(dataAgent), keys.join(","));
  check("数据角色置信度 > 0.7", (dataAgent?.confidence ?? 0) > 0.7, String(dataAgent?.confidence));
  check("Python 仓库 → 开发 / 测试角色", keys.includes("dev") && keys.includes("test"), keys.join(","));

  check("无可用执行器时实例为空", (blueprint.agents ?? []).every((agent) => agent.instanceId === ""), JSON.stringify((blueprint.agents ?? []).map((agent) => agent.instanceId)));
  check("无可用执行器时标记不可用并给引导", (blueprint.agents ?? []).every((agent) => agent.available === false && agent.conflict), JSON.stringify((blueprint.agents ?? []).map((agent) => agent.conflict)));

  const briefFiles = (blueprint.brief?.files ?? []).map((file) => file.name);
  check("brief 过滤敏感文件", !briefFiles.includes(".env"), briefFiles.join(","));
  check("brief 只有元数据不含正文", (blueprint.brief?.files ?? []).every((file) => !("text" in file) && !("content" in file)));
  check("brief 带仓库语言", (blueprint.brief?.repo?.languages ?? []).includes("python"), JSON.stringify(blueprint.brief?.repo ?? null));

  const afterGenerate = await call(`/api/projects/${projectId}`);
  eq("只生成建议，不自动创建助手", (afterGenerate.body.project?.assistants ?? []).length, 0);
  eq("生成不改全局 Agent 清单", (await call("/api/state")).body.agents?.length ?? 0, 0);

  // ---------- 预览与时效 ----------
  const preview = await call(`/api/projects/${projectId}/agents/blueprint`);
  eq("读取方案返回当前方案", preview.body.blueprint?.id, blueprint.id);
  eq("刚生成的方案不过期", preview.body.stale, false);

  // 没有执行器时不创建助手，只给出「去设置里接入」的跳过原因。
  const noExecutorApply = await post(`/api/projects/${projectId}/agents/blueprint/apply`, { agentKeys: ["primary", dataKeyOf(blueprint)], configKeys: [] });
  eq("无执行器应用不创建助手", (noExecutorApply.body.created ?? []).length, 0);
  check(
    "无执行器应用给出引导原因",
    (noExecutorApply.body.skipped ?? []).every((item) => String(item.reason ?? "").includes("执行器")),
    JSON.stringify(noExecutorApply.body.skipped ?? []),
  );

  await post(`/api/projects/${projectId}/files`, { name: "补充说明.md" });
  const stalePreview = await call(`/api/projects/${projectId}/agents/blueprint`);
  eq("项目资料变化后方案过期", stalePreview.body.stale, true);

  // ---------- 接入执行器后再生成：实例与模型来自本机清单 ----------
  const provider = await post("/api/settings/custom-models", {
    name: "回归模型",
    baseUrl: "http://127.0.0.1:9/v1",
    model: "reg-model-v1",
  });
  const providerId = provider.body.item?.id;
  check("自定义模型已创建", Boolean(providerId), JSON.stringify(provider.body).slice(0, 160));

  const regenerated = await post(`/api/projects/${projectId}/agents/blueprint`, { source: "rule" });
  const next = regenerated.body.blueprint ?? {};
  const nextKeys = (next.agents ?? []).map((agent) => agent.key);
  const dataKey = nextKeys.includes("data") ? "data" : nextKeys[1];
  const configKey = next.config?.instructions?.[0]?.key;
  check("重新生成后不过期", regenerated.body.stale === false, String(regenerated.body.stale));
  check("方案带可应用配置", Boolean(configKey), JSON.stringify(next.config?.instructions?.[0] ?? null));
  check("执行器取自本机清单", (next.agents ?? []).every((agent) => agent.instanceId === `api:${providerId}`), JSON.stringify((next.agents ?? []).map((agent) => agent.instanceId)));
  check("模型取自执行器清单", (next.agents ?? []).every((agent) => agent.model === "reg-model-v1"), JSON.stringify((next.agents ?? []).map((agent) => agent.model)));
  check("有执行器时标记可用", (next.agents ?? []).every((agent) => agent.available === true), JSON.stringify((next.agents ?? []).map((agent) => agent.available)));

  // ---------- 调整勾选 ----------
  const patched = await patch(`/api/projects/${projectId}/agents/blueprint`, {
    agentKeys: ["primary", dataKey, "ghost"],
    configKeys: [configKey, "instructions:99"],
  });
  eq("勾选角色过滤未知项", patched.body.blueprint?.selection?.agents, ["primary", dataKey]);
  eq("勾选配置过滤未知项", patched.body.blueprint?.selection?.config, [configKey]);

  // ---------- 应用：只创建勾选项 ----------
  const applied = await post(`/api/projects/${projectId}/agents/blueprint/apply`, {
    agentKeys: ["primary", dataKey],
    configKeys: [configKey],
  });
  eq("应用方案返回 200", applied.status, 200);
  eq("只创建勾选的两个角色", (applied.body.created ?? []).length, 2);
  eq("只应用勾选的一条配置", (applied.body.createdConfig ?? []).length, 1);
  eq("应用后方案状态", applied.body.blueprint?.status, "applied");

  const afterApply = await call(`/api/projects/${projectId}`);
  const assistants = afterApply.body.project?.assistants ?? [];
  eq("助手数量等于勾选数量", assistants.length, 2);
  eq("应用后主 Agent 唯一", assistants.filter((assistant) => assistant.primary).length, 1);
  check("助手记录方案来源", assistants.every((assistant) => assistant.blueprintId === applied.body.blueprint.id), JSON.stringify(assistants.map((assistant) => assistant.blueprintId)));
  const label = next.config.instructions[0].label;
  eq(
    "配置落库且不重复",
    (afterApply.body.project?.config?.instructions ?? []).filter((item) => item.label === label).length,
    1,
  );
  eq("应用不改全局 Agent 清单", (await call("/api/state")).body.agents?.length ?? 0, 0);

  // ---------- 幂等重复应用 ----------
  const again = await post(`/api/projects/${projectId}/agents/blueprint/apply`, {
    agentKeys: ["primary", dataKey],
    configKeys: [configKey],
  });
  eq("重复应用返回 200", again.status, 200);
  eq("重复应用不再创建助手", (again.body.created ?? []).length, 0);
  eq("重复应用不再加配置", (again.body.createdConfig ?? []).length, 0);
  check("重复应用给出 skipped", (again.body.skipped ?? []).length >= 3, JSON.stringify(again.body.skipped ?? []));

  // ---------- 配置批量应用 ----------
  const dupConfig = await post(`/api/projects/${projectId}/config/apply`, { section: "instructions", items: [{ label, detail: "重复项" }] });
  eq("配置按同名去重", [dupConfig.body.added?.length, dupConfig.body.skipped?.length], [0, 1]);
  const newConfig = await post(`/api/projects/${projectId}/config/apply`, { section: "instructions", items: [{ label: "人工补充口径", detail: "先说明数据来源" }] });
  eq("配置可追加新项", newConfig.body.added?.length, 1);
  const badConfig = await post(`/api/projects/${projectId}/config/apply`, { section: "mcp", items: [{ label: "不该生成" }] });
  eq("拒绝方案外配置分区", badConfig.status, 400);

  // ---------- 过期方案拒绝应用 ----------
  await post(`/api/projects/${projectId}/files`, { name: "迟到的资料.md" });
  const blocked = await post(`/api/projects/${projectId}/agents/blueprint/apply`, {});
  eq("过期方案返回 409", blocked.status, 409);
  eq("过期响应带 stale 标记", blocked.body.stale, true);

  // ---------- LLM 不可用：回退规则方案 ----------
  const llm = await post(`/api/projects/${projectId}/agents/blueprint`, { source: "llm" });
  eq("LLM 调用失败仍返回 200", llm.status, 200);
  eq("LLM 失败回退规则方案", llm.body.blueprint?.source, "rule");
  check("回退记录 llmError", Boolean(llm.body.blueprint?.llmError), JSON.stringify(llm.body.blueprint?.llmError));
  check("回退给出 warning", (llm.body.blueprint?.warnings ?? []).some((item) => String(item).includes("回退")), JSON.stringify(llm.body.blueprint?.warnings ?? []));
  check("回退仍保留角色建议", (llm.body.blueprint?.agents ?? []).length >= 2);

  // ---------- 空项目：只有目标 ----------
  const emptyProject = await post("/api/projects", { sentence: "帮我调研一下竞品" });
  const emptyId = emptyProject.body.project?.id;
  const emptyBp = (await post(`/api/projects/${emptyId}/agents/blueprint`, { source: "rule" })).body.blueprint ?? {};
  const emptyKeys = (emptyBp.agents ?? []).map((agent) => agent.key);
  check("空项目至少主 Agent + 匹配角色", emptyKeys.includes("primary") && emptyKeys.length >= 2, emptyKeys.join(","));
  check("空项目角色有依据", (emptyBp.agents ?? []).every((agent) => agent.why), JSON.stringify((emptyBp.agents ?? []).map((agent) => agent.why)));
  check("空项目命中调研 / 写作角色", emptyKeys.includes("research") || emptyKeys.includes("doc"), emptyKeys.join(","));

  // ---------- 无方案时应用 ----------
  const bareProject = await post("/api/projects", { sentence: "先占个位" });
  const bareId = bareProject.body.project?.id;
  const barePreview = await call(`/api/projects/${bareId}/agents/blueprint`);
  eq("无方案时预览为空", barePreview.body.blueprint, null);
  eq("无方案时不算过期", barePreview.body.stale, false);
  const bareApply = await post(`/api/projects/${bareId}/agents/blueprint/apply`, {});
  eq("无方案应用返回 404", bareApply.status, 404);

  // ---------- 权限：普通成员只能看不能改 ----------
  await post("/api/auth/register", { email: "member@test.local", password: "123456", name: "普通成员" });
  const forbidden = await post(`/api/projects/${projectId}/agents/blueprint`, { source: "rule" });
  eq("普通成员不能生成方案", forbidden.status, 403);
  const forbiddenApply = await post(`/api/projects/${projectId}/agents/blueprint/apply`, {});
  eq("普通成员不能应用方案", forbiddenApply.status, 403);
} finally {
  await stop(child);
  fs.rmSync(sandbox, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
