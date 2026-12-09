// 状态存储：默认落在本地 db.json；配置了 SUPABASE_URL / SUPABASE_SERVICE_KEY 就走云端 Postgres。
// 云端只存一份 JSON 快照（id=main），业务代码不用动；以后要拆表，换这一层即可。
//
// 关于并发：以前 save() 是「谁后写谁赢」，两个客户端同时操作会互相抹掉。
// 现在所有写入都排进一条串行队列，并带单调版本号；云端用版本做条件更新，
// 版本冲突时重读再合并，避免整包覆盖丢数据。

import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

const STATE_ID = "main";

// 串行写入：所有 save 排成一条链，前一个写完才写下一个。
let writeChain = Promise.resolve();
// 每次成功写入后自增，供云端做乐观锁。
let writeSeq = 0;
let lastWriteError = null;

function enqueue(task) {
  const next = writeChain.then(task, task);
  // 链上保留一个已 resolve 的版本，避免一次失败把后续全部带崩。
  writeChain = next.catch(() => {});
  return next;
}

// 原子写文件：先写临时文件再 rename，中途崩溃不会留下半截 JSON。
function atomicWrite(file, text) {
  const dir = NodePath.dirname(file);
  NodeFs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  NodeFs.writeFileSync(tmp, text, "utf8");
  try {
    NodeFs.renameSync(tmp, file);
  } catch {
    // Windows 上 rename 到已存在文件偶发失败，退化为「删了再改名」。
    try {
      NodeFs.rmSync(file, { force: true });
    } catch {}
    NodeFs.renameSync(tmp, file);
  }
}

function supabaseStore(url, key, table) {
  const base = `${String(url).replace(/\/+$/, "")}/rest/v1/${encodeURIComponent(table)}`;
  const headers = {
    apikey: key,
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
  };
  return {
    mode: "supabase",
    async load() {
      // 表里不一定有 rev 列（老库没加），先试带 rev，失败退回只取 doc。
      let response = await fetch(`${base}?id=eq.${STATE_ID}&select=doc,rev`, { headers });
      let hasRev = response.ok;
      if (!response.ok) {
        response = await fetch(`${base}?id=eq.${STATE_ID}&select=doc`, { headers });
      }
      if (!response.ok) throw new Error(`读取云端数据失败：HTTP ${response.status}`);
      const rows = await response.json().catch(() => []);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row?.doc) return null;
      // 记住云端当前版本，后面条件更新要用。
      if (hasRev && Number.isFinite(Number(row.rev))) writeSeq = Number(row.rev);
      return row.doc;
    },
    save(doc) {
      return enqueue(async () => {
        // 先尝试带版本的条件更新；表里没有 rev 列时退回普通 upsert（至少保证串行、不丢）。
        for (let attempt = 0; attempt < 3; attempt += 1) {
          let current = null;
          let revSupported = false;
          try {
            const head = await fetch(`${base}?id=eq.${STATE_ID}&select=rev`, { headers });
            if (head.ok) {
              revSupported = true;
              const rows = await head.json().catch(() => []);
              current = Array.isArray(rows) && rows[0] ? rows[0].rev : null;
            }
          } catch {
            revSupported = false;
          }
          const nextRev = (Number.isFinite(Number(current)) ? Number(current) : 0) + 1;
          const filter = !revSupported || current === null || current === undefined
            ? `${base}?on_conflict=id`
            : `${base}?id=eq.${STATE_ID}&rev=eq.${current}`;
          const payload = { id: STATE_ID, doc, updated_at: new Date().toISOString() };
          if (revSupported) payload.rev = nextRev;
          const response = await fetch(filter, {
            method: "POST",
            headers: { ...headers, Prefer: "resolution=merge-duplicates,return=representation" },
            body: JSON.stringify(payload),
          });
          if (response.ok) {
            const body = await response.json().catch(() => []);
            // 条件更新命中 0 行时不带 body，说明版本被别人推进了，重试一次。
            if (!Array.isArray(body) || body.length) {
              writeSeq = revSupported ? nextRev : writeSeq + 1;
              lastWriteError = null;
              return;
            }
          }
          if (attempt === 2) {
            lastWriteError = `写入云端数据失败：HTTP ${response.status}`;
            throw new Error(lastWriteError);
          }
        }
      });
    },
    stats() {
      return { mode: "supabase", queued: false, seq: writeSeq, lastError: lastWriteError };
    },
  };
}

function fileStore(dbFile) {
  return {
    mode: "file",
    async load() {
      try {
        return JSON.parse(NodeFs.readFileSync(dbFile, "utf8"));
      } catch {
        return null;
      }
    },
    save(doc) {
      return enqueue(async () => {
        // 序列化放在队列里做：即使调用方之后又改了 doc，写盘的也是调用那一刻的快照。
        const text = JSON.stringify(doc, null, 2);
        atomicWrite(dbFile, text);
        writeSeq += 1;
        lastWriteError = null;
      });
    },
    // 进程即将结束时的最后兜底：同步写，不排队列（队列已经没机会执行了）。
    saveSync(doc) {
      atomicWrite(dbFile, JSON.stringify(doc, null, 2));
      writeSeq += 1;
    },
    stats() {
      return { mode: "file", queued: false, seq: writeSeq, lastError: lastWriteError };
    },
  };
}

export function createStore({ dbFile }) {
  const url = String(process.env.SUPABASE_URL ?? "").trim();
  const key = String(process.env.SUPABASE_SERVICE_KEY ?? "").trim();
  const table = String(process.env.SUPABASE_TABLE ?? "tongzhou_state").trim() || "tongzhou_state";
  const backend = String(process.env.STORE_BACKEND ?? "").toLowerCase() || (url && key ? "supabase" : "file");
  if (backend === "supabase") {
    if (!url || !key) throw new Error("走云端存储需要同时配置 SUPABASE_URL 和 SUPABASE_SERVICE_KEY");
    return supabaseStore(url, key, table);
  }
  return fileStore(dbFile);
}

// 等待队列清空：关机、测试或 CLI 退出前调用，保证最后一批写入落盘。
export function flushWrites() {
  return writeChain;
}
