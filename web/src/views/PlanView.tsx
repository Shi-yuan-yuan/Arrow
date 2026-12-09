import { useState } from "react";
import { Icon } from "@/components/icons";
import { PageHead } from "@/components/PageHead";
import type { Project } from "@/lib/types";
import { useApp } from "@/store/app";

export function PlanView({ project }: { project: Project }) {
  const me = useApp((store) => store.data?.me?.name ?? "我");
  const createPlan = useApp((store) => store.createPlan);
  const togglePlan = useApp((store) => store.togglePlan);
  const archivePlan = useApp((store) => store.archivePlan);
  const notify = useApp((store) => store.notify);

  const [archived, setArchived] = useState(false);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);

  const mine = (project.plan ?? []).filter((item) => item.owner === me && Boolean(item.archived) === archived);
  const done = mine.filter((item) => item.state === "done").length;
  const pct = mine.length ? Math.round((done / mine.length) * 100) : 0;

  const add = async () => {
    const text = title.trim();
    if (!text) {
      notify("先写一句计划");
      return;
    }
    setBusy(true);
    try {
      await createPlan(project.id, text);
      setTitle("");
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const run = async (task: () => Promise<void>) => {
    try {
      await task();
    } catch (error) {
      notify((error as Error).message);
    }
  };

  return (
    <div className="view-page">
      <PageHead
        title={archived ? "计划归档" : "计划"}
        meta="只自己可见"
        actions={
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => setArchived(!archived)}>
            {archived ? "回到计划" : "看归档"}
          </button>
        }
      />
      <div className="page-note">
        <Icon name="info" className="size-3.5" />
        计划是个人清单：只有你自己能看、能勾。别人看不到你的计划，也改不了。
      </div>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h3>我的计划</h3>
            <span>
              {done}/{mine.length} 完成
            </span>
          </div>
          {!archived && (
            <div className="panel-actions">
              <input
                className="inline-input"
                placeholder="加一条计划，回车即可"
                autoComplete="off"
                value={title}
                disabled={busy}
                onChange={(event) => setTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void add();
                  }
                }}
              />
              <button className="btn btn-dark btn-sm" type="button" disabled={busy} onClick={() => void add()}>
                <Icon name="plus" className="size-3.5" />
                加上
              </button>
            </div>
          )}
        </div>
        <div className="plan-progress">
          <i style={{ width: `${pct}%` }} />
        </div>
        <div className="plan-list">
          {mine.length ? (
            mine.map((item) => (
              <div className={`plan-row ${item.state ?? ""}`} key={item.id}>
                <button
                  className={`plan-check ${item.state === "done" ? "on" : ""}`.trim()}
                  type="button"
                  aria-label={item.state === "done" ? "改回未完成" : "标记完成"}
                  onClick={() => void run(() => togglePlan(item.id, item.state !== "done"))}
                >
                  <Icon name="check" className="size-3.5" />
                </button>
                <div className="plan-main">
                  <div className="plan-title">{String(item.title ?? "")}</div>
                  <span>{item.state === "done" ? "已完成" : "在做"}</span>
                </div>
                {item.state === "done" && (
                  <button
                    className="icon-btn"
                    type="button"
                    title={item.archived ? "移出归档" : "归档"}
                    onClick={() => void run(() => archivePlan(item.id, !item.archived))}
                  >
                    <Icon name="folder" className="size-4" />
                  </button>
                )}
              </div>
            ))
          ) : (
            <div className="plan-empty">{archived ? "归档里还没有计划。" : "还没有计划项。计划是给自己列的，做完打勾。"}</div>
          )}
        </div>
      </section>
    </div>
  );
}
