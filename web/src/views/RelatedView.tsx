import { useEffect } from "react";
import { Avatar } from "@/components/Avatar";
import { Icon } from "@/components/icons";
import { PageHead } from "@/components/PageHead";
import { timeLabel } from "@/lib/format";
import type { Message, Project } from "@/lib/types";
import { useApp } from "@/store/app";

function mentionedMessages(project: Project, me: string): Message[] {
  return (project.messages ?? []).filter((message) => {
    if (message.role === "system") return false;
    if ((message.mentions ?? []).some((mention) => mention.name === me)) return true;
    return new RegExp(`@${me}(?![\\w\\u4e00-\\u9fa5])`).test(String(message.text ?? ""));
  });
}

export function RelatedView({ project }: { project: Project }) {
  const me = useApp((store) => store.data?.me?.name ?? "我");
  const setView = useApp((store) => store.setView);
  const markMentionsSeen = useApp((store) => store.markMentionsSeen);
  const toggleTask = useApp((store) => store.toggleTask);
  const togglePlan = useApp((store) => store.togglePlan);
  const notify = useApp((store) => store.notify);

  useEffect(() => {
    void markMentionsSeen(project.id);
  }, [project.id, markMentionsSeen]);

  const tasks = (project.tasks ?? []).filter((task) => task.owner === me && task.state !== "done");
  const plans = (project.plan ?? []).filter((item) => item.owner === me && item.state !== "done");
  const mentions = mentionedMessages(project, me).slice(-12).reverse();

  const run = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      notify((error as Error).message);
    }
  };

  const openMention = (message: Message) => {
    setView(message.channel === "team" ? "team" : "collab");
    window.setTimeout(() => {
      document.getElementById(`msg-${message.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 80);
  };

  return (
    <div className="view-page">
      <PageHead title="与我相关" meta="我手上的事和 @ 我的消息" />
      <div className="page-note">
        <Icon name="info" className="size-3.5" />
        人和 Agent @ 你，都会落到这里。所有对话都靠 @ 建立联系。
      </div>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h3>我手上的事</h3>
            <span>{tasks.length + plans.length} 件</span>
          </div>
        </div>
        {tasks.length ? (
          <div className="related-list">
            {tasks.map((task) => (
              <div className="related-row" key={task.id}>
                <span className="related-icon">
                  <Icon name="task" className="size-4" />
                </span>
                <div className="related-main">
                  <strong>{task.title}</strong>
                  <span>
                    {task.source ?? "我派的"} · {task.due ? `截止 ${task.due}` : "没写截止"}
                    {task.state === "running" ? " · 进行中" : ""}
                  </span>
                </div>
                <button className="btn btn-ghost btn-sm" type="button" onClick={() => void run(() => toggleTask(task.id, true))}>
                  标完成
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {plans.length ? (
          <div className="related-list">
            {plans.map((item) => (
              <div className="related-row" key={item.id}>
                <span className="related-icon">
                  <Icon name="calendar" className="size-4" />
                </span>
                <div className="related-main">
                  <strong>{item.title}</strong>
                  <span>我的计划{item.state === "running" ? " · 进行中" : ""}</span>
                </div>
                <button className="btn btn-ghost btn-sm" type="button" onClick={() => void run(() => togglePlan(item.id, true))}>
                  标完成
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {!tasks.length && !plans.length ? (
          <p className="page-hint">手上没有待办。想给自己列计划去「计划」，接别人的活去「任务」。</p>
        ) : null}
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h3>@ 我的消息</h3>
            <span>{mentions.length} 条</span>
          </div>
        </div>
        {mentions.length ? (
          <div className="mention-list">
            {mentions.map((message) => (
              <button className="mention-row" type="button" key={message.id} onClick={() => openMention(message)}>
                <Avatar name={String(message.author ?? "成员")} color={message.role === "human" ? "#4b5a6b" : "#3f5a48"} size="sm" />
                <div className="mention-main">
                  <div className="mention-head">
                    <strong>{message.author}</strong>
                    <span>{message.channel === "team" ? "团队群" : "协作群"}</span>
                    <span>{timeLabel(message.at)}</span>
                  </div>
                  <p>{String(message.text ?? "").slice(0, 90)}</p>
                </div>
                <span className="mention-go">
                  <Icon name="chevron" className="size-4" />
                </span>
              </button>
            ))}
          </div>
        ) : (
          <p className="page-hint">还没有人 @ 你。在群里输入 @ 可以叫人，也可以叫 Agent。</p>
        )}
      </section>
    </div>
  );
}
