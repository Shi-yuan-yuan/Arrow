import { useState } from "react";
import { Icon } from "@/components/icons";
import type { Message } from "@/lib/types";

interface Props {
  message: Message;
  onAnswer: (optionId: string, text?: string) => Promise<void>;
}

export function QuestionCard({ message, onAnswer }: Props) {
  const answered = Boolean(message.answer);
  const cancelled = Boolean(message.answer?.cancelled);
  const hasOptions = Boolean(message.options?.length);
  const recommended = message.options?.find((option) => option.recommend)?.id ?? null;
  const [picked, setPicked] = useState<string | null>(recommended);
  const [custom, setCustom] = useState("");
  const [busy, setBusy] = useState(false);

  const pickedOption = (message.options ?? []).find((option) => option.id === picked);
  // ACP 权限请求必须选一个，没选就不让提交——否则会把「空选择」当成拒绝发给助手。
  const isPermission = Boolean(message.acpRequestId);
  const canConfirm = !isPermission || (hasOptions && Boolean(picked));

  const submit = async (optionId: string, text?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await onAnswer(optionId, text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`card ask ${answered ? "done" : ""}`.trim()}>
      <div className="card-head">
        {answered ? (
          cancelled ? <span className="chip">已停止</span> : <span className="chip green">已拍板</span>
        ) : (
          <span className="pill-amber">
            <i />
            需要你拍板
          </span>
        )}
        <span className="ask-title">{message.title ?? ""}</span>
      </div>

      {message.text && <p className="ask-text">{message.text}</p>}
      {message.effects && <p className="ask-effects">{message.effects}</p>}
      {message.consequence && <p className="ask-cons">{message.consequence}</p>}

      {!answered && hasOptions && (
        <div className="opts">
          {(message.options ?? []).map((option) => (
            <button
              key={option.id}
              className={`opt ${option.id === picked ? "picked" : ""}`.trim()}
              type="button"
              onClick={() => setPicked(option.id)}
            >
              <span className="radio" />
              <span className="letter">{option.letter ?? ""}</span>
              <span className="label">{option.label}</span>
              <span className="detail">{option.detail ? `（${option.detail}）` : ""}</span>
              {option.recommend && <span className="rec">推荐</span>}
            </button>
          ))}
        </div>
      )}

      {!answered && (
        <details className="ask-custom">
          <summary>自定义回话</summary>
          <textarea
            rows={2}
            placeholder="直接说你想让它怎么做，比如「别改文件，只给我命令」"
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
          />
          <button
            className="btn btn-ghost btn-sm"
            type="button"
            disabled={busy || !custom.trim()}
            onClick={() => void submit("custom", custom.trim())}
          >
            发送自定义回话
          </button>
        </details>
      )}

      {!answered && message.reason && (
        <p className="reason">分析理由：{String(message.reason).replace(/^推荐\s*[A-Z]：/, "")}</p>
      )}

      {answered ? (
        cancelled ? (
          <div className="picked-line">这一步已经停止，这个选择不用再管了。</div>
        ) : (
          <div className="picked-line">
            <Icon name="check" className="size-4" />
            你选了「<b>{message.answer?.label}</b>」，后面的步骤都按它做。
          </div>
        )
      ) : !hasOptions ? (
        <p className="hint">助手这次没给可选方案。直接在下面「自定义回话」里说你想怎么做。</p>
      ) : (
        <>
          <p className="decide">{pickedOption ? `按 ${pickedOption.letter ?? ""} 回复助手` : "先在上面选一个"}</p>
          <button
            className="btn btn-dark"
            type="button"
            disabled={!canConfirm || busy}
            onClick={() => picked && void submit(picked)}
          >
            就按这个
          </button>
          <p className="hint">
            {isPermission
              ? "选一个选项，或在下面「自定义回话」里告诉它该怎么做（会中止这次操作并按你的话重发）。"
              : "也可以直接在下面回一句，比如「选 B」，或用「自定义回话」。"}
          </p>
        </>
      )}

      {message.command && (
        <details className="ask-raw">
          <summary>看原始命令</summary>
          <pre>{message.command}</pre>
        </details>
      )}
    </div>
  );
}
