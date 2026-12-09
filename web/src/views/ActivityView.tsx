import { useState } from "react";
import { Avatar } from "@/components/Avatar";
import { Icon } from "@/components/icons";
import { PageHead } from "@/components/PageHead";
import { timeLabel } from "@/lib/format";
import type { Announcement, Project, Task } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

interface Person {
  name: string;
  role?: string;
  color?: string;
  kind: "human" | "agent";
}

function peopleOf(project: Project): Person[] {
  const out: Person[] = [];
  const seen = new Set<string>();
  for (const item of project.members ?? []) {
    if (!item.name || seen.has(item.name)) continue;
    seen.add(item.name);
    out.push({ name: item.name, role: item.role, color: item.color, kind: "human" });
  }
  for (const item of project.assistants ?? []) {
    if (!item.name || seen.has(item.name)) continue;
    seen.add(item.name);
    out.push({ name: item.name, role: item.role, color: item.color, kind: "agent" });
  }
  return out;
}

function AnnouncementCard({ item, project, me }: { item: Announcement; project: Project; me: string }) {
  const markRead = useApp((store) => store.markAnnouncementRead);
  const notify = useApp((store) => store.notify);
  const readers = Array.isArray(item.readBy) ? item.readBy : [];
  const unread = !readers.includes(me);
  const total = project.members?.length || 1;

  return (
    <article className={`ann-card ${unread ? "unread" : ""}`.trim()}>
      <div className="ann-top">
        <Avatar name={String(item.author ?? "成员")} color="#6b5a45" size="sm" />
        <strong>{item.author}</strong>
        <span>{timeLabel(item.at)}</span>
        {unread ? <i className="ann-dot">未读</i> : <i className="ann-read">已读</i>}
      </div>
      <h4>{item.title}</h4>
      <p>{item.text}</p>
      <div className="ann-foot">
        <span>
          {readers.length}/{total} 位成员已读
        </span>
        {unread && (
          <button
            className="ann-mark"
            type="button"
            onClick={() => void markRead(project.id, item.id).catch((error: Error) => notify(error.message))}
          >
            标为已读
          </button>
        )}
      </div>
    </article>
  );
}

function LiveCards({ project }: { project: Project }) {
  const executions = useApp((store) => store.data?.executions ?? []);
  const runs = executions.filter(
    (execution) => execution.projectId === project.id && (execution.status === "working" || execution.status === "waiting"),
  );
  const running = (project.tasks ?? []).filter((task) => task.state === "running");
  if (!runs.length && !running.length) {
    return <div className="live-empty">现在没有人或 Agent 在干活。派一件事出去，这里会实时显示它在做什么。</div>;
  }
  return (
    <div className="live-grid">
      {runs.map((execution) => {
        const seconds = Math.max(0, Math.round((Date.now() - (execution.startedAt ?? Date.now())) / 1000));
        return (
          <div className="exec-card working" key={execution.id}>
            <div className="exec-top">
              <span className="exec-dot working" />
              <strong>{execution.agentName}</strong>
              <span className="exec-state">{execution.status === "waiting" ? "等你确认" : "干活中"}</span>
              <span className="exec-time">{seconds}s</span>
            </div>
            <div className="exec-project">{execution.step || "调用助手"}</div>
            {execution.files && execution.files.length ? (
              <div className="exec-files">
                {execution.files.slice(0, 4).map((file) => (
                  <span key={file}>{file}</span>
                ))}
              </div>
            ) : null}
            {execution.output ? <div className="exec-output">{execution.output.slice(-160)}</div> : null}
          </div>
        );
      })}
      {running.map((task) => (
        <div className="live-card" key={task.id}>
          <div className="exec-top">
            <span className="exec-dot working" />
            <strong>{task.owner}</strong>
            <span className="exec-state">进行中</span>
            {task.due ? <span className="exec-time">{task.due}</span> : null}
          </div>
          <div className="exec-project">{task.title}</div>
          {task.note ? <div className="exec-output">{task.note}</div> : null}
        </div>
      ))}
    </div>
  );
}

export function ActivityView({ project }: { project: Project }) {
  const me = useApp((store) => store.data?.me?.name ?? "我");
  const publishAnnouncement = useApp((store) => store.publishAnnouncement);
  const notify = useApp((store) => store.notify);
  const openOverlay = useUi((store) => store.open);

  const [composeOpen, setComposeOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<Person | null>(null);

  const admin = Boolean(project.isAdmin);
  const announcements = project.announcements ?? [];
  const executions = useApp((store) => store.data?.executions ?? []);
  const liveCount =
    executions.filter(
      (execution) => execution.projectId === project.id && (execution.status === "working" || execution.status === "waiting"),
    ).length + (project.tasks ?? []).filter((task) => task.state === "running").length;

  const people = peopleOf(project);
  const progress = people
    .map((person) => {
      const list = (project.tasks ?? []).filter((task) => task.owner === person.name);
      if (!list.length) return null;
      const done = list.filter((task) => task.state === "done").length;
      const pct = Math.round((done / list.length) * 100);
      return (
        <button className="progress-row" type="button" key={person.name} title="点开看这位的具体任务" onClick={() => setDetail(person)}>
          <Avatar name={person.name} color={person.color ?? "#4b5a6b"} size="sm" />
          <div className="progress-main">
            <div className="progress-head">
              <strong>{person.name}</strong>
              <span>
                {pct}% · {done}/{list.length}
              </span>
            </div>
            <div className="mp-bar">
              <i style={{ width: `${pct}%` }} />
            </div>
            <div className="progress-tasks">
              {list.slice(0, 3).map((task) => (
                <span className={`pt ${task.state ?? ""}`.trim()} key={task.id}>
                  {task.title}
                </span>
              ))}
            </div>
          </div>
        </button>
      );
    })
    .filter(Boolean);

  const publish = async () => {
    if (!title.trim()) {
      notify("公告得有个标题");
      return;
    }
    if (!text.trim()) {
      notify("写清楚要成员做什么");
      return;
    }
    setBusy(true);
    try {
      await publishAnnouncement(project.id, title.trim(), text.trim());
      setComposeOpen(false);
      setTitle("");
      setText("");
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const detailTasks: Task[] = detail ? (project.tasks ?? []).filter((task) => task.owner === detail.name) : [];

  return (
    <div className="view-page">
      <PageHead
        title="成员动态"
        meta="谁在做什么，做到哪了"
        actions={
          admin ? (
            <button className="btn btn-dark btn-sm" type="button" onClick={() => setComposeOpen(!composeOpen)}>
              <Icon name="plus" className="size-3.5" />
              发布公告
            </button>
          ) : undefined
        }
      />
      <div className="page-note">
        <Icon name="info" className="size-3.5" />
        公告是给成员看的，不是给 Agent 的留言；「谁在干活」也并到了这里。
      </div>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h3>公告</h3>
            <span>{announcements.length} 条</span>
          </div>
        </div>
        {admin && composeOpen ? (
          <div className="ann-compose">
            <input
              className="inline-input"
              placeholder="公告标题，例如：周四晚 8 点前交数据口径"
              autoComplete="off"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
            <textarea rows={2} placeholder="写清楚要成员做什么、什么时候做。" value={text} onChange={(event) => setText(event.target.value)} />
            <div className="ann-compose-foot">
              <span>发出去后成员会看到未读标记</span>
              <div className="compose-btns">
                <button className="btn btn-ghost btn-sm" type="button" onClick={() => setComposeOpen(false)}>
                  取消
                </button>
                <button className="btn btn-dark btn-sm" type="button" disabled={busy} onClick={() => void publish()}>
                  发布公告
                </button>
              </div>
            </div>
          </div>
        ) : admin ? null : (
          <p className="page-hint">只有组长或管理员能发公告。</p>
        )}
        <div className="ann-list">
          {announcements.length ? (
            announcements.map((item) => <AnnouncementCard key={item.id} item={item} project={project} me={me} />)
          ) : (
            <div className="ann-empty">还没有公告。公告用来对齐全组：要交什么、什么时候交。</div>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h3>正在干活</h3>
            <span>{liveCount} 件在手上</span>
          </div>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => openOverlay("executions")}>
            看全部
          </button>
        </div>
        <LiveCards project={project} />
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h3>进度</h3>
            <span>人和 Agent 都在这里</span>
          </div>
        </div>
        <div className="progress-list">
          {progress.length ? progress : <p className="page-hint">还没有分到人身上的任务。去「任务」派一件。</p>}
        </div>
      </section>

      {detail && (
        <div className="modal-mask" onClick={() => setDetail(null)}>
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <h3>{detail.name} 的任务</h3>
            <div className="detail-task-list">
              {detailTasks.length ? (
                detailTasks.map((task) => (
                  <div className="detail-task" key={task.id}>
                    <span className={`pt ${task.state ?? ""}`.trim()}>{task.state === "done" ? "已完成" : task.state === "running" ? "进行中" : "待做"}</span>
                    <strong>{task.title}</strong>
                    {task.due ? <span className="task-due">{task.due}</span> : null}
                  </div>
                ))
              ) : (
                <p className="page-hint">还没有任务。</p>
              )}
            </div>
            <div className="modal-actions">
              <button className="btn btn-ghost" type="button" onClick={() => setDetail(null)}>
                关掉
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
