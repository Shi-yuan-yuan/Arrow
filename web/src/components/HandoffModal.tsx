import { useState } from "react";
import { Avatar } from "@/components/Avatar";
import { Modal } from "@/components/Modal";
import { apiPost } from "@/lib/api";
import type { Message, Project } from "@/lib/types";
import { useApp } from "@/store/app";

interface Props {
  project: Project;
  message: Message;
  mode: "handoff" | "review";
  onClose: () => void;
}

export function HandoffModal({ project, message, mode, onClose }: Props) {
  const me = useApp((store) => store.data?.me?.name ?? "我");
  const reload = useApp((store) => store.reload);
  const notify = useApp((store) => store.notify);

  const from = String(message.author ?? "助手");
  const isReview = mode === "review";
  const people = (project.members ?? []).filter((member) => member.name !== from && member.name !== me);
  const agents = (project.assistants ?? []).filter((agent) => agent.name !== from);

  const [to, setTo] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!to) {
      notify("先选一位");
      return;
    }
    setBusy(true);
    try {
      await apiPost(`/api/projects/${encodeURIComponent(project.id)}/handoff`, {
        toId: to,
        fromName: from,
        sourceMessageId: message.id,
        mode,
        note: note.trim(),
      });
      await reload();
      notify(isReview ? "已请它复核" : "已交接过去");
      onClose();
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={isReview ? `请谁复核 ${from}` : "交给谁接着做"} onClose={onClose}>
      <div className="field">
        <label>{isReview ? "复核人" : "接手人"}</label>
        <div className="pick-list">
          {people.map((member) => (
            <button
              className={`pick-row ${to === `member:${member.name}` ? "on" : ""}`.trim()}
              type="button"
              key={`member-${member.name}`}
              onClick={() => setTo(`member:${member.name}`)}
            >
              <Avatar name={member.name} color={member.color ?? "#6b5a45"} size="sm" />
              <span className="pick-name">{member.name}</span>
              <span className="pick-desc">成员 · 会 @ 他本人</span>
            </button>
          ))}
          {agents.map((agent) => (
            <button
              className={`pick-row ${to === agent.id ? "on" : ""}`.trim()}
              type="button"
              key={agent.id}
              onClick={() => setTo(agent.id)}
            >
              <Avatar name={agent.name} color={agent.color ?? "#1c1c20"} size="sm" />
              <span className="pick-name">
                {agent.name}
                {agent.primary ? <i className="primary-tag">主</i> : null}
              </span>
              <span className="pick-desc">
                {agent.role}
                {agent.capability ? ` · ${agent.capability}` : ""}
              </span>
            </button>
          ))}
          {!people.length && !agents.length ? <p className="modal-note">项目里没有别人，先加成员或接一位 Agent。</p> : null}
        </div>
      </div>
      <div className="field">
        <label>{isReview ? "重点看什么" : "补充说明"}</label>
        <input
          placeholder={isReview ? "例如：只看数据口径对不对" : "例如：接着写第三章，别改前面的"}
          autoComplete="off"
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        <div className="hint">{isReview ? "会 @ 他本人，逐条挑问题，不重写整份。" : "会 @ 接手的人，把上一位的产出一起带过去。"}</div>
      </div>
      <div className="modal-actions">
        <button className="btn btn-ghost" type="button" onClick={onClose}>
          取消
        </button>
        <button className="btn btn-dark" type="button" disabled={busy} onClick={() => void submit()}>
          {busy ? "提交中…" : isReview ? "请它复核" : "交过去"}
        </button>
      </div>
    </Modal>
  );
}
