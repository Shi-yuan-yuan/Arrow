// 工作区 git 底座：仓库探测、临时索引快照、检查点回滚。
// 只依赖文件系统与 git 命令，不碰 db；消息与检查点记录仍留在 server。

import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { randomUUID } from "node:crypto";
import { parseUntracked } from "../diff.mjs";

export const GIT_IDENTITY = ["-c", "user.name=Arrow", "-c", "user.email=sameboat@local"];

export function samePath(a, b) {
  if (!a || !b) return false;
  return NodePath.resolve(a).toLowerCase() === NodePath.resolve(b).toLowerCase();
}

export function gitSync(args, cwd) {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

export function gitRun(args, cwd, indexFile) {
  return NodeChildProcess.execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    env: indexFile
      ? { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_INDEX_FILE: indexFile }
      : { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

// 放系统临时目录：数据目录可能在仓库里，留在那儿会被快照一起拍进去。
export function checkpointTempIndex() {
  return NodePath.join(NodeOs.tmpdir(), `arrow-cp-index-${process.pid}-${randomUUID().slice(0, 8)}`);
}

export function gitInfo(dir) {
  if (!dir) return null;
  try {
    const top = gitSync(["rev-parse", "--show-toplevel"], dir);
    const head = gitSync(["rev-parse", "HEAD"], dir);
    return { top, head };
  } catch {
    return null; // 不是 git 仓库就退化成文件清单
  }
}

// 只有工作区自己是仓库根时才允许拍快照 / 回滚，避免动到父仓库。
export function workspaceRepo(dir) {
  const info = gitInfo(dir);
  if (!info) return null;
  return samePath(info.top, dir) ? info : null;
}

// 只允许访问工作区内的相对路径，挡住 .. 之类的越界。
export function safeWorkspacePath(dir, relative) {
  const base = NodePath.resolve(dir);
  const raw = String(relative ?? "").replace(/\\/g, "/").trim();
  if (!raw) return null;
  const candidate = NodePath.isAbsolute(raw) ? raw : NodePath.resolve(base, raw.replace(/^\/+/, ""));
  const full = NodePath.resolve(candidate);
  // Windows 盘符大小写可能不一致（d: / D:），统一小写再比较。
  const baseLower = base.toLowerCase();
  const fullLower = full.toLowerCase();
  if (fullLower !== baseLower && !fullLower.startsWith(baseLower + NodePath.sep)) return null;
  return full;
}

// 用临时索引拍快照：不动用户/Agent 正在用的暂存区，也不新增分支。
export function snapshotGitTree(dir) {
  const info = workspaceRepo(dir);
  if (!info) return null;
  const index = checkpointTempIndex();
  try {
    gitRun(["read-tree", "HEAD"], info.top, index);
    gitRun(["add", "-A", "--", "."], info.top, index);
    const tree = gitRun(["write-tree"], info.top, index);
    const sha = gitRun([...GIT_IDENTITY, "commit-tree", tree, "-p", "HEAD", "-m", "Arrow checkpoint"], info.top);
    const listing = gitRun(["ls-tree", "-r", "-z", sha], info.top);
    const files = listing
      .split("\0")
      .filter(Boolean)
      .map((line) => line.split("\t")[1])
      .filter(Boolean);
    return { sha, head: info.head, top: info.top, files };
  } catch {
    return null;
  } finally {
    try {
      NodeFs.rmSync(index, { force: true });
    } catch {
      /* 临时索引删不掉也不影响使用 */
    }
  }
}

export function listWorkspaceFiles(top) {
  const tracked = gitSync(["ls-files", "-z"], top).split("\0").filter(Boolean);
  const untracked = parseUntracked(gitSync(["status", "--porcelain", "-uall"], top));
  return new Set([...tracked, ...untracked]);
}

// 回滚：把工作区内容整体换成快照那一刻。HEAD 不动，历史不被污染。
export function restoreCheckpoint(dir, sha, { force = false } = {}) {
  const info = workspaceRepo(dir);
  if (!info) throw new Error("这个工作区不是独立的 git 仓库，没法回滚");
  const top = info.top;
  const listing = gitRun(["ls-tree", "-r", "-z", sha], top);
  const target = new Map();
  for (const line of listing.split("\0")) {
    if (!line) continue;
    const [meta, rel] = line.split("\t");
    const blob = String(meta ?? "").split(/\s+/)[2];
    if (rel && blob) target.set(rel, blob);
  }
  if (!target.size) throw new Error("这个检查点是空的，没法回滚");

  // 冲突：检查点里的文件在之后又被改过或删过。不强制就不动，先让用户看清。
  const changed = new Set(
    gitSync(["diff", "--name-only", sha, "--", "."], top)
      .split(/\r?\n/)
      .filter(Boolean),
  );
  const conflicts = [...target.keys()].filter((rel) => changed.has(rel));
  if (conflicts.length && !force) return { conflict: conflicts, restored: [], removed: [] };

  const current = listWorkspaceFiles(top);
  const removed = [...current].filter((rel) => !target.has(rel));

  // 用临时索引把目标树写回工作区，避免改动真实暂存区。
  const index = checkpointTempIndex();
  try {
    gitRun(["read-tree", sha], top, index);
    gitRun(["checkout-index", "-a", "-f"], top, index);
  } finally {
    try {
      NodeFs.rmSync(index, { force: true });
    } catch {
      /* 忽略 */
    }
  }

  for (const rel of removed) {
    const full = safeWorkspacePath(top, rel);
    if (!full) continue;
    try {
      NodeFs.rmSync(full, { force: true, recursive: true });
    } catch {
      /* 文件可能已经没了 */
    }
    // 顺手把空出来的目录删掉，别留下空壳。
    let parent = NodePath.dirname(full);
    while (parent.toLowerCase().startsWith(`${top.toLowerCase()}${NodePath.sep}`)) {
      try {
        if (NodeFs.readdirSync(parent).length) break;
        NodeFs.rmdirSync(parent);
      } catch {
        break;
      }
      parent = NodePath.dirname(parent);
    }
  }
  return { conflict: [], restored: [...target.keys()], removed };
}
