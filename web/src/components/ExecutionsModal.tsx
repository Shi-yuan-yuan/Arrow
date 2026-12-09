import { useEffect } from "react";
import { Modal } from "@/components/Modal";
import type { Execution } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

const META: Record<string, { text: string; cls: string }> = {
  working: { text: "干活中", cls: "working" },
  waiting: { text: "等你确认", cls: "waiting" },
  done: { text: "完成", cls: "done" },
  stopped: { text: "已停止", cls: "stopped" },
};

export function ExecutionsModal({ onClose }: { onClose: () => void }) {
  const executions = useApp((store) => store.data?.executions ?? []);
  const reload = useApp((store) => store.reload);
  const setActive = useApp((store) => store.setActive);
  const setView = useApp((store) => store.setView);
  const close = useUi((store) => store.close);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void reload().catch(() => {});
    }, 2500);
    return () => window.clearInterval(timer);
  }, [reload]);

  const jump = (execution: Execution) => {
    if (!execution.projectId) return;
    close();
    setActive(execution.projectId);
    setView("collab");
    window.setTimeout(() => {
      document.getElementById(`msg-${execution.runId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 120);
  };

  const list: Execution[] = executions ?? [];

  return (
    <Modal title="谁在干活" onClose={onClose}>
      {!list.length ? (
        <div className="exec-empty">
          <b>现在没有 Agent 在干活</b>
          <p>在项目里发一句话，它就会出现在这里，能看到它走到哪一步、正在写什么。</p>
        </div>
      ) : (
        <>
          <p className="modal-note">谁在干活、干到哪一步都在这。点一张卡片，进入那条消息看完整过程。</p>
          <div className="exec-list">
            {list.map((execution) => {
              const meta = META[String(execution.status)] ?? META.done;
              const seconds = Math.max(0, Math.round((Date.now() - (execution.startedAt ?? Date.now())) / 1000));
              return (
                <button className={`exec-card ${meta.cls}`.trim()} type="button" key={execution.id} onClick={() => jump(execution)}>
                  <div className="exec-top">
                    <span className={`exec-dot ${meta.cls}`.trim()} />
                    <strong>{execution.agentName}</strong>
                    <span className="exec-state">{meta.text}</span>
                    <span className="exec-time">{seconds}s</span>
                  </div>
                  <div className="exec-project">
                    {execution.projectName} · {execution.step || ""}
                  </div>
                  {execution.output ? <div className="exec-output">{execution.output.slice(-180)}</div> : null}
                </button>
              );
            })}
          </div>
        </>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" type="button" onClick={onClose}>
          关闭
        </button>
      </div>
    </Modal>
  );
}
