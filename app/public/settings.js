/*
 * 通用设置：外观、界面大小、Agent 入口、通知与关于。
 * 独立模块，避免和主应用的渲染逻辑互相覆盖。
 */

const THEME_KEY = "tz.theme";
const SIZE_KEY = "tz.uiSize";
const NOTIFY_KEY = "tz.notify";

const SIZES = [
  { id: "compact", label: "紧凑", desc: "内容更多", sample: "Aa" },
  { id: "default", label: "标准", desc: "100%", sample: "Aa" },
  { id: "large", label: "宽松", desc: "110%", sample: "Aa" },
  { id: "xlarge", label: "大", desc: "120%", sample: "Aa" },
];

const THEMES = [
  { id: "light", label: "浅色", desc: "明亮背景" },
  { id: "dark", label: "深色", desc: "低光环境" },
  { id: "system", label: "跟随系统", desc: "随电脑切换" },
];

let settingsEl = null;
let systemThemeQuery = null;

function escHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[ch]);
}

function readNotify() {
  try {
    return JSON.parse(localStorage.getItem(NOTIFY_KEY) || "{}");
  } catch {
    return {};
  }
}

function writeNotify(patch) {
  const next = { ...readNotify(), ...patch };
  localStorage.setItem(NOTIFY_KEY, JSON.stringify(next));
  return next;
}

function resolvedTheme(mode) {
  if (mode !== "system") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme(mode, persist = true) {
  const next = THEMES.some((item) => item.id === mode) ? mode : "dark";
  document.documentElement.dataset.theme = resolvedTheme(next);
  document.documentElement.dataset.themeMode = next;
  if (persist) localStorage.setItem(THEME_KEY, next);
  if (next === "system") {
    if (!systemThemeQuery) {
      systemThemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
      systemThemeQuery.addEventListener("change", () => {
        if (localStorage.getItem(THEME_KEY) === "system") {
          document.documentElement.dataset.theme = resolvedTheme("system");
        }
      });
    }
  }
  syncChoice("theme", next);
}

function applySize(size, persist = true) {
  const next = SIZES.some((item) => item.id === size) ? size : "default";
  document.documentElement.dataset.uiSize = next;
  if (persist) localStorage.setItem(SIZE_KEY, next);
  syncChoice("size", next);
}

function syncChoice(kind, value) {
  if (!settingsEl) return;
  const attr = kind === "theme" ? "data-tz-theme" : "data-tz-size";
  settingsEl.querySelectorAll(`[${attr}]`).forEach((button) => {
    button.classList.toggle("on", button.getAttribute(attr) === value);
  });
}

function shortName(name) {
  const text = String(name || "").trim();
  if (text.length <= 1) return text;
  if (text.length === 2) return text[0] === "小" ? text[1] : text[0];
  return text[0];
}

function fixAvatars() {
  document.querySelectorAll(".member-stack > span[title]").forEach((wrap) => {
    const name = wrap.getAttribute("title") || "";
    const avatar = wrap.querySelector(".avatar");
    if (!avatar) return;
    avatar.textContent = shortName(name);
    avatar.setAttribute("aria-label", name);
    wrap.dataset.name = name;
    wrap.removeAttribute("title");
  });

  document.querySelectorAll(".avatar").forEach((avatar) => {
    if (avatar.querySelector("svg, img")) return;
    const text = avatar.textContent.trim();
    if (text.length > 2) {
      avatar.setAttribute("aria-label", text);
      avatar.textContent = shortName(text);
    }
  });
}

function slidersIcon() {
  return `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
    <path d="M4 7h9M18 7h2M4 17h2M11 17h9" />
    <circle cx="15.5" cy="7" r="2.2" />
    <circle cx="7.5" cy="17" r="2.2" />
  </svg>`;
}

function ensureSettingsButton() {
  const head = document.querySelector(".head-actions");
  if (!head || head.querySelector("[data-tz-settings]")) return;
  const button = document.createElement("button");
  button.className = "icon-btn";
  button.dataset.tzSettings = "";
  button.title = "设置";
  button.setAttribute("aria-label", "设置");
  button.innerHTML = slidersIcon();
  const anchor = head.querySelector('[data-action="add-assistant"]');
  if (anchor) head.insertBefore(button, anchor);
  else head.append(button);
}

function themePreview(theme) {
  return `<span class="tz-theme-preview ${theme}"><i style="width:44%"></i><i style="width:24%"></i><i style="width:14%"></i></span>`;
}

function settingsMarkup() {
  return `
  <div class="tz-set-backdrop" id="tz-settings" hidden>
    <div class="tz-set" role="dialog" aria-modal="true" aria-labelledby="tz-set-title">
      <header class="tz-set-head">
        <h2 id="tz-set-title">设置</h2>
        <button class="icon-btn" data-tz-close aria-label="关闭设置">✕</button>
      </header>
      <div class="tz-set-body">
        <nav class="tz-set-nav" aria-label="设置分区">
          <button class="on" data-tz-tab="appearance">外观</button>
          <button data-tz-tab="agent">Agent</button>
          <button data-tz-tab="notify">通知</button>
          <button data-tz-tab="about">关于</button>
        </nav>

        <section class="tz-set-pane" data-tz-pane="appearance">
          <div class="tz-set-section">
            <p class="tz-set-label">主题</p>
            <p class="tz-set-desc">跟随系统会随电脑外观自动切换。</p>
            <div class="tz-theme-grid">
              ${THEMES.map((theme) => `
                <button class="tz-choice" data-tz-theme="${theme.id}">
                  ${themePreview(theme.id)}
                  <span><strong>${theme.label}</strong><small>${theme.desc}</small></span>
                </button>`).join("")}
            </div>
          </div>
          <div class="tz-set-section">
            <p class="tz-set-label">界面大小</p>
            <p class="tz-set-desc">影响文字、间距和控件；立即生效，只保存在本机。</p>
            <div class="tz-size-grid">
              ${SIZES.map((size) => `
                <button class="tz-choice tz-size-card" data-tz-size="${size.id}">
                  <span class="tz-size-sample">${size.sample}</span>
                  <span><strong>${size.label}</strong><small>${size.desc}</small></span>
                </button>`).join("")}
            </div>
          </div>
        </section>

        <section class="tz-set-pane" data-tz-pane="agent" hidden>
          <div class="tz-set-section">
            <p class="tz-set-label">每位 Agent 独立模型</p>
            <p class="tz-set-desc">CodeBuddy、Codex、Trae 等 Agent 各自选择模型，换一个不会影响其他 Agent。</p>
            <div id="tz-agent-list"><p class="tz-set-desc">正在读取 Agent…</p></div>
            <button class="btn btn-dark btn-sm" data-tz-agent-settings>打开 Agent 设置</button>
          </div>
        </section>

        <section class="tz-set-pane" data-tz-pane="notify" hidden>
          <div class="tz-set-section">
            <p class="tz-set-label">协作提醒</p>
            <div class="tz-row">
              <div class="tz-row-copy"><strong>@ 提及提醒</strong><small>有人或 Agent 在消息里 @ 我时提醒。</small></div>
              <button class="tz-switch" role="switch" aria-checked="false" data-tz-notify="mention"></button>
            </div>
            <div class="tz-row">
              <div class="tz-row-copy"><strong>任务完成提醒</strong><small>自己或 Agent 的任务完成时提醒。</small></div>
              <button class="tz-switch" role="switch" aria-checked="false" data-tz-notify="task"></button>
            </div>
            <div class="tz-row">
              <div class="tz-row-copy"><strong>声音</strong><small>提醒时播放一声轻提示。</small></div>
              <button class="tz-switch" role="switch" aria-checked="false" data-tz-notify="sound"></button>
            </div>
          </div>
          <div class="tz-set-section">
            <p class="tz-set-desc">提醒只保存在本机浏览器；系统通知权限由浏览器管理。</p>
          </div>
        </section>

        <section class="tz-set-pane" data-tz-pane="about" hidden>
          <div class="tz-set-section">
            <p class="tz-set-label">关于</p>
            <dl class="tz-about-list">
              <div><dt>应用</dt><dd>同舟 · 团队协作台</dd></div>
              <div><dt>版本</dt><dd>v1.0 · UI 1.2</dd></div>
              <div><dt>数据</dt><dd>本机 app/data/db.json</dd></div>
              <div><dt>发送消息</dt><dd><span class="tz-set-kbd">Enter</span> 发送，<span class="tz-set-kbd">Shift</span> + <span class="tz-set-kbd">Enter</span> 换行</dd></div>
              <div><dt>提及</dt><dd>输入 <span class="tz-set-kbd">@</span> 选择人或 Agent</dd></div>
              <div><dt>刷新</dt><dd><span class="tz-set-kbd">Ctrl</span> + <span class="tz-set-kbd">F5</span> 强制刷新</dd></div>
            </dl>
          </div>
        </section>
      </div>
      <footer class="tz-set-foot">
        <span>设置会自动保存在本机浏览器</span>
        <button class="btn btn-dark btn-sm" data-tz-close>完成</button>
      </footer>
    </div>
  </div>`;
}

function ensureSettingsModal() {
  if (settingsEl) return settingsEl;
  const holder = document.createElement("div");
  holder.innerHTML = settingsMarkup();
  settingsEl = holder.firstElementChild;
  document.body.append(settingsEl);

  settingsEl.addEventListener("click", (event) => {
    if (event.target === settingsEl) closeSettings();
    const close = event.target.closest("[data-tz-close]");
    if (close) closeSettings();
    const tab = event.target.closest("[data-tz-tab]");
    if (tab) switchTab(tab.dataset.tzTab);
    const theme = event.target.closest("[data-tz-theme]");
    if (theme) applyTheme(theme.dataset.tzTheme);
    const size = event.target.closest("[data-tz-size]");
    if (size) applySize(size.dataset.tzSize);
    const notify = event.target.closest("[data-tz-notify]");
    if (notify) toggleNotify(notify);
    const agentSettings = event.target.closest("[data-tz-agent-settings]");
    if (agentSettings) {
      closeSettings();
      document.querySelector('[data-action="settings-agents"]')?.click();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && settingsEl && !settingsEl.hidden) closeSettings();
  });

  const notifyState = readNotify();
  settingsEl.querySelectorAll("[data-tz-notify]").forEach((button) => {
    setSwitch(button, Boolean(notifyState[button.dataset.tzNotify]));
  });
  return settingsEl;
}

function setSwitch(button, on) {
  button.classList.toggle("on", on);
  button.setAttribute("aria-checked", on ? "true" : "false");
}

function toggleNotify(button) {
  const key = button.dataset.tzNotify;
  const next = !button.classList.contains("on");
  setSwitch(button, next);
  writeNotify({ [key]: next });
}

function switchTab(id) {
  if (!settingsEl) return;
  settingsEl.querySelectorAll("[data-tz-tab]").forEach((button) => {
    button.classList.toggle("on", button.dataset.tzTab === id);
  });
  settingsEl.querySelectorAll("[data-tz-pane]").forEach((pane) => {
    pane.hidden = pane.dataset.tzPane !== id;
  });
  if (id === "agent") loadAgents();
}

async function loadAgents() {
  const list = settingsEl?.querySelector("#tz-agent-list");
  if (!list) return;
  try {
    const response = await fetch("/api/state", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const agents = Array.isArray(data.agents) ? data.agents : [];
    if (!agents.length) {
      list.innerHTML = '<p class="tz-set-desc">还没有配置 Agent。先在 Agent 设置里接入一位。</p>';
      return;
    }
    list.innerHTML = agents.slice(0, 8).map((agent) => {
      const name = escHtml(agent.name || "Agent");
      const role = escHtml(agent.role || agent.instanceId || "Agent");
      const model = escHtml(agent.model || "跟随默认");
      return `<div class="tz-agent-row">
        <span class="avatar avatar-xs">${escHtml(shortName(agent.name || "A"))}</span>
        <span class="tz-agent-copy"><strong>${name}</strong><small>${role} · ${model}</small></span>
      </div>`;
    }).join("");
  } catch {
    list.innerHTML = '<p class="tz-set-desc">读取不到本地服务；Agent 列表需要本机服务在线。</p>';
  }
}

let lastFocus = null;

function openSettings() {
  ensureSettingsModal();
  lastFocus = document.activeElement;
  const theme = localStorage.getItem(THEME_KEY) || "dark";
  const size = localStorage.getItem(SIZE_KEY) || "default";
  syncChoice("theme", theme);
  syncChoice("size", size);
  settingsEl.hidden = false;
  ensureSettingsButton();
  switchTab("appearance");
  requestAnimationFrame(() => {
    settingsEl.querySelector("[data-tz-tab]")?.focus();
  });
}

function closeSettings() {
  if (!settingsEl) return;
  settingsEl.hidden = true;
  if (lastFocus && typeof lastFocus.focus === "function") lastFocus.focus();
}

function boot() {
  const theme = localStorage.getItem(THEME_KEY) || "dark";
  const size = localStorage.getItem(SIZE_KEY) || "default";
  applyTheme(theme, false);
  applySize(size, false);

  ensureSettingsButton();
  fixAvatars();

  setInterval(() => {
    ensureSettingsButton();
    fixAvatars();
  }, 900);

  document.addEventListener("click", (event) => {
    if (event.target.closest("[data-tz-settings]")) openSettings();
  }, true);

  document.addEventListener("click", (event) => {
    if (event.target.closest('[data-action="toggle-theme"]')) {
      setTimeout(() => {
        localStorage.setItem(THEME_KEY, document.documentElement.dataset.theme || "dark");
      }, 0);
    }
  }, true);

  window.addEventListener("resize", fixAvatars, { passive: true });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true });
} else {
  boot();
}
