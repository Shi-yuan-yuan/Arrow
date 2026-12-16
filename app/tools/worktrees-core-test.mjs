// 工作区共用探测的回归：measureDir / readWorktreeState。
// 单独跑：node app/tools/worktrees-core-test.mjs
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { measureDir, readWorktreeState, createWorktreeService, WORKTREE_PENDING } from "../lib/worktrees.mjs";
import { GIT_IDENTITY, gitSync } from "../lib/git.mjs";

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  if (!ok) failed += 1;
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "arrow-wt-core-"));

// ---------- measureDir ----------
const plain = path.join(root, "plain");
fs.mkdirSync(path.join(plain, "nested"), { recursive: true });
fs.writeFileSync(path.join(plain, "a.txt"), "12345");
fs.writeFileSync(path.join(plain, "nested", "b.txt"), "678");
fs.mkdirSync(path.join(plain, ".git", "objects"), { recursive: true });
fs.writeFileSync(path.join(plain, ".git", "objects", "big"), "x".repeat(4096));

const measured = measureDir(plain);
check("磁盘占用按文件累加", measured.bytes === 8, String(measured.bytes));
check("磁盘占用排除 .git", measured.bytes < 4096, String(measured.bytes));
check("最近活动取文件时间", typeof measured.lastAt === "number" && measured.lastAt > 0);
check("正常目录不算截断", measured.truncated === false);

const many = path.join(root, "many");
fs.mkdirSync(many, { recursive: true });
for (let i = 0; i < 6; i += 1) fs.writeFileSync(path.join(many, `f${i}.txt`), "x");
const capped = measureDir(many, { limit: 3 });
check("条目超限标记截断", capped.truncated === true);
check("截断时 size 给 null", capped.bytes === null);

check("目录不存在不炸", measureDir(path.join(root, "nope")).bytes === 0);

// ---------- readWorktreeState ----------
const repo = path.join(root, "repo");
fs.mkdirSync(repo, { recursive: true });
const git = (args, cwd) => gitSync(args, cwd);
gitSync(["init", "-b", "main"], repo);
fs.writeFileSync(path.join(repo, "README.md"), "# 项目\n");
gitSync([...GIT_IDENTITY, "add", "-A"], repo);
gitSync([...GIT_IDENTITY, "commit", "-m", "初始化"], repo);

const wt = path.join(root, "wt");
gitSync(["worktree", "add", "-b", "agent/a1", wt, "HEAD"], repo);
const clean = readWorktreeState({ git, dir: wt, branch: "agent/a1" });
check("干净工作区 dirty 为 0", clean.dirty === 0, String(clean.dirty));
check("刚建的分支不领先", clean.ahead === 0, String(clean.ahead));
check("刚建的分支不落后", clean.behind === 0, String(clean.behind));
check("已合入 main 标为 merged", clean.merged === true);
check("干净工作区带最近活动", typeof clean.lastAt === "number" && clean.lastAt > 0);
check("干净工作区带磁盘占用", typeof clean.sizeBytes === "number" && clean.sizeBytes > 0, String(clean.sizeBytes));

fs.writeFileSync(path.join(wt, "新文件.txt"), "改动");
const dirty = readWorktreeState({ git, dir: wt, branch: "agent/a1" });
check("有未提交文件 dirty 计数", dirty.dirty === 1, String(dirty.dirty));

gitSync([...GIT_IDENTITY, "add", "-A"], wt);
gitSync([...GIT_IDENTITY, "commit", "-m", "a1 的改动"], wt);
const ahead = readWorktreeState({ git, dir: wt, branch: "agent/a1" });
check("提交后 dirty 归零", ahead.dirty === 0, String(ahead.dirty));
check("提交后领先 1 个", ahead.ahead === 1, String(ahead.ahead));
check("未合并时 merged 为 false", ahead.merged === false);

gitSync([...GIT_IDENTITY, "checkout", "main"], repo);
fs.writeFileSync(path.join(repo, "main-only.txt"), "主线");
gitSync([...GIT_IDENTITY, "add", "-A"], repo);
gitSync([...GIT_IDENTITY, "commit", "-m", "主线前进"], repo);
const behind = readWorktreeState({ git, dir: wt, branch: "agent/a1" });
check("主线前进后落后 1 个", behind.behind === 1, String(behind.behind));

const missing = readWorktreeState({ git, dir: path.join(root, "gone"), branch: "agent/gone", exists: false });
check("不存在的工作区 exists 为 false", missing.exists === false);
check("不存在的工作区 size 为 null", missing.sizeBytes === null);
check("不存在的工作区 merged 为 false", missing.merged === false);

// ---------- 骨架契约 ----------
const service = createWorktreeService();
check("骨架预检标记 pending", service.previewMerge({}, "a1").pending === true);
check("骨架 env 标记 pending", service.worktreeEnv({}, "a1").pending === true);
check("骨架回收标记 pending", service.gcWorktrees({}, "a1").pending === true);
check("骨架提示文案统一", service.previewMerge({}, "a1").error.includes(WORKTREE_PENDING));

fs.rmSync(root, { recursive: true, force: true });

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
