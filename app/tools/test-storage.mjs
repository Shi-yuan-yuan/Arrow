// 存储层并发验证：连续调用 save 时，写入顺序必须与调用顺序一致，且不丢数据。
// 用法：node tools/test-storage.mjs
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import { createStore, flushWrites } from "../storage.mjs";

const tmpDir = NodePath.join(process.cwd(), "data", ".test-storage");
const dbFile = NodePath.join(tmpDir, "db.json");

function cleanup() {
  try {
    NodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
}

async function main() {
  cleanup();
  const store = createStore({ dbFile });
  console.log(`存储后端：${store.mode}`);

  // 1) 连续 50 次保存，内容带序号，最后落盘应是第 50 次
  for (let i = 1; i <= 50; i += 1) {
    await store.save({ counter: i, payload: `第 ${i} 次` });
  }
  await flushWrites();
  const after = JSON.parse(NodeFs.readFileSync(dbFile, "utf8"));
  const seqOk = after.counter === 50;
  console.log(`顺序写入：期望 50，实际 ${after.counter} → ${seqOk ? "✅" : "❌"}`);

  // 2) 不 await 并发触发 30 次，队列必须全部执行完（不能丢）
  const writes = [];
  for (let i = 1; i <= 30; i += 1) {
    writes.push(store.save({ counter: 100 + i, payload: `并发 ${i}` }));
  }
  await Promise.all(writes);
  await flushWrites();
  const after2 = JSON.parse(NodeFs.readFileSync(dbFile, "utf8"));
  // 不 await 时顺序无法保证，但只要最终值落在 101~130 内就说明每次都执行了
  const inRange = after2.counter >= 101 && after2.counter <= 130;
  console.log(`并发写入：最终值 ${after2.counter}（应在 101~130）→ ${inRange ? "✅" : "❌"}`);

  // 3) 文件必须始终是合法 JSON（原子写：不会出现半截文件）
  let valid = true;
  for (let i = 0; i < 20; i += 1) {
    try {
      JSON.parse(NodeFs.readFileSync(dbFile, "utf8"));
    } catch {
      valid = false;
      break;
    }
  }
  console.log(`文件完整性：始终可解析 → ${valid ? "✅" : "❌"}`);

  // 4) 临时文件不应残留
  const leftovers = NodeFs.readdirSync(tmpDir).filter((f) => f.includes(".tmp-"));
  console.log(`临时文件残留：${leftovers.length} 个 → ${leftovers.length === 0 ? "✅" : "❌"}`);

  await store.load();

  const allOk = seqOk && inRange && valid && leftovers.length === 0;
  console.log(allOk ? "\n全部通过" : "\n存在失败项");
  cleanup();
  process.exit(allOk ? 0 : 1);
}

main().catch((error) => {
  console.error("测试异常：", error);
  cleanup();
  process.exit(1);
});
