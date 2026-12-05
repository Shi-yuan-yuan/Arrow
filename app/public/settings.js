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
let editingModelId = null;
let modelCache = [];

async function apiJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function formatBytes(value) {
  const number = Number(value) || 0;
  if (number < 1024) return `${number} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = number / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

function escHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[ch]);
}

const MODEL_CHEVRON =
  '<svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>';

function modelBrand(model) {
  if (typeof window.arrowModelBrand === "function") return window.arrowModelBrand(model);
  return { key: "custom", mark: String(model?.label ?? model?.id ?? "?").slice(0, 1).toUpperCase() };
}

function modelMark(model) {
  const brand = modelBrand(model);
  return `<span class="model-mark brand-${brand.key}">${brand.svg ?? `<span>${escHtml(brand.mark)}</span>`}</span>`;
}

function modelMenuRows(choices, current, attr) {
  return choices
    .map((choice) => {
      const active = (choice.id || "") === (current || "");
      return `<button class="model-row ${active ? "active" : ""}" type="button" role="option" aria-selected="${active}" ${attr}="${escHtml(choice.id)}">
        ${modelMark(choice)}
        <span class="model-copy"><strong>${escHtml(choice.label)}</strong><small>${escHtml(choice.note ?? "")}</small></span>
        ${active ? '<span class="model-check">✓</span>' : ""}
      </button>`;
    })
    .join("");
}

function applyPickChoice(pick, row, value) {
  const hidden = pick?.querySelector(".tz-model-value");
  if (hidden) hidden.value = value ?? "";
  const trigger = pick?.querySelector(".model-trigger");
  if (trigger && row) {
    const mark = row.querySelector(".model-mark");
    const triggerMark = trigger.querySelector(".model-mark");
    if (mark && triggerMark) {
      triggerMark.className = mark.className;
      triggerMark.innerHTML = mark.innerHTML;
    }
    const label = row.querySelector(".model-copy strong")?.textContent ?? "";
    const note = row.querySelector(".model-copy small")?.textContent ?? "";
    const triggerLabel = trigger.querySelector(".model-trigger-copy strong");
    const triggerNote = trigger.querySelector(".model-trigger-copy small");
    if (triggerLabel) triggerLabel.textContent = label;
    if (triggerNote) triggerNote.textContent = note;
  }
  pick?.querySelectorAll("[data-tz-model-set], [data-tz-team-set]").forEach((item) => {
    const active = item === row;
    item.classList.toggle("active", active);
    item.setAttribute("aria-selected", String(active));
    item.querySelector(".model-check")?.remove();
    if (active) item.insertAdjacentHTML("beforeend", '<span class="model-check">✓</span>');
  });
}

function closeModelMenus() {
  settingsEl?.querySelectorAll("[data-tz-model-menu], [data-tz-team-menu]").forEach((menu) => {
    menu.hidden = true;
    menu.closest(".tz-model-pick")?.querySelector(".model-trigger")?.setAttribute("aria-expanded", "false");
  });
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
          <button data-tz-tab="models">模型</button>
          <button data-tz-tab="agent">Agent</button>
          <button data-tz-tab="storage">存储</button>
          <button data-tz-tab="host">主机</button>
          <button data-tz-tab="notify">通知</button>
          <button data-tz-tab="about">关于</button>
        </nav>

        <section class="tz-set-pane" data-tz-pane="appearance">
          <div class="tz-set-section">
            <p class="tz-set-label">我的头像</p>
            <p class="tz-set-desc">上传图片后可以缩放取景，存下来的是一张 128×128 的小图。</p>
            <div class="tz-avatar-row">
              <span class="tz-avatar-preview" id="tz-avatar-preview">我</span>
              <div class="tz-avatar-tools">
                <input type="file" id="tz-avatar-file" accept="image/*" hidden />
                <button class="btn btn-ghost btn-sm" type="button" data-tz-avatar-pick>选择图片</button>
                <label class="tz-avatar-zoom" hidden id="tz-avatar-zoom-wrap">
                  <span>缩放</span>
                  <input type="range" id="tz-avatar-zoom" min="1" max="2.5" step="0.05" value="1" />
                </label>
                <button class="btn btn-dark btn-sm" type="button" data-tz-avatar-save disabled id="tz-avatar-save">保存头像</button>
                <button class="btn btn-ghost btn-sm" type="button" data-tz-avatar-clear>清除</button>
                <span class="tz-avatar-status" id="tz-avatar-status"></span>
              </div>
            </div>
          </div>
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

        <section class="tz-set-pane" data-tz-pane="models" hidden>
          <div class="tz-set-section">
            <p class="tz-set-label">团队助手用哪个模型</p>
            <p class="tz-set-desc">谁 @ 团队助手，都用这一个模型。不选就只给本机摘要（不消耗任何额度）。</p>
            <div class="tz-team-model">
              <div class="tz-model-pick tz-team-pick" id="tz-team-model-pick">
                <button class="model-trigger tz-model-trigger" type="button" data-tz-team-toggle aria-haspopup="listbox" aria-expanded="false" disabled>
                  ${modelMark({ label: "·" })}
                  <span class="model-trigger-copy"><strong>读取中…</strong><small></small></span>
                  ${MODEL_CHEVRON}
                </button>
                <div class="model-menu tz-model-menu" data-tz-team-menu role="listbox" hidden></div>
              </div>
              <span class="tz-set-desc" id="tz-team-model-hint">读取中…</span>
            </div>
          </div>
          <div class="tz-set-section">
            <div class="tz-model-head">
              <div>
                <p class="tz-set-label">自定义模型</p>
                <p class="tz-set-desc">OpenAI 兼容接口。保存后，在 Agent 设置的「调用模型」里选它。</p>
              </div>
              <button class="btn btn-dark btn-sm" data-tz-model-add>添加模型</button>
            </div>
            <div id="tz-model-list"><p class="tz-set-desc">正在读取…</p></div>
          </div>

          <div class="tz-set-section" id="tz-model-form" hidden>
            <p class="tz-set-label" id="tz-model-form-title">添加模型</p>
            <label class="tz-form-field">供应商（仅支持 OpenAI 兼容协议 API）
              <select data-tz-model-field="provider">
                <option value="custom">自定义</option>
                <option value="openai">OpenAI</option>
                <option value="deepseek">DeepSeek</option>
              </select>
            </label>
            <label class="tz-form-field">接口地址
              <input data-tz-model-field="baseUrl" placeholder="https://api.example.com/v1/chat/completions" autocomplete="off" />
            </label>
            <label class="tz-form-field">API Key
              <span class="tz-key-row">
                <span class="tz-key-input">
                  <input type="password" data-tz-model-field="apiKey" placeholder="输入你的 API Key" autocomplete="off" />
                  <button type="button" class="tz-key-eye" data-tz-key-toggle aria-label="显示或隐藏 Key" title="显示或隐藏">👁</button>
                </span>
                <button class="btn btn-ghost" data-tz-model-test>测试连接</button>
              </span>
            </label>
            <label class="tz-form-field">模型名称
              <input data-tz-model-field="model" placeholder="输入模型参数值，例如 gpt-4o 或 openai/gpt-4o" autocomplete="off" />
            </label>
            <div class="tz-advanced">
              <p class="tz-set-label">高级配置</p>
              <label class="tz-form-field">显示名称（可选）
                <input data-tz-model-field="name" placeholder="不填就用模型名" autocomplete="off" />
              </label>
              <div class="tz-checks">
                <label><input type="checkbox" data-tz-adv="tools" />工具调用</label>
                <label><input type="checkbox" data-tz-adv="image" />图片输入</label>
                <label><input type="checkbox" data-tz-adv="thinking" />思考模式</label>
                <label><input type="checkbox" data-tz-adv="protocol" />自定义协议</label>
                <label><input type="checkbox" data-tz-adv="responses" />OpenAI Responses API</label>
              </div>
              <p class="tz-set-desc">工具调用可列目录、读文件、写文件（限定项目工作目录）；思考模式按 reasoning_effort 传；图片输入和自定义协议暂时只做记录。</p>
              <div class="tz-form-grid">
                <label class="tz-form-field">输入上限
                  <select data-tz-model-field="inputLimit">
                    <option value="">使用提供商默认值</option>
                    <option value="32000">32K</option>
                    <option value="64000">64K</option>
                    <option value="128000">128K</option>
                    <option value="256000">256K</option>
                  </select>
                </label>
                <label class="tz-form-field">输出上限
                  <select data-tz-model-field="outputLimit">
                    <option value="">使用提供商默认值</option>
                    <option value="8000">8K</option>
                    <option value="16000">16K</option>
                    <option value="32000">32K</option>
                    <option value="64000">64K</option>
                  </select>
                </label>
              </div>
            </div>
            <div class="tz-form-status" id="tz-model-status" hidden></div>
            <div class="tz-form-actions">
              <button class="btn btn-ghost" data-tz-model-cancel>取消</button>
              <button class="btn btn-dark" data-tz-model-save>保存</button>
            </div>
          </div>
        </section>

        <section class="tz-set-pane" data-tz-pane="agent" hidden>
          <div class="tz-set-section">
            <p class="tz-set-label">本机检测到的 Agent</p>
            <p class="tz-set-desc">扫一遍这台电脑上装了哪些命令行 Agent。检测到不等于能用，还要配好它的模型。</p>
            <div id="tz-agent-detect"><p class="tz-set-desc">正在扫描…</p></div>
          </div>
          <div class="tz-set-section">
            <p class="tz-set-label">每位 Agent 独立模型</p>
            <p class="tz-set-desc">CodeBuddy、Codex、Trae 等 Agent 各自选择模型，换一个不会影响其他 Agent。</p>
            <div id="tz-agent-list"><p class="tz-set-desc">正在读取 Agent…</p></div>
            <p class="tz-set-desc">新增 Agent 或改连接：点顶栏齿轮「Agent 设置」。把已配置的 Agent 加进项目：点项目顶栏「接入 Agent」。</p>
          </div>
        </section>

        <section class="tz-set-pane" data-tz-pane="storage" hidden>
          <div class="tz-set-section">
            <p class="tz-set-label">系统缓存目录</p>
            <p class="tz-set-desc">存放对话记录、运行缓存与临时文件。</p>
            <div class="tz-path-row">
              <code id="tz-cache-dir">读取中…</code>
              <button class="btn btn-ghost btn-sm" data-tz-open="cache">打开目录</button>
            </div>
            <div class="tz-disk">
              <span class="tz-disk-track"><i id="tz-disk-used"></i></span>
              <span class="tz-disk-copy" id="tz-disk-copy">磁盘占用读取中…</span>
            </div>
          </div>
          <div class="tz-set-section">
            <p class="tz-set-label">工作空间存储路径</p>
            <p class="tz-set-desc">新建任务、分组时自动存放在该路径下；修改后不影响已有数据。</p>
            <div class="tz-path-row">
              <code id="tz-workspace-dir">读取中…</code>
              <button class="btn btn-ghost btn-sm" data-tz-open="workspace">打开目录</button>
            </div>
            <div class="tz-path-edit">
              <input id="tz-workspace-input" placeholder="例如：D:\workbuddy" autocomplete="off" />
              <button class="btn btn-dark btn-sm" data-tz-workspace-save>更改</button>
            </div>
            <div class="tz-form-status" id="tz-storage-status" hidden></div>
          </div>
        </section>

        <section class="tz-set-pane" data-tz-pane="host" hidden>
          <div class="tz-set-section">
            <p class="tz-set-label">当前模式</p>
            <div class="tz-row">
              <div class="tz-row-copy">
                <strong id="tz-host-mode">读取中…</strong>
                <small id="tz-host-detail">正在检查运行模式</small>
              </div>
              <span class="tz-host-badge" id="tz-host-badge">—</span>
            </div>
            <div class="tz-row">
              <div class="tz-row-copy">
                <strong>登录方式</strong>
                <small id="tz-host-switch-note">切换后立即生效</small>
              </div>
              <div class="tz-host-switch" id="tz-host-switch" role="group" aria-label="登录方式">
                <button type="button" data-tz-host-set="local" aria-pressed="false">配对码</button>
                <button type="button" data-tz-host-set="cloud" aria-pressed="false">账号</button>
              </div>
            </div>
            <div class="tz-host-grid">
              <div><span>数据存放</span><strong id="tz-host-storage">—</strong></div>
              <div><span>登录要求</span><strong id="tz-host-auth">—</strong></div>
              <div><span>配对码</span><strong id="tz-host-pairing">—</strong></div>
              <div><span>访问地址</span><strong id="tz-host-origin" class="mono">—</strong></div>
            </div>
            <p class="tz-set-desc">模式只决定「怎么登录」，不决定服务跑在哪；实际地址看上面的「访问地址」。</p>
            <div class="tz-set-section" id="tz-host-lan-block">
              <p class="tz-set-label">把地址发给别人</p>
              <p class="tz-set-desc">别人当主机时，地址由他那台电脑决定：让他打开这一页，把这里列出的地址发给你；你们要在同一个网络里。</p>
              <div class="tz-lan-list" id="tz-host-lan-list"></div>
              <p class="tz-set-desc">同一个 WiFi / 同一网段才能连；手机连不上，多半是防火墙没放行 Node，或校园网开了设备隔离。</p>
            </div>
            <div class="tz-form-status" id="tz-host-status" hidden></div>
          </div>
          <div class="tz-set-section">
            <p class="tz-set-label">两种登录方式</p>
            <div class="tz-host-option">
              <strong>配对码模式（免登录）</strong>
              <p>不开账号登录，凭配对码加入；适合自己电脑或同一局域网内现场协作。如果这个地址在公网上，关掉登录后拿到配对码的人都能进，不建议这么用。</p>
            </div>
            <div class="tz-host-option">
              <strong>账号模式（需登录）</strong>
              <p>所有人用邮箱账号登录；适合公网、多人、跨团队。服务仍然跑在当前访问地址，不会因为切模式搬到别的机器。</p>
            </div>
            <p class="tz-set-desc">可以直接用上面的开关切换，立即生效并只作用于当前实例；也可以用环境变量 <code>HOST_MODE=local</code> 或 <code>HOST_MODE=cloud</code> 固定默认值。云端模式需要 Supabase；本机和云端共用一份数据时，请只开一边编辑，避免整份快照互相覆盖。</p>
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
              <div><dt>应用</dt><dd>Arrow · 团队协作台</dd></div>
              <div><dt>版本</dt><dd>v1.0 · UI 1.2</dd></div>
              <div><dt>数据</dt><dd>云端 Postgres（未配置时落本机 db.json）</dd></div>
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

function modelField(name) {
  return settingsEl?.querySelector(`[data-tz-model-field="${name}"]`) ?? null;
}

function setModelStatus(text, tone = "") {
  const box = settingsEl?.querySelector("#tz-model-status");
  if (!box) return;
  box.hidden = !text;
  box.textContent = text;
  box.className = `tz-form-status ${tone}`.trim();
}

async function loadTeamModel() {
  const pick = settingsEl?.querySelector("#tz-team-model-pick");
  const trigger = pick?.querySelector(".model-trigger");
  const menu = pick?.querySelector("[data-tz-team-menu]");
  const hint = settingsEl?.querySelector("#tz-team-model-hint");
  if (!pick || !trigger) return;
  try {
    const data = await apiJson("/api/settings/team");
    const list = data.providers ?? [];
    if (!list.length) {
      trigger.disabled = true;
      trigger.innerHTML = `${modelMark({ label: "·" })}<span class="model-trigger-copy"><strong>还没有可用的 API 模型</strong><small>先在下面添加一个</small></span>${MODEL_CHEVRON}`;
      if (menu) menu.innerHTML = "";
      if (hint) hint.textContent = "先在下面「自定义模型」里加一个 OpenAI 兼容模型。";
      return;
    }
    const choices = [{ id: "", label: "不配置", note: "只用本机摘要，不消耗额度" }];
    for (const item of list) {
      choices.push({
        id: item.id,
        label: item.name || item.model,
        note: `${item.model}${item.hasKey ? "" : " · 缺 Key"}`,
      });
    }
    const current = data.providerId || "";
    const active = choices.find((choice) => choice.id === current) ?? choices[0];
    trigger.disabled = false;
    trigger.innerHTML = `${modelMark(active)}<span class="model-trigger-copy"><strong>${escHtml(active.label)}</strong><small>${escHtml(active.note ?? "")}</small></span>${MODEL_CHEVRON}`;
    if (menu) menu.innerHTML = modelMenuRows(choices, current, "data-tz-team-set");
    if (hint) hint.textContent = current ? `当前：${active.label}` : "当前未指定，将退回本机摘要。";
  } catch {
    if (hint) hint.textContent = "读不到团队模型设置。";
  }
}

async function saveTeamModel(providerId) {
  try {
    await apiJson("/api/settings/team", { method: "POST", body: JSON.stringify({ providerId }) });
    await loadTeamModel();
  } catch (error) {
    alert(`保存失败：${error.message}`);
  }
}

async function loadCustomModels() {
  const list = settingsEl?.querySelector("#tz-model-list");
  if (!list) return;
  list.innerHTML = '<p class="tz-set-desc">正在读取…</p>';
  try {
    const data = await apiJson("/api/settings/custom-models");
    modelCache = Array.isArray(data.items) ? data.items : [];
    if (!modelCache.length) {
      list.innerHTML = '<p class="tz-set-desc">还没有自定义模型。点「添加模型」接入一个 OpenAI 兼容接口。</p>';
      return;
    }
    list.innerHTML = modelCache
      .map((item) => `
        <div class="tz-model-item">
          <div class="tz-model-copy">
            <strong>${escHtml(item.name)}</strong>
            <small>${escHtml(item.model)} · ${escHtml(item.baseUrl)}</small>
          </div>
          <span class="tz-model-key">${item.hasKey ? escHtml(item.apiKeyMasked) : "无 Key"}</span>
          <div class="tz-model-actions">
            <button class="btn btn-ghost btn-sm" data-tz-model-edit="${escHtml(item.id)}">编辑</button>
            <button class="btn btn-ghost btn-sm" data-tz-model-del="${escHtml(item.id)}">删除</button>
          </div>
        </div>`)
      .join("");
  } catch (error) {
    list.innerHTML = `<p class="tz-set-desc">读取失败：${escHtml(error.message)}</p>`;
  }
}

function openModelForm(item = null) {
  if (!settingsEl) return;
  editingModelId = item?.id ?? null;
  const form = settingsEl.querySelector("#tz-model-form");
  const title = settingsEl.querySelector("#tz-model-form-title");
  if (!form || !title) return;
  title.textContent = item ? "编辑模型" : "添加模型";
  const setValue = (name, value) => {
    const field = modelField(name);
    if (field) field.value = value ?? "";
  };
  const provider = ["openai", "deepseek", "custom"].includes(item?.provider) ? item.provider : "custom";
  setValue("provider", provider);
  setValue("name", item?.name ?? "");
  setValue("baseUrl", item?.baseUrl ?? (provider === "openai" ? "https://api.openai.com/v1" : provider === "deepseek" ? "https://api.deepseek.com/v1" : ""));
  setValue("model", item?.model ?? "");
  setValue("inputLimit", item?.inputLimit ?? "");
  setValue("outputLimit", item?.outputLimit ?? "");
  const key = modelField("apiKey");
  if (key) {
    key.value = "";
    key.placeholder = item ? "已保存，留空不修改" : "输入你的 API Key";
  }
  settingsEl.querySelectorAll("[data-tz-adv]").forEach((checkbox) => {
    checkbox.checked = Boolean(item?.advanced?.[checkbox.dataset.tzAdv]);
  });
  setModelStatus("");
  form.hidden = false;
  form.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function readModelForm() {
  const value = (name) => modelField(name)?.value.trim() ?? "";
  const advanced = {};
  settingsEl.querySelectorAll("[data-tz-adv]").forEach((checkbox) => {
    advanced[checkbox.dataset.tzAdv] = checkbox.checked;
  });
  return {
    id: editingModelId || undefined,
    provider: value("provider") || "custom",
    name: value("name"),
    baseUrl: value("baseUrl"),
    apiKey: modelField("apiKey")?.value.trim() ?? "",
    model: value("model"),
    advanced,
    inputLimit: value("inputLimit"),
    outputLimit: value("outputLimit"),
  };
}

async function testCustomModel() {
  const body = readModelForm();
  if (!/^https?:\/\//i.test(body.baseUrl)) return setModelStatus("接口地址要以 http:// 或 https:// 开头", "bad");
  if (!body.model) return setModelStatus("先填模型名称", "bad");
  const button = settingsEl?.querySelector("[data-tz-model-test]");
  if (button) button.disabled = true;
  setModelStatus("正在测试连接…");
  try {
    const result = await apiJson("/api/settings/custom-models/test", {
      method: "POST",
      body: JSON.stringify({
        id: body.id,
        baseUrl: body.baseUrl,
        apiKey: body.apiKey,
        model: body.model,
      }),
    });
    if (result.ok) setModelStatus(`连接成功 · ${result.latency}ms`, "ok");
    else setModelStatus(`连接失败：${result.message}`, "bad");
  } catch (error) {
    setModelStatus(`连接失败：${error.message}`, "bad");
  } finally {
    if (button) button.disabled = false;
  }
}

async function saveCustomModel() {
  const body = readModelForm();
  if (!body.name) body.name = body.model || "自定义模型";
  if (!/^https?:\/\//i.test(body.baseUrl)) return setModelStatus("接口地址要以 http:// 或 https:// 开头", "bad");
  if (!body.model) return setModelStatus("先填模型名称", "bad");
  const button = settingsEl?.querySelector("[data-tz-model-save]");
  if (button) button.disabled = true;
  setModelStatus("正在保存…");
  try {
    await apiJson("/api/settings/custom-models", { method: "POST", body: JSON.stringify(body) });
    editingModelId = null;
    const form = settingsEl?.querySelector("#tz-model-form");
    if (form) form.hidden = true;
    setModelStatus("");
    await loadCustomModels();
  } catch (error) {
    setModelStatus(`保存失败：${error.message}`, "bad");
  } finally {
    if (button) button.disabled = false;
  }
}

async function deleteCustomModel(id) {
  if (!id) return;
  if (!window.confirm("删除这个模型？已接入它的 Agent 需要重新连接。")) return;
  try {
    await apiJson(`/api/settings/custom-models/${encodeURIComponent(id)}`, { method: "DELETE" });
    await loadCustomModels();
  } catch (error) {
    setModelStatus(`删除失败：${error.message}`, "bad");
  }
}

function setStorageStatus(text, tone = "") {
  const box = settingsEl?.querySelector("#tz-storage-status");
  if (!box) return;
  box.hidden = !text;
  box.textContent = text;
  box.className = `tz-form-status ${tone}`.trim();
}

async function loadStorage() {
  try {
    const data = await apiJson("/api/settings/storage");
    settingsEl.querySelector("#tz-cache-dir").textContent = data.cacheDir ?? "—";
    settingsEl.querySelector("#tz-workspace-dir").textContent = data.workspaceDir ?? "—";
    const input = settingsEl.querySelector("#tz-workspace-input");
    if (input) input.value = data.workspaceDir ?? "";
    if (data.disk) {
      const percent = Math.max(0, Math.min(100, (data.disk.used / data.disk.total) * 100));
      const used = settingsEl.querySelector("#tz-disk-used");
      if (used) used.style.width = `${percent.toFixed(1)}%`;
      const copy = settingsEl.querySelector("#tz-disk-copy");
      if (copy) copy.textContent = `已用 ${formatBytes(data.disk.used)} / 共 ${formatBytes(data.disk.total)} · 可用 ${formatBytes(data.disk.free)}`;
    }
    setStorageStatus("");
  } catch (error) {
    setStorageStatus(`读取存储信息失败：${error.message}`, "bad");
  }
}

async function loadHost() {
  const mode = settingsEl?.querySelector("#tz-host-mode");
  if (!mode) return;
  try {
    const data = await apiJson("/api/host");
    const cloud = data.mode === "cloud";
    mode.textContent = cloud ? "账号模式（需登录）" : "配对码模式（免登录）";
    const badge = settingsEl.querySelector("#tz-host-badge");
    if (badge) {
      badge.textContent = cloud ? "需登录" : "免登录";
      badge.dataset.mode = data.mode;
    }
    settingsEl.querySelector("#tz-host-detail").textContent = cloud
      ? "所有人用账号登录；服务跑在当前访问地址"
      : "凭配对码加入，不用注册；服务跑在当前访问地址";
    settingsEl.querySelector("#tz-host-storage").textContent = data.storage === "supabase" ? "云端 Postgres" : "本地 db.json";
    settingsEl.querySelector("#tz-host-auth").textContent = data.authRequired ? "必须登录" : "可不登录";
    settingsEl.querySelector("#tz-host-pairing").textContent = data.pairing ? "启用" : "停用";
    settingsEl.querySelector("#tz-host-origin").textContent = data.origin || "—";
    const box = settingsEl.querySelector("#tz-host-switch");
    const note = settingsEl.querySelector("#tz-host-switch-note");
    if (box) {
      box.dataset.mode = data.mode;
      box.dataset.disabled = data.canSwitch ? "0" : "1";
      box.querySelectorAll("[data-tz-host-set]").forEach((button) => {
        button.setAttribute("aria-pressed", String(button.dataset.tzHostSet === data.mode));
      });
    }
    if (note) {
      note.textContent = data.canSwitch
        ? cloud
          ? "切回本机后，局域网用配对码加入"
          : "切到云端后，所有人要登录"
        : "只有主机本人或最早注册的账号能切换";
    }
    const list = settingsEl.querySelector("#tz-host-lan-list");
    if (list) {
      const items = data.lanInterfaces ?? [];
      const pairNote = data.pairing ? `?join=${encodeURIComponent(data.pairCode ?? "")}` : "";
      if (!items.length) {
        list.innerHTML = `<p class="tz-set-desc">这台机器没有可用的局域网地址（可能没连网，或只连了 VPN）。</p>`;
      } else {
        list.innerHTML = items
          .map(
            (item) => `
          <div class="tz-lan-row">
            <div class="tz-lan-copy">
              <code class="mono">${escHtml(item.url)}</code>
              <small>${escHtml(item.name)} · ${escHtml(item.address)}</small>
            </div>
            <button class="btn btn-ghost btn-sm" type="button" data-tz-copy="${escHtml(item.url)}">复制</button>
          </div>`,
          )
          .join("");
      }
      if (pairNote) {
        list.insertAdjacentHTML(
          "beforeend",
          `<p class="tz-set-desc">配对码 <b>${escHtml(data.pairCode ?? "")}</b>，手机扫码或打开地址后输入即可。</p>`,
        );
      }
    }
    const status = settingsEl.querySelector("#tz-host-status");
    if (status) {
      const missingDb = cloud && data.storage === "file";
      status.hidden = !missingDb;
      status.className = "tz-form-status bad";
      status.textContent = missingDb
        ? "云端模式但还没配数据库：账号和数据在重启后会丢，请配置 SUPABASE_URL 与 SUPABASE_SERVICE_KEY。"
        : "";
    }
  } catch (error) {
    mode.textContent = "读取失败";
    settingsEl.querySelector("#tz-host-detail").textContent = error.message;
  }
}

async function setHostMode(next) {
  const box = settingsEl?.querySelector("#tz-host-switch");
  if (!box || box.dataset.disabled === "1" || box.dataset.busy === "1") return;
  if (box.dataset.mode === next) return;
  if (next === "cloud" && !confirm("切到账号模式后必须登录才能访问，确定切换？")) return;
  const localHost = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(location.hostname);
  if (next === "local" && !localHost && !confirm("当前不是本机地址，切到配对码模式会关闭登录，拿到配对码的人都能进，确定切换？")) return;
  box.dataset.busy = "1";
  try {
    await apiJson("/api/host/mode", { method: "POST", body: JSON.stringify({ mode: next }) });
    location.reload();
  } catch (error) {
    const status = settingsEl.querySelector("#tz-host-status");
    if (status) {
      status.hidden = false;
      status.className = "tz-form-status bad";
      status.textContent = error.message;
    }
    box.dataset.busy = "";
  }
}

async function openStorageDir(which) {
  try {
    await apiJson("/api/settings/storage/open", { method: "POST", body: JSON.stringify({ which }) });
  } catch (error) {
    setStorageStatus(`打不开目录：${error.message}`, "bad");
  }
}

async function saveWorkspacePath() {
  const input = settingsEl?.querySelector("#tz-workspace-input");
  const path = input?.value.trim() ?? "";
  if (!path) return setStorageStatus("先填一个目录", "bad");
  try {
    const data = await apiJson("/api/settings/storage/workspace", {
      method: "POST",
      body: JSON.stringify({ path }),
    });
    settingsEl.querySelector("#tz-workspace-dir").textContent = data.workspaceDir ?? path;
    setStorageStatus("已保存，新任务会写到这个目录", "ok");
    await loadStorage();
  } catch (error) {
    setStorageStatus(`更改失败：${error.message}`, "bad");
  }
}

let avatarImage = null;
let avatarZoom = 1;

async function loadAvatar() {
  try {
    const data = await apiJson("/api/me/avatar");
    paintAvatar(data.dataUrl || "");
  } catch {
    /* 拿不到就显示首字 */
  }
}

function paintAvatar(dataUrl) {
  const box = settingsEl?.querySelector("#tz-avatar-preview");
  if (!box) return;
  box.innerHTML = dataUrl ? `<img src="${dataUrl}" alt="" />` : "我";
}

function avatarStatus(text) {
  const node = settingsEl?.querySelector("#tz-avatar-status");
  if (node) node.textContent = text;
}

function pickAvatar() {
  settingsEl?.querySelector("#tz-avatar-file")?.click();
}

function drawAvatarPreview() {
  const box = settingsEl?.querySelector("#tz-avatar-preview");
  if (!avatarImage || !box) return;
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  const side = Math.min(avatarImage.width, avatarImage.height) / avatarZoom;
  const sx = (avatarImage.width - side) / 2;
  const sy = (avatarImage.height - side) / 2;
  ctx.drawImage(avatarImage, sx, sy, side, side, 0, 0, 128, 128);
  box.innerHTML = "";
  box.appendChild(canvas);
}

function onAvatarFile(file) {
  if (!file) return;
  if (!/^image\//.test(file.type)) return avatarStatus("请选一张图片");
  const image = new Image();
  image.onload = () => {
    avatarImage = image;
    avatarZoom = 1;
    const zoom = settingsEl.querySelector("#tz-avatar-zoom");
    if (zoom) zoom.value = "1";
    const wrap = settingsEl.querySelector("#tz-avatar-zoom-wrap");
    if (wrap) wrap.hidden = false;
    const save = settingsEl.querySelector("#tz-avatar-save");
    if (save) save.disabled = false;
    avatarStatus("拖动缩放，满意后点保存");
    drawAvatarPreview();
  };
  image.onerror = () => avatarStatus("这张图读不出来，换一张试试");
  image.src = URL.createObjectURL(file);
}

async function saveAvatar() {
  const canvas = settingsEl?.querySelector("#tz-avatar-preview canvas");
  if (!canvas) return;
  try {
    await apiJson("/api/me/avatar", {
      method: "POST",
      body: JSON.stringify({ dataUrl: canvas.toDataURL("image/png") }),
    });
    avatarStatus("已保存，各处会立刻换成新头像");
  } catch (error) {
    avatarStatus(`保存失败：${error.message}`);
  }
}

async function clearAvatar() {
  try {
    await apiJson("/api/me/avatar", { method: "POST", body: JSON.stringify({ clear: true }) });
    avatarImage = null;
    paintAvatar("");
    const wrap = settingsEl.querySelector("#tz-avatar-zoom-wrap");
    if (wrap) wrap.hidden = true;
    const save = settingsEl.querySelector("#tz-avatar-save");
    if (save) save.disabled = true;
    avatarStatus("已恢复成文字头像");
  } catch (error) {
    avatarStatus(`清除失败：${error.message}`);
  }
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
    const modelAdd = event.target.closest("[data-tz-model-add]");
    if (modelAdd) openModelForm();
    const modelEdit = event.target.closest("[data-tz-model-edit]");
    if (modelEdit) openModelForm(modelCache.find((item) => item.id === modelEdit.dataset.tzModelEdit) ?? null);
    const modelDelete = event.target.closest("[data-tz-model-del]");
    if (modelDelete) deleteCustomModel(modelDelete.dataset.tzModelDel);
    const keyToggle = event.target.closest("[data-tz-key-toggle]");
    if (keyToggle) {
      const input = settingsEl.querySelector('[data-tz-model-field="apiKey"]');
      if (input) {
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        keyToggle.textContent = show ? "🙈" : "👁";
      }
      return;
    }
    const modelTest = event.target.closest("[data-tz-model-test]");
    if (modelTest) testCustomModel();
    const modelSave = event.target.closest("[data-tz-model-save]");
    if (modelSave) saveCustomModel();
    const modelCancel = event.target.closest("[data-tz-model-cancel]");
    if (modelCancel) {
      editingModelId = null;
      const form = settingsEl.querySelector("#tz-model-form");
      if (form) form.hidden = true;
      setModelStatus("");
    }
    const openDir = event.target.closest("[data-tz-open]");
    if (openDir) openStorageDir(openDir.dataset.tzOpen);
    if (event.target.closest("[data-tz-avatar-pick]")) pickAvatar();
    if (event.target.closest("[data-tz-avatar-save]")) saveAvatar();
    if (event.target.closest("[data-tz-avatar-clear]")) clearAvatar();
    const addAgent = event.target.closest("[data-tz-agent-add]");
    if (addAgent) registerAgent(addAgent.dataset.tzAgentAdd, addAgent.dataset.tzAgentLabel, addAgent.dataset.tzAgentModel || "");
    const modelToggle = event.target.closest("[data-tz-model-toggle]");
    if (modelToggle) {
      const pick = modelToggle.closest("[data-tz-model-pick]");
      const menu = pick?.querySelector("[data-tz-model-menu]");
      const willOpen = Boolean(menu?.hidden);
      closeModelMenus();
      if (menu) menu.hidden = !willOpen;
      modelToggle.setAttribute("aria-expanded", String(willOpen));
      return;
    }
    const modelSet = event.target.closest("[data-tz-model-set]");
    if (modelSet) {
      const pick = modelSet.closest("[data-tz-model-pick]");
      if (!pick) return;
      applyPickChoice(pick, modelSet, modelSet.dataset.tzModelSet || "");
      closeModelMenus();
      changeAgentModel(pick);
      return;
    }
    const teamToggle = event.target.closest("[data-tz-team-toggle]");
    if (teamToggle) {
      const menu = settingsEl.querySelector("[data-tz-team-menu]");
      const willOpen = Boolean(menu?.hidden);
      closeModelMenus();
      if (menu) menu.hidden = !willOpen;
      teamToggle.setAttribute("aria-expanded", String(willOpen));
      return;
    }
    const teamSet = event.target.closest("[data-tz-team-set]");
    if (teamSet) {
      const pick = teamSet.closest("#tz-team-model-pick");
      if (!pick) return;
      const value = teamSet.dataset.tzTeamSet || "";
      applyPickChoice(pick, teamSet, value);
      closeModelMenus();
      saveTeamModel(value);
      return;
    }
    const hostSet = event.target.closest("[data-tz-host-set]");
    if (hostSet) setHostMode(hostSet.dataset.tzHostSet);
  });

  document.addEventListener("click", (event) => {
    if (!settingsEl || settingsEl.hidden) return;
    if (event.target.closest("[data-tz-model-pick], #tz-team-model-pick")) return;
    closeModelMenus();
  });

  settingsEl.addEventListener("input", (event) => {
    if (event.target.id !== "tz-avatar-zoom") return;
    avatarZoom = Number(event.target.value) || 1;
    drawAvatarPreview();
  });

  settingsEl.addEventListener("change", (event) => {
    if (event.target.id === "tz-avatar-file") {
      onAvatarFile(event.target.files?.[0] ?? null);
      return;
    }
    if (!event.target.matches('[data-tz-model-field="provider"]')) return;
    const presets = {
      openai: "https://api.openai.com/v1",
      deepseek: "https://api.deepseek.com/v1",
    };
    const base = modelField("baseUrl");
    if (base && presets[event.target.value]) base.value = presets[event.target.value];
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && settingsEl && !settingsEl.hidden) closeSettings();
  });

  const notifyState = readNotify();
  settingsEl.querySelectorAll("[data-tz-notify]").forEach((button) => {
    setSwitch(button, Boolean(notifyState[button.dataset.tzNotify]));
  });
  loadAvatar();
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
  if (id === "agent") {
    loadAgents();
    loadDetected();
  }
  if (id === "models") { loadCustomModels(); loadTeamModel(); }
  if (id === "storage") loadStorage();
  if (id === "host") loadHost();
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

async function loadDetected() {
  const box = settingsEl?.querySelector("#tz-agent-detect");
  if (!box) return;
  try {
    const [data, catalog] = await Promise.all([apiJson("/api/agents/detect"), apiJson("/api/models/catalog")]);
    const found = (data.agents ?? []).filter((item) => item.found);
    if (!found.length) {
      box.innerHTML = `<p class="tz-set-desc">这台电脑上没扫到常见的命令行 Agent（codex / claude / gemini / aider / cursor-agent）。装了之后重新点这一页即可。</p>`;
      return;
    }
    const catalogNote = catalog.note ? `<p class="tz-set-desc">${escHtml(catalog.note)}${catalog.updatedAt ? `（清单更新于 ${escHtml(catalog.updatedAt)}）` : ""}</p>` : "";
    box.innerHTML =
      catalogNote +
      found
        .map((item) => {
          const preset = catalog.agents?.[item.id]?.models ?? [];
          const current = item.savedModel || item.configuredModel || "";
          const choices = [{ id: "", label: "跟随默认", note: "用这个 CLI 自己的默认模型" }];
          for (const option of preset) {
            if (!option?.id || choices.some((choice) => choice.id === option.id)) continue;
            choices.push({ id: option.id, label: option.label || option.id, note: option.note || "" });
          }
          for (const extra of [item.configuredModel, item.savedModel]) {
            if (!extra || choices.some((choice) => choice.id === extra)) continue;
            choices.push({ id: extra, label: extra, note: item.savedModel === extra ? "本机 · 已保存" : "本机配置" });
          }
          const active = choices.find((choice) => choice.id === current) ?? choices[0];
          return `
      <div class="tz-agent-row">
        <span class="tz-agent-copy">
          <strong>${escHtml(item.label)}</strong>
          <small>${escHtml(item.version || "版本未知")} · ${escHtml(item.path)}</small>
          <small>${
            item.configuredModel
              ? `本机配置：${escHtml(item.configuredModel)}（读自 ${escHtml(item.modelSource || "配置")}）`
              : "本机配置：没读到，需手动指定"
          }</small>
        </span>
        <div class="tz-agent-actions">
          <div class="tz-model-pick" data-tz-model-pick data-agent-id="${escHtml(item.agentId || "")}" data-agent-name="${escHtml(item.savedName || item.label)}" data-instance="${escHtml(item.id)}">
            <button class="model-trigger tz-model-trigger" type="button" data-tz-model-toggle aria-haspopup="listbox" aria-expanded="false" title="给这个 Agent 指定模型">
              ${modelMark(active)}
              <span class="model-trigger-copy"><strong>${escHtml(active.label)}</strong><small>${escHtml(active.note ?? "")}</small></span>
              ${MODEL_CHEVRON}
            </button>
            <input type="hidden" class="tz-model-value" value="${escHtml(current)}" />
            <div class="model-menu tz-model-menu" data-tz-model-menu role="listbox" hidden>
              ${modelMenuRows(choices, current, "data-tz-model-set")}
            </div>
          </div>
          ${
            item.registered
              ? `<span class="tz-ok-tag">已接入</span>`
              : `<button class="btn btn-ghost btn-sm" type="button" data-tz-agent-add="${escHtml(item.id)}" data-tz-agent-label="${escHtml(item.label)}">接入</button>`
          }
        </div>
      </div>`;
        })
        .join("");
  } catch {
    box.innerHTML = `<p class="tz-set-desc">扫描失败：本机服务没响应。</p>`;
  }
}

async function registerAgent(instanceId, label) {
  const pick = settingsEl?.querySelector(`[data-tz-model-pick][data-instance="${instanceId}"]`);
  const model = pick?.querySelector(".tz-model-value")?.value || "";
  try {
    await apiJson("/api/settings/agents", {
      method: "POST",
      body: JSON.stringify({ name: label, instanceId, role: "本机 Agent", model }),
    });
    await loadDetected();
    await loadAgents();
  } catch (error) {
    alert(`接入失败：${error.message}`);
  }
}

async function changeAgentModel(pick) {
  const agentId = pick.dataset.agentId;
  if (!agentId) return; // 还没接入，等点「接入」时一起保存
  const model = pick.querySelector(".tz-model-value")?.value || "";
  try {
    await apiJson("/api/settings/agents", {
      method: "POST",
      body: JSON.stringify({
        id: agentId,
        name: pick.dataset.agentName,
        instanceId: pick.dataset.instance,
        model,
      }),
    });
  } catch (error) {
    alert(`改模型失败：${error.message}`);
    await loadDetected();
  }
}

let lastFocus = null;

function openSettings() {
  ensureSettingsModal();
  lastFocus = document.activeElement;
  const theme = localStorage.getItem(THEME_KEY) || "dark";
  const size = localStorage.getItem(SIZE_KEY) || "xlarge";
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
  const size = localStorage.getItem(SIZE_KEY) || "xlarge";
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
    const copy = event.target.closest("[data-tz-copy]");
    if (copy) {
      const text = copy.dataset.tzCopy ?? "";
      navigator.clipboard?.writeText(text).then(
        () => {
          copy.textContent = "已复制";
          setTimeout(() => {
            copy.textContent = "复制";
          }, 1200);
        },
        () => {
          copy.textContent = "复制失败";
        },
      );
      return;
    }
    // 存储路径「更改」用文档级委托：即使设置弹层被重建，也不会出现点了没反应。
    if (event.target.closest("[data-tz-workspace-save]")) {
      event.preventDefault();
      saveWorkspacePath();
    }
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

// 供 Agent 设置页的「去添加 API 模型」直接跳到模型页。
window.arrowOpenSettings = (tab = "appearance") => {
  openSettings();
  switchTab(tab);
};
