// 工作区看板：四个分区分别由 F1~F4 的组件实现。
import { Modal } from "@/components/Modal";
import { WorktreesBoardSection } from "@/components/WorktreesBoardSection";
import { WorktreesGcSection } from "@/components/WorktreesGcSection";
import { WorktreesInstanceSection } from "@/components/WorktreesInstanceSection";
import { WorktreesMergeSection } from "@/components/WorktreesMergeSection";
import type { Project } from "@/lib/types";

export function WorktreesModal({ project, onClose }: { project: Project; onClose: () => void }) {
  return (
    <Modal title="工作区看板" onClose={onClose} wide>
      <div className="modal-body">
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
