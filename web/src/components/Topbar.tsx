import { useEffect, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import type { Project, ViewId } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

const VIEWS: { id: ViewId; label: string; icon: IconName }[] = [
  { id: "collab", label: "协作群", icon: "spark" },
  { id: "team", label: "团队群", icon: "chat" },
  { id: "activity", label: "成员动态", icon: "users" },
  { id: "plan", label: "计划", icon: "calendar" },
  { id: "tasks", label: "任务", icon: "task" },
  { id: "related", label: "与我相关", icon: "target" },
  { id: "assets", label: "资产", icon: "folder" },
];

function statusOf(project: Project) {
  const pending = (project.messages ?? []).filter((message) => message.kind === "question" && !message.answer).length;
  if (pending) return { text: "等你选", cls: "amber" };
  if ((project.tasks ?? []).some((task) => task.state === "running")) return { text: "进行中", cls: "" };
  if ((project.tasks ?? []).length && (project.tasks ?? []).every((task) => task.state === "done")) {
    return { text: "已完成", cls: "green" };
  }
  return { text: project.assistants?.length ? "待开工" : "没有助手", cls: "" };
}

function ThemeToggle() {
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme === "light" ? "light" : "dark");

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("tongzhou-theme", theme);
    } catch {
      /* 隐私模式忽略 */
    }
  }, [theme]);

  return (
    <button
      className="icon-btn"
      type="button"
      title="切换深浅色"
      aria-label="切换深浅色"
      onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
    >
      <Icon name="theme" className="size-4" />
    </button>
  );
}

export function Topbar({
  project,
  railOpen,
  onToggleRail,
}: {
  project: Project;
  railOpen: boolean;
  onToggleRail: () => void;
}) {
  const view = useApp((store) => store.view);
  const setView = useApp((store) => store.setView);
  const me = useApp((store) => store.data?.me?.name ?? "我");
  const setActive = useApp((store) => store.setActive);
  const live = useApp((store) => store.live);
  const seq = useApp((store) => store.data?.seq ?? 0);
  const openOverlay = useUi((store) => store.open);
  const status = statusOf(project);

  const relatedCount =
    (project.tasks ?? []).filter((task) => task.owner === me && task.state !== "done").length +
    (project.plan ?? []).filter((item) => item.owner === me && item.state !== "done").length +
    (project.mentionUnread ?? 0);

  return (
    <header className="topbar">
      <div className="head-row">
        <div className="crumb">
          <button type="button" onClick={() => setActive(null)}>
            项目
          </button>
          <span>/</span>
          <strong>{project.name}</strong>
          <span className={`chip ${status.cls}`.trim()}>{status.text}</span>
        </div>
        <div className="head-actions">
          <span className="live-dot" title={`状态序号 #${seq}`}>
            <i style={{ background: live ? "#2f9e6e" : "#c9a227" }} />
            {live ? "实时同步" : "重连中"}
          </span>
          <button
            className="icon-btn"
            type="button"
            title={railOpen ? "收起项目配置" : "展开项目配置"}
            aria-label={railOpen ? "收起项目配置" : "展开项目配置"}
            aria-pressed={railOpen}
            onClick={onToggleRail}
          >
            <Icon name="panel" className="size-4" />
          </button>
          <button className="icon-btn" type="button" title="设置" aria-label="设置" onClick={() => openOverlay("settings")}>
            <Icon name="settings" className="size-4" />
          </button>
          <button className="icon-btn" type="button" title="谁在干活" aria-label="谁在干活" onClick={() => openOverlay("executions")}>
            <Icon name="spark" className="size-4" />
          </button>
          <button className="icon-btn" type="button" title="并行工作区" aria-label="并行工作区" onClick={() => openOverlay("parallel")}>
            <Icon name="folder" className="size-4" />
          </button>
          <ThemeToggle />
        </div>
      </div>
      <nav className="view-tabs">
        {VIEWS.map((item) => (
          <button
            key={item.id}
            className={item.id === view ? "on" : ""}
            type="button"
            onClick={() => setView(item.id)}
          >
            <Icon name={item.icon} className="size-3.5" />
            {item.label}
            {item.id === "related" && relatedCount ? <span className="tab-count">{relatedCount}</span> : null}
          </button>
        ))}
      </nav>
    </header>
  );
}
