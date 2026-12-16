// 工作区看板骨架：四个分区占位，F1~F4 各自只填自己的那一块。
import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import { WorktreesBoardSection } from "@/components/WorktreesBoardSection";
import { WorktreesGcSection } from "@/components/WorktreesGcSection";
import { WorktreesInstanceSection } from "@/components/WorktreesInstanceSection";
import { WorktreesMergeSection } from "@/components/WorktreesMergeSection";
import type { Project } from "@/lib/types";
import { worktreeApi, type WorktreeView } from "@/lib/worktrees";

export function WorktreesModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const [views, setViews] = useState<WorktreeView[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    worktreeApi
      .list(project.id)
      .then((data) => {
        if (alive) setViews(data.worktrees ?? []);
      })
      .catch((err: Error) => {
        if (alive) setError(err.message);
      });
    return () => {
      alive = false;
    };
  }, [project.id]);

  return (
    <Modal title="工作区看板" onClose={onClose} wide>
      <div className="modal-body">
        <p className="modal-note">
          骨架阶段：当前项目有 {views.length} 位助手{error ? `（列表读取失败：${error}）` : ""}。
        </p>

        <section>
          <p className="usage-label">F1 · 工作区列表</p>
          <WorktreesBoardSection project={project} />
        </section>

        <section>
          <p className="usage-label">F2 · 安全合并</p>
          <WorktreesMergeSection project={project} />
        </section>

        <section>
          <p className="usage-label">F3 · 独立实例</p>
          <WorktreesInstanceSection project={project} />
        </section>

        <section>
          <p className="usage-label">F4 · 回收与占用</p>
          <WorktreesGcSection project={project} />
        </section>
      </div>
    </Modal>
  );
}
