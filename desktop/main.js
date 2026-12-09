// Arrow 团队协作台 —— Electron 主进程
// 职责：拉起（或复用）app/server.mjs，等 /api/state 就绪后开窗口。
// 打包后 app 目录在 resources/app，数据写到用户数据目录，避免装在 Program Files 时不可写。

const { app, BrowserWindow, dialog, shell } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const { spawn } = require("node:child_process");

const BASE_PORT = Number(process.env.ARROW_PORT || 4930);
const APP_TITLE = "Arrow 团队协作台";

// 项目名是 Arrow；之前误改成「同舟」的目录，升级时迁回 Arrow，数据不能丢。
const legacyUserData = path.join(app.getPath("appData"), "同舟");
const newUserData = path.join(app.getPath("appData"), "Arrow");
let userDataDir = newUserData;
if (!fs.existsSync(newUserData) && fs.existsSync(legacyUserData)) {
  try {
    fs.renameSync(legacyUserData, newUserData);
  } catch {
    userDataDir = legacyUserData; // 目录被占用就继续用旧目录，数据不能丢
  }
}
app.setPath("userData", userDataDir);

// 主进程日志：打包后没有控制台，出问题只能靠这个文件
const LOG_DIR = path.join(app.getPath("userData"), "logs");
fs.mkdirSync(LOG_DIR, { recursive: true });
const alog = (text) => {
  try {
    fs.appendFileSync(path.join(LOG_DIR, "main.log"), `[${new Date().toISOString()}] ${text}\n`);
  } catch {
    /* 日志写不进去也不影响启动 */
  }
};
process.on("uncaughtException", (error) => alog(`uncaughtException: ${error?.stack || error}`));
process.on("unhandledRejection", (error) => alog(`unhandledRejection: ${error?.stack || error}`));
alog(`boot packaged=${app.isPackaged} execPath=${process.execPath}`);

let serverProc = null; // 只结束本次自己拉起的服务，外部已在跑的不动
let serverPort = BASE_PORT;
let mainWindow = null;
let quitting = false;

app.setAppUserModelId("com.arrow.teamconsole");

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
}

/** 源码运行用 ../app，打包后用 resources/app。用文件存在性判断，别只信 isPackaged。 */
function packagedAppDir() {
  return path.join(process.resourcesPath, "app");
}

function runningPackaged() {
  return fs.existsSync(path.join(packagedAppDir(), "server.mjs"));
}

function appDir() {
  return runningPackaged() ? packagedAppDir() : path.join(__dirname, "..", "app");
}

/** 打包后数据目录用 userData；源码运行沿用 app/data，保持和网页版一致 */
function dataDir() {
  const dir = runningPackaged() ? path.join(app.getPath("userData"), "data") : path.join(appDir(), "data");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function isHealthy(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/api/state", timeout: 1500 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

function portFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once("error", () => resolve(false));
    tester.once("listening", () => tester.close(() => resolve(true)));
    tester.listen(port, "127.0.0.1");
  });
}

async function pickPort() {
  if (await portFree(BASE_PORT)) return BASE_PORT;
  return new Promise((resolve, reject) => {
    const tester = net.createServer();
    tester.once("error", reject);
    tester.listen(0, "127.0.0.1", () => {
      const { port } = tester.address();
      tester.close(() => resolve(port));
    });
  });
}

function waitHealthy(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = async () => {
      if (await isHealthy(port)) return resolve();
      if (Date.now() > deadline) return reject(new Error(`服务在 ${timeoutMs / 1000} 秒内没有就绪（端口 ${port}）`));
      setTimeout(tick, 350);
    };
    tick();
  });
}

async function startServer() {
  // 外部已经有健康服务（比如开发时开着），直接复用，避免两份数据源
  if (await isHealthy(BASE_PORT)) {
    serverPort = BASE_PORT;
    alog("reuse running server on " + BASE_PORT);
    return;
  }

  const dir = appDir();
  const entry = path.join(dir, "server.mjs");
  if (!fs.existsSync(entry)) throw new Error(`找不到服务入口：${entry}`);

  serverPort = await pickPort();
  const logDir = path.join(app.getPath("userData"), "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const out = fs.openSync(path.join(logDir, "server.log"), "a");
  const err = fs.openSync(path.join(logDir, "server.error.log"), "a");

  // ELECTRON_RUN_AS_NODE：用当前 exe 充当 node，机器上不需要另装 Node
  serverProc = spawn(process.execPath, [entry], {
    cwd: dir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      PORT: String(serverPort),
      DATA_DIR: dataDir(),
    },
    stdio: ["ignore", out, err],
    windowsHide: true,
  });

  serverProc.on("exit", (code) => {
    serverProc = null;
    if (!quitting && code !== 0) {
      dialog.showErrorBox("后台服务已退出", `服务进程退出（代码 ${code}）。\n日志：${logDir}`);
    }
  });

  await waitHealthy(serverPort, 30000);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    title: APP_TITLE,
    backgroundColor: "#f5f5f6",
    icon: path.join(__dirname, "build", "icon.png"),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadURL(`http://127.0.0.1:${serverPort}`);

  // 页面自己的 title 不覆盖窗口标题
  mainWindow.on("page-title-updated", (event) => event.preventDefault());
  mainWindow.once("ready-to-show", () => mainWindow?.show());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  alog("app ready");
  try {
    await startServer();
    alog(`server ready port=${serverPort}`);
    createWindow();
    alog("window created");
  } catch (error) {
    alog(`startup failed: ${error?.stack || error}`);
    dialog.showErrorBox("Arrow 启动失败", String(error?.message || error));
    app.quit();
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("will-quit", () => {
  quitting = true;
  if (serverProc) {
    try {
      serverProc.kill();
    } catch {
      /* 已退出 */
    }
    serverProc = null;
  }
});
