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

export function Workspace() {
  const data = useApp((store) => store.data);
  const activeId = useApp((store) => store.activeId);
  const view = useApp((store) => store.view);

  if (!data) return null;
  const project = data.projects.find((item) => item.id === activeId) ?? null;

  return (
    <>
      <div className={`app ${project ? "has-rail" : ""}`.trim()}>
        <Sidebar />
        <main className="main">
          {project && <Topbar project={project} />}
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
        {project && <Rail key={project.id} project={project} />}
      </div>
      <ModalHost project={project} />
    </>
  );
}
