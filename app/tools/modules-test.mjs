// 拆出来的基础模块回归：配置归一化、身份函数、工作区 git 底座。
// 单独跑：node app/tools/modules-test.mjs
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { normalizeConfig, defaultConfig, CONFIG_SECTIONS } from "../lib/config.mjs";
import { pairCode, readCookies, signCookie, verifyCookie, hashPassword, verifyPassword } from "../lib/auth.mjs";
import { GIT_IDENTITY, gitSync, snapshotGitTree, restoreCheckpoint, safeWorkspacePath } from "../lib/git.mjs";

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
} finally {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 临时目录删不掉不影响结果 */
  }
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
