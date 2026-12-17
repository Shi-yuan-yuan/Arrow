// F3 · 独立实例：为每位 Agent 生成可复制运行的启动命令（独立 DATA_DIR 与端口）。
import { useEffect, useMemo, useRef, useState } from "react";
import type { Project } from "@/lib/types";
import { worktreeApi, type WorktreeEnv } from "@/lib/worktrees";

// 写剪贴板：优先 navigator.clipboard，不可用或被拒时退化为临时 textarea + execCommand("copy")。
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 落到下面的兜底 */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-9999px";
    area.style.left = "-9999px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function WorktreesInstanceSection({ project }: { project: Project }) {
  const assistants = useMemo(() => project.assistants ?? [], [project.assistants]);
  const [envs, setEnvs] = useState<Record<string, WorktreeEnv>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [copied, setCopied] = useState("");
  const copiedTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  const copyEnv = async (agentId: string) => {
    setBusy(agentId);
    setErrors((prev) => {
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
    try {
      const env = await worktreeApi.env(project.id, agentId);
      if (env.pending || env.error) {
        setErrors((prev) => ({ ...prev, [agentId]: env.error || "独立实例还没实现（等对应的功能分支合入）" }));
        return;
      }
      setEnvs((prev) => ({ ...prev, [agentId]: env }));
      const ok = await copyText(env.command ?? "");
      if (!ok) {
        setErrors((prev) => ({ ...prev, [agentId]: "启动命令已生成，但没能写入剪贴板，请手动复制下面的命令。" }));
        return;
      }
      setCopied(agentId);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => {
        copiedTimer.current = null;
        setCopied((current) => (current === agentId ? "" : current));
      }, 2000);
    } catch (err) {
      setErrors((prev) => ({ ...prev, [agentId]: (err as Error).message || "读取独立实例启动信息失败" }));
    } finally {
      setBusy((current) => (current === agentId ? "" : current));
    }
  };

  return (
    <div>
      <p className="usage-label">F3 · 独立实例</p>
      <p className="modal-note">复制启动命令，带上独立 DATA_DIR 与端口。数据目录放在项目工作区之外，不会污染 Agent 的 worktree。</p>
      {assistants.length ? (
        assistants.map((assistant) => {
          const env = envs[assistant.id];
          const error = errors[assistant.id];
          const isBusy = busy === assistant.id;
          return (
            <div
              key={assistant.id}
              style={{
                border: "1px solid var(--line)",
                borderRadius: 10,
                padding: "10px 12px",
                marginBottom: 10,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong style={{ fontSize: 13, color: "var(--ink)" }}>{assistant.name}</strong>
                {assistant.role ? (
                  <span style={{ fontSize: 11.5, color: "var(--muted)" }}>{assistant.role}</span>
                ) : null}
                <button
                  className="btn btn-ghost btn-sm"
                  type="button"
                  disabled={isBusy}
                  style={{ marginLeft: "auto" }}
                  onClick={() => void copyEnv(assistant.id)}
                >
                  {isBusy ? "生成中…" : copied === assistant.id ? "已复制" : "复制启动命令"}
                </button>
              </div>

              {error ? <p className="danger-error">{error}</p> : null}

              {env ? (
                <div style={{ marginTop: 8, fontSize: 12, lineHeight: 1.7, color: "var(--muted)" }}>
                  <div>
                    端口：<code>{env.port}</code>
                  </div>
                  <div style={{ wordBreak: "break-all" }}>
                    DATA_DIR：<code>{env.dataDir}</code>
                  </div>
                  <pre
                    style={{
                      margin: "6px 0 0",
                      padding: "8px 10px",
                      border: "1px solid var(--line)",
                      borderRadius: 8,
                      background: "var(--soft)",
                      color: "var(--ink)",
                      fontSize: 11.5,
                      lineHeight: 1.6,
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-all",
                    }}
                  >
                    <code>{env.command}</code>
                  </pre>
                </div>
              ) : null}
            </div>
          );
        })
      ) : (
        <p className="modal-note">这个项目还没有接入 Agent，先接入一位再来拿启动命令。</p>
      )}
    </div>
  );
}
