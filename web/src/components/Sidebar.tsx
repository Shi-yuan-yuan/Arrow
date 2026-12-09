import { useState } from "react";
import { Avatar } from "@/components/Avatar";
import { Icon } from "@/components/icons";
import { timeLabel } from "@/lib/format";
import type { Project } from "@/lib/types";
import { useApp } from "@/store/app";

function openQuestions(project: Project) {
  return (project.messages ?? []).filter((message) => message.kind === "question" && !message.answer).length;
}

function projectStatus(project: Project) {
  const pending = openQuestions(project);
  if (pending) return { text: "等你选", cls: "amber" };
  if ((project.tasks ?? []).some((task) => task.state === "running")) return { text: "进行中", cls: "" };
  if ((project.tasks ?? []).length && (project.tasks ?? []).every((task) => task.state === "done")) {
    return { text: "已完成", cls: "green" };
  }
  return { text: project.assistants?.length ? "待开工" : "没有助手", cls: "" };
}

export function Sidebar() {
  const data = useApp((store) => store.data);
  const activeId = useApp((store) => store.activeId);
  const setActive = useApp((store) => store.setActive);
  const logout = useApp((store) => store.logout);
  const [filter, setFilter] = useState<"all" | "pending">("all");

  if (!data) return null;
  const projects = data.projects ?? [];
  const pendingTotal = projects.reduce((sum, project) => sum + openQuestions(project), 0);
  const list = filter === "pending" ? projects.filter((project) => openQuestions(project)) : projects;

  return (
    <aside className="sidebar">
      <div className="brand">
        <strong>Arrow</strong>
        <span>团队协作台</span>
      </div>

      <button className="btn btn-dark btn-block" type="button" onClick={() => setActive(null)}>
        <Icon name="plus" className="size-4" />
        新建项目
      </button>

      <div className="side-nav">
        <button className={`nav-item ${filter === "pending" ? "on" : ""}`.trim()} type="button" onClick={() => setFilter("pending")}>
          <Icon name="question" className="size-4" />
          需要你处理
          {pendingTotal ? <span className="count">{pendingTotal}</span> : null}
        </button>
        <button className={`nav-item ${filter === "all" ? "on" : ""}`.trim()} type="button" onClick={() => setFilter("all")}>
          <Icon name="folder" className="size-4" />
          全部项目
        </button>
      </div>

      <div className="side-section">
        <span>{filter === "pending" ? "等你处理的" : "最近"}</span>
        <span>{list.length}</span>
      </div>

      <div className="side-list">
        {list.length ? (
          list.map((project) => {
            const status = projectStatus(project);
            const latest = project.messages[project.messages.length - 1];
            const done = (project.tasks ?? []).filter((task) => task.state === "done").length;
            return (
              <button
                key={project.id}
                className={`proj ${project.id === activeId ? "on" : ""}`.trim()}
                type="button"
                onClick={() => setActive(project.id)}
              >
                <div className="row">
                  <span className="name">{project.name}</span>
                  <span className="time">{latest ? timeLabel(latest.at) : ""}</span>
                </div>
                <div className="sub">
                  <span className={`chip ${status.cls}`.trim()}>{status.text}</span>
                  <span>
                    {done}/{(project.tasks ?? []).length} 项
                  </span>
                </div>
              </button>
            );
          })
        ) : (
          <div className="empty" style={{ padding: "20px 8px" }}>
            <p>{filter === "pending" ? "没有要你处理的事。" : "还没有项目，写一句话开一个。"}</p>
          </div>
        )}
      </div>

      <div className="side-foot">
        <div className="me-card" title="当前登录的账号">
          <Avatar name={data.me?.name ?? "我"} color={data.me?.color ?? "#1c1c20"} size="md" />
          <span className="me">
            <strong>{data.me?.name ?? "我"}</strong>
            <span>
              {data.online} 人在线 · {data.net?.machine ?? "本机"}
            </span>
          </span>
        </div>
        <button className="btn btn-ghost btn-sm" type="button" title="退出登录" onClick={() => void logout().catch(() => {})}>
          退出
        </button>
      </div>
    </aside>
  );
}
