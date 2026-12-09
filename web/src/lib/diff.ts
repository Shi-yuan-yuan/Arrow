// diff 面板的数据层：与旧前端共用同一套 /api/projects/:id/diff 接口，这里只做类型与取数。

export interface DiffLine {
  type: "add" | "del" | "ctx" | "note";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  section: string;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: string;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  bytes?: number;
  truncated?: boolean;
  note?: string;
}

export interface DiffSummary {
  files: number;
  additions: number;
  deletions: number;
  binary: number;
}

export interface DiffPayload {
  projectId: string;
  scope: string;
  messageId?: string;
  title?: string;
  stat?: string;
  truncated?: boolean;
  skippedFiles?: number;
  reason?: string;
  files: DiffFile[];
  summary?: DiffSummary;
}

export type DiffScope = "turn" | "working" | "worktree" | "branch" | "checkpoint";

const STATUS_TEXT: Record<string, string> = {
  added: "新增",
  modified: "修改",
  deleted: "删除",
  renamed: "重命名",
  copied: "复制",
};

const STATUS_LETTER: Record<string, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  copied: "C",
};

export const statusText = (status: string) => STATUS_TEXT[status] ?? "修改";
export const statusLetter = (status: string) => STATUS_LETTER[status] ?? "M";

export async function fetchDiff(
  projectId: string,
  options: { scope: DiffScope; messageId?: string; agentId?: string; checkpointId?: string },
): Promise<DiffPayload> {
  const query = new URLSearchParams({ scope: options.scope });
  if (options.messageId) query.set("messageId", options.messageId);
  if (options.agentId) query.set("agent", options.agentId);
  const url = options.checkpointId
    ? `/api/projects/${projectId}/checkpoints/${encodeURIComponent(options.checkpointId)}/diff`
    : `/api/projects/${projectId}/diff?${query}`;
  const response = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
  });
  const payload = (await response.json().catch(() => ({}))) as DiffPayload & { error?: string };
  if (!response.ok) throw new Error(payload.error || `读取差异失败（HTTP ${response.status}）`);
  return payload;
}

// 命中数按整个文件算，不受「先渲染多少行」限制。
export function countHits(file: DiffFile | null, query: string): number {
  const needle = query.trim().toLowerCase();
  if (!file || !needle) return 0;
  let total = 0;
  for (const hunk of file.hunks ?? []) {
    for (const line of hunk.lines) {
      if (String(line.text ?? "").toLowerCase().includes(needle)) total += 1;
    }
  }
  return total;
}

export function dirOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

export function baseOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? path : path.slice(index + 1);
}

export function groupByDir(files: DiffFile[]): Array<[string, DiffFile[]]> {
  const groups = new Map<string, DiffFile[]>();
  for (const file of files) {
    const dir = dirOf(file.path) || "（根目录）";
    const list = groups.get(dir);
    if (list) list.push(file);
    else groups.set(dir, [file]);
  }
  return [...groups.entries()];
}
