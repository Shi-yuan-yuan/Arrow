// 工作区 git 底座：仓库探测、临时索引快照、检查点回滚。
// 只依赖文件系统与 git 命令，不碰 db；消息与检查点记录仍留在 server。

import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { randomUUID } from "node:crypto";
import { parseUnifiedDiff, parseUntracked } from "../diff.mjs";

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

// 取「相对某个快照」的工作区差异，含这一轮新增的未跟踪文件。
// 用临时索引是为了不让快照里已有的未跟踪文件被误报成删除；
// 直接 git diff <sha> 会把「在树里、但没进索引」的文件当成删掉了。
export function diffAgainstTree(dir, sha) {
  const info = workspaceRepo(dir);
  if (!info) return null;
  const top = info.top;
  const index = checkpointTempIndex();
  try {
    gitRun(["read-tree", sha], top, index);
    gitRun(["add", "-A", "--", "."], top, index);
    return {
      patch: gitRun(["diff", "--cached", "--no-color", "--unified=3", sha], top, index),
      stat: gitRun(["diff", "--cached", "--stat", sha], top, index),
    };
  } catch {
    return null;
  } finally {
    try {
      NodeFs.rmSync(index, { force: true });
    } catch {
      /* 临时索引删不掉不影响结果 */
    }
  }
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

// 按轮撤销：只反向应用这一轮记录下来的 diff，不影响之后别人改的文件。
// 任何一处对不上就整体放弃（git apply 本身是原子的），交给用户改用检查点回滚。
export function revertWorkspacePatch(dir, patch, { untrackedFiles = [] } = {}) {
  const info = workspaceRepo(dir);
  if (!info) throw new Error("这个工作区不是独立的 git 仓库，没法撤销");
  const top = info.top;
  const text = String(patch ?? "").trim();
  const files = text ? parseUnifiedDiff(text).files : [];
  const binary = files.filter((file) => file.binary).map((file) => file.path);
  if (binary.length) {
    return { conflict: binary, restored: [], removed: [], error: "这一轮改了二进制文件，没法按差异撤销" };
  }

  // 先核对这一轮新建的文件有没有被后人改过；改过就不动，避免删掉别人的内容。
  const conflicts = [];
  for (const snap of untrackedFiles) {
    const full = safeWorkspacePath(top, snap.path);
    if (!full || !NodeFs.existsSync(full)) continue;
    if (snap.binary || snap.truncated) {
      conflicts.push(snap.path);
      continue;
    }
    let current = "";
    try {
      current = NodeFs.readFileSync(full, "utf8");
    } catch {
      conflicts.push(snap.path);
      continue;
    }
    if (current !== snap.content) conflicts.push(snap.path);
  }
  if (conflicts.length) {
    return { conflict: conflicts, restored: [], removed: [], error: "这一轮新建的文件之后又被改过，没法自动撤销" };
  }

  if (text) {
    const patchFile = NodePath.join(
      NodeOs.tmpdir(),
      `arrow-revert-${process.pid}-${randomUUID().slice(0, 8)}.patch`,
    );
    try {
      NodeFs.writeFileSync(patchFile, text.endsWith("\n") ? text : `${text}\n`, "utf8");
      gitRun(["apply", "-R", "--whitespace=nowarn", patchFile], top);
    } catch {
      return {
        conflict: [],
        restored: [],
        removed: [],
        error: "文件和这一轮的记录对不上（之后可能被改过），没法自动撤销",
      };
    } finally {
      try {
        NodeFs.rmSync(patchFile, { force: true });
      } catch {
        /* 临时补丁删不掉不影响结果 */
      }
    }
  }

  const removed = files.filter((file) => file.status === "added").map((file) => file.path);
  for (const snap of untrackedFiles) {
    const full = safeWorkspacePath(top, snap.path);
    if (!full || !NodeFs.existsSync(full)) continue;
    try {
      NodeFs.rmSync(full, { force: true, recursive: true });
      removed.push(snap.path);
    } catch {
      return {
        conflict: [snap.path],
        restored: [],
        removed: [],
        error: `删不掉这一轮新建的文件：${snap.path}`,
      };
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

  return {
    conflict: [],
    restored: files.filter((file) => file.status !== "added").map((file) => file.path),
    removed: [...new Set(removed)],
  };
}
