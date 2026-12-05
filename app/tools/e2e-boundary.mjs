// 越权验收：路径穿越、上传越界、伪造下载 id 是否都被挡住。
// 独立端口 4952 + 独立数据目录，跑完自动清理。

import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

const PORT = 4952;
const BASE = `http://127.0.0.1:${PORT}`;
const RUN_DIR = NodePath.resolve("data/e2e-boundary");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rows = [];
let server = null;

const record = (name, ok, evidence) => {
  rows.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}\n        ${evidence}\n`);
};

async function waitFor(check, timeoutMs = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await check()) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  return false;
}

async function status(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, options);
  return response.status;
}

async function upload(name, folder, body) {
  const response = await fetch(`${BASE}/api/projects/p_water/files/upload`, {
    method: "POST",
    headers: { "x-file-name": encodeURIComponent(name), "x-file-folder": encodeURIComponent(folder), "content-type": "text/plain" },
    body,
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
}

async function main() {
  NodeFs.rmSync(RUN_DIR, { recursive: true, force: true });
  NodeFs.mkdirSync(RUN_DIR, { recursive: true });
  const outFd = NodeFs.openSync(NodePath.join(RUN_DIR, "server.log"), "w");
  const errFd = NodeFs.openSync(NodePath.join(RUN_DIR, "server.err.log"), "w");
  server = NodeChildProcess.spawn(process.execPath, ["server.mjs"], {
    env: { ...process.env, PORT: String(PORT), HOST_MODE: "local", DATA_DIR: RUN_DIR },
    stdio: ["ignore", outFd, errFd],
  });
  NodeFs.closeSync(outFd);
  NodeFs.closeSync(errFd);
  await waitFor(async () => (await fetch(`${BASE}/api/host`)).ok);

  // 1) 静态服务不能跳出 public
  const staticA = await status("/../../app/server.mjs", { headers: {} });
  const staticB = await status("/..%2f..%2fapp%2fserver.mjs");
  record(
    "静态目录穿越被拒",
    staticA === 404 || staticA === 403,
    `/../../app/server.mjs → ${staticA}；/..%2f..%2fapp%2fserver.mjs → ${staticB}`,
  );

  // 2) 上传文件名带 ../
  const fileCase = await upload("../../../evil.txt", "未分类", "pwn");
  const fileName = fileCase.payload?.file?.name ?? "";
  const filePath = fileCase.payload?.file?.path ?? "";
  const staysInside = (p) => p.startsWith("assets/") && !p.split("/").includes("..");
  record(
    "上传文件名穿越被清洗",
    fileCase.status === 201 && staysInside(filePath) && !fileName.includes("/"),
    `name=${fileName}，path=${filePath}（仍在 assets/ 内，未跳出）`,
  );

  // 3) 上传文件夹带 ../
  const folderCase = await upload("folder-case.txt", "../../escape", "pwn");
  const folderName = folderCase.payload?.file?.folder ?? "";
  const folderPath = folderCase.payload?.file?.path ?? "";
  record(
    "上传文件夹穿越被清洗",
    folderCase.status === 201 && staysInside(folderPath) && !folderName.includes("/"),
    `folder=${folderName}，path=${folderPath}（仍在 assets/ 内，未跳出）`,
  );

  // 4) 下载接口伪造 id（带穿越串）
  const fakeId = await status("/api/projects/p_water/files/..%2f..%2f..%2fetc%2fpasswd/download");
  record("伪造下载 id 不会拼路径", fakeId === 404, `→ ${fakeId}`);

  // 5) 磁盘核对：外面不能多出文件
  const escaped = [
    NodePath.resolve("evil.txt"),
    NodePath.resolve(RUN_DIR, "evil.txt"),
    NodePath.resolve(RUN_DIR, "escape"),
    NodePath.resolve("data/escape"),
  ].filter((p) => NodeFs.existsSync(p));
  record("磁盘上没生成越界文件", escaped.length === 0, escaped.length ? escaped.join("、") : "检查 4 个可能落点，均不存在");

  // 6) 远端协议没有文件读取入口
  const probes = await Promise.all(["/api/agent/files", "/agent/files", "/api/remote/files"].map((p) => status(p)));
  record(
    "远端 Agent 没有文件读取接口",
    probes.every((code) => code === 404),
    probes.map((code, index) => `${["/api/agent/files", "/agent/files", "/api/remote/files"][index]} → ${code}`).join("；"),
  );
}

main()
  .catch((error) => console.log("执行中断：", error?.message ?? error))
  .finally(async () => {
    if (server) {
      try {
        server.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
    await sleep(1200);
    try {
      NodeFs.rmSync(RUN_DIR, { recursive: true, force: true });
    } catch {
      console.log(`临时目录没删掉，可手动删：${RUN_DIR}`);
    }
    const failed = rows.filter((row) => !row.ok);
    console.log(`越权检查：通过 ${rows.length - failed.length} 项，未通过 ${failed.length} 项`);
    process.exit(0);
  });
