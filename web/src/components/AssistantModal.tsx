import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { apiDelete, apiGet, apiPost } from "@/lib/api";
import type { Project, ScanItem } from "@/lib/types";
import { useApp } from "@/store/app";
import { useUi } from "@/store/ui";

const STATUS_HINT: Record<string, { text: string; can: boolean }> = {
  configured: { text: "可以直接用", can: true },
  ready: { text: "可以直接用", can: true },
  needs_login: { text: "要先登录", can: false },
  needs_install: { text: "还没装", can: false },
  needs_license: { text: "要单位授权", can: false },
  not_acp: { text: "这个版本不行", can: false },
  not_found: { text: "这台电脑没有", can: false },
  unknown: { text: "待确认", can: false },
};

export function AssistantModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const agents = useApp((store) => store.data?.agents ?? []);
  const attachAssistant = useApp((store) => store.attachAssistant);
  const notify = useApp((store) => store.notify);
  const openOverlay = useUi((store) => store.open);

  const [scan, setScan] = useState<ScanItem[]>([]);
  const [busy, setBusy] = useState("");
  const [ready, setReady] = useState(false);
  const [pairOwner, setPairOwner] = useState(project.members?.[0]?.name ?? "");
  const [pairBusy, setPairBusy] = useState("");
  const [pairs, setPairs] = useState(project.agentPairs ?? []);

  useEffect(() => {
    void apiGet<{ items?: ScanItem[] }>("/api/agents/scan")
      .then((data) => setScan(data.items ?? []))
      .catch(() => {
        /* 检测失败就当全部可用，交给服务端兜底 */
      })
      .finally(() => setReady(true));
  }, []);

  const scanOf = (instanceId?: string) => scan.find((item) => item.instanceId === instanceId);
  const joined = new Set((project.assistants ?? []).map((assistant) => assistant.agentId).filter(Boolean));

  // 项目数据经 SSE 更新后，接入码列表跟着刷新。
  useEffect(() => {
    setPairs(project.agentPairs ?? []);
  }, [project.agentPairs]);

  const issuePair = async () => {
    if (!pairOwner) {
      notify("先选一位项目成员");
      return;
    }
    setPairBusy("new");
    try {
      const data = await apiPost<{ code: string }>(`/api/projects/${encodeURIComponent(project.id)}/agents/pair`, {
        owner: pairOwner,
      });
      setPairs((list) => [
        ...list.filter((pair) => pair.owner !== pairOwner),
        { code: data.code, owner: pairOwner, at: Date.now() },
      ]);
      notify(`接入码 ${data.code} 已生成，发给「${pairOwner}」`);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setPairBusy("");
    }
  };

  const revokePair = async (code: string) => {
    setPairBusy(code);
    try {
      await apiDelete(
        `/api/projects/${encodeURIComponent(project.id)}/agents/pair?code=${encodeURIComponent(code)}`,
        {},
      );
      setPairs((list) => list.filter((pair) => pair.code !== code));
      notify("接入码已撤销");
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setPairBusy("");
    }
  };

  const attach = async (agent: (typeof agents)[number]) => {
    setBusy(agent.id);
    try {
      await attachAssistant(project.id, {
        agentId: agent.id,
        name: agent.name,
        role: agent.role,
        capability: agent.capability,
        instanceId: agent.instanceId,
        color: agent.color,
        primary: Boolean(agent.primary),
      });
      notify(`${agent.name} 已接入项目`);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy("");
    }
  };

  const openSettings = () => {
    onClose();
    openOverlay("agents");
  };

  const list = agents.filter((agent) => agent.instanceId !== "demo");
  const hiddenDemo = agents.length - list.length;

  return (
    <Modal title="接入 Agent" onClose={onClose} wide>
      <div className="agent-suggest-banner">
        <div>
          <strong>不知道该接谁？</strong>
          <span>按项目目标、资料和任务生成候选 Agent，预览后再决定接入。</span>
        </div>
        <button
          className="btn btn-dark btn-sm"
          type="button"
          onClick={() => {
            openOverlay("agentSuggest");
            onClose();
          }}
        >
          按项目分析
        </button>
      </div>
      <p className="modal-note">
        这些是你配置过的 Agent。点「接入」会把这位 Agent 拉进当前项目；模型不对就点「设置」先改。
      </p>
      <div className="agent-settings-list">
        {list.length ? (
          list.map((agent) => {
            const status = scanOf(agent.instanceId);
            const hint = status ? STATUS_HINT[String(status.status)] ?? { text: String(status.status), can: false } : null;
            const can = !hint || hint.can;
            const inProject = joined.has(agent.id);
            return (
              <div className="agent-row" key={agent.id}>
                <div className="who">
                  <strong>
                    {agent.name}
                    {agent.primary ? <span className="badge warn">主 Agent</span> : null}
                  </strong>
                  <span>
                    {agent.role}
                    {agent.capability ? ` · ${agent.capability}` : ""}
                  </span>
                  <span className="agent-model">
                    执行：{agent.instanceId || "未连接"}
                    {hint ? ` · ${hint.text}` : ""}
                  </span>
                </div>
                <div className="row-actions">
                  <button className="btn btn-ghost btn-sm" type="button" onClick={openSettings}>
                    设置
                  </button>
                  {inProject ? (
                    <span className="badge">已在项目里</span>
                  ) : (
                    <button
                      className="btn btn-dark btn-sm"
                      type="button"
                      disabled={!can || busy === agent.id || !ready}
                      title={can ? "" : "这个执行器在当前实例上不可用"}
                      onClick={() => void attach(agent)}
                    >
                      {busy === agent.id ? "接入中…" : "接入"}
                    </button>
                  )}
                </div>
              </div>
            );
          })
        ) : (
          <p className="modal-note">还没有能用的 Agent：去「设置 → Agent」接一个。</p>
        )}
      </div>
      {hiddenDemo > 0 ? <p className="modal-note">已隐藏 {hiddenDemo} 个演示 Agent（不会真正干活）。</p> : null}

      <section className="pair-box">
        <div className="pair-box-head">
          <strong>远端 Agent 接入码</strong>
          <span>同事的 Agent 从他自己的电脑连过来</span>
        </div>
        <p className="modal-note">
          接入码按人签发：对方用哪张码连上来，服务端就认哪位成员；他的 Agent 也只能在他所在的项目里干活。
        </p>
        {project.isAdmin ? (
          <>
            <div className="pair-form">
              <select value={pairOwner} onChange={(event) => setPairOwner(event.target.value)}>
                {(project.members ?? []).map((member) => (
                  <option key={member.name} value={member.name}>
                    {member.name}
                    {member.role ? `（${member.role}）` : ""}
                  </option>
                ))}
              </select>
              <button
                className="btn btn-dark btn-sm"
                type="button"
                disabled={pairBusy === "new" || !pairOwner}
                onClick={() => void issuePair()}
              >
                {pairBusy === "new" ? "生成中…" : "生成接入码"}
              </button>
            </div>
            {pairs.length ? (
              <div className="pair-list">
                {pairs.map((pair) => (
                  <div className="pair-row" key={pair.code}>
                    <code>{pair.code}</code>
                    <span>{pair.owner}</span>
                    <button
                      className="icon-btn"
                      type="button"
                      title="撤销这个接入码"
                      disabled={pairBusy === pair.code}
                      onClick={() => void revokePair(pair.code)}
                    >
                      <Icon name="x" className="size-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="modal-note">还没签发过接入码。</p>
            )}
          </>
        ) : (
          <p className="modal-note">只有组长或管理员能签发接入码。</p>
        )}
      </section>

      <div className="modal-actions">
        <button className="btn btn-ghost btn-sm" type="button" onClick={openSettings}>
          <Icon name="settings" className="size-3.5" />
          Agent 设置
        </button>
        <button className="btn btn-ghost" type="button" onClick={onClose}>
          关闭
        </button>
      </div>
    </Modal>
  );
}
