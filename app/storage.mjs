// 状态存储：默认落在本地 db.json；配置了 SUPABASE_URL / SUPABASE_SERVICE_KEY 就走云端 Postgres。
// 云端只存一份 JSON 快照（id=main），业务代码不用动；以后要拆表，换这一层即可。

import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

const STATE_ID = "main";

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
      const response = await fetch(`${base}?id=eq.${STATE_ID}&select=doc`, { headers });
      if (!response.ok) throw new Error(`读取云端数据失败：HTTP ${response.status}`);
      const rows = await response.json().catch(() => []);
      return Array.isArray(rows) && rows[0]?.doc ? rows[0].doc : null;
    },
    async save(doc) {
      const response = await fetch(`${base}?on_conflict=id`, {
        method: "POST",
        headers: { ...headers, Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ id: STATE_ID, doc, updated_at: new Date().toISOString() }),
      });
      if (!response.ok) throw new Error(`写入云端数据失败：HTTP ${response.status}`);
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
    async save(doc) {
      NodeFs.mkdirSync(NodePath.dirname(dbFile), { recursive: true });
      NodeFs.writeFileSync(dbFile, JSON.stringify(doc, null, 2), "utf8");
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
