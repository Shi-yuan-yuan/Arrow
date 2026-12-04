// 对象存储：资料文件放哪儿由这里决定。
// 默认落本地工作区；配了 Supabase Storage 就走云端；S3 / OSS 留了位置，需要签名。
// 业务层只认 put / open / remove 三个动作，换存储不动别的代码。

import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

function trimBase(url) {
  return String(url ?? "").trim().replace(/\/+$/, "");
}

function supabaseBlobs({ url, key, bucket }) {
  const base = `${trimBase(url)}/storage/v1/object/${encodeURIComponent(bucket)}`;
  const headers = {
    apikey: key,
    authorization: `Bearer ${key}`,
  };

  return {
    mode: "supabase",
    bucket,
    async put(objectKey, buffer, contentType) {
      const response = await fetch(`${base}/${encodePath(objectKey)}`, {
        method: "POST",
        headers: { ...headers, "content-type": contentType || "application/octet-stream", "x-upsert": "true" },
        body: buffer,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`上传到对象存储失败：HTTP ${response.status} ${detail.slice(0, 120)}`);
      }
      return { key: objectKey, storage: "supabase" };
    },
    async open(objectKey) {
      const response = await fetch(`${base}/${encodePath(objectKey)}`, { headers });
      if (!response.ok) return null;
      return {
        stream: NodeStream.Readable.fromWeb(response.body),
        contentType: response.headers.get("content-type") ?? "application/octet-stream",
        size: Number(response.headers.get("content-length") ?? 0),
      };
    },
    async remove(objectKey) {
      const response = await fetch(`${base}/${encodePath(objectKey)}`, { method: "DELETE", headers });
      return response.ok;
    },
  };
}

function localBlobs({ root, toRelative }) {
  return {
    mode: "local",
    async put(objectKey, buffer) {
      const target = NodePath.join(root, objectKey);
      NodeFs.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFs.writeFileSync(target, buffer);
      return { key: objectKey, storage: "local", path: toRelative?.(target) ?? objectKey };
    },
    async open(objectKey) {
      const target = NodePath.join(root, objectKey);
      if (!NodeFs.existsSync(target)) return null;
      const stat = NodeFs.statSync(target);
      return { stream: NodeFs.createReadStream(target), contentType: null, size: stat.size };
    },
    async remove(objectKey) {
      NodeFs.rmSync(NodePath.join(root, objectKey), { force: true });
      return true;
    },
  };
}

function encodePath(objectKey) {
  return String(objectKey)
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

/**
 * 选一个存储实现。
 * - BLOB_PROVIDER=supabase 且有 SUPABASE_URL / SUPABASE_SERVICE_KEY → 云端
 * - 否则落本地 root
 * - BLOB_PROVIDER=s3 / oss → 明确报错：这两家要先签名，还没接
 */
export function createBlobs(options = {}) {
  const provider = String(options.provider ?? process.env.BLOB_PROVIDER ?? "").toLowerCase();
  const supabaseUrl = options.supabaseUrl ?? process.env.SUPABASE_URL ?? "";
  const serviceKey = options.serviceKey ?? process.env.SUPABASE_SERVICE_KEY ?? "";
  const bucket = options.bucket ?? process.env.SUPABASE_BUCKET ?? "tongzhou";

  if (provider === "s3" || provider === "oss") {
    return {
      mode: provider,
      configured: false,
      reason: `${provider.toUpperCase()} 需要先把请求签名（PUT/GET 都要），还没接；先用 supabase 或本地。`,
      async put() {
        throw new Error(`${provider.toUpperCase()} 还没接好`);
      },
      async open() {
        return null;
      },
      async remove() {
        return false;
      },
    };
  }

  if (provider === "supabase" || (!provider && supabaseUrl && serviceKey)) {
    if (!supabaseUrl || !serviceKey) {
      // 选了云但没配全：先回退本地，别让上传直接失败。
      return {
        ...localBlobs({ root: options.root ?? process.cwd(), toRelative: options.toRelative }),
        configured: true,
        warning: "选了 supabase 存储，但缺 SUPABASE_URL 或 SUPABASE_SERVICE_KEY，文件先落本地。",
      };
    }
    return { ...supabaseBlobs({ url: supabaseUrl, key: serviceKey, bucket }), configured: true };
  }

  return { ...localBlobs({ root: options.root ?? process.cwd(), toRelative: options.toRelative }), configured: true };
}
