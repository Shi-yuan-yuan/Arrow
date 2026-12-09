import { useState } from "react";
import { Avatar } from "@/components/Avatar";
import { Icon } from "@/components/icons";
import { PageHead } from "@/components/PageHead";
import { timeLabel } from "@/lib/format";
import type { Project, Task } from "@/lib/types";
import { useApp } from "@/store/app";

interface Person {
  name: string;
  role?: string;
  color?: string;
  kind: "human" | "agent";
}

const SOURCES = ["我派的", "公告", "协作群", "团队群"];

function TaskCard({ task, me }: { task: Task; me: string }) {
  const toggleTask = useApp((store) => store.toggleTask);
  const archiveTask = useApp((store) => store.archiveTask);
  const notify = useApp((store) => store.notify);
  const done = task.state === "done";
  const mine = task.owner === me;

  const run = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      notify((error as Error).message);
    }
  };

  return (
    <article className={`task-card ${task.state ?? ""} ${task.archived ? "archived" : ""}`.trim()}>
      <div className="task-card-top">
        {mine ? (
          <button
            className={`plan-check ${done ? "on" : ""}`.trim()}
            type="button"
            aria-label={done ? "改回待做" : "标记完成"}
            onClick={() => void run(() => toggleTask(task.id, !done))}
          >
            <Icon name="check" className="size-3.5" />
          </button>
        ) : (
          <span className="plan-check locked" title={`由 ${task.owner ?? "对方"} 自己勾完成`}>
            <Icon name="check" className="size-3.5" />
          </span>
        )}
        <strong>{String(task.title ?? "")}</strong>
        {done && (
          <button
            className="icon-btn task-archive"
            type="button"
            title={task.archived ? "移出归档" : "归档"}
            onClick={() => void run(() => archiveTask(task.id, !task.archived))}
          >
            <Icon name="folder" className="size-4" />
          </button>
        )}
      </div>
      <div className="task-meta">
        <span className="task-owner">
          <Avatar name={task.owner ?? "成员"} color={task.kind === "agent" ? "#3f5a48" : "#4b5a6b"} size="sm" />
          {task.owner}
        </span>
        <span className="task-kind">{task.kind === "agent" ? "Agent" : "成员"}</span>
        {task.due ? (
          <span className="task-due">
            <Icon name="calendar" className="size-3.5" />
            {task.due}
          </span>
        ) : null}
      </div>
      {task.note ? <p className="task-note">{task.note}</p> : null}
      <footer>
        <span className="task-source">来自 {task.source ?? "我派的"}</span>
        <span className="task-time">{timeLabel(task.at)}</span>
      </footer>
    </article>
  );
}

function AssignDialog({ project, people, onClose }: { project: Project; people: Person[]; onClose: () => void }) {
  const assignTask = useApp((store) => store.assignTask);
  const notify = useApp((store) => store.notify);
  const [title, setTitle] = useState("");
  const [owner, setOwner] = useState(people[0]?.name ?? "");
  const [due, setDue] = useState("");
  const [source, setSource] = useState("我派的");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!title.trim()) {
      notify("写一句要做的事");
      return;
    }
    setBusy(true);
    try {
      await assignTask(project.id, { title: title.trim(), owner: owner || "我", due: due.trim(), source });
      onClose();
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(event) => event.stopPropagation()}>
        <h3>派任务</h3>
        <p className="modal-note">任务派给别人（人或 Agent）。完成打勾后，会自动出现在「成员动态」。</p>
        <div className="field">
          <label>要做的事</label>
          <input autoFocus placeholder="例如：把访谈记录拆成问题清单" value={title} onChange={(event) => setTitle(event.target.value)} />
        </div>
        <div className="field">
          <label>负责人</label>
          <select value={owner} onChange={(event) => setOwner(event.target.value)}>
            {people.map((person) => (
              <option key={person.name} value={person.name}>
                {person.name}（{person.kind === "agent" ? "Agent" : "成员"} · {person.role ?? ""}）
              </option>
            ))}
          </select>
        </div>
        <div className="field-row">
          <div className="field">
            <label>截止</label>
            <input placeholder="例如：本周五 / 12月8日" value={due} onChange={(event) => setDue(event.target.value)} />
          </div>
          <div className="field">
            <label>来源</label>
            <select value={source} onChange={(event) => setSource(event.target.value)}>
              {SOURCES.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="modal-actions">
          <button className="btn btn-ghost" type="button" onClick={onClose}>
            取消
          </button>
          <button className="btn btn-dark" type="button" disabled={busy} onClick={() => void submit()}>
            派出去
          </button>
        </div>
      </div>
    </div>
  );
}

export function TasksView({ project }: { project: Project }) {
  const [archived, setArchived] = useState(false);
  const [assigning, setAssigning] = useState(false);

  const seen = new Set<string>();
  const people: Person[] = [];
  for (const member of project.members ?? []) {
    if (!member.name || seen.has(member.name)) continue;
    seen.add(member.name);
    people.push({ name: member.name, role: member.role, color: member.color, kind: "human" });
  }
  for (const assistant of project.assistants ?? []) {
    if (!assistant.name || seen.has(assistant.name)) continue;
    seen.add(assistant.name);
    people.push({ name: assistant.name, role: assistant.role, color: assistant.color, kind: "agent" });
  }

  const all = (project.tasks ?? []).filter((task) => Boolean(task.archived) === archived);
  const groups = [
    { key: "open", label: "待做", match: (task: Task) => task.state !== "done" },
    { key: "done", label: "已完成", match: (task: Task) => task.state === "done" },
  ];
  const me = useApp((store) => store.data?.me?.name ?? "我");

  return (
    <div className="view-page">
      <PageHead
        title={archived ? "任务归档" : "任务"}
        meta={`${all.length} 件事`}
        actions={
          <>
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => setArchived(!archived)}>
              {archived ? "回到任务" : "看归档"}
            </button>
            {!archived && (
              <button className="btn btn-dark btn-sm" type="button" onClick={() => setAssigning(true)}>
                <Icon name="plus" className="size-3.5" />
                派任务
              </button>
            )}
          </>
        }
      />
      <div className="task-board">
        {groups.map((group) => {
          const list = all.filter(group.match);
          return (
            <section className="task-col" key={group.key}>
              <h3>
                {group.label}
                <span>{list.length}</span>
              </h3>
              {list.length ? (
                list.map((task) => <TaskCard key={task.id} task={task} me={me} />)
              ) : (
                <div className="task-empty">{archived ? "归档里还没有任务" : "暂无"}</div>
              )}
            </section>
          );
        })}
      </div>
      {assigning && <AssignDialog project={project} people={people} onClose={() => setAssigning(false)} />}
    </div>
  );
}
