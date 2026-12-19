// 一键跑完所有不需要外部 Agent 的回归：
//   node app/tools/run-tests.mjs
import { spawnSync } from "node:child_process";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const SUITES = [
  ["diff 解析", "app/tools/diff-parse-test.mjs"],
  ["基础模块（配置 / 身份 / 工作区 git / 租约）", "app/tools/modules-test.mjs"],
  ["运行事件与运行身份（纯函数）", "app/tools/run-events-test.mjs"],
  ["用量归一化与成本（纯函数）", "app/tools/usage-ledger-test.mjs"],
  ["用量统计", "app/tools/usage-test.mjs"],
  ["运行事件存储与派活组（纯函数）", "app/tools/run-store-test.mjs"],
  ["运行事件外置与容量上限（JSONL）", "app/tools/run-event-log-test.mjs"],
  ["version:10 迁移", "app/tools/migration-test.mjs"],
  ["工作区探测（占用 / 领先落后 / 合并状态）", "app/tools/worktrees-core-test.mjs"],
  ["F1 工作区看板（只读列表 / 详情 / 卡片字段）", "app/tools/worktrees-f1-test.mjs"],
  ["F2 安全合并（预检 / 冲突 / 合并检查点 / 丢弃）", "app/tools/worktrees-f2-test.mjs"],
  ["F3 独立实例（env / 端口顺延 / 启动命令）", "app/tools/worktrees-f3-test.mjs"],
  ["F4 回收与占用（未合并/有改动拒绝 / prune）", "app/tools/worktrees-f4-test.mjs"],
  ["接口回归（diff / 检查点 / 用量 / 续跑 / 租约）", "app/tools/api-tests.mjs"],
  ["运行与派活接口（事件 / token / 多 @）", "app/tools/runs-api-test.mjs"],
  ["自动配置方案（纯函数）", "app/tools/blueprint-test.mjs"],
  ["自动配置接口（生成 / 预览 / 幂等应用 / LLM 回退）", "app/tools/blueprint-api-test.mjs"],
  ["仓库对接（URL / 分支 / PR 适配 / git 编排）", "app/tools/repo-test.mjs"],
  ["仓库对接口（clone / link / pull / push / 凭据 / 权限）", "app/tools/repo-api-test.mjs"],
];

let failed = 0;
for (const [label, file] of SUITES) {
  console.log(`\n=== ${label} · ${file} ===`);
  const result = spawnSync(process.execPath, [path.join(ROOT, file)], { cwd: ROOT, stdio: "inherit" });
  if (result.status !== 0) {
    failed += 1;
    console.log(`\n[失败] ${label}`);
  }
}

console.log(failed ? `\n${failed} 套失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
