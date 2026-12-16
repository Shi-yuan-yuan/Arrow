// 工作区能力骨架：接口与返回形状先冻结，业务实现由 F1~F4 四条功能分支各填自己的函数。
// 骨架阶段 list / get / ensure / merge / discard 委托现有逻辑，保证 1.4.3 已发布的功能不回退；
// previewMerge / env / gc 返回 pending，路由统一回 501，前端可以按契约先写好调用。
//
// 四个功能共用同一份「只读探测」（readWorktreeState / measureDir），避免各写一遍 git 命令，
// 也避免 F1 的字段和 F2/F4 的判断对不上。
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

export const WORKTREE_PENDING = "还没实现（等对应的功能分支合入）";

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

    // F2：合并预检与执行。执行委托现有逻辑；预检是全新能力，先返回 pending。
    previewMerge(_project, agentId) {
      return pending("F2 安全合并", { agentId, clean: false, conflicts: [], commits: 0 });
    },
    mergeWorktree(project, agentId) {
      return adapters.merge ? adapters.merge(project, agentId) : pending("F2 安全合并", { agentId });
    },
    discardWorktree(project, agentId) {
      return adapters.discard ? adapters.discard(project, agentId) : pending("F2 安全合并", { agentId });
    },

    // F3：独立实例启动信息。
    worktreeEnv(_project, agentId) {
      return pending("F3 独立实例", { agentId, dataDir: "", port: 0, command: "" });
    },

    // F4：回收与占用统计。
    gcWorktrees(_project, agentId) {
      return pending("F4 回收与占用", { agentId, removed: [], kept: [] });
    },
  };
}
