import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import { apiGet } from "@/lib/api";
import type { Project, UsagePayload } from "@/lib/types";

function fmtTokens(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function fmtCost(value: number | null) {
  if (value === null) return "未知";
  return `约 ¥${value > 0 && value < 0.01 ? value.toFixed(4) : value.toFixed(2)}`;
}

export function UsageModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const [data, setData] = useState<UsagePayload | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    void apiGet<UsagePayload>(`/api/projects/${encodeURIComponent(project.id)}/usage`)
      .then((payload) => setData(payload))
      .catch((err) => setError((err as Error).message));
  }, [project.id]);

  const covered = data?.covered;
  const gaps: string[] = [];
  if (covered) {
    // 这些都不是“0”，是缺失：按未知/未上报说清楚，别让人以为真的没花。
    if (covered.withoutUsage) gaps.push(`${covered.withoutUsage} 轮运行卡有执行但没上报用量，未计入统计`);
    if (covered.missingNumbers) gaps.push(`${covered.missingNumbers} 轮的 usage 数字不全，按 0 计`);
    if (covered.unpriced) gaps.push(`${covered.unpriced} 轮找不到单价，成本未计入`);
    if (covered.noModel) gaps.push(`${covered.noModel} 轮没标模型，成本按默认价估算`);
    if (covered.noTime) gaps.push(`${covered.noTime} 轮没有时间戳，不按天统计`);
  }
  const costUnknown = data?.total.cost === null;

  return (
    <Modal title="用量" onClose={onClose} wide>
      {error ? (
        <p className="danger-error">{error}</p>
      ) : !data ? (
        <p className="modal-note">正在统计用量…</p>
      ) : (
        <>
          <div className="usage-stats">
            <div>
              <span>轮数</span>
              <strong>{data.total.turns}</strong>
            </div>
            <div>
              <span>上下文</span>
              <strong>{fmtTokens(data.total.used)}</strong>
            </div>
            <div>
              <span>估算成本</span>
              <strong className={costUnknown ? "usage-unknown" : ""}>{fmtCost(data.total.cost)}</strong>
            </div>
          </div>
          {costUnknown ? (
            <p className="usage-hint">没有可用的价目，成本无法估算（不是 0 元）。</p>
          ) : (
            <p className="usage-hint">成本按 {data.price.source === "default" ? "内置默认价目" : "自定义价目"}估算，单位：{data.price.unit}。</p>
          )}

          <p className="usage-label">按 Agent</p>
          {data.byAgent.length ? (
            <div className="usage-table">
              {data.byAgent.map((row) => (
                <div className="usage-row" key={row.agentName || "unknown"}>
                  <strong>{row.agentName || "未知"}</strong>
                  <span>{row.turns} 轮</span>
                  <span>{fmtTokens(row.used)} tokens</span>
                  <span className={row.cost === null ? "usage-unknown" : ""}>{fmtCost(row.cost)}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="modal-note">还没有任何一轮上报过用量。</p>
          )}

          <p className="usage-label">按模型</p>
          {(data.byModel ?? []).length ? (
            <div className="usage-table">
              {(data.byModel ?? []).map((row) => (
                <div className="usage-row" key={row.model}>
                  <strong>{row.model}</strong>
                  <span>{row.turns} 轮</span>
                  <span>{fmtTokens(row.used)} tokens</span>
                  <span className={row.cost === null ? "usage-unknown" : ""}>{fmtCost(row.cost)}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="modal-note">还没有可归到模型上的用量。</p>
          )}

          <p className="usage-label">覆盖率</p>
          <div className="usage-covered">
            <span>有用量：{covered?.withUsage ?? 0} 轮</span>
            {gaps.length ? (
              gaps.map((text) => <span className="usage-gap" key={text}>{text}</span>)
            ) : covered?.withUsage ? (
              <span className="usage-ok">所有运行都上报了用量</span>
            ) : (
              <span className="usage-gap">还没有可统计的运行</span>
            )}
          </div>

          {data.unknownModels.length ? (
            <p className="usage-hint">未识别单价的模型：{data.unknownModels.join("、")}</p>
          ) : null}
          {data.note ? <p className="usage-hint">{data.note}</p> : null}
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
