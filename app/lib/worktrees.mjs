// 工作区看板骨架：先把接口和返回形状冻结，业务实现由 F1~F4 四条功能分支各填自己的函数。
// 骨架阶段 list / get / ensure / merge / discard 委托给现有逻辑，保证 1.4.3 已发布的功能不回退；
// previewMerge / env / gc 返回 pending，路由统一回 501，前端可以按契约先写好调用。

export const WORKTREE_PENDING = "还没实现（等对应的功能分支合入）";

export function createWorktreeService(adapters = {}) {
  const pending = (feature, shape) => ({
    ...shape,
    error: `${feature} ${WORKTREE_PENDING}`,
    pending: true,
  });

  return {
    // F1：列表 / 详情。骨架阶段委托现有实现；F1 改成只读、并补齐 dirty/ahead/behind/size 等字段。
    listWorktrees(project) {
      return adapters.list ? adapters.list(project) : pending("F1 工作区看板", { enabled: false, worktrees: [] });
    },
    getWorktree(project, agentId) {
      return adapters.get ? adapters.get(project, agentId) : pending("F1 工作区看板", { agentId, exists: false });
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
