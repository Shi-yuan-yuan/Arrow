import { useState, type PointerEvent as ReactPointerEvent } from "react";
import { AssistantModal } from "@/components/AssistantModal";
import { Avatar } from "@/components/Avatar";
import { CheckpointsModal } from "@/components/CheckpointsModal";
import { ConfigModal } from "@/components/ConfigModal";
import DiffPanel from "@/components/DiffPanel";
import { Icon } from "@/components/icons";
import { InviteModal } from "@/components/InviteModal";
import { UsageModal } from "@/components/UsageModal";
import { WorktreesModal } from "@/components/WorktreesModal";
import { CONFIG_SECTIONS } from "@/lib/configMeta";
import type { Project } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

const RAIL_WIDTH_DEFAULT = 384;

interface RailProps {
  project: Project;
  width: number;
  onResize: (width: number) => void;
  onCollapse: () => void;
}

export function Rail({ project, width, onResize, onCollapse }: RailProps) {
  const removeAssistant = useApp((store) => store.removeAssistant);
  const notify = useApp((store) => store.notify);
  const setView = useApp((store) => store.setView);
  const openOverlay = useUi((store) => store.open);

  const [assistantOpen, setAssistantOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [configSection, setConfigSection] = useState<string | null>(null);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [worktreesOpen, setWorktreesOpen] = useState(false);
  const [removing, setRemoving] = useState("");

  const assistants = project.assistants ?? [];
  const members = project.members ?? [];
  const tasks = project.tasks ?? [];
  const todo = tasks.filter((task) => task.state !== "done" && !task.archived).length;
  const recent = (project.messages ?? []).slice(-3).reverse();
  const reportedModels = assistants.filter((agent) => Array.isArray(agent.models) && agent.models.length);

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

  // 拖动左边缘调整宽度：往左拖变宽，往右拖变窄。界面缩放时换算回布局像素。
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    const zoom = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-zoom")) || 1;

    const move = (moveEvent: PointerEvent) => {
      onResize(startWidth - (moveEvent.clientX - startX) / zoom);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      document.body.classList.remove("rail-resizing");
    };

    document.body.classList.add("rail-resizing");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  };

  return (
    <aside className="rail">
      <div
        className="rail-grip"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整项目配置宽度，双击复位"
        title="拖动调整宽度，双击复位"
        onPointerDown={startResize}
        onDoubleClick={() => onResize(RAIL_WIDTH_DEFAULT)}
      />

      <div className="rail-head">
        <div className="rail-title">
          <h3>项目配置</h3>
          <span className={`rail-state ${project.parallel ? "on" : ""}`.trim()}>
            {project.parallel ? "并行已开" : "并行未开"}
          </span>
        </div>
        <button className="icon-btn rail-toggle" type="button" title="收起项目配置" aria-label="收起项目配置" onClick={onCollapse}>
          <Icon name="chevron" className="size-4" />
        </button>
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
                <span className={`cfg-count ${active ? "is-on" : ""}`.trim()}>{active ? `${active} 项` : "未配置"}</span>
                <span className="cfg-add">
                  <Icon name="plus" className="size-3.5" />
                </span>
              </button>
            );
          })}

          <button className="config-card" type="button" onClick={() => openOverlay("agentSuggest")}>
            <span className="cfg-icon">
              <Icon name="spark" className="size-4" />
            </span>
            <span className="cfg-copy">
              <strong>按项目配置 Agent</strong>
              <small>扫描目标、资料和任务，预览候选再接入</small>
            </span>
            <span className="cfg-count">建议</span>
            <span className="cfg-add">
              <Icon name="chevron" className="size-3.5" />
            </span>
          </button>

          <button className="config-card" type="button" onClick={() => openOverlay("repo")}>
            <span className="cfg-icon">
              <Icon name="folder" className="size-4" />
            </span>
            <span className="cfg-copy">
              <strong>代码仓库</strong>
              <small>唯一仓库源、连接、同步与 PR</small>
            </span>
            <span className="cfg-count">Git</span>
            <span className="cfg-add">
              <Icon name="chevron" className="size-3.5" />
            </span>
          </button>

          <button className="config-card" type="button" onClick={() => setCheckpointsOpen(true)}>
            <span className="cfg-icon">
              <Icon name="history" className="size-4" />
            </span>
            <span className="cfg-copy">
              <strong>检查点</strong>
              <small>按轮次回看和回滚工作区</small>
            </span>
            <span className="cfg-count">时间线</span>
            <span className="cfg-add">
              <Icon name="chevron" className="size-3.5" />
            </span>
          </button>
          <button className="config-card" type="button" onClick={() => setUsageOpen(true)}>
            <span className="cfg-icon">
              <Icon name="chart" className="size-4" />
            </span>
            <span className="cfg-copy">
              <strong>用量</strong>
              <small>轮数、token 与估算成本</small>
            </span>
            <span className="cfg-count">统计</span>
            <span className="cfg-add">
              <Icon name="chevron" className="size-3.5" />
            </span>
          </button>
          <button className="config-card" type="button" onClick={() => openOverlay("parallel")}>
            <span className="cfg-icon">
              <Icon name="folder" className="size-4" />
            </span>
            <span className="cfg-copy">
              <strong>并行工作区</strong>
              <small>{project.parallel ? "每位 Agent 独立 worktree" : "开启后互不覆盖"}</small>
            </span>
            <span className={`cfg-count ${project.parallel ? "is-on" : ""}`.trim()}>
              {project.parallel ? "已开启" : "未开启"}
            </span>
            <span className="cfg-add">
              <Icon name="chevron" className="size-3.5" />
            </span>
          </button>
          <button className="config-card" type="button" onClick={() => setDiffOpen(true)}>
            <span className="cfg-icon">
              <Icon name="file" className="size-4" />
            </span>
            <span className="cfg-copy">
              <strong>改动对比</strong>
              <small>看工作区里还没提交的改动</small>
            </span>
            <span className="cfg-count">审阅</span>
            <span className="cfg-add">
              <Icon name="chevron" className="size-3.5" />
            </span>
          </button>
          <button className="config-card" type="button" onClick={() => setWorktreesOpen(true)}>
            <span className="cfg-icon">
              <Icon name="terminal" className="size-4" />
            </span>
            <span className="cfg-copy">
              <strong>工作区看板</strong>
              <small>每个 Agent 一个独立工作区</small>
            </span>
            <span className="cfg-count">隔离</span>
            <span className="cfg-add">
              <Icon name="chevron" className="size-3.5" />
            </span>
          </button>
        </div>

        <div className="rail-section">
          <div className="rail-section-head">
            <span>协作成员</span>
            <span>{members.length + assistants.length} 人</span>
          </div>
          <div className="rail-people">
            {[...members, ...assistants].slice(0, 6).map((person) => {
              const agent = person as {
                transport?: string;
                online?: boolean;
                models?: Array<{ id: string; label?: string }>;
                model?: string;
              };
              const offline = agent.transport === "remote" && agent.online === false;
              const models = Array.isArray(agent.models) ? agent.models : [];
              const modelHint = models.length
                ? ` · 模型 ${agent.model || models[0]?.label || models[0]?.id}`
                : "";
              const title = offline
                ? `${person.name}（离线，跑在别人的电脑上）${modelHint}`
                : `${person.name}${modelHint}`;
              return (
                <span className={`rail-person ${offline ? "is-offline" : ""}`.trim()} key={`${person.name}-${person.id ?? ""}`} title={title}>
                  <Avatar name={person.name} color={person.color ?? "#4b5a6b"} size="sm" />
                </span>
              );
            })}
            {members.length + assistants.length ? (
              <span className="rail-more">{members.length + assistants.length} 人</span>
            ) : null}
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
                    <span>{agent.model ? `自报模型 · ${agent.model}` : agent.role || "协作助手"}</span>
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

        {reportedModels.length ? (
          <div className="rail-section">
            <div className="rail-section-head">
              <span>Agent 自报的模型</span>
            </div>
            <div className="rail-models">
              {reportedModels.map((agent) => {
                const models = agent.models ?? [];
                return (
                  <div className="rail-model-row" key={agent.id}>
                    <strong>{agent.name}</strong>
                    <span>在用 {agent.model || models[0]?.label || models[0]?.id}</span>
                    <small>可选 {models.map((model) => model.label || model.id).join(" · ")}</small>
                  </div>
                );
              })}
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
              <strong>{todo}</strong>
              <span>待办任务</span>
            </div>
            <div>
              <strong>{project.files?.length ?? 0}</strong>
              <span>资料文件</span>
            </div>
            <div>
              <strong>{assistants.length}</strong>
              <span>接入助手</span>
            </div>
          </div>
          <div className="rail-section-head">
            <span>最近动态</span>
            <button className="rail-link" type="button" onClick={() => setView("activity")}>
              查看全部
            </button>
          </div>
          {recent.length ? (
            recent.map((message) => (
              <div className="rail-activity" key={message.id}>
                <strong>{message.author || "系统"}</strong>
                <span>{String(message.text ?? "").replace(/\s+/g, " ").slice(0, 46) || "（无文字内容）"}</span>
              </div>
            ))
          ) : (
            <div className="rail-activity">
              <span>还没有动态。</span>
            </div>
          )}
        </div>
      </div>

      {assistantOpen && <AssistantModal project={project} onClose={() => setAssistantOpen(false)} />}
      {inviteOpen && <InviteModal project={project} onClose={() => setInviteOpen(false)} />}
      {configSection && <ConfigModal project={project} section={configSection} onClose={() => setConfigSection(null)} />}
      {checkpointsOpen && <CheckpointsModal project={project} onClose={() => setCheckpointsOpen(false)} />}
      {usageOpen && <UsageModal project={project} onClose={() => setUsageOpen(false)} />}
      {worktreesOpen && <WorktreesModal project={project} onClose={() => setWorktreesOpen(false)} />}
      {diffOpen && (
        <DiffPanel
          projectId={project.id}
          scope="working"
          title="项目工作区 · 未提交改动"
          agents={assistants.map((agent) => agent.name)}
          onClose={() => setDiffOpen(false)}
        />
      )}
    </aside>
  );
}
