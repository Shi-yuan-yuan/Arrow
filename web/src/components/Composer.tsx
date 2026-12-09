import { useEffect, useRef, useState } from "react";
import { Avatar } from "@/components/Avatar";
import { Icon } from "@/components/icons";
import type { Assistant, Member, Project } from "@/lib/types";
import { useApp } from "@/store/app";

const QUICK = ["把资料过一遍", "拆一下要做的事", "先给我一个提纲"];

interface MentionTarget {
  id?: string;
  name: string;
  kind: "human" | "agent";
  role?: string;
  color?: string;
  primary?: boolean;
  platform?: boolean;
}

interface Props {
  project: Project;
  mode: "collab" | "team";
  onSend: (text: string) => Promise<void>;
}

export function Composer({ project, mode, onSend }: Props) {
  const me = useApp((store) => store.data?.me?.name ?? "我");
  const team = useApp((store) => store.data?.teamAssistant);
  const targetAgent = useApp((store) => store.targetAgent);
  const setTargetAgent = useApp((store) => store.setTargetAgent);
  const setAskBeforeRun = useApp((store) => store.setAskBeforeRun);
  const notify = useApp((store) => store.notify);
  const draftKey = `${mode}:${project.id}`;
  const draft = useApp((store) => store.drafts[draftKey] ?? "");
  const setDraft = useApp((store) => store.setDraft);

  const boxRef = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const [menu, setMenu] = useState<{ start: number; end: number } | null>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);

  const humans: MentionTarget[] = (project.members ?? [])
    .filter((member: Member) => member.name !== me)
    .map((member) => ({ ...member, kind: "human" as const }));
  const agents: MentionTarget[] =
    mode === "team"
      ? team
        ? [{ ...team, kind: "agent" as const, platform: true }]
        : []
      : (project.assistants ?? []).map((assistant: Assistant) => ({ ...assistant, kind: "agent" as const }));
  const targetList = [...humans, ...agents];
  const items = query
    ? targetList.filter((item) => item.name.toLowerCase().includes(query.toLowerCase())).slice(0, 8)
    : targetList.slice(0, 8);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    box.style.height = "auto";
    box.style.height = `${Math.min(box.scrollHeight, 120)}px`;
  }, [draft]);

  const closeMenu = () => {
    setMenu(null);
    setQuery("");
    setCursor(0);
  };

  const refreshMenu = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    // @ 前面必须是行首或空白，避免把邮箱当成提及。
    const match = before.match(/(^|[\s\n])@([^\s@]{0,16})$/);
    if (!match) {
      closeMenu();
      return;
    }
    setMenu({ start: caret - match[2].length - 1, end: caret });
    setQuery(match[2]);
    setCursor(0);
  };

  const applyMention = (item: MentionTarget) => {
    const box = boxRef.current;
    if (!box || !menu) return;
    const before = draft.slice(0, menu.start);
    const after = draft.slice(menu.end);
    const next = `${before}@${item.name} ${after}`;
    setDraft(draftKey, next);
    closeMenu();
    const caret = before.length + item.name.length + 2;
    requestAnimationFrame(() => {
      box.focus();
      box.setSelectionRange(caret, caret);
    });
  };

  const send = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    setBusy(true);
    setDraft(draftKey, "");
    closeMenu();
    try {
      await onSend(text);
      boxRef.current?.focus();
    } catch (error) {
      setDraft(draftKey, draft);
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const open = Boolean(menu && items.length);
  const assistants = project.assistants ?? [];
  const showQuick = mode === "collab" && assistants.length > 0;

  return (
    <div className="composer-wrap">
      {mode === "collab" && showQuick && (
        <div className="quick">
          {QUICK.map((text) => (
            <button key={text} type="button" onClick={() => setDraft(draftKey, text)}>
              {text}
            </button>
          ))}
        </div>
      )}
      <div className="composer">
        {open && (
          <div className="mention-pop open" role="listbox" aria-label="选择要 @ 的人或 Agent">
            {items.map((item, index) => (
              <button
                key={item.id ?? item.name}
                className={`mention-item ${index === cursor ? "on" : ""}`.trim()}
                role="option"
                aria-selected={index === cursor}
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault();
                  applyMention(item);
                }}
              >
                <Avatar name={item.name} color={item.color ?? (item.kind === "human" ? "#5b5b63" : "#1c1c20")} size="sm" />
                <span className="mention-name">
                  {item.name}
                  {item.primary ? <i className="primary-tag">主</i> : null}
                  {item.platform ? <i className="primary-tag">平台</i> : null}
                </span>
                <span className="mention-role">{item.kind === "human" ? "成员" : item.role ?? "Agent"}</span>
              </button>
            ))}
            <div className="mention-hint">↑↓ 选，Enter 确认，Esc 关掉</div>
          </div>
        )}
        <textarea
          id="composer"
          ref={boxRef}
          rows={2}
          value={draft}
          placeholder={mode === "team" ? "和同事说点什么，@团队助手 可以让它出面" : "交代一件事，或用 @ 指定谁来做"}
          onChange={(event) => {
            const value = event.target.value;
            setDraft(draftKey, value);
            if (!composing.current) refreshMenu(value, event.target.selectionStart ?? value.length);
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={(event) => {
            composing.current = false;
            refreshMenu(event.currentTarget.value, event.currentTarget.selectionStart ?? 0);
          }}
          onClick={(event) => refreshMenu(draft, event.currentTarget.selectionStart ?? 0)}
          onBlur={() => window.setTimeout(closeMenu, 150)}
          onKeyDown={(event) => {
            if (open) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setCursor((value) => (value + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
                return;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                applyMention(items[cursor]);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                closeMenu();
                return;
              }
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <div className="tools">
          {mode === "collab" && (
            <label className="tool dispatch" title="不写 @ 时由谁接">
              <Icon name="users" className="size-4" />
              派给：
              <select value={targetAgent} onChange={(event) => setTargetAgent(event.target.value)}>
                <option value="">自动</option>
                {assistants.map((assistant) => (
                  <option key={assistant.id} value={assistant.id}>
                    {assistant.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode === "collab" && (
            <button
              className={`tool ${project.askBeforeRun === false ? "" : "on"}`.trim()}
              type="button"
              onClick={() => void setAskBeforeRun(project.id, project.askBeforeRun === false).catch((error: Error) => notify(error.message))}
            >
              <Icon name="question" className="size-4" />
              跑前先问：{project.askBeforeRun === false ? "关" : "开"}
            </button>
          )}
          {mode === "team" && (
            <span className="composer-note">
              <Icon name="chat" className="size-3.5" />
              团队群只聊天，不跑 Agent 任务
            </span>
          )}
          <button className={`send ${draft.trim() ? "ready" : ""}`.trim()} type="button" title="发送" onClick={() => void send()}>
            <Icon name="send" className="size-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
