#!/usr/bin/env node
// One-click ACP agent setup prototype. No credentials are read or stored.
// Usage: node oneclick.mjs <scan|status|add <id>|add-all|check-login <id>> [--dry-run]

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";

const HOME = process.env.USERPROFILE ?? NodeOS.homedir();
const SETTINGS_PATH = NodePath.join(HOME, ".t3", "dev", "settings.json");
const WRAPPER_DIR = NodePath.join(HOME, ".t3", "agents");

const ENV_BLOCKLIST_PREFIXES = ["CODEBUDDY_", "CLAUDE_"];
const WINDOWS_SCRIPT_EXTENSIONS = [".cmd", ".bat"];
const PROBE_TIMEOUT_MS = 15_000;
const SESSION_PROBE_TIMEOUT_MS = 8_000;

const CATALOG = [
  {
    id: "codebuddy",
    name: "CodeBuddy Code",
    commands: ["codebuddy"],
    npmPackage: "@tencent-ai/codebuddy-code",
    npmBinRelative: "bin/codebuddy",
    registryAgentId: "codebuddy-code",
    args: ["--acp"],
    envIsolation: true,
    loginHint: "微信 / iOA / GitHub",
  },
  {
    id: "trae",
    name: "Trae CLI",
    commands: ["traecli", "trae-cli"],
    args: ["acp", "serve"],
    envIsolation: false,
    loginHint: "旗舰版席位",
    note: "仅 Trae CLI 2.0 支持 ACP；Trae CN IDE 不支持。",
  },
  {
    id: "codex",
    name: "Codex",
    commands: ["codex"],
    registryAgentId: "codex-acp",
    envIsolation: false,
    localAcp: false,
    loginHint: "codex login",
    note: "本机 codex 命令不直接提供 ACP，走 Registry 的 codex-acp 入口。",
  },
];

const NON_ACP_COMMANDS = new Map([
  ["buddycn", "CodeBuddy CN IDE 只启动桌面窗口，没有 ACP 接口。请安装 CodeBuddy Code CLI。"],
  ["trae-cn", "Trae CN IDE 只启动桌面窗口，没有 ACP 接口。请安装 Trae CLI 2.0。"],
  ["trae", "Trae IDE 没有 ACP 接口。请安装 Trae CLI 2.0。"],
]);

const cleanEnvironment = () => {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (ENV_BLOCKLIST_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete environment[key];
    }
  }
  return environment;
};

const isWindowsScript = (command) =>
  WINDOWS_SCRIPT_EXTENSIONS.some((extension) => command.toLowerCase().endsWith(extension));

const resolveOnPath = (command) => {
  const pathValue = process.env.PATH ?? process.env.Path ?? "";
  for (const directory of pathValue.split(NodePath.delimiter)) {
    if (!directory) continue;
    const base = NodePath.join(directory, command);
    const candidates = NodePath.extname(base)
      ? [base]
      : NodePath.sep === "\\"
        ? [`${base}.exe`, `${base}.cmd`, `${base}.bat`, base]
        : [base];
    for (const candidate of candidates) {
      try {
        if (NodeFS.statSync(candidate).isFile()) return candidate;
      } catch {
        continue;
      }
    }
  }
  return undefined;
};

const searchNpmBin = (agent) => {
  const roots = new Set([
    process.cwd(),
    NodePath.resolve(process.cwd(), ".."),
    NodePath.resolve(process.cwd(), "..", "tools"),
    NodePath.resolve(process.cwd(), "tools"),
    NodePath.join(HOME, "tools"),
  ]);
  for (const root of roots) {
    const candidate = NodePath.join(
      root,
      "tools",
      "codebuddy-probe",
      "node_modules",
      agent.npmPackage,
      agent.npmBinRelative,
    );
    if (NodeFS.existsSync(candidate)) return candidate;
    const localCandidate = NodePath.join(
      root,
      "node_modules",
      agent.npmPackage,
      agent.npmBinRelative,
    );
    if (NodeFS.existsSync(localCandidate)) return localCandidate;
  }
  return undefined;
};

const classifyExecutable = (resolved) => {
  const lower = resolved.toLowerCase();
  if (isWindowsScript(resolved)) return { command: resolved, prefixArgs: [], shell: true };
  if (lower.endsWith(".exe")) return { command: resolved, prefixArgs: [], shell: false };
  try {
    const head = NodeFS.readFileSync(resolved, "utf8").slice(0, 200);
    if (head.startsWith("#!")) {
      if (head.includes("node")) {
        return { command: process.execPath, prefixArgs: [resolved], shell: false };
      }
      return { command: resolved, prefixArgs: [], shell: true };
    }
  } catch {
    return { command: resolved, prefixArgs: [], shell: false };
  }
  return { command: resolved, prefixArgs: [], shell: false };
};

const findExecutable = (agent) => {
  for (const command of agent.commands) {
    const resolved = resolveOnPath(command);
    if (resolved) return classifyExecutable(resolved);
  }
  if (agent.npmPackage) {
    const packageBin = searchNpmBin(agent);
    if (packageBin) return classifyExecutable(packageBin);
  }
  return undefined;
};

const probeAcp = (command, args, shell) =>
  new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    let stdout = "";
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && !child.killed) child.kill();
      resolve(result);
    };
    try {
      child = NodeChildProcess.spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        shell,
        env: cleanEnvironment(),
      });
    } catch (error) {
      resolve({ ok: false, error: `spawn failed: ${error.message}` });
      return;
    }
    const timer = setTimeout(
      () => finish({ ok: false, error: `timeout in ${PROBE_TIMEOUT_MS}ms`, stderr }),
      PROBE_TIMEOUT_MS,
    );
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      for (const line of stdout.split("\n")) {
        if (!line.trimStart().startsWith("{")) continue;
        try {
          const message = JSON.parse(line);
          if (message.id === 1 && message.result) {
            finish({ ok: true, result: message.result, stderr });
            return;
          }
        } catch {
          continue;
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => finish({ ok: false, error: error.message, stderr }));
    child.on("exit", (code, signal) => {
      if (!settled)
        finish({ ok: false, error: `exited early (code=${code}, signal=${signal})`, stderr });
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      })}\n`,
    );
  });

const probeSession = (command, args, shell, cwd) =>
  new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    let stdout = "";
    let initialized = false;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && !child.killed) child.kill();
      resolve(result);
    };
    try {
      child = NodeChildProcess.spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        shell,
        env: cleanEnvironment(),
      });
    } catch (error) {
      resolve({ status: "error", error: `spawn failed: ${error.message}` });
      return;
    }
    const timer = setTimeout(() => finish({ status: "timeout", stderr }), SESSION_PROBE_TIMEOUT_MS);
    const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      for (const line of stdout.split("\n")) {
        if (!line.trimStart().startsWith("{")) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1 && message.result && !initialized) {
          initialized = true;
          send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd, mcpServers: [] } });
          continue;
        }
        if (message.id !== 2) continue;
        if (message.result) finish({ status: "ready" });
        else if (message.error) {
          finish({
            status: "needs_login",
            code: message.error.code,
            message: message.error.message,
          });
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => finish({ status: "error", error: error.message, stderr }));
    child.on("exit", (code, signal) => {
      if (!settled)
        finish({ status: "error", error: `exited early (code=${code}, signal=${signal})`, stderr });
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: {} },
    });
  });

const readSettings = () => {
  if (!NodeFS.existsSync(SETTINGS_PATH)) return {};
  return JSON.parse(NodeFS.readFileSync(SETTINGS_PATH, "utf8"));
};

const getInstanceIds = () => {
  const settings = readSettings();
  return Object.keys(settings.providerInstances ?? {});
};

const renderWrapper = (command, args, shell) => `#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
const realCommand = ${JSON.stringify(command)};
const realArgs = ${JSON.stringify(args)};
const environment = { ...process.env };
for (const key of Object.keys(environment)) {
  if (key.startsWith("CODEBUDDY_") || key.startsWith("CLAUDE_")) delete environment[key];
}
const child = NodeChildProcess.spawn(realCommand, realArgs, {
  stdio: "inherit",
  shell: ${shell ? "true" : "false"},
  env: environment,
});
child.on("error", (error) => {
  process.stderr.write("[acp-wrapper] spawn failed: " + error.message + "\\n");
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) {
    try { process.kill(process.pid, signal); } catch { process.exit(1); }
  } else {
    process.exit(code ?? 1);
  }
});
`;

const buildInstance = (agent, executable) => {
  if (agent.envIsolation && executable) {
    const wrapperPath = NodePath.join(WRAPPER_DIR, `${agent.id}-acp-wrapper.mjs`);
    return {
      instance: {
        driver: "acpRegistry",
        displayName: agent.name,
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: [
            wrapperPath,
            executable.command,
            ...(executable.prefixArgs ?? []),
            ...(agent.args ?? []),
          ],
        },
      },
      wrapper: {
        path: wrapperPath,
        body: renderWrapper(
          executable.command,
          [...(executable.prefixArgs ?? []), ...(agent.args ?? [])],
          executable.shell,
        ),
      },
    };
  }
  if (executable) {
    return {
      instance: {
        driver: "acpRegistry",
        displayName: agent.name,
        config: {
          source: "local",
          commandPath: executable.command,
          commandArgs: [...(executable.prefixArgs ?? []), ...(agent.args ?? [])],
        },
      },
    };
  }
  return {
    instance: {
      driver: "acpRegistry",
      displayName: agent.name,
      config: { source: "registry", agentId: agent.registryAgentId },
    },
  };
};

const capabilityTags = (result) => {
  const capabilities = result?.agentCapabilities ?? {};
  const tags = [];
  if (capabilities.loadSession) tags.push("resumable");
  if (capabilities.delegateToolsSupport) tags.push("delegate");
  if (capabilities.multitaskSupport) tags.push("parallel");
  if (capabilities.promptCapabilities?.image) tags.push("image");
  return tags;
};

const scan = async () => {
  const existing = getInstanceIds();
  const rows = [];
  for (const agent of CATALOG) {
    if (existing.includes(agent.id)) {
      rows.push({ id: agent.id, name: agent.name, status: "configured", detail: "已在配置中" });
      continue;
    }
    const executable = findExecutable(agent);
    if (!executable || agent.localAcp === false) {
      if (agent.registryAgentId) {
        rows.push({
          id: agent.id,
          name: agent.name,
          status: "needs_install",
          detail: `可从 Registry 安装：${agent.registryAgentId}`,
          agent,
        });
      } else {
        rows.push({
          id: agent.id,
          name: agent.name,
          status: "not_found",
          detail: "未找到可执行文件",
          agent,
        });
      }
      continue;
    }
    const probe = await probeAcp(
      executable.command,
      [...(executable.prefixArgs ?? []), ...(agent.args ?? [])],
      executable.shell,
    );
    rows.push({
      id: agent.id,
      name: agent.name,
      status: probe.ok ? "ready" : "unreachable",
      detail: probe.ok
        ? `ACP v${probe.result.protocolVersion} · ${capabilityTags(probe.result).join("/") || "基础能力"}`
        : probe.error,
      agent,
      executable,
      probe,
    });
  }
  for (const [command, reason] of NON_ACP_COMMANDS) {
    const resolved = resolveOnPath(command);
    if (resolved) rows.push({ id: command, name: command, status: "not_acp", detail: reason });
  }
  return rows;
};

const printRows = (rows) => {
  const width = Math.max(...rows.map((row) => row.name.length), 16);
  for (const row of rows) {
    console.log(`${row.status.padEnd(14)} ${row.name.padEnd(width)}  ${row.detail}`);
    if (row.status === "ready") {
      const argv = [
        row.executable.command,
        ...(row.executable.prefixArgs ?? []),
        ...(row.agent.args ?? []),
      ];
      console.log(`              命令: ${argv.join(" ")}`);
    }
  }
};

const addAgent = async (id, dryRun) => {
  const rows = await scan();
  const row = rows.find((candidate) => candidate.id === id);
  if (!row) {
    console.error(`未知 Agent: ${id}`);
    return 1;
  }
  if (row.status === "configured") {
    console.error(`${row.name} 已配置，跳过。`);
    return 0;
  }
  if (row.status !== "ready" && row.status !== "needs_install") {
    console.error(`${row.name} 当前状态为 ${row.status}：${row.detail}`);
    return 1;
  }
  const built = buildInstance(row.agent, row.executable);
  console.log(`接入 ${row.name}`);
  console.log(`  状态: ${row.status}`);
  if (row.probe?.result) {
    console.log(`  能力: ${capabilityTags(row.probe.result).join(", ") || "基础能力"}`);
  }
  if (row.agent.note) console.log(`  提示: ${row.agent.note}`);
  if (built.wrapper) console.log(`  环境隔离 wrapper: ${built.wrapper.path}`);
  console.log(`  配置: ${JSON.stringify(built.instance, null, 2)}`);
  if (dryRun) {
    console.log("dry-run：未写入任何文件。");
    return 0;
  }
  if (built.wrapper) {
    NodeFS.mkdirSync(WRAPPER_DIR, { recursive: true });
    NodeFS.writeFileSync(built.wrapper.path, built.wrapper.body, "utf8");
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `${SETTINGS_PATH}.bak-${timestamp}`;
  if (NodeFS.existsSync(SETTINGS_PATH)) NodeFS.copyFileSync(SETTINGS_PATH, backup);
  const settings = readSettings();
  settings.providerInstances = settings.providerInstances ?? {};
  settings.providerInstances[id] = built.instance;
  NodeFS.mkdirSync(NodePath.dirname(SETTINGS_PATH), { recursive: true });
  NodeFS.writeFileSync(SETTINGS_PATH, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  console.log(`  已写入: ${SETTINGS_PATH}`);
  if (backup !== `${SETTINGS_PATH}.bak-`) console.log(`  备份: ${backup}`);
  if (row.agent.loginHint) console.log(`  使用前还需: ${row.agent.loginHint}`);
  return 0;
};

const main = async () => {
  const [command, target, ...flags] = process.argv.slice(2);
  const dryRun = flags.includes("--dry-run");
  if (command === "scan") {
    const rows = await scan();
    printRows(rows);
    return 0;
  }
  if (command === "status") {
    const settings = readSettings();
    const instances = settings.providerInstances ?? {};
    for (const [key, value] of Object.entries(instances)) {
      console.log(`${key.padEnd(16)} ${value.driver ?? "?"}  ${value.config?.source ?? "?"}`);
    }
    return 0;
  }
  if (command === "add") {
    if (!target) {
      console.error("Usage: node oneclick.mjs add <id> [--dry-run]");
      return 2;
    }
    return addAgent(target, dryRun);
  }
  if (command === "add-all") {
    const rows = await scan();
    const targets = rows.filter((row) => ["ready", "needs_install"].includes(row.status));
    let code = 0;
    for (const row of targets) code = (await addAgent(row.id, dryRun)) || code;
    return code;
  }
  if (command === "check-login") {
    if (!target) {
      console.error("Usage: node oneclick.mjs check-login <id>");
      return 2;
    }
    const rows = await scan();
    const row = rows.find((candidate) => candidate.id === target);
    if (!row) {
      console.error(`未知 Agent: ${target}`);
      return 2;
    }
    const configured = readSettings().providerInstances?.[target];
    let launch;
    if (configured?.config?.source === "local" && configured.config.commandPath) {
      launch = {
        command: configured.config.commandPath,
        args: configured.config.commandArgs ?? [],
        shell: isWindowsScript(configured.config.commandPath),
      };
    } else if (row.status === "ready" && row.executable) {
      launch = {
        command: row.executable.command,
        args: [...(row.executable.prefixArgs ?? []), ...(row.agent.args ?? [])],
        shell: row.executable.shell,
      };
    } else {
      console.error(`${row.name} 当前状态为 ${row.status}：${row.detail}`);
      console.error("提示：先执行 add，或用 Registry 安装后再探测。");
      return 1;
    }
    const result = await probeSession(launch.command, launch.args, launch.shell, process.cwd());
    if (result.status === "ready") {
      console.log(`${row.name}: 已登录，可以创建会话。`);
      return 0;
    }
    if (result.status === "needs_login") {
      console.log(`${row.name}: 需要登录（${result.message}）。`);
      const loginHint = (row.agent ?? CATALOG.find((agent) => agent.id === target))?.loginHint;
      if (loginHint) console.log(`  登录方式: ${loginHint}`);
      return 1;
    }
    console.log(`${row.name}: 会话探测未完成（${result.error ?? result.status}）。`);
    return 1;
  }
  console.error(
    "Usage: node oneclick.mjs <scan|status|add <id>|add-all|check-login <id>> [--dry-run]",
  );
  return 2;
};

process.exitCode = await main();
