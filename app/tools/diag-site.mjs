// 一次性诊断：打开线上站点，收集控制台报错与失败请求。
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const URL_ = process.argv[2] || "https://37nq1uqo4hcm69a3lzi.traesite.cn/";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const PORT = 9365;

const child = NodeChildProcess.spawn(
  EDGE,
  [
    "--headless=new",
    `--remote-debugging-port=${PORT}`,
    "--disable-gpu",
    "--no-first-run",
    "--user-data-dir=" + NodePath.resolve("data/.edge-diag"),
    "--window-size=1440,900",
    "about:blank",
  ],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wsUrl() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((x) => x.type === "page");
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error("no cdp");
}

const socket = new WebSocket(await wsUrl());
await new Promise((res, rej) => {
  socket.onopen = res;
  socket.onerror = rej;
});

let id = 1;
const pending = new Map();
const logs = [];
const failed = [];
socket.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg.result ?? msg.error);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(msg.params.type)) {
    logs.push(`${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}`.slice(0, 300));
  }
  if (msg.method === "Runtime.exceptionThrown") {
    logs.push(`exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`.slice(0, 300));
  }
  if (msg.method === "Network.loadingFailed") {
    failed.push(`FAIL ${msg.params.errorText} ${msg.params.type}`);
  }
  if (msg.method === "Network.responseReceived" && msg.params.response.status >= 400) {
    failed.push(`HTTP ${msg.params.response.status} ${msg.params.response.url}`.slice(0, 220));
  }
};

const send = (method, params = {}) =>
  new Promise((res) => {
    pending.set(id, res);
    socket.send(JSON.stringify({ id: id++, method, params }));
  });

await send("Runtime.enable");
await send("Log.enable");
await send("Network.enable");
await send("Page.enable");
await send("Page.navigate", { url: URL_ });
await sleep(9000);

const title = await send("Runtime.evaluate", { expression: "document.title + ' | body=' + document.body.innerText.slice(0,120)", returnByValue: true });
console.log("页面:", title.result?.value);
console.log("日志:");
for (const line of [...new Set(logs)].slice(0, 15)) console.log("  " + line);
console.log("失败请求:");
for (const line of [...new Set(failed)].slice(0, 15)) console.log("  " + line);

socket.close();
child.kill();
process.exit(0);
