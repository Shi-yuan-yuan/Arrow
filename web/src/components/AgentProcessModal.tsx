import { useEffect, useState } from "react";
import { Avatar } from "@/components/Avatar";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/Modal";
import { apiGet } from "@/lib/api";
import { timeLabel } from "@/lib/format";
import type { AgentProcessPayload, Project, ProcessRun } from "@/lib/types";

interface Props {
  project: Project;
  agentId: string;
  agentName: string;
  onClose: () => void;
}

const RUN_STATUS: Record<string, { text: string; cls: string }> = {
  done: { text: "完成", cls: "done" },
  working: { text: "正在干", cls: "working" },
  interrupted: { text: "被中断", cls: "stopped" },
  stopped: { text: "已停止", cls: "stopped" },
  timedout: { text: "超时", cls: "stopped" },
  incomplete: { text: "没动手", cls: "stopped" },
};

function runStatus(run: ProcessRun) {
  return RUN_STATUS[run.status] ?? RUN_STATUS.done;
}

function shortPath(path: string, depth = 2) {
  const parts = String(path).split(/[\\/]/).filter(Boolean);
  if (parts.length <= depth) return parts.join("/");
  return `…/${parts.slice(-depth).join("/")}`;
}

function num(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function fmtTokens(value?: number | null) {
  if (!value || value <= 0) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function contextOf(run: ProcessRun) {
  const used = num(run.usage?.used);
  const size = num(run.usage?.size);
  if (used === null && size === null) return null;
  const percent = used !== null && size ? Math.min(100, Math.round((used / size) * 100)) : null;
  return { used, size, percent };
}

// 按 Agent 看它的完整工作进程：每一轮里的思考、命令、改过哪些文件都在一条时间线上。
export function AgentProcessModal({ project, agentId, agentName, onClose }: Props) {
  const [data, setData] = useState<AgentProcessPayload | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    void apiGet<AgentProcessPayload>(
      `/api/projects/${encodeURIComponent(project.id)}/agents/${encodeURIComponent(agentId)}/process`,
    )
      .then((payload) => setData(payload))
      .catch((err) => setError((err as Error).message));
  }, [project.id, agentId]);

  const totals = data?.totals;
  const summary = totals
    ? `已跑 ${totals.runs} 轮，执行 ${totals.commands} 条命令，改过 ${totals.files} 个文件，思考 ${totals.reasonings} 次`
    : "";
  // 上下文只看最近一次上报：窗口大小由 Agent 自己报，报多少显示多少，不自造。
  const latestContext = data?.runs.map(contextOf).find(Boolean) ?? null;

  return (
    <Modal title={`${agentName} 的工作进程`} onClose={onClose} wide>
      {error ? (
        <p className="danger-error">{error}</p>
      ) : !data ? (
        <p className="modal-note">正在整理它干过的事…</p>
      ) : (
        <>
          <div className="proc-head">
            <Avatar name={data.agent.name} color={data.agent.color || "#1c1c20"} size="sm" />
            <div>
              <strong>{data.agent.name}</strong>
              <span className="proc-role">{data.agent.role || "助手"}</span>
            </div>
            <span className="proc-sum">{summary}</span>
          </div>
          {totals && (totals.additions || totals.deletions) ? (
            <p className="section-sub">
              累计 diff：<b className="proc-add">+{totals.additions}</b> <b className="proc-del">-{totals.deletions}</b>
            </p>
          ) : null}

          {latestContext ? (
            <div className="proc-context">
              <div className="proc-context-head">
                <span>上下文</span>
                <strong>
                  {latestContext.used === null ? "未上报" : fmtTokens(latestContext.used)}
                  {latestContext.size ? ` / ${fmtTokens(latestContext.size)}` : ""} token
                </strong>
                {latestContext.percent !== null ? <span className="proc-chip">已用 {latestContext.percent}%</span> : <span className="proc-chip">窗口大小未知</span>}
              </div>
              {latestContext.percent !== null ? (
                <div className="proc-bar">
                  <i style={{ width: `${latestContext.percent}%` }} />
                </div>
              ) : null}
              <p className="section-sub">取最近一轮上报的数字。</p>
            </div>
          ) : (
            <p className="section-sub">还没上报过上下文占用。</p>
          )}
          {data.totalRuns > data.runs.length ? (
            <p className="section-sub">只显示最近 {data.runs.length} 轮。</p>
          ) : null}

          {!data.runs.length ? (
            <div className="proc-empty">
              <b>它还没干过活</b>
              <p>在协作群里 @ 它一句话，这里就会出现每一轮的命令与文件改动。</p>
            </div>
          ) : (
            <div className="proc-runs">
              {data.runs.map((run) => {
                const meta = runStatus(run);
                const rows = run.activities ?? [];
                const ctx = contextOf(run);
                return (
                  <section className="proc-run" key={run.id}>
                    <header className="proc-run-head">
                      <span className={`exec-dot ${meta.cls}`.trim()} />
                      <strong>{run.title || "未命名的一轮"}</strong>
                      <span className="proc-chip">{meta.text}</span>
                      {ctx ? (
                        <span className="proc-chip" title="这一轮上报的上下文占用">
                          上下文 {ctx.used === null ? "未上报" : fmtTokens(ctx.used)}
                          {ctx.size ? ` / ${fmtTokens(ctx.size)}` : ""}
                          {ctx.percent !== null ? ` · ${ctx.percent}%` : ""}
                        </span>
                      ) : null}
                      <span className="proc-time">{timeLabel(run.at ?? undefined)}</span>
                    </header>
                    {run.stopReason ? <p className="hint">{run.stopReason}</p> : null}
                    <div className="proc-steps">
                      {rows.length ? (
                        rows.map((row, index) => {
                          if (row.kind === "reasoning") {
                            return (
                              <details className="tool-card proc-step" key={index}>
                                <summary>
                                  <span className="tool-kind">思考</span>
                                  <span className="proc-one-line">{row.title ? row.title.replace(/\s+/g, " ").slice(0, 60) : "这次没留下摘要"}</span>
                                </summary>
                                <div className="tool-sec">
                                  <pre>{row.title || "（这次没有思考摘要）"}</pre>
                                </div>
                              </details>
                            );
                          }
                          if (row.kind === "command") {
                            return (
                              <details className="tool-card is-terminal proc-step" key={index}>
                                <summary>
                                  <span className="tool-kind">命令</span>
                                  <span className="proc-one-line">{row.title || "运行命令"}</span>
                                  <span className="tool-state">
                                    {row.exitCode === null || row.exitCode === undefined ? "" : row.exitCode === 0 ? "成功" : `退出码 ${row.exitCode}`}
                                  </span>
                                </summary>
                                <div className="term-cmd">
                                  <span className="term-prompt">$</span>
                                  <code>{row.title || ""}</code>
                                </div>
                                <pre className="term-out">{row.output || "（没有输出）"}</pre>
                              </details>
                            );
                          }
                          if (row.kind === "file") {
                            return (
                              <div className="proc-line" key={index}>
                                <Icon name="file" className="size-3.5" />
                                改了 {row.title}
                              </div>
                            );
                          }
                          return (
                            <div className="proc-line" key={index}>
                              <Icon name="spark" className="size-3.5" />
                              {row.title || "工具调用"}
                            </div>
                          );
                        })
                      ) : (
                        <p className="section-sub">这一轮没有留下过程记录。</p>
                      )}
                    </div>
                    {run.files.length ? (
                      <div className="proc-files">
                        <span className="proc-files-label">已编辑 {run.files.length} 个文件</span>
                        <div className="file-chips">
                          {run.files.map((file) => {
                            const add = num(file.additions);
                            const del = num(file.deletions);
                            return (
                              <span className="file-chip" key={file.path} title={file.path}>
                                {shortPath(file.path)}
                                {add !== null ? <b className="proc-add">+{add}</b> : null}
                                {del !== null ? <b className="proc-del">-{del}</b> : null}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}
      <div className="modal-actions">
        <button className="btn btn-ghost" type="button" onClick={onClose}>
          关闭
        </button>
      </div>
    </Modal>
  );
}
