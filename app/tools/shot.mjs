// 开发辅助：用 Edge 无头模式打开页面，必要时点一下，再截图。
// 用法: node tools/shot.mjs --url http://localhost:4930 --out data/a.png [--click "选择器"] [--wait 1500]

import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}

const url = arg("url", "http://localhost:4930");
const out = NodePath.resolve(arg("out", "data/shot.png"));
const click = arg("click", "");
const evaluate = arg("eval", "");
const evaluateAfter = arg("eval-after", "");
const wait = Number(arg("wait", 1200));
const after = Number(arg("after", 1200));
const width = Number(arg("width", 1440));
const height = Number(arg("height", 900));
const port = 9333;
// 换一个 profile 就等于换一台机器：cookie 不共享，可以模拟两个身份同时在线。
const profile = arg("profile", "data/.edge-shot");
const debugPort = Number(arg("port", port));

const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

const child = NodeChildProcess.spawn(
  EDGE,
  [
    "--headless=new",
    `--remote-debugging-port=${debugPort}`,
    "--disable-gpu",
    "--hide-scrollbars",
    "--no-first-run",
    "--user-data-dir=" + NodePath.resolve(profile),
    `--window-size=${width},${height}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function targetUrl() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const list = await response.json();
      const page = list.find((item) => item.type === "page");
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error("连不上调试端口");
}

const socket = new WebSocket(await targetUrl());
await new Promise((resolve, reject) => {
  socket.onopen = resolve;
  socket.onerror = reject;
});

let nextId = 1;
const pending = new Map();
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message.result ?? message.error);
    pending.delete(message.id);
  }
};

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url });
await sleep(wait);

if (click) {
  await send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(click)})?.click()` });
  await sleep(1500);
}

if (evaluate) {
  const result = await send("Runtime.evaluate", { expression: evaluate, returnByValue: true });
  console.log("eval:", JSON.stringify(result?.result?.value ?? result));
  await sleep(after);
}

if (evaluateAfter) {
  const result = await send("Runtime.evaluate", { expression: evaluateAfter, returnByValue: true });
  console.log("eval-after:", JSON.stringify(result?.result?.value ?? result));
}

const shot = await send("Page.captureScreenshot", { format: "png" });
NodeFs.mkdirSync(NodePath.dirname(out), { recursive: true });
NodeFs.writeFileSync(out, Buffer.from(shot.data, "base64"));
console.log(`saved ${out} (${Math.round(shot.data.length / 1024)} KB)`);

socket.close();
child.kill();
process.exit(0);
