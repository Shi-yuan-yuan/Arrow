import { useEffect, useRef, useState } from "react";
import { Avatar } from "@/components/Avatar";
import { Composer } from "@/components/Composer";
import { GuideCard } from "@/components/GuideCard";
import { Icon } from "@/components/icons";
import { MessageStream } from "@/components/MessageStream";
import type { Message, Project } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

type Mode = "collab" | "team";

const TEAM_FALLBACK = { name: "团队助手", role: "总结讨论", color: "#2f6f5e" };

function TeamIntro({ project }: { project: Project }) {
  const team = useApp((store) => store.data?.teamAssistant) ?? TEAM_FALLBACK;
  const setDraft = useApp((store) => store.setDraft);
  const draftKey = `team:${project.id}`;

  const ask = (text: string) => {
    setDraft(draftKey, text);
    requestAnimationFrame(() => document.getElementById("composer")?.focus());
  };

  return (
    <div className="team-intro">
      <div className="team-intro-head">
        <Avatar name={team.name} color={team.color ?? "#2f6f5e"} size="sm" />
        <div>
          <strong>{team.name}</strong>
          <span>平台级 · 谁都可以 @ 它</span>
        </div>
      </div>
      <p>它不接项目里的活，只帮团队看东西：总结之前的讨论、给出建议、把文档整理分类、研读资料内容。</p>
      <div className="team-intro-actions">
        <button className="mini-chip" type="button" onClick={() => ask(`@${team.name} 帮我总结一下团队群最近的讨论`)}>
          总结最近的讨论
        </button>
        <button className="mini-chip" type="button" onClick={() => ask(`@${team.name} 把资料区的文档按主题整理分类`)}>
          整理资料
        </button>
        <button className="mini-chip" type="button" onClick={() => ask(`@${team.name} 帮我研读一下资料区最近的文档，说说重点`)}>
          研读文档
        </button>
      </div>
    </div>
  );
}

export function ChatView({ project, mode }: { project: Project; mode: Mode }) {
  const me = useApp((store) => store.data?.me?.name ?? "我");
  const team = useApp((store) => store.data?.teamAssistant);
  const sendMessage = useApp((store) => store.sendMessage);
  const loadOlder = useApp((store) => store.loadOlder);
  const answerQuestion = useApp((store) => store.answerQuestion);
  const messageAction = useApp((store) => store.messageAction);
  const notify = useApp((store) => store.notify);
  const targetAgent = useApp((store) => store.targetAgent);
  const openOverlay = useUi((store) => store.open);

  const listRef = useRef<HTMLDivElement>(null);
  const stickBottom = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const all = project.messages ?? [];
  const messages =
    mode === "team"
      ? all.filter((message) => message.channel === "team" && message.role !== "system")
      : all.filter((message) => message.channel === "collab");
  const pending = mode === "collab" ? all.filter((message) => message.kind === "question" && !message.answer) : [];
  const typing = project.typing;
  const typingIsTeam = Boolean(typing && typing.author === (team?.name ?? TEAM_FALLBACK.name));
  // 团队群的输入状态只认团队助手；协作群反之，避免两边串台。
  const showTyping = Boolean(typing) && (mode === "team" ? typingIsTeam : !typingIsTeam);
  const typingAssistant = project.assistants?.find((assistant) => assistant.name === typing?.author) ?? (typingIsTeam ? team : undefined);

  const scrollToBottom = () => {
    const box = listRef.current;
    if (box) box.scrollTop = box.scrollHeight;
    stickBottom.current = true;
    setAtBottom(true);
  };

  useEffect(() => {
    const box = listRef.current;
    if (!box) return;
    if (stickBottom.current) box.scrollTop = box.scrollHeight;
  }, [messages.length, showTyping]);

  const handleAnswer = async (message: Message, optionId: string, text?: string) => {
    try {
      await answerQuestion(project.id, message.id, optionId, text);
    } catch (error) {
      notify((error as Error).message);
      throw error;
    }
  };

  const handleAction = async (message: Message, kind: "stop" | "revert" | "resend") => {
    try {
      await messageAction(project.id, message.id, kind);
    } catch (error) {
      notify((error as Error).message);
    }
  };

  const handleOlder = async () => {
    const box = listRef.current;
    if (!box || loadingOlder) return;
    const beforeHeight = box.scrollHeight;
    const beforeTop = box.scrollTop;
    setLoadingOlder(true);
    try {
      await loadOlder(project.id);
      requestAnimationFrame(() => {
        const next = listRef.current;
        if (next) next.scrollTop = next.scrollHeight - beforeHeight + beforeTop;
      });
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setLoadingOlder(false);
    }
  };

  const header =
    mode === "team" ? (
      <div className="channel-bar">
        <div className="channel-who">
          <strong>团队群</strong>
          <span>{project.members?.length ?? 0} 位成员 · 只给真人沟通</span>
        </div>
        <span className="channel-hint">
          <Icon name="info" className="size-3.5" />这里不派活；@ 团队成员或 @团队助手
        </span>
      </div>
    ) : (
      <div className="channel-bar">
        <div className="channel-who">
          <strong>协作群</strong>
          <span>{project.assistants?.length ? `${project.assistants.length} 位 Agent 在群里` : "还没有 Agent"}</span>
        </div>
        <span className="channel-hint">
          <Icon name="info" className="size-3.5" />输入 @ 指定谁接；不写 @ 时由主 Agent 兜底
        </span>
      </div>
    );

  const empty = (() => {
    if (mode === "team") {
      return (
        <div className="empty">
          <div className="art">
            <Icon name="chat" className="size-8" />
          </div>
          <div className="big">团队群还没有人说话</div>
          <p>这里是成员之间沟通的地方，只有真人和团队助手。项目里的 Agent 不在这里接活——要派活去协作群，或用 @ 叫它们。</p>
        </div>
      );
    }
    if (project.assistants?.length) {
      return (
        <div className="empty">
          <div className="art">
            <Icon name="pen" className="size-8" />
          </div>
          <div className="big">协作群还很安静</div>
          <p>说一句就行，比如「把资料过一遍」，或输入 @ 点名某位 Agent。遇到要拿主意的事，它会列选项等你拍板。</p>
        </div>
      );
    }
    return (
      <div className="empty">
        <div className="art">
          <Icon name="spark" className="size-8" />
        </div>
        <div className="big">协作群还没有 Agent</div>
        <p>接一位进来，它就会在这里接活。你可以在上面输入 @ 指定谁做，也可以直接说一句交给主 Agent。</p>
        <div className="empty-actions">
          <button className="btn btn-dark btn-sm" type="button" onClick={() => openOverlay("agentSuggest")}>
            <Icon name="spark" className="size-3.5" />
            按项目内容配一位
          </button>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => openOverlay("agents")}>
            <Icon name="plus" className="size-3.5" />
            接入已有 Agent
          </button>
        </div>
      </div>
    );
  })();

  return (
    <div className="chat">
      {header}

      {mode === "team" && <TeamIntro project={project} />}

      <div
        className="messages"
        ref={listRef}
        onScroll={(event) => {
          const box = event.currentTarget;
          const bottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
          stickBottom.current = bottom;
          setAtBottom(bottom);
        }}
      >
        {mode === "collab" && <GuideCard />}
        {mode === "collab" && project.hasMoreMessages && (
          <div className="load-older">
            <button className="btn btn-ghost btn-sm" type="button" disabled={loadingOlder} onClick={() => void handleOlder()}>
              {loadingOlder ? "加载中…" : "加载更早消息"}
            </button>
          </div>
        )}

        {messages.length ? (
          <MessageStream
            key={project.id}
            messages={messages}
            project={project}
            me={me}
            onAnswer={handleAnswer}
            onAction={handleAction}
          />
        ) : (
          empty
        )}

        {showTyping && typing && (
          <div className="msg assistant">
            <div className="a-meta">
              <Avatar name={typing.author ?? "助手"} color={typingAssistant?.color ?? "#1c1c20"} size="sm" />
              <strong>{typing.author}</strong>
              <span className="sep">·</span>
              <span>正在想…</span>
            </div>
            <div className="typing">
              <i />
              <i />
              <i />
            </div>
          </div>
        )}
      </div>

      <div className="composer-zone">
        {mode === "collab" && !atBottom && (
          <button className="jump-latest" type="button" onClick={scrollToBottom}>
            回到最新 ↓
          </button>
        )}
        {mode === "collab" && pending.length > 0 && (
          <div className="wait-chip">
            <button
              type="button"
              onClick={() => document.getElementById(`msg-${pending[0].id}`)?.scrollIntoView({ behavior: "smooth", block: "center" })}
            >
              <Icon name="question" className="size-4" />
              {pending.length} 件等你：上去点「就按这个」↓
            </button>
          </div>
        )}
        <Composer
          project={project}
          mode={mode}
          onSend={(text) =>
            mode === "team" ? sendMessage(project.id, text, "team") : sendMessage(project.id, text, "collab", targetAgent || undefined)
          }
        />
      </div>
    </div>
  );
}
