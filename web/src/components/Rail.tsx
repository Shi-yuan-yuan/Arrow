import { useState } from "react";
import { AssistantModal } from "@/components/AssistantModal";
import { Avatar } from "@/components/Avatar";
import { CheckpointsModal } from "@/components/CheckpointsModal";
import { ConfigModal } from "@/components/ConfigModal";
import { Icon } from "@/components/icons";
import { InviteModal } from "@/components/InviteModal";
import { CONFIG_SECTIONS } from "@/lib/configMeta";
import type { Project } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

export function Rail({ project }: { project: Project }) {
  const removeAssistant = useApp((store) => store.removeAssistant);
  const notify = useApp((store) => store.notify);
  const openOverlay = useUi((store) => store.open);

  const [assistantOpen, setAssistantOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [configSection, setConfigSection] = useState<string | null>(null);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [removing, setRemoving] = useState("");

  const assistants = project.assistants ?? [];
  const members = project.members ?? [];
  const tasks = project.tasks ?? [];
  const done = tasks.filter((task) => task.state === "done").length;
  const pending = (project.messages ?? []).filter((message) => message.kind === "question" && !message.answer).length;

  const remove = async (id: string, name: string) => {
    if (!window.confirm(`把「${name}」移出项目？已经和它聊过的记录会保留。`)) return;
    setRemoving(id);
    try {
      await removeAssistant(project.id, id);
      notify(`${name} 已移出项目`);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setRemoving("");
    }
  };

  return (
    <aside className="rail">
      <div className="rail-head">
        <h3>项目配置</h3>
        <span>{project.parallel ? "并行已开" : "并行未开"}</span>
      </div>

      <div className="rail-body">
        <div className="rail-cards">
          {CONFIG_SECTIONS.map((section) => {
            const list = project.config?.[section.id] ?? [];
            const active = list.filter((item) => item.enabled !== false).length;
            return (
              <button className="config-card" type="button" key={section.id} onClick={() => setConfigSection(section.id)}>
                <span className="cfg-icon">
                  <Icon name={section.icon} className="size-4" />
                </span>
                <span className="cfg-copy">
                  <strong>{section.title}</strong>
                  <small>{section.desc}</small>
                </span>
                <span className="cfg-count">{active ? `${active} 项` : "未配置"}</span>
              </button>
            );
          })}
          <button className="config-card" type="button" onClick={() => setCheckpointsOpen(true)}>
            <span className="cfg-icon">
              <Icon name="history" className="size-4" />
            </span>
            <span className="cfg-copy">
              <strong>检查点</strong>
              <small>按轮次回看和回滚工作区</small>
            </span>
            <span className="cfg-count">时间线</span>
          </button>
          <button className="config-card" type="button" onClick={() => openOverlay("parallel")}>
            <span className="cfg-icon">
              <Icon name="folder" className="size-4" />
            </span>
            <span className="cfg-copy">
              <strong>并行工作区</strong>
              <small>{project.parallel ? "每位 Agent 独立 worktree" : "开启后互不覆盖"}</small>
            </span>
            <span className="cfg-count">{project.parallel ? "已开启" : "未开启"}</span>
          </button>
        </div>

        <div className="rail-section">
          <div className="rail-section-head">
            <span>协作成员</span>
            <span>
              {members.length + assistants.length} 人
            </span>
          </div>
          <div className="rail-people">
            {[...members, ...assistants].slice(0, 12).map((person) => (
              <span className="rail-person" key={`${person.name}-${person.id ?? ""}`} title={person.name}>
                <Avatar name={person.name} color={person.color ?? "#4b5a6b"} size="sm" />
              </span>
            ))}
            {!members.length && !assistants.length ? <span className="rail-dim">还没有成员</span> : null}
          </div>
          <div className="rail-btns">
            <button className="btn btn-dark btn-sm" type="button" onClick={() => setAssistantOpen(true)}>
              <Icon name="plus" className="size-3.5" />
              接入 Agent
            </button>
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => setInviteOpen(true)}>
              <Icon name="invite" className="size-3.5" />
              邀请同事
            </button>
          </div>
        </div>

        {assistants.length ? (
          <div className="rail-section">
            <div className="rail-section-head">
              <span>项目里的 Agent</span>
              <span>{assistants.length} 位</span>
            </div>
            <div className="rail-agents">
              {assistants.map((agent) => (
                <div className="rail-agent" key={agent.id}>
                  <Avatar name={agent.name} color={agent.color ?? "#1c1c20"} size="sm" />
                  <div className="rail-agent-copy">
                    <strong>
                      {agent.name}
                      {agent.primary ? <i className="badge warn">主</i> : null}
                    </strong>
                    <span>{agent.role || "协作助手"}</span>
                  </div>
                  <button
                    className="icon-btn"
                    type="button"
                    title="移出项目"
                    disabled={removing === agent.id}
                    onClick={() => void remove(agent.id, agent.name)}
                  >
                    <Icon name="x" className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="rail-section">
          <div className="rail-section-head">
            <span>项目速览</span>
          </div>
          <div className="rail-goal">{project.goal || "还没写项目目标"}</div>
          <div className="rail-stats">
            <div>
              <strong>
                {done}/{tasks.length}
              </strong>
              <span>任务完成</span>
            </div>
            <div>
              <strong>{project.files?.length ?? 0}</strong>
              <span>份资料</span>
            </div>
            <div>
              <strong>{pending}</strong>
              <span>件等你</span>
            </div>
          </div>
        </div>
      </div>

      {assistantOpen && <AssistantModal project={project} onClose={() => setAssistantOpen(false)} />}
      {inviteOpen && <InviteModal project={project} onClose={() => setInviteOpen(false)} />}
      {configSection && <ConfigModal project={project} section={configSection} onClose={() => setConfigSection(null)} />}
      {checkpointsOpen && <CheckpointsModal project={project} onClose={() => setCheckpointsOpen(false)} />}
    </aside>
  );
}
