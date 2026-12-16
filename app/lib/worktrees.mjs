// 工作区能力骨架：接口与返回形状先冻结，业务实现由 F1~F4 四条功能分支各填自己的函数。
// 骨架阶段 list / get / ensure / merge / discard 委托现有逻辑，保证 1.4.3 已发布的功能不回退；
// previewMerge / env / gc 返回 pending，路由统一回 501，前端可以按契约先写好调用。
//
// 四个功能共用同一份「只读探测」（readWorktreeState / measureDir），避免各写一遍 git 命令，
// 也避免 F1 的字段和 F2/F4 的判断对不上。
import * as NodeFs from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describeLease } from "./leases.mjs";

export const WORKTREE_PENDING = "还没实现（等对应的功能分支合入）";

// 把 git 输出按行拆开，去掉空行与首尾空白。
function outputLines(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

// gitSync / execFileSync 失败时，stderr/stdout 通常都在 error 上，取第一条有内容的给人看。
function gitErrorText(error) {
  for (const value of [error?.stderr, error?.stdout, error?.message]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return String(error ?? "");
}

// 解析 `git merge-tree --write-tree --name-only` 的输出。
// 退出码 1（有冲突）时 stdout 形如：
//   <tree-oid>
//   <冲突文件1>
//   <冲突文件2>
//
//   Auto-merging ...
//   CONFLICT (content): ...
// 冲突文件名在第一行树对象之后、第一个空行之前；信息行在空行之后（老版本可能直接在 stdout 里）。
function parseMergeTreeConflicts(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  const names = [];
  let started = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!started) {
      if (/^[0-9a-f]{40,64}$/i.test(line)) started = true;
      continue;
    }
    if (!line) break;
    if (/^(Auto-merging|CONFLICT|hint:|warning:|error:|fatal:)/i.test(line)) continue;
    if (!names.includes(line)) names.push(line);
  }
  return names;
}

// 只读地判断 main 与 branch 合并会不会冲突：`merge-tree --write-tree` 不碰索引与工作树。
// 老 git 不支持 --write-tree 或输出异常时降级为「两边都改过的文件」保守估计。
function scanMergeConflicts(git, repo, mainRef, branch) {
  try {
    git(["merge-tree", "--write-tree", "--name-only", mainRef, branch], repo);
    return { conflicts: [], conservative: false };
  } catch (error) {
    const status = Number(error?.status);
    const stdout = typeof error?.stdout === "string" ? error.stdout : String(error?.stdout ?? "");
    if (status === 1 || /^[0-9a-f]{40,64}\s*$/im.test(stdout)) {
      const names = parseMergeTreeConflicts(stdout);
      if (names.length) return { conflicts: names, conservative: false };
    }
  }
  // 降级：没有可靠的 merge-tree 输出，只比较两边各自改过的文件。
  try {
    const base = git(["merge-base", mainRef, branch], repo);
    const mainSide = new Set(outputLines(git(["diff", "--name-only", base, mainRef], repo)));
    const branchSide = outputLines(git(["diff", "--name-only", base, branch], repo));
    return { conflicts: branchSide.filter((file) => mainSide.has(file)), conservative: true };
  } catch {
    try {
      return { conflicts: outputLines(git(["diff", "--name-only", `${mainRef}...${branch}`], repo)), conservative: true };
    } catch {
      return { conflicts: [], conservative: true };
    }
  }
}

// F3 独立实例：app/ 目录用模块自身位置推导，在任一 worktree / 安装目录里都正确。
const APP_DIR = NodePath.resolve(NodePath.dirname(fileURLToPath(import.meta.url)), "..");
const INSTANCE_PORT_BASE = 4951;
const INSTANCE_PORT_TRIES = 100;

// 在 127.0.0.1 上试着 listen 一下，能绑上就算空闲；探完立刻关掉。
function probePortFree(port) {
  return new Promise((resolve) => {
    const tester = NodeNet.createServer();
    let settled = false;
    const finish = (free) => {
      if (settled) return;
      settled = true;
      resolve(free);
    };
    tester.once("error", () => finish(false));
    tester.unref?.();
    try {
      tester.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
        tester.close(() => finish(true));
      });
    } catch {
      finish(false);
    }
  });
}

// 从 startPort 起顺延找空闲端口，跳过 reserved（前面序号的 Agent 已经分到的端口），最多试 100 个。
async function pickInstancePort(startPort, reserved = new Set()) {
  for (let offset = 0; offset < INSTANCE_PORT_TRIES; offset += 1) {
    const port = startPort + offset;
    if (reserved.has(port)) continue;
    if (await probePortFree(port)) return port;
  }
  return null;
}

function powershellQuote(value) {
  return `"${String(value).replace(/`/g, "``").replace(/"/g, '`"').replace(/\$/g, "`$")}"`;
}

function posixQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// 可直接复制运行的启动命令：cd 到项目根目录，带上独立 DATA_DIR 与 PORT 启动 app/server.mjs。
function buildInstanceCommand({ dataDir, port }) {
  const rootDir = NodePath.resolve(APP_DIR, "..");
  if (process.platform === "win32") {
    return `cd ${powershellQuote(rootDir)}; $env:DATA_DIR=${powershellQuote(dataDir)}; $env:PORT="${port}"; node app/server.mjs`;
  }
  return `cd ${posixQuote(rootDir)} && DATA_DIR=${posixQuote(dataDir)} PORT=${port} node app/server.mjs`;
}

// 磁盘占用与最近活动：排除 .git，不跟进符号链接。
// 条目太多时放弃 size（返回 null），只保留 lastAt，避免看板卡住。
export function measureDir(dir, { limit = 20000 } = {}) {
  const result = { bytes: 0, lastAt: null, truncated: false };
  let seen = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let items;
    try {
      items = NodeFs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      if (item.name === ".git") continue;
      seen += 1;
      if (seen > limit) {
        result.truncated = true;
        return { bytes: null, lastAt: result.lastAt, truncated: true };
      }
      const full = NodePath.join(current, item.name);
      let stat;
      try {
        stat = NodeFs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        stack.push(full);
      } else if (stat.isFile()) {
        result.bytes += stat.size;
        if (result.lastAt === null || stat.mtimeMs > result.lastAt) result.lastAt = stat.mtimeMs;
      }
    }
  }
  return result;
}

// 工作区状态的只读探测：F1 看板、F2 合并预检、F4 回收都读这一份。
// 只跑 git 查询，不建目录、不建分支。
export function readWorktreeState({ git, dir, branch, exists = true }) {
  const state = {
    exists: Boolean(exists),
    dirty: 0,
    ahead: 0,
    behind: 0,
    lastAt: null,
    sizeBytes: null,
    merged: false,
  };
  if (!state.exists) return state;

  try {
    const status = git(["status", "--porcelain"], dir);
    state.dirty = status ? status.split("\n").filter(Boolean).length : 0;
  } catch {
    state.dirty = 0;
  }
  try {
    state.ahead = Number(git(["rev-list", "--count", `main..${branch}`], dir)) || 0;
  } catch {
    /* 分支还没提交 */
  }
  try {
    state.behind = Number(git(["rev-list", "--count", `${branch}..main`], dir)) || 0;
  } catch {
    /* 主分支还没提交 */
  }
  try {
    // 退出码 0 表示分支已经在 main 里；非 0 会被 gitSync 抛出来。
    git(["merge-base", "--is-ancestor", branch, "main"], dir);
    state.merged = true;
  } catch {
    state.merged = false;
  }
  try {
    const head = Number(git(["log", "-1", "--format=%ct"], dir)) * 1000;
    if (Number.isFinite(head) && head > 0) state.lastAt = head;
  } catch {
    /* 还没有提交 */
  }

  const measured = measureDir(dir);
  if (measured.lastAt !== null && (state.lastAt === null || measured.lastAt > state.lastAt)) {
    state.lastAt = measured.lastAt;
  }
  state.sizeBytes = measured.bytes;
  return state;
}

// F3：独立实例启动信息。只探测端口 + 在 git 工作区之外建实例数据目录，
// 不创建 Agent 的 worktree，也不初始化项目 repo。
async function resolveWorktreeEnv(adapters, project, agentId) {
  const assistants = Array.isArray(project?.assistants) ? project.assistants : [];
  const index = assistants.findIndex((item) => item.id === agentId);
  if (index < 0) return { error: "没有这位 Agent", status: 404 };

  // 序号 i 的 Agent 从 4951 + i 起找；前面序号已经分到的端口先占位，避免多 Agent 撞到同一个端口。
  const reserved = new Set();
  let chosen = null;
  let start = INSTANCE_PORT_BASE + index;
  for (let i = 0; i <= index; i += 1) {
    start = INSTANCE_PORT_BASE + i;
    const port = await pickInstancePort(start, reserved);
    if (port === null) {
      if (i === index) {
        return {
          error: `没有可用端口：从 ${start} 起连续 ${INSTANCE_PORT_TRIES} 个端口都被占用了`,
          status: 409,
        };
      }
      continue;
    }
    if (i === index) {
      chosen = port;
      break;
    }
    reserved.add(port);
  }
  if (chosen === null) {
    return {
      error: `没有可用端口：从 ${start} 起连续 ${INSTANCE_PORT_TRIES} 个端口都被占用了`,
      status: 409,
    };
  }

  const dataDir = NodePath.join(adapters.projectWorkspace(project.id), "instances", agentId);
  NodeFs.mkdirSync(dataDir, { recursive: true });
  return { agentId, dataDir, port: chosen, command: buildInstanceCommand({ dataDir, port: chosen }) };
}

// 回收时用到的几个小查询：只读，失败一律当成「没有 / 没合并」，不往外抛。
function branchRefExists(git, repo, branch) {
  try {
    git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repo);
    return true;
  } catch {
    return false;
  }
}

function branchMergedIntoMain(git, repo, branch) {
  try {
    git(["merge-base", "--is-ancestor", branch, "main"], repo);
    return true;
  } catch {
    return false;
  }
}

function gitErrorBrief(error) {
  return String(error?.stderr ?? error?.message ?? error ?? "").trim().slice(0, 300);
}

export function createWorktreeService(adapters = {}) {
  const pending = (feature, shape) => ({
    ...shape,
    error: `${feature} ${WORKTREE_PENDING}`,
    pending: true,
  });

  // 单个 Agent 的工作区视图：只读探测，不触发任何建目录 / 建分支操作。
  const worktreeView = (project, agent) => {
    const branch = `agent/${agent.id}`;
    const dir = adapters.worktreeDir(project.id, agent.id);
    const exists = Boolean(adapters.exists(dir));
    const state = readWorktreeState({ git: adapters.git, dir, branch, exists });
    const holder = exists ? adapters.leaseHolder(dir) : null;
    return {
      agentId: agent.id,
      agentName: agent.name ?? "",
      branch,
      path: dir,
      exists,
      dirty: state.dirty,
      ahead: state.ahead,
      behind: state.behind,
      lastAt: state.lastAt,
      sizeBytes: state.sizeBytes,
      leased: holder
        ? { agentName: holder.agentName ?? "", task: holder.label ?? "", since: holder.since }
        : null,
      merged: state.merged,
    };
  };

  // F2 需要共用依赖齐全才能真干活；单独 new 出来（比如骨架契约测试）仍回 pending。
  const ready = Boolean(
    adapters.git &&
      adapters.identity &&
      adapters.exists &&
      adapters.projectWorkspace &&
      adapters.worktreeDir &&
      adapters.leaseHolder &&
      adapters.recordCheckpoint,
  );
  const findAgent = (project, agentId) =>
    (project?.assistants ?? []).find((agent) => agent.id === agentId) ?? null;
  // 不调用 projectRepo：它会初始化仓库，预检和丢弃都不该有这种副作用。
  const repoOf = (project) => NodePath.join(adapters.projectWorkspace(project.id), "repo");
  const repoReady = (repo) => adapters.exists(NodePath.join(repo, ".git"));
  const dirtyLines = (text) => outputLines(text).length;

  return {
    // F1：列表 / 详情。只读探测，不建目录、分支或仓库。
    listWorktrees(project) {
      return {
        enabled: Boolean(project.parallel),
        worktrees: (project.assistants ?? []).map((agent) => {
          try {
            return worktreeView(project, agent);
          } catch (error) {
            return {
              agentId: agent.id,
              agentName: agent.name ?? "",
              branch: `agent/${agent.id}`,
              path: "",
              exists: false,
              dirty: 0,
              ahead: 0,
              behind: 0,
              lastAt: null,
              sizeBytes: null,
              leased: null,
              merged: false,
              error: String(error?.message ?? error),
            };
          }
        }),
      };
    },
    getWorktree(project, agentId) {
      const agent = (project.assistants ?? []).find((item) => item.id === agentId);
      if (!agent) return { error: "没有这位 Agent", status: 404 };
      return worktreeView(project, agent);
    },

    // 显式创建工作区：仍走现有 agentWorktree，避免列表读一次就建目录。
    ensureWorktree(project, agentId) {
      return adapters.ensure ? adapters.ensure(project, agentId) : pending("F1 工作区看板", { agentId });
    },

    // F2：合并预检与执行。
    // 只读预检：不建仓库、不提交、不合并、不打点、不碰索引和工作树。
    previewMerge(project, agentId) {
      const empty = { agentId, clean: false, conflicts: [], commits: 0, mainDirty: false };
      if (!ready) return pending("F2 安全合并", empty);
      if (!findAgent(project, agentId)) return { error: "没有这位 Agent", status: 404 };
      const branch = `agent/${agentId}`;
      const repo = repoOf(project);
      if (!repoReady(repo)) {
        return { ...empty, error: "项目仓库还没初始化，先开启并行工作区", status: 409 };
      }
      const dir = adapters.worktreeDir(project.id, agentId);
      if (!adapters.exists(dir)) {
        return { ...empty, error: "这个 Agent 还没有工作区，先创建工作区", status: 404 };
      }
      const git = adapters.git;

      let branchExists = true;
      try {
        git(["rev-parse", "--verify", `refs/heads/${branch}`], repo);
      } catch {
        branchExists = false;
      }
      if (!branchExists) {
        return { ...empty, error: "这位 Agent 的分支还没建好", status: 409 };
      }

      let commits = 0;
      try {
        commits = Number(git(["rev-list", "--count", `main..${branch}`], repo)) || 0;
      } catch {
        commits = 0;
      }

      let mainStatus = "";
      try {
        mainStatus = git(["status", "--porcelain"], repo);
      } catch {
        mainStatus = "";
      }
      const mainDirty = Boolean(mainStatus && mainStatus.trim());
      const mainChanges = dirtyLines(mainStatus);

      let worktreeDirty = 0;
      try {
        worktreeDirty = dirtyLines(git(["status", "--porcelain"], dir));
      } catch {
        worktreeDirty = 0;
      }

      const scan = scanMergeConflicts(git, repo, "main", branch);
      const conflicts = scan.conflicts;
      const clean = conflicts.length === 0 && !mainDirty;
      const notes = [];
      if (scan.conservative) notes.push("当前 git 不支持 merge-tree 预演，已按两边改过的文件保守判断冲突");
      if (worktreeDirty > 0) notes.push("工作区还有未提交改动，合并时会自动提交");
      return {
        agentId,
        branch,
        clean,
        conflicts,
        commits,
        mainDirty,
        mainChanges,
        worktreeDirty,
        ...(scan.conservative ? { conservative: true } : {}),
        ...(notes.length ? { note: notes.join("；") } : {}),
      };
    },

    mergeWorktree(project, agentId) {
      if (!ready) return pending("F2 安全合并", { agentId });
      if (!findAgent(project, agentId)) return { error: "没有这位 Agent", status: 404 };
      const branch = `agent/${agentId}`;
      const git = adapters.git;
      const repo = repoOf(project);
      const dir = adapters.worktreeDir(project.id, agentId);

      // 合并会写主工作区，丢弃会写 Agent 工作区：任一处有人在跑都先拒绝。
      const holder = adapters.leaseHolder(adapters.projectWorkspace(project.id)) ?? adapters.leaseHolder(dir);
      if (holder) {
        return { error: `${describeLease(holder)}正在这个工作区里干活，等这一轮结束再合并`, lease: holder, status: 409 };
      }
      if (!repoReady(repo)) {
        return { error: "项目仓库还没初始化，先开启并行工作区", status: 409 };
      }

      let mainStatus = "";
      try {
        mainStatus = git(["status", "--porcelain"], repo);
      } catch {
        mainStatus = "";
      }
      const mainDirty = dirtyLines(mainStatus);
      if (mainDirty > 0) {
        return { error: "主工作区有未提交的改动，先处理再合并", status: 409, dirty: mainDirty };
      }

      if (!adapters.exists(dir)) {
        return { error: "这个 Agent 还没有工作区，没有可合并的内容", status: 409 };
      }

      let pendingChanges = 0;
      try {
        pendingChanges = dirtyLines(git(["status", "--porcelain"], dir));
      } catch {
        pendingChanges = 0;
      }
      let ahead = 0;
      try {
        ahead = Number(git(["rev-list", "--count", `main..${branch}`], repo)) || 0;
      } catch {
        ahead = 0;
      }
      if (ahead === 0 && pendingChanges === 0) {
        return { error: `${branch} 没有可合并的提交`, status: 409 };
      }

      // 先把 Agent 工作区里未提交的改动提交，合并拿到的才是最新内容。
      if (pendingChanges > 0) {
        try {
          git([...adapters.identity, "add", "-A"], dir);
          git([...adapters.identity, "commit", "-m", `提交 ${branch} 的工作`], dir);
        } catch {
          /* 提交失败不在这里报，后面按可合并提交数与冲突预检兜底 */
        }
      }
      try {
        ahead = Number(git(["rev-list", "--count", `main..${branch}`], repo)) || 0;
      } catch {
        ahead = 0;
      }
      if (ahead === 0) {
        return { error: `${branch} 没有可合并的提交`, status: 409 };
      }

      // 合并前预检冲突：有冲突就不进入合并，主分支原样不动。
      const scan = scanMergeConflicts(git, repo, "main", branch);
      if (scan.conflicts.length) {
        return {
          error: `合并有冲突，先解决这些文件再合并：${scan.conflicts.slice(0, 5).join("、")}${scan.conflicts.length > 5 ? " 等" : ""}`,
          conflicts: scan.conflicts,
          status: 409,
        };
      }

      // 合并前给主分支拍检查点，成功后可以回退到合并前的状态。
      let checkpoint = null;
      try {
        checkpoint = adapters.recordCheckpoint(project, repo, { label: `合并 ${branch} 之前`, agentId });
      } catch {
        checkpoint = null;
      }

      try {
        git([...adapters.identity, "checkout", "main"], repo);
        const output = git([...adapters.identity, "merge", "--no-ff", "-m", `合并 ${branch}`, branch], repo);
        let head = "";
        try {
          head = git(["rev-parse", "--short", "HEAD"], repo);
        } catch {
          head = "";
        }
        return {
          ok: true,
          output,
          checkpoint: checkpoint
            ? { id: checkpoint.id, label: checkpoint.label, sha: checkpoint.sha }
            : null,
          head,
        };
      } catch (error) {
        let conflicts = [];
        try {
          conflicts = outputLines(git(["diff", "--name-only", "--diff-filter=U"], repo));
        } catch {
          conflicts = [];
        }
        try {
          git(["merge", "--abort"], repo);
        } catch {
          /* 还没进入合并状态时 abort 会报错，忽略 */
        }
        if (checkpoint) {
          project.checkpoints = (project.checkpoints ?? []).filter((item) => item.id !== checkpoint.id);
        }
        return {
          error: `合并没成功：${gitErrorText(error).slice(0, 300)}`,
          conflicts,
          status: 409,
        };
      }
    },

    discardWorktree(project, agentId) {
      if (!ready) return pending("F2 安全合并", { agentId });
      if (!findAgent(project, agentId)) return { error: "没有这位 Agent", status: 404 };
      const dir = adapters.worktreeDir(project.id, agentId);
      const holder = adapters.leaseHolder(dir);
      if (holder) {
        return { error: `${describeLease(holder)}还在这个 worktree 里干活，等这一轮结束再丢弃`, lease: holder, status: 409 };
      }
      const repo = repoOf(project);
      if (repoReady(repo)) {
        try {
          adapters.git(["worktree", "remove", "--force", dir], repo);
        } catch {
          /* 工作区已经没了 */
        }
        try {
          adapters.git(["branch", "-D", `agent/${agentId}`], repo);
        } catch {
          /* 分支已经没了 */
        }
      }
      return { ok: true };
    },

    // F3：独立实例启动信息。没有注入 projectWorkspace 依赖的裸服务（骨架契约测试）仍回 pending。
    worktreeEnv(project, agentId) {
      if (typeof adapters.projectWorkspace !== "function") {
        return pending("F3 独立实例", { agentId, dataDir: "", port: 0, command: "" });
      }
      return resolveWorktreeEnv(adapters, project, agentId);
    },

    // F4：回收与占用统计。
    // 只回收「分支已合入 main + 没有未提交改动 + 没人占用」的工作区；
    // 目录已经不在了的话走 prune 分支，清掉 git 里的残留记录和已合并分支。
    gcWorktrees(project, agentId) {
      // 骨架阶段（没有接 git / 仓库依赖）保持 pending 契约，方便前端先按 501 处理。
      if (!adapters.git || !adapters.projectRepo || !adapters.worktreeDir) {
        return pending("F4 回收与占用", { agentId, removed: [], kept: [] });
      }

      const agent = (project.assistants ?? []).find((item) => item.id === agentId);
      if (!agent) return { error: "没有这位 Agent", status: 404 };

      const git = adapters.git;
      const exists = adapters.exists ?? ((target) => NodeFs.existsSync(target));
      const repo = adapters.projectRepo(project.id);
      const dir = adapters.worktreeDir(project.id, agentId);
      const branch = `agent/${agentId}`;
      const label = agent.name || agentId;

      // 目录已经不在：可能是有人手动删了，先把 git 里的残留记录清掉，再处理分支。
      if (!exists(dir)) {
        let pruned = false;
        try {
          git(["worktree", "prune"], repo);
          pruned = true;
        } catch {
          /* prune 失败不挡路，下面照样尝试清分支 */
        }
        if (!branchRefExists(git, repo, branch)) {
          return {
            ok: true,
            removed: [],
            kept: [],
            pruned,
            note: `「${label}」的工作区已经不在了，没有需要清理的残留`,
          };
        }
        if (!branchMergedIntoMain(git, repo, branch)) {
          return {
            ok: true,
            removed: [],
            kept: [agentId],
            pruned,
            note: `「${label}」的工作区已经不在了，但 ${branch} 还没合并进 main，分支先留着`,
          };
        }
        try {
          git(["branch", "-d", branch], repo);
        } catch (error) {
          return {
            ok: true,
            removed: [],
            kept: [],
            pruned,
            note: `「${label}」的工作区已经不在了，但 ${branch} 没删掉：${gitErrorBrief(error)}`,
          };
        }
        return {
          ok: true,
          removed: [],
          kept: [],
          pruned,
          note: `「${label}」的工作区已经不在了，已清掉残留的 ${branch}`,
        };
      }

      // 有人正在这个工作区里干活：先不回收，等这一轮结束。
      const holder = adapters.leaseHolder?.(dir) ?? null;
      if (holder) {
        return {
          error: `${describeLease(holder)}正在这个工作区里干活，等这一轮结束再回收`,
          lease: holder,
          status: 409,
          kept: [agentId],
        };
      }

      const state = readWorktreeState({ git, dir, branch, exists: true });
      if (state.dirty > 0) {
        return {
          error: `工作区还有 ${state.dirty} 处未提交的改动，先提交/合并后再回收`,
          status: 409,
          kept: [agentId],
          dirty: state.dirty,
          sizeBytes: state.sizeBytes,
        };
      }
      if (!state.merged) {
        return {
          error: "分支还没合并进 main，不能回收",
          status: 409,
          kept: [agentId],
          ahead: state.ahead,
          sizeBytes: state.sizeBytes,
        };
      }

      // 干净工作区直接删；git 觉得不干净（比如被忽略的残留）时退回 --force，并在返回里说明。
      let forced = false;
      try {
        git(["worktree", "remove", dir], repo);
      } catch {
        try {
          git(["worktree", "remove", "--force", dir], repo);
          forced = true;
        } catch (error) {
          return {
            error: `回收没成功：${gitErrorBrief(error)}`,
            status: 409,
            kept: [agentId],
          };
        }
      }

      const notes = [];
      if (forced) notes.push("工作区里有 git 认为不干净的残留，已用 --force 清掉");

      let branchRemoved = false;
      if (branchRefExists(git, repo, branch)) {
        try {
          git(["branch", "-d", branch], repo);
          branchRemoved = true;
        } catch (error) {
          notes.push(`工作区已回收，但 ${branch} 分支没删掉：${gitErrorBrief(error)}`);
        }
      }
      try {
        git(["worktree", "prune"], repo);
      } catch {
        /* prune 只是收尾，失败不影响回收结果 */
      }

      return {
        ok: true,
        removed: [agentId],
        kept: [],
        freedBytes: state.sizeBytes,
        branchRemoved,
        ...(notes.length ? { note: notes.join("；") } : {}),
      };
    },
  };
}
