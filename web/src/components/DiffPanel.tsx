import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { apiPost } from "@/lib/api";
import {
  baseOf,
  countHits,
  fetchDiff,
  groupByDir,
  statusLetter,
  statusText,
  type DiffHunk,
  type DiffLine,
  type DiffPayload,
  type DiffScope,
} from "@/lib/diff";

const CODE_BG = "#15161a";
const CODE_FG = "#d7dae0";
const NO_COLOR = "#5e6472";

const ROW_BG = {
  add: "rgba(90, 200, 120, 0.09)",
  del: "rgba(240, 120, 110, 0.09)",
  ctx: "transparent",
};
const ROW_FG = {
  add: "#93d69a",
  del: "#f0a09a",
  ctx: CODE_FG,
};

const STATUS_TONE: Record<string, string> = {
  added: "#2c8a57",
  deleted: "#b4402f",
  renamed: "#8a6d1f",
  modified: "#4a6d8f",
};

const BTN = "inline-flex h-[30px] items-center justify-center rounded-lg border px-3 text-[12.5px]";
const BTN_LIGHT = `${BTN} border-[#3a3c44] bg-[#26272e] text-[#d7dae0] hover:bg-[#2f3038]`;

export interface DiffPanelProps {
  projectId: string;
  title: string;
  scope?: DiffScope;
  messageId?: string;
  agentId?: string;
  checkpointId?: string;
  agents?: string[];
  onClose: () => void;
}

interface Comment {
  path: string;
  line: number;
  side: "old" | "new";
  text: string;
}

interface Draft {
  path: string;
  hunk: number;
  index: number;
  line: number;
  side: "old" | "new";
}

interface SplitCell {
  line: DiffLine;
  index: number;
  side: "old" | "new";
}

// 把连续的删除/新增配对成左右两列，上下文两边都显示。
function splitRows(hunk: DiffHunk): Array<{ left: SplitCell | null; right: SplitCell | null; note?: DiffLine }> {
  const rows: Array<{ left: SplitCell | null; right: SplitCell | null; note?: DiffLine }> = [];
  let dels: SplitCell[] = [];
  let adds: SplitCell[] = [];
  const flush = () => {
    const count = Math.max(dels.length, adds.length);
    for (let i = 0; i < count; i += 1) rows.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = [];
    adds = [];
  };
  hunk.lines.forEach((line, index) => {
    if (line.type === "del") dels.push({ line, index, side: "old" });
    else if (line.type === "add") adds.push({ line, index, side: "new" });
    else if (line.type === "note") {
      flush();
      rows.push({ left: null, right: null, note: line });
    } else {
      flush();
      rows.push({ left: { line, index, side: "old" }, right: { line, index, side: "new" } });
    }
  });
  flush();
  return rows;
}

function Highlight({ text, query }: { text: string; query: string }) {
  const value = text ?? "";
  const needle = query.trim().toLowerCase();
  if (!needle) return <>{value || "\u00a0"}</>;
  const lower = value.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at < 0) break;
    if (at > from) parts.push(value.slice(from, at));
    parts.push(
      <mark key={`${at}-${from}`} className="rounded-[2px] bg-[#e6be50] px-0 text-[#201a06]">
        {value.slice(at, at + needle.length)}
      </mark>,
    );
    from = at + needle.length;
  }
  if (!parts.length) return <>{value || "\u00a0"}</>;
  if (from < value.length) parts.push(value.slice(from));
  return <>{parts}</>;
}

function CommentEditor({
  where,
  onSave,
  onCancel,
}: {
  where: ReactNode;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const boxRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    boxRef.current?.focus();
  }, []);
  return (
    <div className="mx-3 mb-3 mt-1.5 rounded-lg border border-[#3a3c44] bg-[#1f2026] p-2.5 text-[12.5px]">
      <div className="mb-1.5 text-[#9aa0aa]">{where}</div>
      <textarea
        ref={boxRef}
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder="比如：这里要加空值判断 / 这段逻辑和上一次改动冲突"
        spellCheck={false}
        className="min-h-[58px] w-full resize-y rounded-md border border-[#3a3c44] bg-[#16171b] px-2.5 py-1.5 text-[12.5px] text-[#e6e8ed] outline-none focus:border-[#6a7080]"
      />
      <div className="mt-2 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className={BTN_LIGHT}>
          取消
        </button>
        <button
          type="button"
          onClick={() => onSave(text.trim())}
          className="inline-flex h-[30px] items-center rounded-lg border border-[#e8e8ec] bg-[#e8e8ec] px-3 text-[12.5px] text-[#17171a] hover:bg-white"
        >
          加进审阅意见
        </button>
      </div>
    </div>
  );
}

export default function DiffPanel({
  projectId,
  title,
  scope = "working",
  messageId,
  agentId,
  checkpointId,
  agents = [],
  onClose,
}: DiffPanelProps) {
  const [data, setData] = useState<DiffPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState("");
  const [view, setView] = useState<"unified" | "split">("unified");
  const [search, setSearch] = useState("");
  const [comments, setComments] = useState<Comment[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [limit, setLimit] = useState(600);
  const [sent, setSent] = useState("");
  const [target, setTarget] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLElement | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const payload = await fetchDiff(projectId, { scope, messageId, agentId, checkpointId });
      setData(payload);
      setSelected(payload.files?.[0]?.path ?? "");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId, scope, messageId, agentId, checkpointId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        if (draft) {
          setDraft(null);
          return;
        }
        onClose();
        return;
      }
      const tag = (event.target as HTMLElement | null)?.tagName ?? "";
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag);
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (!typing && event.key === "u") {
        event.preventDefault();
        setView((current) => (current === "unified" ? "split" : "unified"));
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [draft, onClose]);

  const files = data?.files ?? [];
  const file = useMemo(() => files.find((item) => item.path === selected) ?? files[0] ?? null, [files, selected]);
  const groups = useMemo(() => groupByDir(files), [files]);
  const hits = useMemo(() => countHits(file, search), [file, search]);

  const pickFile = (path: string) => {
    setSelected(path);
    setDraft(null);
    setLimit(600);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  const commentOn = (hunk: number, index: number, line: DiffLine, side: "old" | "new") => {
    if (!file) return;
    setDraft({ path: file.path, hunk, index, line: line.newNo ?? line.oldNo ?? 0, side });
  };

  const editorFor = (draftItem: Draft) => (
    <CommentEditor
      where={
        <>
          对 <b className="text-[#e6e8ed]">{baseOf(draftItem.path)}</b> 第 {draftItem.line} 行（
          {draftItem.side === "old" ? "删除前" : "新增后"}）提意见
        </>
      }
      onSave={(text) => {
        if (!text) return;
        setComments((list) => [...list, { path: draftItem.path, line: draftItem.line, side: draftItem.side, text }]);
        setDraft(null);
        setSent("");
      }}
      onCancel={() => setDraft(null)}
    />
  );

  // 统一视图 / 分栏视图的正文，按 limit 截断。
  const body = useMemo(() => {
    if (!file) return null;
    const nodes: ReactNode[] = [];
    let drawn = 0;
    let cut = false;
    file.hunks.forEach((hunk, hunkIndex) => {
      if (cut) return;
      nodes.push(
        <div
          key={`hunk-${hunkIndex}`}
          className="mt-1.5 whitespace-pre-wrap break-all px-3.5 py-1"
          style={{ background: "rgba(90, 140, 220, 0.12)", color: "#8fb7e6" }}
        >
          {hunk.header}
          {hunk.section ? <span className="ml-2 text-[#6f7b90]">{hunk.section}</span> : null}
        </div>,
      );

      if (view === "unified") {
        hunk.lines.forEach((line, lineIndex) => {
          if (drawn >= limit) {
            cut = true;
            return;
          }
          drawn += 1;
          const kind = line.type === "add" ? "add" : line.type === "del" ? "del" : "ctx";
          nodes.push(
            <div
              key={`line-${hunkIndex}-${lineIndex}`}
              className="group grid grid-cols-[52px_52px_18px_minmax(0,1fr)_22px] items-start whitespace-pre-wrap break-all"
              style={{
                background: line.type === "note" ? "transparent" : ROW_BG[kind],
                color: line.type === "note" ? "#7b8291" : ROW_FG[kind],
              }}
            >
              <span className="select-none px-1.5 text-right text-[11px]" style={{ color: NO_COLOR }}>
                {line.oldNo ?? ""}
              </span>
              <span className="select-none px-1.5 text-right text-[11px]" style={{ color: NO_COLOR }}>
                {line.newNo ?? ""}
              </span>
              <span className="select-none text-center" style={{ color: NO_COLOR }}>
                {line.type === "add" ? "+" : line.type === "del" ? "−" : " "}
              </span>
              <span className="pr-2">
                <Highlight text={line.text} query={search} />
              </span>
              {line.type === "note" ? (
                <span />
              ) : (
                <button
                  type="button"
                  title={`对第 ${line.newNo ?? line.oldNo ?? 0} 行提意见`}
                  onClick={() => commentOn(hunkIndex, lineIndex, line, line.type === "del" ? "old" : "new")}
                  className="h-[19px] w-5 rounded text-[13px] leading-none text-[#6b7280] opacity-0 hover:bg-white/10 hover:text-white group-hover:opacity-100"
                >
                  ＋
                </button>
              )}
            </div>,
          );
          if (draft && draft.hunk === hunkIndex && draft.index === lineIndex) {
            nodes.push(
              <div key={`editor-${hunkIndex}-${lineIndex}`}>{editorFor(draft)}</div>,
            );
          }
        });
        return;
      }

      for (const row of splitRows(hunk)) {
        if (drawn >= limit) {
          cut = true;
          break;
        }
        drawn += 1;
        if (row.note) {
          nodes.push(
            <div key={`note-${hunkIndex}-${drawn}`} className="px-3.5" style={{ color: "#7b8291" }}>
              {row.note.text}
            </div>,
          );
          continue;
        }
        nodes.push(
          <div key={`split-${hunkIndex}-${drawn}`} className="grid grid-cols-2 border-b border-white/[0.03]">
            {[row.left, row.right].map((cell, sideIndex) => {
              if (!cell) return <div key={sideIndex} className="bg-white/[0.02]" />;
              const kind = cell.line.type === "add" ? "add" : cell.line.type === "del" ? "del" : "ctx";
              const anchor = cell.side === "old" ? cell.line.oldNo : cell.line.newNo;
              return (
                <div
                  key={sideIndex}
                  className="group grid grid-cols-[44px_minmax(0,1fr)_20px] whitespace-pre-wrap break-all border-r border-white/5 last:border-r-0"
                  style={{ background: ROW_BG[kind], color: ROW_FG[kind] }}
                >
                  <span className="select-none px-1.5 text-right text-[11px]" style={{ color: NO_COLOR }}>
                    {anchor ?? ""}
                  </span>
                  <span className="pr-1">
                    <Highlight text={cell.line.text} query={search} />
                  </span>
                  {kind === "ctx" && cell.side === "old" ? (
                    <span />
                  ) : (
                    <button
                      type="button"
                      title={`对第 ${anchor ?? 0} 行提意见`}
                      onClick={() => commentOn(hunkIndex, cell.index, cell.line, cell.side)}
                      className="h-[19px] w-5 rounded text-[13px] leading-none text-[#6b7280] opacity-0 hover:bg-white/10 hover:text-white group-hover:opacity-100"
                    >
                      ＋
                    </button>
                  )}
                </div>
              );
            })}
          </div>,
        );
        if (draft && draft.hunk === hunkIndex && (row.left?.index === draft.index || row.right?.index === draft.index)) {
          nodes.push(<div key={`split-editor-${hunkIndex}-${drawn}`}>{editorFor(draft)}</div>);
        }
      }
    });
    if (cut) {
      nodes.push(
        <div key="more" className="py-3.5 text-center">
          <button type="button" onClick={() => setLimit((value) => value + 1200)} className={BTN_LIGHT}>
            继续加载（已显示 {drawn} 行）
          </button>
        </div>,
      );
    }
    return nodes;
  }, [file, view, limit, search, draft]);

  const send = async () => {
    if (!comments.length) return;
    const head = `【改动审阅】${title}`;
    const lines = comments.map(
      (item, index) => `${index + 1}. \`${item.path}\`:${item.line}（${item.side === "old" ? "删除前" : "新增后"}）${item.text}`,
    );
    const text = [target ? `@${target}` : "", head, ...lines].filter(Boolean).join("\n");
    try {
      await apiPost(`/api/projects/${projectId}/messages`, { text, channel: "collab" });
      setComments([]);
      setSent("已发到协作群");
    } catch (err) {
      setSent(`发送失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const summary = data?.summary;
  const sub = loading
    ? "正在读取改动…"
    : error
      ? error
      : [
          `${summary?.files ?? 0} 个文件`,
          summary?.additions ? `+${summary.additions}` : "",
          summary?.deletions ? `−${summary.deletions}` : "",
          data?.truncated ? "内容过长已截断" : "",
          data?.skippedFiles ? `另有 ${data.skippedFiles} 个文件未展示` : "",
          data?.reason ?? "",
        ]
          .filter(Boolean)
          .join(" · ");

  return (
    <div className="fixed inset-0 z-50 flex items-stretch justify-center bg-[rgba(20,20,26,0.46)] p-[22px] backdrop-blur-[3px]">
      <div
        className="flex min-h-0 w-full max-w-[1500px] flex-col overflow-hidden rounded-2xl border shadow-2xl"
        style={{ background: "var(--arrow-panel)", borderColor: "var(--arrow-line)" }}
        role="dialog"
        aria-modal="true"
        aria-label="改动对比"
      >
        <header className="flex items-start gap-4 border-b px-4 py-3.5" style={{ borderColor: "var(--arrow-line)" }}>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[15px] font-semibold">{title}</h2>
            <p className={`mt-1 text-[12px] ${error ? "text-[#b4402f]" : ""}`} style={error ? undefined : { color: "var(--arrow-muted)" }}>
              {sub}
            </p>
          </div>
          <div className="flex flex-none items-center gap-2">
            <label
              className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5"
              style={{ borderColor: "var(--arrow-line)", background: "var(--arrow-bg)", color: "var(--arrow-muted)" }}
            >
              <input
                ref={searchRef}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  scrollRef.current?.querySelector("mark")?.scrollIntoView({ block: "center", behavior: "smooth" });
                }}
                placeholder="查找改动（Ctrl+F）"
                spellCheck={false}
                className="w-[168px] bg-transparent text-[12.5px] outline-none"
                style={{ color: "var(--arrow-text)" }}
              />
              <span className="min-w-[30px] text-right text-[11.5px]" style={{ color: "var(--arrow-muted)" }}>
                {search.trim() ? `${hits} 处` : ""}
              </span>
            </label>
            <button
              type="button"
              onClick={() => setView((current) => (current === "unified" ? "split" : "unified"))}
              className={`${BTN} hover:bg-black/[0.04]`}
              style={{ borderColor: "var(--arrow-line)", color: "var(--arrow-text)" }}
              title="统一 / 分栏（u）"
            >
              {view === "unified" ? "分栏" : "统一"}
            </button>
            <button
              type="button"
              onClick={() => void load()}
              className={`${BTN} hover:bg-black/[0.04]`}
              style={{ borderColor: "var(--arrow-line)", color: "var(--arrow-text)" }}
            >
              刷新
            </button>
            <button
              type="button"
              onClick={onClose}
              className={`${BTN} w-[30px] px-0 hover:bg-black/[0.04]`}
              style={{ borderColor: "var(--arrow-line)", color: "var(--arrow-text)" }}
              title="关闭（Esc）"
            >
              ×
            </button>
          </div>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-[268px_minmax(0,1fr)]">
          <aside
            className="min-h-0 overflow-auto border-r px-2 py-2.5"
            style={{ borderColor: "var(--arrow-line)", background: "var(--arrow-bg)" }}
          >
            {!files.length ? (
              <p className="px-2 py-6 text-center text-[12px]" style={{ color: "var(--arrow-muted)" }}>
                {loading ? "读取中…" : data?.reason || "没有改动"}
              </p>
            ) : (
              groups.map(([dir, list]) => (
                <div key={dir} className="mt-1.5 first:mt-0">
                  <div className="truncate px-2 py-1 text-[11px]" style={{ color: "var(--arrow-muted)" }} title={dir}>
                    {dir}
                  </div>
                  {list.map((item) => (
                    <button
                      key={item.path}
                      type="button"
                      onClick={() => pickFile(item.path)}
                      title={item.path}
                      className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12.5px] hover:bg-black/5"
                      style={
                        item.path === selected
                          ? { background: "var(--arrow-panel)", color: "var(--arrow-text)", fontWeight: 600 }
                          : { color: "var(--arrow-text)" }
                      }
                    >
                      <span className="w-4 flex-none text-center text-[11px] font-bold" style={{ color: STATUS_TONE[item.status] ?? "#4a6d8f" }}>
                        {statusLetter(item.status)}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{baseOf(item.path)}</span>
                      <span className="flex flex-none gap-1 text-[11px]">
                        {item.additions ? <i className="not-italic text-[#2c8a57]">+{item.additions}</i> : null}
                        {item.deletions ? <i className="not-italic text-[#b4402f]">−{item.deletions}</i> : null}
                      </span>
                    </button>
                  ))}
                </div>
              ))
            )}
          </aside>

          <section
            ref={scrollRef}
            className="min-h-0 overflow-auto"
            style={{ background: CODE_BG, color: CODE_FG, fontSize: 12, lineHeight: 1.62 }}
          >
            <div className="sticky top-0 z-10 flex flex-wrap items-baseline gap-2.5 border-b border-[#2a2b31] bg-[#1c1d22] px-3.5 py-2 text-[12.5px] text-[#e6e8ed]">
              {file ? (
                <>
                  <b className="break-all font-semibold">{file.path}</b>
                  <span className="text-[11.5px] text-[#9aa0aa]">
                    {statusText(file.status)}
                    {file.oldPath ? ` · 原 ${file.oldPath}` : ""}
                    {file.additions ? ` +${file.additions}` : ""}
                    {file.deletions ? ` −${file.deletions}` : ""}
                  </span>
                </>
              ) : (
                <span className="text-[#9aa0aa]">{loading ? "读取中…" : "没有可显示的改动"}</span>
              )}
            </div>
            {file?.note ? <div className="bg-[rgba(177,116,28,0.14)] px-3.5 py-1.5 text-[12px] text-[#e3c08a]">{file.note}</div> : null}
            {!file ? (
              <p className="px-5 py-12 text-center text-[12.5px] text-[#8b919d]">{loading ? "正在读取改动…" : data?.reason || "这次没有改到文件"}</p>
            ) : file.binary ? (
              <p className="px-5 py-12 text-center text-[12.5px] text-[#8b919d]">二进制文件不展开内容</p>
            ) : !file.hunks.length ? (
              <p className="px-5 py-12 text-center text-[12.5px] text-[#8b919d]">
                {file.note || "内容没有差异（可能只是重命名或改了权限）"}
              </p>
            ) : (
              <div className="pb-1">{body}</div>
            )}
          </section>
        </div>

        <footer className="border-t px-3.5 pb-2.5 pt-2" style={{ borderColor: "var(--arrow-line)" }}>
          <div className="flex items-center gap-2.5 text-[12.5px]" style={{ color: "var(--arrow-text)" }}>
            <span>
              审阅意见 <b>{comments.length}</b> 条
            </span>
            {sent ? <span className="ml-auto text-[11.5px] text-[#2c8a57]">{sent}</span> : null}
          </div>
          {comments.length ? (
            <div className="my-1.5 flex max-h-[92px] flex-col gap-1 overflow-auto">
              {comments.map((item, index) => (
                <div key={`${item.path}-${item.line}-${index}`} className="flex items-baseline gap-2 rounded-md px-2 py-0.5 text-[12px]" style={{ background: "var(--arrow-bg)" }}>
                  <span className="flex-none font-mono text-[11px]" style={{ color: "var(--arrow-muted)" }}>
                    {item.path}:{item.line}
                  </span>
                  <span className="min-w-0 flex-1 truncate" style={{ color: "var(--arrow-text)" }}>
                    {item.text}
                  </span>
                  <button
                    type="button"
                    onClick={() => setComments((list) => list.filter((_, at) => at !== index))}
                    className="px-0.5 text-[13px] leading-none hover:text-[#b4402f]"
                    style={{ color: "var(--arrow-muted)" }}
                    title="删掉这条"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="my-1.5 text-[11.5px]" style={{ color: "var(--arrow-muted)" }}>
              在行号右侧点「＋」，就能对这一行写审阅意见。
            </p>
          )}
          <div className="flex justify-end gap-2">
            <select
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              className="h-[30px] rounded-lg border px-2 text-[12px]"
              style={{ borderColor: "var(--arrow-line)", background: "var(--arrow-panel)", color: "var(--arrow-text)" }}
            >
              <option value="">发到协作群（不点名）</option>
              {agents.map((name) => (
                <option key={name} value={name}>
                  同时 @ {name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void send()}
              disabled={!comments.length}
              className={`${BTN} border-[#1b1b1f] bg-[#1b1b1f] text-white hover:bg-[#2c2c31] disabled:border-[#dedee2] disabled:bg-white disabled:text-[#a8a8af]`}
            >
              发到协作群
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
