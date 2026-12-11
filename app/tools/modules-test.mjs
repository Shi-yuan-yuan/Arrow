// 拆出来的基础模块回归：配置归一化、身份函数、工作区 git 底座。
// 单独跑：node app/tools/modules-test.mjs
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { normalizeConfig, defaultConfig, CONFIG_SECTIONS } from "../lib/config.mjs";
import { pairCode, readCookies, signCookie, verifyCookie, hashPassword, verifyPassword } from "../lib/auth.mjs";
import {
  GIT_IDENTITY,
  gitSync,
  snapshotGitTree,
  restoreCheckpoint,
  revertWorkspacePatch,
  diffAgainstTree,
  safeWorkspacePath,
} from "../lib/git.mjs";
import { createLeaseRegistry, describeLease, leaseKey } from "../lib/leases.mjs";

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  if (!ok) failed += 1;
};

// ---------- 配置 ----------
const filled = normalizeConfig({ instructions: [{ id: "i" }], skills: "bad" });
check("配置补齐所有分区", CONFIG_SECTIONS.every((key) => Array.isArray(filled[key])), JSON.stringify(Object.keys(filled)));
check("非数组分区归零", filled.skills.length === 0 && filled.instructions.length === 1);
check("空输入也能归一化", CONFIG_SECTIONS.every((key) => Array.isArray(normalizeConfig()[key])));
check("水环境模板带技能", defaultConfig("p_water").skills.length === 2);
check("未知项目给空配置", defaultConfig("nope").instructions.length === 0);

// ---------- 身份 ----------
const hash = hashPassword("s3cret");
check("密码校验通过", verifyPassword("s3cret", hash));
check("错误密码拒绝", !verifyPassword("bad", hash));
check("缺失哈希拒绝", !verifyPassword("x", ""));
check("配对码 6 位", /^[A-Z2-9]{6}$/.test(pairCode()));

const secret = "test-secret";
const cookie = signCookie({ id: "u1", exp: Date.now() + 60_000 }, secret);
check("cookie 验签", verifyCookie(cookie, secret)?.id === "u1");
check("换密钥拒绝", verifyCookie(cookie, "other") === null);
check("篡改签名拒绝", verifyCookie(`${cookie.slice(0, -1)}x`, secret) === null);
check("缺签名拒绝", verifyCookie("abc", secret) === null);
check("读 cookie 并解码", readCookies({ headers: { cookie: "a=1; b=%E4%B8%AD" } }).b === "中");

// ---------- 工作区租约 ----------
await (async () => {
  const leases = createLeaseRegistry();
  const first = leases.acquire("D:\\ws\\p1", { agentName: "小淀", label: "整理资料" });
  check("首个任务拿到租约", first.ok && Boolean(first.lease?.token));
  const second = leases.acquire("D:\\ws\\p1", { agentName: "阿蓝" });
  check("同目录第二个任务被挡住", !second.ok && second.holder?.agentName === "小淀", JSON.stringify(second));
  check("冲突话术带名字和任务", describeLease(second.holder).includes("小淀") && describeLease(second.holder).includes("整理资料"));
  check("不同目录互不影响", leases.acquire("D:\\ws\\p2", { agentName: "阿蓝" }).ok);
  check("同 token 重入放行", leases.acquire("D:\\ws\\p1", { agentName: "小淀" }, { token: first.lease.token }).ok);
  check("路径大小写归同一个键", leaseKey("D:\\WS\\P1") === leaseKey("d:\\ws\\p1"));

  let granted = null;
  leases.wait("D:\\ws\\p1", { agentName: "阿蓝", label: "接手" }).then((got) => { granted = got; });
  check("排队人数统计", leases.waitingCount("D:\\ws\\p1") === 1);
  check("释放未知 token 不误伤", leases.release("lease_nope") === false);
  leases.release(first.lease.token);
  await Promise.resolve();
  check("前一个释放后排队者接手", Boolean(granted?.lease) && granted.lease.agentName === "阿蓝", JSON.stringify(granted));
  check("接手后占用者是排队者", leases.holder("D:\\ws\\p1")?.agentName === "阿蓝");
  check("租约列表带目录与开始时间", leases.list().every((item) => item.key && item.since));
  leases.release(granted.lease.token);
  check("释放后目录空出来", leases.holder("D:\\ws\\p1") === null);

  const kept = leases.acquire("D:\\ws\\p3", { agentName: "小淀" });
  const timedOut = await leases.wait("D:\\ws\\p3", { agentName: "阿蓝" }, { timeoutMs: 25 });
  check("排队超时会退出", timedOut.ok === false && timedOut.timedOut === true, JSON.stringify(timedOut));
  check("超时后不再占排队位", leases.waitingCount("D:\\ws\\p3") === 0);
  leases.release(kept.lease.token);
})();

// ---------- 工作区 git ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-mod-test-"));
try {
  fs.writeFileSync(path.join(dir, "a.txt"), "第一版\n", "utf8");
  gitSync(["init", "-b", "main"], dir);
  gitSync(["config", "core.autocrlf", "false"], dir);
  gitSync([...GIT_IDENTITY, "add", "-A"], dir);
  gitSync([...GIT_IDENTITY, "commit", "-m", "init"], dir);

  const snap = snapshotGitTree(dir);
  check("快照拿到 sha", Boolean(snap?.sha), JSON.stringify(snap).slice(0, 120));
  check("快照列出文件", Boolean(snap?.files?.includes("a.txt")), JSON.stringify(snap?.files));

  fs.writeFileSync(path.join(dir, "a.txt"), "第二版\n", "utf8");
  fs.writeFileSync(path.join(dir, "b.txt"), "新增\n", "utf8");

  const blocked = restoreCheckpoint(dir, snap.sha, {});
  check("有改动时默认拒回滚", (blocked.conflict ?? []).includes("a.txt"), JSON.stringify(blocked));

  const forced = restoreCheckpoint(dir, snap.sha, { force: true });
  check("强制回滚恢复内容", fs.readFileSync(path.join(dir, "a.txt"), "utf8") === "第一版\n");
  check("强制回滚清掉后加文件", !fs.existsSync(path.join(dir, "b.txt")));
  check("强制回滚报告 restored", (forced.restored ?? []).includes("a.txt"));

  check("越界路径被拦截", safeWorkspacePath(dir, "../escape.txt") === null);
  check("工作区内路径放行", Boolean(safeWorkspacePath(dir, "a.txt")));

  // 按轮撤销：只反向应用这一轮的 diff，之后的改动不碰。
  const aFile = path.join(dir, "a.txt");
  const bFile = path.join(dir, "b.txt");
  fs.writeFileSync(aFile, "第二版\n", "utf8");
  fs.writeFileSync(bFile, "新增\n", "utf8");
  const turnPatch = gitSync(["diff", "--no-color", "--unified=3", "HEAD"], dir);
  const reverted = revertWorkspacePatch(dir, turnPatch, {
    untrackedFiles: [{ path: "b.txt", content: "新增\n", binary: false, truncated: false }],
  });
  check("按轮撤销恢复修改过的文件", fs.readFileSync(aFile, "utf8") === "第一版\n");
  check("按轮撤销清掉这一轮新增的文件", !fs.existsSync(bFile));
  check("按轮撤销报告恢复与删除", reverted.restored.includes("a.txt") && reverted.removed.includes("b.txt"));

  fs.writeFileSync(aFile, "第二版\n", "utf8");
  fs.writeFileSync(bFile, "新增\n", "utf8");
  const turnPatch2 = gitSync(["diff", "--no-color", "--unified=3", "HEAD"], dir);
  fs.writeFileSync(bFile, "后来改的\n", "utf8");
  const blockedByNewFile = revertWorkspacePatch(dir, turnPatch2, {
    untrackedFiles: [{ path: "b.txt", content: "新增\n", binary: false, truncated: false }],
  });
  check(
    "新增文件被后人改过时整体拒绝",
    (blockedByNewFile.conflict ?? []).includes("b.txt") && fs.readFileSync(aFile, "utf8") === "第二版\n",
  );

  fs.writeFileSync(aFile, "第二版\n", "utf8");
  const turnPatch3 = gitSync(["diff", "--no-color", "--unified=3", "HEAD"], dir);
  fs.writeFileSync(aFile, "第三版\n", "utf8");
  const blockedByPatch = revertWorkspacePatch(dir, turnPatch3, {});
  check(
    "文件内容和记录对不上时整体拒绝",
    Boolean(blockedByPatch.error) && fs.readFileSync(aFile, "utf8") === "第三版\n",
  );

  fs.writeFileSync(aFile, "第一版\n", "utf8");
  fs.writeFileSync(bFile, "只新增\n", "utf8");
  const onlyNew = revertWorkspacePatch(dir, "", {
    untrackedFiles: [{ path: "b.txt", content: "只新增\n", binary: false, truncated: false }],
  });
  check("只有新增文件也能撤", !fs.existsSync(bFile) && onlyNew.removed.includes("b.txt"));

  // 快照基线：开工前就有的未跟踪文件在快照树里，不能被算成「这一轮删了它」。
  const keepFile = path.join(dir, "keep.txt");
  fs.writeFileSync(keepFile, "早就有的\n", "utf8");
  const baseSnap = snapshotGitTree(dir);
  fs.writeFileSync(aFile, "第二版\n", "utf8");
  fs.writeFileSync(path.join(dir, "fresh.txt"), "这轮新增\n", "utf8");
  const baseDiff = diffAgainstTree(dir, baseSnap?.sha ?? "");
  check("快照基线不把旧未跟踪文件当删除", !/keep\.txt/.test(baseDiff?.patch ?? ""));
  check("快照基线带上这一轮新增文件", /fresh\.txt/.test(baseDiff?.patch ?? ""));
} finally {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 临时目录删不掉不影响结果 */
  }
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
