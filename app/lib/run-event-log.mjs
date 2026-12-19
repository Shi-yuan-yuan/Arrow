// 运行事件外置：每个 run 一个 JSONL 文件，db.json 只保留摘要与索引。
// 设计目标：单进程同步写、按 run 限字节、按目录限总量、损坏行可跳过。
import { createHash } from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

export const RUN_LOG_DEFAULTS = {
  maxBytesPerRun: 300 * 1024,
  maxEventBytes: 32 * 1024,
  maxDiskBytes: 64 * 1024 * 1024,
  maxFiles: 1000,
};

/** runId → JSONL 文件名；超长 id 用 sha1，避免文件名超过文件系统上限。 */
export function runEventFileName(runId) {
  const raw = String(runId ?? "");
  const encoded = Buffer.from(raw, "utf8").toString("base64url");
  if (encoded && encoded.length <= 180) return `${encoded}.jsonl`;
  return `h_${createHash("sha1").update(raw).digest("hex")}.jsonl`;
}

/** 文件名 → runId；哈希文件名返回空串，由 runIndex 里的 eventFile 反查。 */
export function runIdFromEventFile(file) {
  const base = String(file ?? "").replace(/\.jsonl$/i, "");
  if (!base || base.startsWith("h_")) return "";
  try {
    return Buffer.from(base, "base64url").toString("utf8");
  } catch {
    return "";
  }
}

function safeEvent(event, maxEventBytes) {
  let line = "";
  try {
    line = JSON.stringify(event);
  } catch {
    return null;
  }
  if (line.length <= maxEventBytes) return line;
  // 单条事件也必须有硬上限：裁掉大文本，仍超限就丢弃正文只留状态。
  const trimmed = { ...event };
  for (const key of ["text", "input", "output"]) {
    if (typeof trimmed[key] === "string") trimmed[key] = trimmed[key].slice(0, 1000);
  }
  try {
    line = JSON.stringify(trimmed);
  } catch {
    return null;
  }
  if (line.length <= maxEventBytes) return line;
  try {
    return JSON.stringify({
      seq: event?.seq ?? 0,
      at: event?.at ?? Date.now(),
      type: "status",
      status: "truncated",
      text: "事件过大，已丢弃正文",
      truncated: true,
    });
  } catch {
    return null;
  }
}

export function createRunEventLog({ dir, limits = {}, fs = NodeFs, path = NodePath, now = Date.now }) {
  const cfg = { ...RUN_LOG_DEFAULTS, ...limits };
  const root = String(dir ?? "");
  const fileFor = (runId) => path.join(root, runEventFileName(runId));

  const ensureDir = () => {
    if (!root) return false;
    try {
      fs.mkdirSync(root, { recursive: true });
      return true;
    } catch {
      return false;
    }
  };

  const read = (runId) => {
    if (!root) return [];
    try {
      const raw = fs.readFileSync(fileFor(runId), "utf8");
      const events = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line);
          if (event && typeof event === "object" && typeof event.type === "string") events.push(event);
        } catch {
          // 单行损坏不影响其它事件。
        }
      }
      return events;
    } catch {
      return [];
    }
  };

  const write = (runId, events) => {
    if (!root || !ensureDir()) return null;
    const list = Array.isArray(events) ? events : [];
    const lines = [];
    let bytes = 0;
    // 从新到旧收集，保证超限时留下最近的事件。
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const line = safeEvent(list[i], cfg.maxEventBytes);
      if (!line) continue;
      if (bytes + line.length + 1 > cfg.maxBytesPerRun && lines.length) break;
      lines.unshift(line);
      bytes += line.length + 1;
    }
    const file = fileFor(runId);
    const body = lines.length ? `${lines.join("\n")}\n` : "";
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, body, "utf8");
      fs.renameSync(tmp, file);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      return null;
    }
    return { file: path.basename(file), bytes: body.length, count: lines.length, at: now() };
  };

  const remove = (runId) => {
    if (!root) return false;
    try {
      fs.unlinkSync(fileFor(runId));
      return true;
    } catch {
      return false;
    }
  };

  const stats = () => {
    if (!root) return { dir: "", files: 0, bytes: 0, maxDiskBytes: cfg.maxDiskBytes, warning: "" };
    let names = [];
    try {
      names = fs.readdirSync(root).filter((name) => name.endsWith(".jsonl"));
    } catch {}
    let bytes = 0;
    const files = [];
    for (const name of names) {
      try {
        const info = fs.statSync(path.join(root, name));
        bytes += info.size;
        files.push({ file: name, bytes: info.size, mtimeMs: info.mtimeMs });
      } catch {}
    }
    const warning =
      bytes > cfg.maxDiskBytes * 0.8 ? "运行事件目录已接近容量上限，建议清理旧 run" : "";
    return { dir: root, files: files.length, bytes, maxDiskBytes: cfg.maxDiskBytes, warning };
  };

  const prune = ({ keepRunIds = new Set(), maxDiskBytes = cfg.maxDiskBytes, maxFiles = cfg.maxFiles } = {}) => {
    if (!root) return [];
    const keep = keepRunIds instanceof Set ? keepRunIds : new Set(keepRunIds ?? []);
    let entries = [];
    try {
      entries = fs
        .readdirSync(root)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => {
          try {
            const info = fs.statSync(path.join(root, name));
            return { file: name, bytes: info.size, mtimeMs: info.mtimeMs, runId: runIdFromEventFile(name) };
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
    const removed = [];
    const drop = (entry) => {
      try {
        fs.unlinkSync(path.join(root, entry.file));
        if (entry.runId) removed.push(entry.runId);
      } catch {}
    };
    for (const entry of entries.filter((item) => item.runId && !keep.has(item.runId))) drop(entry);
    entries = entries.filter((item) => keep.has(item.runId) || !item.runId);
    let total = entries.reduce((sum, item) => sum + item.bytes, 0);
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (total <= maxDiskBytes) break;
      drop(entry);
      total -= entry.bytes;
      entries = entries.filter((item) => item !== entry);
      if (total <= 0) break;
    }
    while (entries.length > maxFiles) {
      const entry = entries.shift();
      drop(entry);
    }
    return removed;
  };

  return { dir: root, fileFor, read, write, remove, stats, prune };
}
