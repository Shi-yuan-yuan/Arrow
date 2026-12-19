import { Icon } from "@/components/icons";
import { Prose } from "@/components/Prose";
import { timeLabel } from "@/lib/format";
import type { RunEvent } from "@/lib/types";

interface Props {
  events: RunEvent[];
  loading?: boolean;
  error?: string;
  active?: boolean;
}

function eventKind(event: RunEvent) {
  return String(event.kind ?? event.type ?? event.name ?? "").toLowerCase();
}

function eventText(event: RunEvent) {
  return String(event.text ?? event.detail ?? event.output ?? event.title ?? "").trim();
}

function eventLabel(event: RunEvent) {
  const title = String(event.title ?? event.name ?? "").trim();
  if (title) return title;
  const text = eventText(event);
  const firstLine = text.split(/\r?\n/)[0]?.trim();
  return firstLine || eventKind(event) || "过程";
}

export function RunEvents({ events, loading, error, active }: Props) {
  if (loading && events.length === 0) {
    return <p className="subagent-muted">正在拉取运行过程…</p>;
  }
  if (events.length === 0) {
    return (
      <div className="subagent-muted">
        {error ? `运行过程加载失败：${error}` : "还没有可展示的过程事件"}
      </div>
    );
  }

  const visible = events.slice(-40);
  return (
    <div className="run-events">
      <div className="run-events-head">
        <span>过程事件</span>
        {active ? <span className="run-live">实时更新中</span> : null}
      </div>
      {error ? <p className="hint">部分事件加载失败：{error}</p> : null}
      {events.length > visible.length ? (
        <p className="subagent-muted">只显示最近 {visible.length} 条，共 {events.length} 条</p>
      ) : null}
      {visible.map((event, index) => {
        const kind = eventKind(event);
        const text = eventText(event);
        const label = eventLabel(event);
        const input = String(event.input ?? event.tool?.input ?? "").trim();
        const output = String(event.output ?? event.tool?.output ?? "").trim();
        const time = timeLabel(event.at);

        if (/reason|think|思考/.test(kind)) {
          return (
            <details className="tool-card run-event" key={index}>
              <summary>
                <span className="tool-kind">思考</span>
                <span className="tool-name">{label}</span>
                {time ? <span className="tool-dur">{time}</span> : null}
              </summary>
              <Prose text={text} />
            </details>
          );
        }

        if (/command|terminal|exec|shell|命令|终端/.test(kind)) {
          return (
            <details className="tool-card is-terminal run-event" key={`${event.seq ?? event.at ?? index}-${index}`}>
              <summary>
                <span className="tool-kind">$</span>
                <span className="tool-name">{label}</span>
                {time ? <span className="tool-dur">{time}</span> : null}
              </summary>
              {input ? <pre className="term-cmd">{input}</pre> : null}
              {output ? <pre className="term-out">{output}</pre> : null}
            </details>
          );
        }

        if (/file|patch|edit|write|文件|改动/.test(kind)) {
          return (
            <div className="run-event-line" key={index}>
              <Icon name="file" className="size-3.5" />
              <span>{label}</span>
              {text && text !== label ? <span className="subagent-muted">{text}</span> : null}
              {time ? <span className="tool-dur">{time}</span> : null}
            </div>
          );
        }

        if (/text|message|assistant|response|回复/.test(kind) || (!input && !output && text.length > 80)) {
          return (
            <div className="run-event-text" key={index}>
              <Prose text={text} />
            </div>
          );
        }

        if (/status|progress|usage|token|状态|进度|用量/.test(kind)) {
          return (
            <div className="run-event-chip" key={index}>
              <span>{label}</span>
              {time ? <span className="tool-dur">{time}</span> : null}
            </div>
          );
        }

        return (
          <details className="tool-card run-event" key={index}>
            <summary>
              <span className="tool-kind">{eventKind(event) || "工具"}</span>
              <span className="tool-name">{label}</span>
              {time ? <span className="tool-dur">{time}</span> : null}
            </summary>
            {input ? <pre className="term-cmd">{input}</pre> : null}
            {output ? <pre className="term-out">{output}</pre> : null}
            {!input && !output && text && text !== label ? <Prose text={text} /> : null}
          </details>
        );
      })}
    </div>
  );
}
