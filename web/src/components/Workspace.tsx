import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { ChatView } from "@/components/ChatView";
import { HomeView } from "@/components/HomeView";
import { ModalHost } from "@/components/ModalHost";
import { Rail } from "@/components/Rail";
import { Sidebar } from "@/components/Sidebar";
import { Topbar } from "@/components/Topbar";
import { ActivityView } from "@/views/ActivityView";
import { AssetsView } from "@/views/AssetsView";
import { PlanView } from "@/views/PlanView";
import { RelatedView } from "@/views/RelatedView";
import { TasksView } from "@/views/TasksView";
import { useApp } from "@/store/app";

const RAIL_COLLAPSED_KEY = "tongzhou-rail-collapsed";
const RAIL_WIDTH_KEY = "tongzhou-rail-width";
const RAIL_WIDTH_DEFAULT = 296;
const RAIL_WIDTH_MIN = 248;
const RAIL_WIDTH_MAX = 460;

const clampWidth = (value: number) => Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.round(value)));

function readRailOpen() {
  try {
    return localStorage.getItem(RAIL_COLLAPSED_KEY) !== "1";
  } catch {
    return true;
  }
}

function readRailWidth() {
  try {
    const saved = Number(localStorage.getItem(RAIL_WIDTH_KEY));
    return Number.isFinite(saved) && saved > 0 ? clampWidth(saved) : RAIL_WIDTH_DEFAULT;
  } catch {
    return RAIL_WIDTH_DEFAULT;
  }
}

export function Workspace() {
  const data = useApp((store) => store.data);
  const activeId = useApp((store) => store.activeId);
  const view = useApp((store) => store.view);

  const [railOpen, setRailOpen] = useState(readRailOpen);
  const [railWidth, setRailWidth] = useState(readRailWidth);

  useEffect(() => {
    try {
      localStorage.setItem(RAIL_COLLAPSED_KEY, railOpen ? "0" : "1");
    } catch {
      /* 隐私模式忽略 */
    }
  }, [railOpen]);

  useEffect(() => {
    try {
      localStorage.setItem(RAIL_WIDTH_KEY, String(railWidth));
    } catch {
      /* 隐私模式忽略 */
    }
  }, [railWidth]);

  const toggleRail = useCallback(() => setRailOpen((open) => !open), []);
  const resizeRail = useCallback((width: number) => setRailWidth(clampWidth(width)), []);

  if (!data) return null;
  const project = data.projects.find((item) => item.id === activeId) ?? null;

  return (
    <>
      <div
        className={`app ${project ? "has-rail" : ""} ${project && !railOpen ? "rail-closed" : ""}`.trim()}
        style={{ "--rail-width": `${railWidth}px` } as CSSProperties}
      >
        <Sidebar />
        <main className="main">
          {project && <Topbar project={project} railOpen={railOpen} onToggleRail={toggleRail} />}
          <div className="stage">
            {!project ? (
              <HomeView />
            ) : view === "collab" || view === "team" ? (
              <ChatView key={`${project.id}-${view}`} project={project} mode={view} />
            ) : view === "activity" ? (
              <ActivityView key={project.id} project={project} />
            ) : view === "plan" ? (
              <PlanView key={project.id} project={project} />
            ) : view === "tasks" ? (
              <TasksView key={project.id} project={project} />
            ) : view === "related" ? (
              <RelatedView key={project.id} project={project} />
            ) : (
              <AssetsView key={project.id} project={project} />
            )}
          </div>
        </main>
        {project && railOpen && (
          <Rail
            key={project.id}
            project={project}
            width={railWidth}
            onResize={resizeRail}
            onCollapse={toggleRail}
          />
        )}
      </div>
      <ModalHost project={project} />
    </>
  );
}
