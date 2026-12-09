// 密钥分离验证：确认 apiKey 不会出现在落盘文件里，且启动后能合回内存。
// 用法：node tools/test-secrets.mjs
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import { createStore, flushWrites } from "../storage.mjs";

const tmpDir = NodePath.join(process.cwd(), "data", ".test-secrets");
const dbFile = NodePath.join(tmpDir, "db.json");
const secretsFile = NodePath.join(tmpDir, "secrets.local.json");

const SECRET = "sk-test-DO-NOT-LEAK-1234567890";

// 复刻 server.mjs 里的三个函数（保持同步即可验证逻辑）
function readLocalSecrets() {
  try {
    const parsed = JSON.parse(NodeFs.readFileSync(secretsFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalSecrets(secrets) {
  NodeFs.mkdirSync(NodePath.dirname(secretsFile), { recursive: true });
  NodeFs.writeFileSync(secretsFile, JSON.stringify(secrets, null, 2), "utf8");
}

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
  return { ...state, customModels: stripped };
}

function mergeSecrets(state) {
  if (!state || !Array.isArray(state.customModels)) return state;
  const secrets = readLocalSecrets();
  state.customModels = state.customModels.map((item) => {
    if (item?.apiKey) return item;
    const key = secrets[`custom:${item?.id}`];
    return key ? { ...item, apiKey: key } : item;
  });
  return state;
}

function cleanup() {
  try {
    NodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
}

async function main() {
  cleanup();
  const store = createStore({ dbFile });

  // 1) 带 Key 的 db 落盘后，文件里不能出现 Key
  const db = {
    version: 1,
    customModels: [
      { id: "cm_abc", name: "DeepSeek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat", apiKey: SECRET },
    ],
  };
  await store.save(splitSecrets(db));
  await flushWrites();

  const onDisk = NodeFs.readFileSync(dbFile, "utf8");
  const leaked = onDisk.includes(SECRET);
  console.log(`落盘文件是否含明文 Key：${leaked ? "含（❌）" : "不含（✅）"}`);

  // 2) Key 必须出现在本地密钥文件里
  const localOnly = NodeFs.existsSync(secretsFile) && NodeFs.readFileSync(secretsFile, "utf8").includes(SECRET);
  console.log(`本地密钥文件保留了 Key：${localOnly ? "✅" : "❌"}`);

  // 3) 启动合并后，内存里能拿回 Key
  const loaded = mergeSecrets(await store.load());
  const restored = loaded?.customModels?.[0]?.apiKey === SECRET;
  console.log(`启动后合回内存：${restored ? "✅" : "❌"}`);

  // 4) 老数据里带明文的，迁移后也要剥掉
  const legacy = { version: 1, customModels: [{ id: "cm_old", apiKey: "sk-legacy-xyz" }] };
  await store.save(splitSecrets(legacy));
  await flushWrites();
  const legacyDisk = NodeFs.readFileSync(dbFile, "utf8");
  const legacyLeaked = legacyDisk.includes("sk-legacy-xyz");
  console.log(`老明文迁移后是否残留：${legacyLeaked ? "残留（❌）" : "已剥离（✅）"}`);

  const allOk = !leaked && localOnly && restored && !legacyLeaked;
  console.log(allOk ? "\n全部通过" : "\n存在失败项");
  cleanup();
  process.exit(allOk ? 0 : 1);
}

main().catch((error) => {
  console.error("测试异常：", error);
  cleanup();
  process.exit(1);
});
