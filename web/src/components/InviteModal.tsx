import { useState } from "react";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { apiPost } from "@/lib/api";
import type { Project } from "@/lib/types";
import { useApp } from "@/store/app";

export function InviteModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const net = useApp((store) => store.data?.net);
  const reload = useApp((store) => store.reload);
  const notify = useApp((store) => store.notify);
  const [busy, setBusy] = useState(false);

  const code = String(net?.code ?? "");
  const urls = net?.urls ?? [];
  const links = urls.map(
    (url) => `${url}/?join=${encodeURIComponent(code)}&project=${encodeURIComponent(project.id)}`,
  );

  const copy = async () => {
    const text = links[0] || `${location.origin}/?join=${encodeURIComponent(code)}&project=${encodeURIComponent(project.id)}`;
    try {
      await navigator.clipboard.writeText(text);
      notify("邀请链接已复制");
    } catch {
      notify("复制失败，请手动选中链接复制");
    }
  };

  const rotate = async () => {
    setBusy(true);
    try {
      await apiPost("/api/net/code", {});
      await reload();
      notify("配对码已换新，旧的立刻失效");
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="邀请同事加入" onClose={onClose}>
      <p className="modal-note">
        同一局域网里的另一台机器打开下面的地址即可访问同一个工作区。当前版本强制账号登录：对方先注册或登录，再用自己的账号协作。配对码只用来识别这台主机。
      </p>
      <div className="invite-grid">
        <div>
          <span className="invite-label">配对码</span>
          <div className="invite-code">{code || "—"}</div>
        </div>
        <div>
          <span className="invite-label">这台机器</span>
          <div className="invite-line">
            {net?.machine ?? "本机"} · 端口 {net?.port ?? ""}
          </div>
        </div>
      </div>
      {links.length ? (
        links.map((link, index) => (
          <div key={link}>
            <span className="invite-label">在另一台机器打开{links.length > 1 ? `（地址 ${index + 1}）` : ""}</span>
            <div className="invite-link">{link}</div>
          </div>
        ))
      ) : (
        <div className="invite-empty">没找到局域网地址。先确认两台机器连的是同一个网络，或直接用上面的配对码手动加入。</div>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" type="button" disabled={busy} onClick={() => void rotate()}>
          <Icon name="refresh" className="size-3.5" />
          换一个配对码
        </button>
        <button className="btn btn-ghost" type="button" onClick={onClose}>
          关闭
        </button>
        <button className="btn btn-dark" type="button" onClick={() => void copy()}>
          复制邀请
        </button>
      </div>
    </Modal>
  );
}
