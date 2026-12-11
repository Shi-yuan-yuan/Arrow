import { useState } from "react";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { sectionMeta } from "@/lib/configMeta";
import type { Project } from "@/lib/types";
import { useApp } from "@/store/app";

const EXAMPLES: Record<string, string> = {
  instructions: "评审先认数据口径",
  connectors: "项目资料库",
  experts: "水环境评审",
  skills: "资料梳理",
  schedules: "每周五汇总进展",
  mcp: "文件系统",
};

export function ConfigModal({ project, section, onClose }: { project: Project; section: string; onClose: () => void }) {
  const addConfig = useApp((store) => store.addConfig);
  const toggleConfig = useApp((store) => store.toggleConfig);
  const removeConfig = useApp((store) => store.removeConfig);
  const notify = useApp((store) => store.notify);

  const meta = sectionMeta(section);
  const items = project.config?.[section] ?? [];
  const [label, setLabel] = useState("");
  const [detail, setDetail] = useState("");
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    if (!label.trim()) {
      notify("先写上名称");
      return;
    }
    await run(async () => {
      await addConfig(project.id, section, { label: label.trim(), detail: detail.trim(), command: command.trim() });
      setLabel("");
      setDetail("");
      setCommand("");
    });
  };

  return (
    <Modal title={meta?.title ?? "项目配置"} onClose={onClose}>
      <p className="modal-note">{meta?.desc ?? ""}</p>
      <div className="config-list">
        {items.length ? (
          items.map((item) => (
            <div className="config-item" key={item.id}>
              <button
                className={`set-switch ${item.enabled !== false ? "on" : ""}`.trim()}
                type="button"
                role="switch"
                aria-checked={item.enabled !== false}
                disabled={busy}
                title="启用或停用"
                onClick={() => void run(() => toggleConfig(project.id, section, item.id, !(item.enabled !== false)))}
              />
              <div className="config-copy">
                <strong>{item.label}</strong>
                <span>{item.detail || item.command || "暂无说明"}</span>
              </div>
              <button
                className="icon-btn"
                type="button"
                title="删除"
                disabled={busy}
                onClick={() => void run(() => removeConfig(project.id, section, item.id))}
              >
                <Icon name="x" className="size-4" />
              </button>
            </div>
          ))
        ) : (
          <p className="modal-note">这一类还没有内容，下面加一条。</p>
        )}
      </div>
      <div className="config-add">
        <div className="field">
          <label>名称</label>
          <input
            placeholder={`例如：${EXAMPLES[section] ?? "名称"}`}
            autoComplete="off"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
          />
        </div>
        <div className="field">
          <label>说明（可选）</label>
          <input
            placeholder="一句话写清它做什么"
            autoComplete="off"
            value={detail}
            onChange={(event) => setDetail(event.target.value)}
          />
        </div>
        {section === "mcp" ? (
          <div className="field">
            <label>启动命令</label>
            <input
              placeholder="例如：npx -y @modelcontextprotocol/server-filesystem D:\\资料"
              autoComplete="off"
              value={command}
              onChange={(event) => setCommand(event.target.value)}
            />
          </div>
        ) : null}
        <div className="modal-actions">
          <button className="btn btn-ghost" type="button" onClick={onClose}>
            关闭
          </button>
          <button className="btn btn-dark" type="button" disabled={busy} onClick={() => void add()}>
            <Icon name="plus" className="size-3.5" />
            加一条
          </button>
        </div>
      </div>
    </Modal>
  );
}
