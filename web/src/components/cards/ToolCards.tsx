import type { ToolCall } from "@/lib/types";

function statusText(tool: ToolCall) {
  if (tool.status === "completed") {
    return `完成${tool.duration ? ` · ${Math.max(1, Math.round(tool.duration / 1000))}s` : ""}`;
  }
  if (tool.status === "failed") return "失败";
  return tool.status === "pending" ? "等待" : "进行中";
}

/** 工具调用折叠卡：默认收起，运行中的终端类调用保持展开。 */
export function ToolCards({ tools }: { tools?: ToolCall[] }) {
  if (!tools?.length) return null;
  return (
    <div className="tool-cards">
      {tools.map((tool, index) => {
        const terminal =
          /terminal|execute|command|shell/i.test(String(tool.kind ?? "")) ||
          /终端|命令/.test(String(tool.name ?? ""));
        const running = tool.status === "in_progress" || tool.status === "pending";
        const input = tool.input ? (
          <div className="tool-sec">
            <label>输入</label>
            <pre>{tool.input}</pre>
          </div>
        ) : null;
        const output = tool.output ? (
          <div className="tool-sec">
            <label>输出</label>
            <pre>{tool.output}</pre>
          </div>
        ) : null;

        if (terminal) {
          return (
            <details
              key={tool.id ?? index}
              className={`tool-card is-terminal is-${tool.status || "in_progress"}`}
              open={running || undefined}
            >
              <summary>
                <span className="tool-kind">终端</span>
                <strong>{tool.name || "运行命令"}</strong>
                <span className="tool-state">{statusText(tool)}</span>
              </summary>
              <div className="term-cmd">
                <span className="term-prompt">$</span>
                <code>{tool.input || tool.name || ""}</code>
              </div>
              <pre className="term-out">{tool.output || "（等待输出…）"}</pre>
            </details>
          );
        }

        return (
          <details key={tool.id ?? index} className={`tool-card is-${tool.status || "in_progress"}`}>
            <summary>
              <span className="tool-kind">{tool.kind || "tool"}</span>
              <strong>{tool.name || "工具"}</strong>
              <span className="tool-state">{statusText(tool)}</span>
            </summary>
            {input}
            {output}
          </details>
        );
      })}
    </div>
  );
}
