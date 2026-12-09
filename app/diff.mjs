// 把 git 的 unified diff 文本切成前端能直接渲染的结构。
// 零依赖，服务端与测试脚本共用；不认识的行一律忽略，不抛错。

const HUNK_HEAD = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

// git 在路径含空格/中文时会加引号并用反斜杠转义（\ooo 为八进制字节）。
function unquote(raw) {
  const text = String(raw ?? "").trim();
  if (!(text.startsWith('"') && text.endsWith('"') && text.length >= 2)) return text;
  const body = text.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== "\\") {
      for (const byte of Buffer.from(ch, "utf8")) bytes.push(byte);
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) break;
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8) & 0xff);
      i += 3;
      continue;
    }
    const escapes = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11 };
    bytes.push(escapes[next] ?? body.charCodeAt(i + 1));
    i += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripPrefix(path) {
  return path.startsWith("a/") || path.startsWith("b/") ? path.slice(2) : path;
}

function diffHeaderPaths(line) {
  const rest = line.slice("diff --git ".length).trim();
  const quoted = rest.match(/^"a\/(.+)" "b\/(.+)"$/);
  if (quoted) return { oldPath: unquote(quoted[1]), path: unquote(quoted[2]) };
  const plain = rest.match(/^a\/(\S+) b\/(\S+)$/);
  if (plain) return { oldPath: plain[1], path: plain[2] };
  return { oldPath: "", path: "" };
}

function newFile(path, oldPath) {
  return {
    path: path || oldPath || "",
    oldPath: oldPath || "",
    status: "modified",
    binary: false,
    additions: 0,
    deletions: 0,
    hunks: [],
  };
}

// 未跟踪文件没有 diff，用内容造一个「全部新增」的文件块，前端按同样的结构渲染。
export function syntheticFile({ path, content = "", bytes, truncated = false, binary = false, note = "" }) {
  const file = newFile(path, "");
  file.status = "added";
  file.binary = Boolean(binary);
  file.bytes = Number(bytes) || 0;
  file.truncated = Boolean(truncated);
  file.note = note;
  if (file.binary || !content) return file;
  const lines = String(content).split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const hunk = {
    header: `@@ -0,0 +1,${lines.length} @@`,
    oldStart: 0,
    oldCount: 0,
    newStart: 1,
    newCount: lines.length,
    section: "",
    lines: lines.map((text, index) => ({ type: "add", oldNo: null, newNo: index + 1, text })),
  };
  file.hunks.push(hunk);
  file.additions = lines.length;
  return file;
}

// git status --porcelain 里的未跟踪文件，路径可能带引号与八进制转义。
export function parseUntracked(statusText) {
  return String(statusText ?? "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("?? "))
    .map((line) => unquote(line.slice(3).trim()))
    .filter(Boolean);
}

export function parseUnifiedDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let lastHunk = null;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;

  const finishHunk = () => {
    hunk = null;
    oldLeft = 0;
    newLeft = 0;
  };
  const finishFile = () => {
    if (!file) return;
    if (file.status === "deleted" && file.oldPath) file.path = file.oldPath;
    if (!file.path) file.path = file.oldPath;
    if (file.path) files.push(file);
    file = null;
    lastHunk = null;
    finishHunk();
  };

  for (const raw of String(text ?? "").replace(/\r\n/g, "\n").split("\n")) {
    if (raw.startsWith("diff --git ")) {
      finishFile();
      const paths = diffHeaderPaths(raw);
      file = newFile(paths.path, paths.oldPath);
      continue;
    }
    // 文件内部的结束标记（如截断提示）不参与渲染。
    if (raw.startsWith("…（") || raw.startsWith("…(")) continue;

    if (!file) continue;

    // hunk 里剩余行没消费完时，--- / +++ 也是正文，不能当文件头。
    const inHunkBody = Boolean(hunk) && (oldLeft > 0 || newLeft > 0);

    if (!inHunkBody && raw.startsWith("@@")) {
      const match = raw.match(HUNK_HEAD);
      if (!match) continue;
      const head = {
        header: raw,
        oldStart: Number(match[1]),
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newCount: match[4] === undefined ? 1 : Number(match[4]),
        section: String(match[5] ?? "").trim(),
        lines: [],
      };
      file.hunks.push(head);
      hunk = head;
      lastHunk = head;
      oldNo = head.oldStart;
      newNo = head.newStart;
      oldLeft = head.oldCount;
      newLeft = head.newCount;
      continue;
    }

    if (!inHunkBody) {
      if (raw.startsWith("new file mode")) { file.status = "added"; continue; }
      if (raw.startsWith("deleted file mode")) { file.status = "deleted"; continue; }
      if (raw.startsWith("rename from ")) { file.oldPath = unquote(raw.slice(12)); file.status = "renamed"; continue; }
      if (raw.startsWith("rename to ")) { file.path = unquote(raw.slice(10)); file.status = "renamed"; continue; }
      if (raw.startsWith("copy from ")) { file.oldPath = unquote(raw.slice(10)); file.status = "copied"; continue; }
      if (raw.startsWith("copy to ")) { file.path = unquote(raw.slice(8)); file.status = "copied"; continue; }
      if (raw.startsWith("Binary files ") || raw.startsWith("GIT binary patch")) { file.binary = true; continue; }
      if (raw.startsWith("old mode") || raw.startsWith("new mode")) continue;
      if (raw.startsWith("index ") || raw.startsWith("similarity index") || raw.startsWith("dissimilarity index")) continue;
      if (raw.startsWith("--- ")) {
        const value = raw.slice(4).trim();
        if (value === "/dev/null") {
          file.status = "added";
        } else {
          file.oldPath = stripPrefix(unquote(value));
          if (!file.path) file.path = file.oldPath;
        }
        continue;
      }
      if (raw.startsWith("+++ ")) {
        const value = raw.slice(4).trim();
        if (value === "/dev/null") {
          file.status = "deleted";
        } else {
          file.path = stripPrefix(unquote(value));
        }
        continue;
      }
    }

    // hunk 已经收尾时（最后一行把计数用完），这条提示仍属于上一个 hunk。
    if (raw === "\\ No newline at end of file") {
      (hunk ?? lastHunk)?.lines.push({
        type: "note",
        oldNo: null,
        newNo: null,
        text: "\\ No newline at end of file",
      });
      continue;
    }

    if (!hunk) continue; // binary 或者还没进入 hunk 的杂行

    const head = raw.slice(0, 1);
    const text = raw.slice(1);
    if (head === "+") {
      hunk.lines.push({ type: "add", oldNo: null, newNo: newNo++, text });
      file.additions += 1;
      newLeft = Math.max(0, newLeft - 1);
    } else if (head === "-") {
      hunk.lines.push({ type: "del", oldNo: oldNo++, newNo: null, text });
      file.deletions += 1;
      oldLeft = Math.max(0, oldLeft - 1);
    } else if (head === " " || raw === "") {
      hunk.lines.push({ type: "ctx", oldNo: oldNo++, newNo: newNo++, text: raw === "" ? "" : text });
      oldLeft = Math.max(0, oldLeft - 1);
      newLeft = Math.max(0, newLeft - 1);
    }
    if (hunk && oldLeft <= 0 && newLeft <= 0) finishHunk();
  }

  finishFile();
  return { files, additions: sum(files, "additions"), deletions: sum(files, "deletions") };
}

function sum(files, key) {
  return files.reduce((total, file) => total + (Number(file[key]) || 0), 0);
}

export function diffSummary(files) {
  return {
    files: files.length,
    additions: sum(files, "additions"),
    deletions: sum(files, "deletions"),
    binary: files.filter((file) => file.binary).length,
  };
}
