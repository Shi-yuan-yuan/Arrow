// 同舟 · 团队协作台 —— 前端
// 状态来自 /api/state，服务端改动通过 SSE 推过来，多个窗口自动同步。

const state = {
  data: null,
  activeId: null, // null = 首页（新建项目）
  view: "activity", // 协作群 / 团队群 / 成员动态 / 计划 / 任务 / 与我相关 / 资产
  guideOpen: true,
  railTab: "steps",
  railCollapsed: false,
  filter: "all",
  draft: "",
  teamDraft: "",
  homeDraft: "",
  planDraft: "",
  announcementDraft: "",
  picks: {},
  stickBottom: true,
  resetScroll: false,
  seen: new Set(),
  loginPoll: null,
  execPoll: null,
  agentSettings: null,
  editingAgentId: null,
  targetAgent: "", // "" = 自动（主 Agent），否则是项目内助手 id
  handoffDraft: null,
  handoffTo: "",
  annOpen: false, // 公告编辑器默认收起，点「发布公告」才展开
  identityOpen: false, // 侧栏底部的身份卡
  events: null, // EventSource 实例，重新登录时先关掉旧的
  seenSent: 0, // 上次上报「看过了」的时间，避免反复请求
};

const $ = (sel, root = document) => root.querySelector(sel);

const el = {
  sidebar: $("#sidebar"),
  topbar: $("#topbar"),
  main: $("#stage"),
  rail: $("#rail"),
  modal: $("#modal"),
  modalTitle: $("#modalTitle"),
  modalBody: $("#modalBody"),
  toast: $("#toast"),
};

/* ---------- 工具 ---------- */

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

const ico = (name, cls = "") => `<svg class="ico ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

function initial(name) {
  const text = String(name ?? "").trim();
  if (!text) return "?";
  return text.length <= 2 ? text : text.slice(0, 1);
}

function avatar(name, color = "#1c1c20", cls = "") {
  const src = state.data?.avatars?.[name];
  if (src) return `<span class="avatar ${cls} has-img"><img src="${src}" alt="" /></span>`;
  return `<span class="avatar ${cls}" style="background:${color}">${esc(initial(name))}</span>`;
}

function timeLabel(ts) {
  const date = new Date(ts);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`;
}

function toast(text) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.toast.hidden = true), 2400);
}

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      headers: { "Content-Type": "application/json" },
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    // fetch 直接抛错只可能是连不上（服务没起、网址不对、断网），别把 "Failed to fetch" 甩给用户。
    throw new Error(`连不上服务（${location.origin}）：确认这个地址对应的服务在运行，再刷新一次。`);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "操作没成功");
  return payload;
}

// 轻量正文：支持 **加粗**、段落和 - 列表混排
function prose(text) {
  const bold = (line) => esc(line).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  const lines = String(text ?? '').split('\n');
  let html = '';
  let para = [];
  let bullets = [];
  const flushPara = () => {
    if (!para.length) return;
    html += '<p>' + para.map(bold).join('<br />') + '</p>';
    para = [];
  };
  const flushBullets = () => {
    if (!bullets.length) return;
    html += '<ul>' + bullets.map((item) => '<li>' + bold(item) + '</li>').join('') + '</ul>';
    bullets = [];
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flushPara();
      flushBullets();
      continue;
    }
    if (/^[-·]\s*/.test(line)) {
      flushPara();
      bullets.push(line.replace(/^[-·]\s*/, ''));
    } else {
      flushBullets();
      para.push(line);
    }
  }
  flushPara();
  flushBullets();
  return html;
}

/* ---------- 数据 ---------- */

let lastStateRaw = "";

async function loadState() {
  const active = document.activeElement?.id;
  const typing = active === "composer" || active === "homeInput";
  const data = await api("/api/state");
  // 内容没变就不重绘：轮询和 SSE 都可能很频繁，整页 innerHTML 重写一次很贵。
  const raw = JSON.stringify(data);
  const changed = raw !== lastStateRaw;
  lastStateRaw = raw;
  state.data = data;
  if (state.activeId && !data.projects.some((p) => p.id === state.activeId)) state.activeId = null;
  if (changed) render();
  syncAuthGate();
  // 局域网里没认过身份的访问，先请他用配对码加入，不要默认成「我」。
  if (data.needsJoin && $("#joinGate")?.hidden) openJoinGate(joinCodeFromUrl());
  if (changed && typing) {
    const box = active === "homeInput" ? $("#homeInput") : $("#composer");
    if (box) {
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }
  }
}

// 成员和 Agent 可能同名（比如把同一个人既登记成成员又接成 Agent），按名字去重，成员优先。
function uniquePeople(p) {
  const out = [];
  const seen = new Set();
  for (const [list, kind] of [[p?.members ?? [], "human"], [p?.assistants ?? [], "agent"]]) {
    for (const item of list) {
      const name = String(item.name ?? "").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({ ...item, kind });
    }
  }
  return out;
}

function project() {
  return state.data?.projects.find((p) => p.id === state.activeId) ?? null;
}

function openQuestions(p) {
  return (p?.messages ?? []).filter((m) => m.kind === "question" && !m.answer);
}

function projectStatus(p) {
  const pending = openQuestions(p).length;
  if (pending) return { text: "等你选", cls: "amber" };
  if (p.tasks.some((t) => t.state === "running")) return { text: "进行中", cls: "" };
  if (p.tasks.length && p.tasks.every((t) => t.state === "done")) return { text: "已完成", cls: "green" };
  return { text: p.assistants.length ? "待开工" : "没有助手", cls: "" };
}

/* ---------- 左栏 ---------- */

function renderSidebar() {
  const projects = state.data?.projects ?? [];
  const pendingTotal = projects.reduce((sum, p) => sum + openQuestions(p).length, 0);
  const list = state.filter === "pending" ? projects.filter((p) => openQuestions(p).length) : projects;

  el.sidebar.innerHTML = `
    <div class="brand">
      <div class="brand-mark">A</div>
      <strong>Arrow</strong>
      <span>团队协作台</span>
    </div>

    <button class="btn btn-dark btn-block" data-action="home">${ico("plus")}新建项目</button>

    <div class="side-nav">
      <button class="nav-item ${state.filter === "pending" ? "on" : ""}" data-filter="pending">
        ${ico("question")}需要你处理${pendingTotal ? `<span class="count">${pendingTotal}</span>` : ""}
      </button>
      <button class="nav-item ${state.filter === "all" ? "on" : ""}" data-filter="all">${ico("folder")}全部项目</button>
    </div>

    <div class="side-section"><span>${state.filter === "pending" ? "等你处理的" : "最近"}</span><span>${list.length}</span></div>

    <div class="side-list">
      ${
        list.length
          ? list
              .map((p) => {
                const status = projectStatus(p);
                const latest = p.messages[p.messages.length - 1];
                return `
                  <button class="proj ${p.id === state.activeId ? "on" : ""}" data-project="${p.id}">
                    <div class="row">
                      <span class="name">${esc(p.name)}</span>
                      <span class="time">${latest ? timeLabel(latest.at) : ""}</span>
                    </div>
                    <div class="sub">
                      <span class="chip ${status.cls}">${status.text}</span>
                      <span>${p.tasks.filter((t) => t.state === "done").length}/${p.tasks.length} 项</span>
                    </div>
                  </button>`;
              })
              .join("")
          : `<div class="empty" style="padding:20px 8px"><p>没有要你处理的事。</p></div>`
      }
    </div>

    <div class="side-foot">
      <button class="me-card" data-action="identity" aria-expanded="${state.identityOpen ? "true" : "false"}" title="看看谁连在这台工作区上">
        ${avatar(state.data?.me?.name ?? "我", "#1c1c20")}
        <span class="me">
          <strong>${esc(state.data?.me?.name ?? "我")}</strong>
          <span>${state.data?.online ?? 1} 人在线 · ${esc(state.data?.net?.machine ?? "本机")}</span>
        </span>
      </button>
      <button class="icon-btn" data-action="reset" title="恢复示例数据">${ico("refresh")}</button>
      ${identityPopHtml()}
    </div>`;
}

// 身份卡：贴着左下角弹出来，点别处就收起来。
function identityPopHtml() {
  if (!state.identityOpen) return "";
  const devices = state.data?.devices ?? [];
  const net = state.data?.net ?? {};
  const me = state.data?.me?.name ?? "我";
  const rows = devices.length
    ? devices
        .map(
          (d) => `
        <div class="ip-dev">
          <span class="ip-dot on"></span>
          <span class="ip-name">${esc(d.name)}${d.name === me && me !== "我" ? '<em>（我）</em>' : ""}</span>
          <span class="ip-meta">${esc(d.machine || "本机")} · ${esc(d.ip || "局域网")}</span>
        </div>`,
        )
        .join("")
    : `<div class="ip-empty">还没有其他设备连上来</div>`;
  const urls = net.urls ?? [];
  return `
    <div class="identity-pop" id="identityPop" role="dialog" aria-label="身份与在线设备">
      <div class="ip-head"><strong>${esc(me)}</strong><span class="chip ok">在线</span></div>
      <div class="ip-sec">在线设备</div>
      <div class="ip-list">${rows}</div>
      <div class="ip-sec">这台工作区</div>
      <div class="ip-line">${esc(net.machine ?? "本机")} · 端口 ${esc(net.port ?? "")}</div>
      ${urls.length ? urls.map((u) => `<div class="ip-line mono">${esc(u)}</div>`).join("") : `<div class="ip-line">只在本机可访问</div>`}
      <div class="ip-actions">
        ${state.data?.host?.pairing === false ? "" : `<button class="btn btn-ghost btn-sm" data-action="invite">邀请同事</button>`}
        ${state.data?.auth?.account ? `<button class="btn btn-ghost btn-sm" data-action="logout">退出登录</button>` : ""}
        <button class="btn btn-ghost btn-sm" data-action="identity-close">收起</button>
      </div>
    </div>`;
}

/* ---------- 中栏：顶栏 ---------- */

const VIEWS = [
  { id: "collab", label: "协作群", icon: "spark" },
  { id: "team", label: "团队群", icon: "chat" },
  { id: "activity", label: "成员动态", icon: "users" },
  { id: "plan", label: "计划", icon: "calendar" },
  { id: "tasks", label: "任务", icon: "task" },
  { id: "related", label: "与我相关", icon: "target" },
  { id: "assets", label: "资产", icon: "folder" },
];

function myTasks(p) {
  const me = state.data?.me?.name ?? "我";
  return (p?.tasks ?? []).filter((task) => task.owner === me && task.state !== "done");
}

function myPlan(p) {
  const me = state.data?.me?.name ?? "我";
  return (p?.plan ?? []).filter((item) => item.owner === me && item.state !== "done");
}

function mentionedMessages(p) {
  const me = state.data?.me?.name ?? "我";
  return (p?.messages ?? []).filter((m) => {
    if (m.role === "system") return false;
    if ((m.mentions ?? []).some((mention) => mention.name === me)) return true;
    return new RegExp(`@${me}(?![\\w\\u4e00-\\u9fa5])`).test(String(m.text ?? ""));
  });
}

function renderTopbar() {
  const p = project();
  if (!p) {
    el.topbar.hidden = true;
    el.topbar.innerHTML = "";
    return;
  }
  el.topbar.hidden = false;
  const status = projectStatus(p);
  const relatedCount = myTasks(p).length + myPlan(p).length + (p.mentionUnread ?? 0);
  el.topbar.innerHTML = `
    <div class="head-row">
      <div class="crumb">
        <button data-action="home">项目</button>
        <span>/</span>
        <strong>${esc(p.name)}</strong>
        <span class="chip ${status.cls}">${status.text}</span>
      </div>
      <div class="head-actions">
        <button class="icon-btn" data-action="settings-agents" title="Agent 设置" aria-label="Agent 设置">${ico("settings")}</button>
        <button class="icon-btn" data-action="toggle-theme" title="切换深浅色" aria-label="切换深浅色">${ico("theme")}</button>
        ${state.railCollapsed ? `<button class="icon-btn" data-action="toggle-rail" title="展开项目配置" aria-label="展开项目配置">${ico("panel")}</button>` : ""}
        <button class="btn btn-dark btn-sm" data-action="add-assistant">${ico("plus", "ico-sm")}接入 Agent</button>
        ${state.data?.host?.pairing === false ? "" : `<button class="btn btn-ghost btn-sm" data-action="invite">${ico("invite", "ico-sm")}邀请成员</button>`}
      </div>
    </div>
    <nav class="view-tabs">
      ${VIEWS.map((view) => {
        const badge = view.id === "related" && relatedCount ? `<span class="tab-count">${relatedCount}</span>` : "";
        return `<button class="${state.view === view.id ? "on" : ""}" data-view="${view.id}">${ico(view.icon, "ico-sm")}${view.label}${badge}</button>`;
      }).join("")}
    </nav>`;
}

/* ---------- 中栏：消息 ---------- */

function formatMentions(text) {
  return esc(text).replace(/@([^\s@，。；：、,.!?]{1,20})/g, '<span class="at-chip">@$1</span>');
}

function assistantMeta(message, p) {
  const team = state.data?.teamAssistant;
  const assistant =
    p.assistants.find((a) => a.name === message.author) ??
    (message.platform || message.author === team?.name ? team : null);
  return `
    <div class="a-meta">
      ${avatar(message.author, assistant?.color ?? "#1c1c20", "avatar-xs")}
      <strong>${esc(message.author)}</strong>
      ${message.platform ? '<i class="platform-tag">平台</i>' : `<span class="role">${esc(assistant?.role ?? "助手")}</span>`}
      ${message.meta ? `<span class="sep">·</span><span>${esc(message.meta)}</span>` : ""}
      ${message.dispatchedBy ? `<span class="relay-tag">${esc(message.dispatchedBy)} 派发</span>` : ""}
      <span class="sep">·</span><span>${timeLabel(message.at)}</span>
    </div>`;
}

function loginCard(message) {
  return `
    <div class="card ask">
      <div class="card-head">
        <span class="pill-amber"><i></i>要先登录</span>
        <span class="ask-title">${esc(message.name ?? "助手")}</span>
      </div>
      <p class="ask-text">${esc(message.text)}</p>
      <p class="ask-cons">登录一次就行，之后都在这里直接干活。</p>
      <button class="btn btn-dark" data-action="login-help" data-id="${esc(message.instanceId ?? "")}">在这里登录</button>
    </div>`;
}

function askCard(message) {
  const answered = Boolean(message.answer);
  const cancelled = Boolean(message.answer?.cancelled);
  // 不再默认预选推荐项：没有明确推荐的就不选，避免「没点选项就按这个」误拒。
  // 只有 agent 自己标了 recommend 的才预选。
  const picked = state.picks[message.id] ?? message.options?.find((o) => o.recommend)?.id ?? null;
  const pickedOption = (message.options ?? []).find((o) => o.id === picked);
  // ACP 权限请求必须选一个，没选就不让提交——否则会把「空选择」当成拒绝发给助手。
  const isPermission = Boolean(message.acpRequestId);
  // 没有选项时不要逼用户「选一个」——只保留自定义回话。
  const hasOptions = (message.options ?? []).length > 0;
  const canConfirm = !isPermission || (hasOptions && Boolean(picked));

  const options = (message.options ?? [])
    .map(
      (option) => `
      <button class="opt ${option.id === picked ? "picked" : ""}" data-action="pick" data-message="${message.id}" data-option="${option.id}" ${answered ? "disabled" : ""}>
        <span class="radio"></span>
        <span class="letter">${esc(option.letter ?? "")}</span>
        <span class="label">${esc(option.label)}</span>
        <span class="detail">${option.detail ? "（" + esc(option.detail) + "）" : ""}</span>
        ${option.recommend ? '<span class="rec">推荐</span>' : ""}
      </button>`,
    )
    .join("");

  return `
    <div class="card ask ${answered ? "done" : ""}">
      <div class="card-head">
        ${
          answered
            ? cancelled
              ? '<span class="chip">已停止</span>'
              : '<span class="chip green">已拍板</span>'
            : '<span class="pill-amber"><i></i>需要你拍板</span>'
        }
        <span class="ask-title">${esc(message.title ?? "")}</span>
      </div>
      <p class="ask-text">${esc(message.text)}</p>
      ${message.effects ? `<p class="ask-effects">${esc(message.effects)}</p>` : ""}
      ${message.consequence ? `<p class="ask-cons">${esc(message.consequence)}</p>` : ""}
      ${answered || !hasOptions ? "" : `<div class="opts">${options}</div>`}
      ${answered ? "" : `
        <details class="ask-custom">
          <summary>自定义回话</summary>
          <textarea id="custom-${message.id}" rows="2" placeholder="直接说你想让它怎么做，比如「别改文件，只给我命令」"></textarea>
          <button class="btn btn-ghost btn-sm" data-action="custom-send" data-message="${message.id}">发送自定义回话</button>
        </details>`}
      ${answered ? "" : message.reason ? `<p class="reason">分析理由：${esc(message.reason.replace(/^推荐\s*[A-Z]：/, ""))}</p>` : ""}
      ${
        answered
          ? cancelled
            ? `<div class="picked-line">这一步已经停止，这个选择不用再管了。</div>`
            : `<div class="picked-line">${ico("check", "ico-sm")}你选了「<b>${esc(message.answer.label)}</b>」，后面的步骤都按它做。</div>`
          : !hasOptions
            ? `<p class="hint">助手这次没给可选方案。直接在下面「自定义回话」里说你想怎么做。</p>`
            : `
            <p class="decide">${pickedOption ? `按 ${esc(pickedOption.letter)} 回复助手` : "先在上面选一个"}</p>
            <button class="btn btn-dark" data-action="confirm" data-message="${message.id}" data-option="${picked ?? ""}" ${canConfirm ? "" : "disabled"}>就按这个</button>
            <p class="hint">${isPermission ? "选一个选项，或在下面「自定义回话」里告诉它该怎么做（会中止这次操作并按你的话重发）。" : "也可以直接在下面回一句，比如「选 B」，或用「自定义回话」。"}</p>`
      }
      ${message.command ? `
        <details class="ask-raw">
          <summary>看原始命令</summary>
          <pre>${esc(message.command)}</pre>
        </details>` : ""}
    </div>`;
}

function runCard(message) {
  const stopped = Boolean(message.stopped);
  const lines = (message.lines ?? [])
    .map((line) => {
      const space = line.indexOf(" ");
      if (space > 0 && line.slice(0, space).length <= 3) {
        return `<span><b>${esc(line.slice(0, space))}</b>${esc(line.slice(space + 1))}</span>`;
      }
      return `<span>${esc(line)}</span>`;
    })
    .join("");

  return `
    <div class="card">
      <div class="card-head">
        ${stopped ? '<span class="chip">已停止</span>' : '<span class="spinner"></span>'}
        <span>${esc(message.title)}</span>
        <span class="meta">· ${stopped ? "已停止" : "进行中"}</span>
      </div>
      <div class="card-lines">${lines}</div>
      <div class="card-actions">
        <button class="btn btn-ghost btn-sm" data-action="logs" data-message="${message.id}">看日志</button>
        ${stopped ? "" : `<button class="btn btn-ghost btn-sm" data-action="stop" data-message="${message.id}">停止运行</button>`}
      </div>
    </div>`;
}

function resultCard(message) {
  const files = (message.files ?? [])
    .map((name) => `<span class="file-chip">${ico("file", "ico-sm")}${esc(name)}</span>`)
    .join("");

  return `
    <div class="card">
      <div class="card-head">
        <span class="check-dot">${ico("check")}</span>
        <span>${esc(message.title)}</span>
        <span class="meta">· ${message.reverted ? "已撤销" : "完成"} · ${esc(message.minutes ?? "")}</span>
      </div>
      <div class="card-body">${esc(message.text)}</div>
      ${files ? `<div class="file-chips">${files}</div>` : ""}
      ${
        message.reverted
          ? ""
          : `<div class="card-actions">
              <button class="btn btn-ghost btn-sm" data-action="compare">看对比</button>
              <button class="btn btn-ghost btn-sm" data-action="revert" data-message="${message.id}">撤销</button>
            </div>`
      }
    </div>`;
}

function messageHtml(message, p) {
  const fresh = state.seen.has(message.id) ? "" : " fresh";
  state.seen.add(message.id);

  if (message.kind === "login") {
    return `<div class="msg assistant${fresh}">${loginCard(message)}</div>`;
  }

  if (message.role === "system") {
    return `<div class="msg system${fresh}">${esc(message.text)}</div>`;
  }

  if (message.role === "human") {
    const me = state.data?.me?.name ?? "我";
    if (message.author === me) {
      return `<div class="msg own${fresh}"><span class="time">${timeLabel(message.at)}</span><div class="bubble">${formatMentions(message.text)}</div></div>`;
    }
    const member = p.members.find((m) => m.name === message.author);
    return `
      <div class="msg other${fresh}">
        <div class="who">${avatar(message.author, member?.color ?? "#5b5b63", "avatar-xs")}<strong>${esc(message.author)}</strong><span>${esc(member?.role ?? "")}</span><span>${timeLabel(message.at)}</span></div>
        <div class="bubble">${formatMentions(message.text)}</div>
      </div>`;
  }

  let body = `<div class="prose">${prose(message.text)}</div>`;
  if (message.kind === "question") body = askCard(message);
  else if (message.kind === "run") body = runCard(message);
  else if (message.kind === "result") body = resultCard(message);

  const others = p.assistants.filter((a) => a.name !== message.author);
  const relay = state.view === "collab" && message.kind === "result" && others.length
    ? `<div class="relay">
        <button class="relay-btn" data-action="handoff" data-message="${message.id}" data-from="${esc(message.author)}" data-mode="handoff">${ico("send", "ico-sm")}交给别人接着做</button>
        <button class="relay-btn" data-action="handoff" data-message="${message.id}" data-from="${esc(message.author)}" data-mode="review">${ico("check", "ico-sm")}请人复核</button>
      </div>`
    : "";

  return `<div class="msg assistant${fresh}">${assistantMeta(message, p)}${body}${relay}</div>`;
}

function typingHtml(p) {
  if (!p.typing) return "";
  const team = state.data?.teamAssistant;
  const typingTeam = p.typing.author === team?.name;
  if (state.view === "team" ? !typingTeam : typingTeam) return "";
  const assistant = p.assistants.find((a) => a.name === p.typing.author) ?? (typingTeam ? team : null);
  return `
    <div class="msg assistant">
      <div class="a-meta">
        ${avatar(p.typing.author, assistant?.color ?? "#1c1c20", "avatar-xs")}
        <strong>${esc(p.typing.author)}</strong>
        <span class="sep">·</span><span>正在想…</span>
      </div>
      <div class="typing"><i></i><i></i><i></i></div>
    </div>`;
}

function emptyChatHtml(p) {
  if (!p.assistants.length) {
    return `
      <div class="empty">
        <div class="art">${ico("spark", "ico-lg")}</div>
        <div class="big">协作群还没有 Agent</div>
        <p>接一位进来，它就会在这里接活。你可以在上面输入 @ 指定谁做，也可以直接说一句交给主 Agent。</p>
        <button class="btn btn-dark btn-sm" data-action="add-assistant">${ico("plus", "ico-sm")}接入 Agent</button>
      </div>`;
  }
  return `
    <div class="empty">
      <div class="art">${ico("pen", "ico-lg")}</div>
      <div class="big">协作群还很安静</div>
      <p>说一句就行，比如「把资料过一遍」，或输入 @ 点名某位 Agent。遇到要拿主意的事，它会列选项等你拍板。</p>
    </div>`;
}

const QUICK = ["把资料过一遍", "拆一下要做的事", "先给我一个提纲"];

function guideHtml() {
  if (!state.guideOpen) {
    return `<div class="guide-collapsed"><span>项目使用说明</span><button data-action="toggle-guide">展开</button></div>`;
  }
  return `
    <div class="guide-card">
      <div class="guide-top">
        ${avatar("Arrow", "#2f6f5e", "avatar-xs")}
        <strong>Arrow</strong>
        <span>刚刚</span>
        <button data-action="toggle-guide">收起</button>
      </div>
      <div class="guide-body">
        <strong>这里是团队和 Agent 一起做事的地方</strong>
        <p>每个页签管一件事，别混着用：</p>
        <ul>
          <li><b>协作群</b>：和 Agent 干活的地方。输入 @ 指定谁接，不写 @ 由主 Agent 兜底。</li>
          <li><b>团队群</b>：只给真人沟通。需要总结讨论、研读资料时，@团队助手。</li>
          <li><b>成员动态</b>：公告 + 谁在干活 + 每个人的任务进度。</li>
          <li><b>计划</b>给自己列；<b>任务</b>派给别人；<b>与我相关</b>是 @ 你的消息和手上的事。</li>
        </ul>
      </div>
    </div>`;
}

function scrollSnapshot() {
  const list = $("#messages");
  if (!list) return { prevTop: 0, wasAtBottom: true, hadList: false };
  return {
    prevTop: list.scrollTop,
    wasAtBottom: list.scrollHeight - list.scrollTop - list.clientHeight < 48,
    hadList: true,
  };
}

function messageStream(messages, p) {
  if (!messages.length) return "";
  return messages.map((m) => `<div class="msg-anchor" id="msg-${m.id}">${messageHtml(m, p)}</div>`).join("");
}

function renderCollab() {
  const p = project();
  const snap = scrollSnapshot();
  const reset = state.resetScroll;
  state.resetScroll = false;
  const prevTop = reset ? 0 : snap.prevTop;
  const wasAtBottom = reset ? true : snap.wasAtBottom;
  if (snap.hadList && !reset) state.stickBottom = wasAtBottom;

  const messages = p.messages.filter((m) => m.channel === "collab");
  const pending = openQuestions(p);
  const lastIsHuman = messages.length && messages[messages.length - 1].role === "human";
  const showQuick = p.assistants.length && (!messages.length || lastIsHuman);
  const dispatchTarget = p.assistants.find((a) => a.id === state.targetAgent) ?? null;

  el.main.innerHTML = `
    <div class="chat">
      <div class="channel-bar">
        <div class="channel-who">
          <strong>协作群</strong>
          <span>${p.assistants.length ? `${p.assistants.length} 位 Agent 在群里` : "还没有 Agent"}</span>
        </div>
        <span class="channel-hint">${ico("info", "ico-sm")}输入 @ 指定谁接；不写 @ 时由主 Agent 兜底</span>
      </div>
      <div class="messages" id="messages">
        ${state.guideOpen ? guideHtml() : ""}
        ${messages.length ? messageStream(messages, p) : emptyChatHtml(p)}
        ${typingHtml(p)}
      </div>
      <div class="composer-wrap">
        ${
          pending.length
            ? `<div class="wait-chip"><button data-action="goto-question" data-message="${pending[0].id}">${ico("question", "ico-sm")}${pending.length} 件等你：上去点「就按这个」↓</button></div>`
            : ""
        }
        ${
          showQuick
            ? `<div class="quick">${QUICK.map((text) => `<button data-action="quick" data-text="${esc(text)}">${esc(text)}</button>`).join("")}</div>`
            : ""
        }
        <button class="jump-latest" data-action="jump-latest" hidden>回到最新 ↓</button>
        <div class="composer">
          <textarea id="composer" rows="2" placeholder="交代一件事，或用 @ 指定谁来做"></textarea>
          <div class="tools">
            <button class="tool dispatch ${dispatchTarget ? "on" : ""}" data-action="pick-target" title="不写 @ 时由谁接">${ico("users", "ico-sm")}派给：${esc(dispatchTarget?.name ?? "自动")}</button>
            <button class="tool" data-action="add-file">${ico("upload", "ico-sm")}上传资料</button>
            <button class="tool" data-action="config" data-section="skills">${ico("spark", "ico-sm")}调用技能</button>
            <button class="tool ${p.askBeforeRun === false ? "" : "on"}" data-action="toggle-ask">${ico("question", "ico-sm")}跑前先问：${p.askBeforeRun === false ? "关" : "开"}</button>
            <button class="send" data-action="send" title="发送">${ico("send")}</button>
          </div>
        </div>
      </div>
    </div>`;

  bindComposer("#composer", "draft", send, "collab");
  settleMessages(prevTop, wasAtBottom);
}

function teamIntroHtml(team) {
  return `
    <div class="team-intro">
      <div class="team-intro-head">
        ${avatar(team.name, team.color ?? "#2f6f5e", "avatar-sm")}
        <div>
          <strong>${esc(team.name)}</strong>
          <span>平台级 · 谁都可以 @ 它</span>
        </div>
      </div>
      <p>它不接项目里的活，只帮团队看东西：总结之前的讨论、给出建议、把文档整理分类、研读资料内容。</p>
      <div class="team-intro-actions">
        <button class="mini-chip" data-action="team-ask" data-text="@${esc(team.name)} 帮我总结一下团队群最近的讨论">总结最近的讨论</button>
        <button class="mini-chip" data-action="team-ask" data-text="@${esc(team.name)} 把资料区的文档按主题整理分类">整理资料</button>
        <button class="mini-chip" data-action="team-ask" data-text="@${esc(team.name)} 帮我研读一下资料区最近的文档，说说重点">研读文档</button>
      </div>
    </div>`;
}

function renderTeam() {
  const p = project();
  const snap = scrollSnapshot();
  const reset = state.resetScroll;
  state.resetScroll = false;
  const prevTop = reset ? 0 : snap.prevTop;
  const wasAtBottom = reset ? true : snap.wasAtBottom;
  if (snap.hadList && !reset) state.stickBottom = wasAtBottom;

  const team = state.data?.teamAssistant ?? { name: "团队助手", role: "总结讨论", color: "#2f6f5e" };
  const messages = p.messages.filter((m) => m.channel === "team" && m.role !== "system");
  const empty = `
    <div class="empty">
      <div class="art">${ico("chat", "ico-lg")}</div>
      <div class="big">团队群还没有人说话</div>
      <p>这里是成员之间沟通的地方，只有真人和团队助手。项目里的 Agent 不在这里接活——要派活去协作群，或用 @ 叫它们。</p>
    </div>`;

  el.main.innerHTML = `
    <div class="chat">
      <div class="channel-bar">
        <div class="channel-who">
          <strong>团队群</strong>
          <span>${p.members.length} 位成员 · 只给真人沟通</span>
        </div>
        <span class="channel-hint">${ico("info", "ico-sm")}这里不派活；@ 团队成员或 @团队助手</span>
      </div>
      ${teamIntroHtml(team)}
      <div class="messages" id="messages">
        ${messages.length ? messageStream(messages, p) : empty}
        ${typingHtml(p)}
      </div>
      <div class="composer-wrap">
        <button class="jump-latest" data-action="jump-latest" hidden>回到最新 ↓</button>
        <div class="composer">
          <textarea id="composer" rows="2" placeholder="和团队说点什么。输入 @ 可以叫人，也可以 @团队助手"></textarea>
          <div class="tools">
            <span class="composer-note">${ico("chat", "ico-sm")}团队群只聊天，不跑 Agent 任务</span>
            <button class="send" data-action="send" title="发送">${ico("send")}</button>
          </div>
        </div>
      </div>
    </div>`;

  bindComposer("#composer", "teamDraft", send, "team");
  settleMessages(prevTop, wasAtBottom);
}

function mentionTargets(mode) {
  const p = project();
  if (!p) return [];
  const me = state.data?.me?.name ?? "我";
  const humans = (p.members ?? [])
    .filter((m) => m.name !== me)
    .map((m) => ({ ...m, kind: "human" }));
  if (mode === "team") {
    const team = state.data?.teamAssistant;
    return team ? [...humans, { ...team, kind: "agent" }] : humans;
  }
  return [...humans, ...(p.assistants ?? []).map((a) => ({ ...a, kind: "agent" }))];
}

function bindComposer(selector, draftKey, onSend, mode = "collab") {
  const box = $(selector);
  if (!box) return;
  box.value = state[draftKey];
  autoGrow(box);
  const sendBtn = box.parentElement.querySelector(".send");
  const sync = () => {
    state[draftKey] = box.value;
    autoGrow(box);
    sendBtn?.classList.toggle("ready", box.value.trim().length > 0);
  };
  sync();

  // @ 补全：输入 @ 后弹出候选（人 + Agent），锚在输入框上方，点外部/Esc 关闭。
  const wrap = box.closest(".composer");
  let menu = wrap?.querySelector(".mention-pop") ?? null;
  if (wrap && !menu) {
    menu = document.createElement("div");
    menu.className = "mention-pop";
    menu.setAttribute("role", "listbox");
    menu.setAttribute("aria-label", "选择要 @ 的人或 Agent");
    wrap.appendChild(menu);
  }
  let ctx = null;
  let items = [];
  let cursor = 0;

  const closeMenu = () => {
    if (!menu) return;
    menu.classList.remove("open");
    menu.innerHTML = "";
    items = [];
    cursor = 0;
    ctx = null;
  };

  const paintMenu = () => {
    if (!menu) return;
    menu.innerHTML =
      items
        .map(
          (item, index) => `
        <button class="mention-item ${index === cursor ? "on" : ""}" role="option" aria-selected="${index === cursor}" data-mention="${esc(item.id ?? item.name)}">
          ${avatar(item.name, item.color ?? (item.kind === "human" ? "#5b5b63" : "#1c1c20"), "avatar-xs")}
          <span class="mention-name">${esc(item.name)}${
            item.primary ? '<i class="primary-tag">主</i>' : item.platform ? '<i class="primary-tag">平台</i>' : ""
          }</span>
          <span class="mention-role">${esc(item.kind === "human" ? "成员" : item.role ?? "Agent")}</span>
        </button>`,
        )
        .join("") + `<div class="mention-hint">↑↓ 选，Enter 确认，Esc 关掉</div>`;
    menu.classList.add("open");
  };

  const refreshMenu = () => {
    if (!menu) return;
    if (!project()) return closeMenu();
    const pos = box.selectionStart ?? 0;
    const before = box.value.slice(0, pos);
    // @ 前面必须是行首或空白，避免把邮箱当成提及。
    const match = before.match(/(^|[\s\n])@([^\s@]{0,16})$/);
    if (!match) return closeMenu();
    ctx = { start: pos - match[2].length - 1, end: pos };
    const query = match[2].toLowerCase();
    items = mentionTargets(mode)
      .filter((item) => String(item.name ?? "").toLowerCase().includes(query))
      .slice(0, 8);
    if (!items.length) return closeMenu();
    cursor = 0;
    paintMenu();
  };

  const applyMention = (item) => {
    if (!item || !ctx) return;
    const before = box.value.slice(0, ctx.start);
    const after = box.value.slice(ctx.end);
    box.value = `${before}@${item.name} ${after}`;
    const caret = before.length + item.name.length + 2;
    closeMenu();
    sync();
    box.focus();
    box.setSelectionRange(caret, caret);
  };

  const findItem = (key) => items.find((item) => String(item.id ?? item.name) === key);

  menu?.addEventListener("mousedown", (event) => {
    // 用 mousedown + preventDefault，避免输入框先失焦把菜单关掉。
    event.preventDefault();
    const btn = event.target.closest("[data-mention]");
    if (!btn) return;
    applyMention(findItem(btn.dataset.mention));
  });

  menu?.addEventListener("mousemove", (event) => {
    const btn = event.target.closest("[data-mention]");
    if (!btn) return;
    const next = items.findIndex((item) => String(item.id ?? item.name) === btn.dataset.mention);
    if (next >= 0 && next !== cursor) {
      cursor = next;
      paintMenu();
    }
  });

  box.addEventListener("input", () => {
    sync();
    if (!box.dataset.composing) refreshMenu();
  });
  box.addEventListener("compositionstart", () => {
    box.dataset.composing = "1";
  });
  box.addEventListener("compositionend", () => {
    delete box.dataset.composing;
    sync();
    refreshMenu();
  });
  box.addEventListener("click", refreshMenu);
  box.addEventListener("blur", () => setTimeout(closeMenu, 150));

  box.addEventListener("keydown", (event) => {
    if (menu?.classList.contains("open") && items.length) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        cursor = (cursor + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
        paintMenu();
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        applyMention(items[cursor]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      onSend();
    }
  });
}

function autoGrow(box) {
  box.style.height = "auto";
  box.style.height = `${Math.min(box.scrollHeight, 120)}px`;
}

function settleMessages(prevTop = 0, wasAtBottom = true) {
  const list = $("#messages");
  if (!list) return;
  // 只有「整页就一个空状态」时才做垂直居中，避免团队群把介绍卡推到屏幕中间。
  const onlyEmpty = list.children.length === 1 && list.firstElementChild?.classList.contains("empty");
  list.classList.toggle("short", onlyEmpty && list.scrollHeight <= list.clientHeight + 2);
  const maxTop = Math.max(0, list.scrollHeight - list.clientHeight);
  // 重建前在底部才贴底；否则精确回到原来读到的位置。
  list.scrollTop = wasAtBottom ? maxTop : Math.min(prevTop, maxTop);
  state.stickBottom = wasAtBottom;
  // 只绑定一次；否则每次重绘都会叠加监听。
  if (!list.dataset.scrollBound) {
    list.dataset.scrollBound = "1";
    list.addEventListener("scroll", () => {
      state.stickBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
      syncJumpLatest();
    });
  }
  syncJumpLatest();
}

function syncJumpLatest() {
  const list = $("#messages");
  const jump = $(".jump-latest");
  if (!list || !jump) return;
  const hasMore = list.scrollHeight - list.clientHeight > 56;
  jump.hidden = !hasMore || state.stickBottom;
}

function jumpToLatest() {
  const list = $("#messages");
  state.stickBottom = true;
  if (list) list.scrollTop = list.scrollHeight;
  syncJumpLatest();
}

/* ---------- 中栏：首页 ---------- */

const SCENES = [];

function renderHome() {
  el.main.innerHTML = `
    <div class="home">
      <h2>想做哪件事？</h2>
      <p class="sub">写一句话就能开始；资料可以直接拖进来，助手会一步步做给你看。</p>
      <div class="composer">
        <textarea id="homeInput" rows="3" placeholder="例如：帮我把白洋淀的水质资料理清楚，月底前交一份报告"></textarea>
        <div class="tools">
          <button class="tool" data-action="add-file">${ico("upload", "ico-sm")}上传资料</button>
          <button class="send" data-action="create-project" title="开始">${ico("send")}</button>
        </div>
      </div>
      ${
        SCENES.length
          ? `<div class="scenes">${SCENES.map((scene) => `<button class="scene" data-action="scene" data-text="${esc(scene.hint)}">${esc(scene.label)}</button>`).join("")}</div>`
          : ""
      }
    </div>`;

  bindComposer("#homeInput", "homeDraft", createProject);
}

/* ---------- 中栏：计划 / 任务 / 资产 ---------- */

function pageHead(title, meta, actions = "") {
  return `
    <div class="page-bar">
      <div><h2>${title}</h2><span>${meta}</span></div>
      <div class="page-actions">${actions}</div>
    </div>`;
}

function planHtml(p) {
  const me = state.data?.me?.name ?? "我";
  const archived = Boolean(state.planArchive);
  const mine = (p.plan ?? []).filter((item) => item.owner === me && Boolean(item.archived) === archived);
  const done = mine.filter((item) => item.state === "done").length;
  const pct = mine.length ? Math.round((done / mine.length) * 100) : 0;
  const mineRows = mine.length
    ? mine
        .map(
          (item) => `
        <div class="plan-row ${item.state}">
          <button class="plan-check ${item.state === "done" ? "on" : ""}" data-action="toggle-plan" data-item="${item.id}" aria-label="${item.state === "done" ? "改回未完成" : "标记完成"}">${ico("check", "ico-sm")}</button>
          <div class="plan-main">
            <div class="plan-title">${esc(item.title)}</div>
            <span>${item.state === "done" ? "已完成" : "在做"}</span>
          </div>
          ${item.state === "done"
            ? `<button class="icon-btn" data-action="archive-plan" data-item="${item.id}" data-on="${item.archived ? "0" : "1"}" title="${item.archived ? "移出归档" : "归档"}">${ico("folder", "ico-sm")}</button>`
            : ""}
        </div>`,
        )
        .join("")
    : `<div class="plan-empty">${archived ? "归档里还没有计划。" : "还没有计划项。计划是给自己列的，做完打勾。"}</div>`;

  el.main.innerHTML = `
    <div class="view-page">
      ${pageHead(
        archived ? "计划归档" : "计划",
        "只自己可见",
        `<button class="btn btn-ghost btn-sm" data-action="toggle-plan-archive">${archived ? "回到计划" : "看归档"}</button>`,
      )}
      <div class="page-note">${ico("info", "ico-sm")}计划是个人清单：只有你自己能看、能勾。别人看不到你的计划，也改不了。</div>
      <section class="panel">
        <div class="panel-head">
          <div>
            <h3>我的计划</h3>
            <span>${done}/${mine.length} 完成</span>
          </div>
          ${archived ? "" : `<div class="panel-actions">
            <input id="planInput" class="inline-input" placeholder="加一条计划，回车即可" autocomplete="off" />
            <button class="btn btn-dark btn-sm" data-action="create-plan">${ico("plus", "ico-sm")}加上</button>
          </div>`}
        </div>
        <div class="plan-progress"><i style="width:${pct}%"></i></div>
        <div class="plan-list">${mineRows}</div>
      </section>
    </div>`;

  const input = $("#planInput");
  input?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      createPlan();
    }
  });
}

function taskCard(task) {
  const me = state.data?.me?.name ?? "我";
  const done = task.state === "done";
  const mine = task.owner === me;
  return `
    <article class="task-card ${task.state} ${task.archived ? "archived" : ""}">
      <div class="task-card-top">
        ${mine
          ? `<button class="plan-check ${done ? "on" : ""}" data-action="toggle-task" data-task="${task.id}" aria-label="${done ? "改回待做" : "标记完成"}">${ico("check", "ico-sm")}</button>`
          : `<span class="plan-check locked" title="由 ${esc(task.owner)} 自己勾完成">${ico("check", "ico-sm")}</span>`}
        <strong>${esc(task.title)}</strong>
        ${done ? `<button class="icon-btn task-archive" data-action="archive-task" data-task="${task.id}" data-on="${task.archived ? "0" : "1"}" title="${task.archived ? "移出归档" : "归档"}">${ico("folder", "ico-sm")}</button>` : ""}
      </div>
      <div class="task-meta">
        <span class="task-owner">${avatar(task.owner, task.kind === "agent" ? "#3f5a48" : "#4b5a6b", "avatar-xs")}${esc(task.owner)}</span>
        <span class="task-kind">${task.kind === "agent" ? "Agent" : "成员"}</span>
        ${task.due ? `<span class="task-due">${ico("calendar", "ico-sm")}${esc(task.due)}</span>` : ""}
      </div>
      ${task.note ? `<p class="task-note">${esc(task.note)}</p>` : ""}
      <footer>
        <span class="task-source">来自 ${esc(task.source ?? "我派的")}</span>
        <span class="task-time">${timeLabel(task.at)}</span>
      </footer>
    </article>`;
}

function tasksHtml(p) {
  const archived = Boolean(state.taskArchive);
  const all = (p.tasks ?? []).filter((t) => Boolean(t.archived) === archived);
  // 只留两列：进行中会和「成员动态」重复，任务本身只有「没做完 / 做完」。
  const groups = [
    { key: "open", label: "待做", match: (t) => t.state !== "done" },
    { key: "done", label: "已完成", match: (t) => t.state === "done" },
  ];
  el.main.innerHTML = `
    <div class="view-page">
      ${pageHead(
        archived ? "任务归档" : "任务",
        `${all.length} 件事`,
        `<button class="btn btn-ghost btn-sm" data-action="toggle-task-archive">${archived ? "回到任务" : "看归档"}</button>
         ${archived ? "" : `<button class="btn btn-dark btn-sm" data-action="assign-task">${ico("plus", "ico-sm")}派任务</button>`}`,
      )}
      <div class="task-board">
        ${groups
          .map((group) => {
            const list = all.filter(group.match);
            return `
              <section class="task-col">
                <h3>${group.label}<span>${list.length}</span></h3>
                ${list.length ? list.map((task) => taskCard(task)).join("") : `<div class="task-empty">${archived ? "归档里还没有任务" : "暂无"}</div>`}
              </section>`;
          })
          .join("")}
      </div>
    </div>`;
}

function announcementCard(item) {
  const me = state.data?.me?.name ?? "我";
  const readers = Array.isArray(item.readBy) ? item.readBy : [];
  const unread = !readers.includes(me);
  const memberTotal = (project()?.members ?? []).length || 1;
  return `
    <article class="ann-card ${unread ? "unread" : ""}">
      <div class="ann-top">
        ${avatar(item.author, "#6b5a45", "avatar-xs")}
        <strong>${esc(item.author)}</strong>
        <span>${timeLabel(item.at)}</span>
        ${unread ? '<i class="ann-dot">未读</i>' : '<i class="ann-read">已读</i>'}
      </div>
      <h4>${esc(item.title)}</h4>
      <p>${esc(item.text)}</p>
      <div class="ann-foot">
        <span>${readers.length}/${memberTotal} 位成员已读</span>
        ${unread ? `<button class="ann-mark" data-action="read-announcement" data-id="${item.id}">标为已读</button>` : ""}
      </div>
    </article>`;
}

function liveCards(p) {
  const runs = (state.data?.executions ?? []).filter(
    (ex) => ex.projectId === p.id && (ex.status === "working" || ex.status === "waiting"),
  );
  const running = (p.tasks ?? []).filter((t) => t.state === "running");
  if (!runs.length && !running.length) {
    return `<div class="live-empty">现在没有人或 Agent 在干活。派一件事出去，这里会实时显示它在做什么。</div>`;
  }
  return `
    <div class="live-grid">
      ${runs
        .map((ex) => {
          const seconds = Math.max(0, Math.round((Date.now() - (ex.startedAt ?? Date.now())) / 1000));
          return `
            <button class="exec-card working" data-action="goto-execution" data-exec-project="${esc(ex.projectId)}" data-run="${esc(ex.runId)}">
              <div class="exec-top">
                <span class="exec-dot working"></span>
                <strong>${esc(ex.agentName)}</strong>
                <span class="exec-state">${ex.status === "waiting" ? "等你确认" : "干活中"}</span>
                <span class="exec-time">${seconds}s</span>
              </div>
              <div class="exec-project">${esc(ex.step || "调用助手")}</div>
              ${(ex.files ?? []).length ? `<div class="exec-files">${ex.files.slice(0, 4).map((f) => `<span>${esc(f)}</span>`).join("")}</div>` : ""}
              ${ex.output ? `<div class="exec-output">${esc(ex.output.slice(-160))}</div>` : ""}
            </button>`;
        })
        .join("")}
      ${running
        .map(
          (task) => `
          <div class="live-card">
            <div class="exec-top">
              <span class="exec-dot working"></span>
              <strong>${esc(task.owner)}</strong>
              <span class="exec-state">进行中</span>
              ${task.due ? `<span class="exec-time">${esc(task.due)}</span>` : ""}
            </div>
            <div class="exec-project">${esc(task.title)}</div>
            ${task.note ? `<div class="exec-output">${esc(task.note)}</div>` : ""}
          </div>`,
        )
        .join("")}
    </div>`;
}

function activityHtml(p) {
  const me = state.data?.me?.name ?? "我";
  const admin = Boolean(p.isAdmin);
  const announcements = p.announcements ?? [];
  const liveCount =
    (state.data?.executions ?? []).filter((ex) => ex.projectId === p.id && (ex.status === "working" || ex.status === "waiting")).length +
    (p.tasks ?? []).filter((task) => task.state === "running").length;
  const people = uniquePeople(p);
  const progress = people
    .map((person) => {
      const list = (p.tasks ?? []).filter((task) => task.owner === person.name);
      if (!list.length) return "";
      const done = list.filter((task) => task.state === "done").length;
      return `
        <div class="progress-row" data-action="member-progress" data-name="${esc(person.name)}" title="点开看这位的具体任务">
          ${avatar(person.name, person.color ?? "#4b5a6b", "avatar-xs")}
          <div class="progress-main">
            <div class="progress-head"><strong>${esc(person.name)}</strong><span>${list.length ? Math.round((done / list.length) * 100) : 0}% · ${done}/${list.length}</span></div>
            <div class="mp-bar"><i style="width:${list.length ? Math.round((done / list.length) * 100) : 0}%"></i></div>
            <div class="progress-tasks">${list
              .slice(0, 3)
              .map((task) => `<span class="pt ${task.state}">${esc(task.title)}</span>`)
              .join("")}</div>
          </div>
        </div>`;
    })
    .filter(Boolean)
    .join("");

  el.main.innerHTML = `
    <div class="view-page">
      ${pageHead("成员动态", "谁在做什么，做到哪了", admin ? `<button class="btn btn-dark btn-sm" data-action="focus-announce">${ico("plus", "ico-sm")}发布公告</button>` : "")}
      <div class="page-note">${ico("info", "ico-sm")}公告是给成员看的，不是给 Agent 的留言；「谁在干活」也并到了这里。</div>

      <section class="panel">
        <div class="panel-head">
          <div><h3>公告</h3><span>${announcements.length} 条</span></div>
        </div>
        ${
          admin && state.annOpen
            ? `<div class="ann-compose">
                <input id="annTitle" class="inline-input" placeholder="公告标题，例如：周四晚 8 点前交数据口径" autocomplete="off" />
                <textarea id="annText" rows="2" placeholder="写清楚要成员做什么、什么时候做。"></textarea>
                <div class="ann-compose-foot">
                  <span>发出去后成员会看到未读标记</span>
                  <div class="compose-btns">
                    <button class="btn btn-ghost btn-sm" data-action="close-announce">取消</button>
                    <button class="btn btn-dark btn-sm" data-action="publish-announcement">发布公告</button>
                  </div>
                </div>
              </div>`
            : admin
              ? ""
              : `<p class="page-hint">只有组长或管理员能发公告。</p>`
        }
        <div class="ann-list">${
          announcements.length
            ? announcements.map((item) => announcementCard(item)).join("")
            : `<div class="ann-empty">还没有公告。公告用来对齐全组：要交什么、什么时候交。</div>`
        }</div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div><h3>正在干活</h3><span>${liveCount} 件在手上</span></div>
          <button class="btn btn-ghost btn-sm" data-action="executions">看全部</button>
        </div>
        ${liveCards(p)}
      </section>

      <section class="panel">
        <div class="panel-head"><div><h3>进度</h3><span>人和 Agent 都在这里</span></div></div>
        <div class="progress-list">${progress || `<p class="page-hint">还没有分到人身上的任务。去「任务」派一件。</p>`}</div>
      </section>
    </div>`;

  // 不自动标已读：未读状态要能在公告卡片上看见，由成员自己点「标为已读」。
}

function markAnnouncementRead(id) {
  const p = project();
  if (!p) return;
  api(`/api/projects/${p.id}/announcements`, { method: "POST", body: { readId: id } })
    .then(() => loadState())
    .catch((error) => toast(error.message));
}

function relatedHtml(p) {
  const me = state.data?.me?.name ?? "我";
  const tasks = (p.tasks ?? []).filter((task) => task.owner === me && task.state !== "done");
  const plans = (p.plan ?? []).filter((item) => item.owner === me && item.state !== "done");
  const mentions = mentionedMessages(p).slice(-12).reverse();
  const taskRows = tasks.length
    ? tasks
        .map(
          (task) => `
        <div class="related-row">
          <span class="related-icon">${ico("task", "ico-sm")}</span>
          <div class="related-main"><strong>${esc(task.title)}</strong><span>${esc(task.source ?? "我派的")} · ${task.due ? `截止 ${esc(task.due)}` : "没写截止"}${task.state === "running" ? " · 进行中" : ""}</span></div>
          <button class="btn btn-ghost btn-sm" data-action="toggle-task" data-task="${task.id}">标完成</button>
        </div>`,
        )
        .join("")
    : "";
  const planRows = plans.length
    ? plans
        .map(
          (item) => `
        <div class="related-row">
          <span class="related-icon">${ico("calendar", "ico-sm")}</span>
          <div class="related-main"><strong>${esc(item.title)}</strong><span>我的计划${item.state === "running" ? " · 进行中" : ""}</span></div>
          <button class="btn btn-ghost btn-sm" data-action="toggle-plan" data-item="${item.id}">标完成</button>
        </div>`,
        )
        .join("")
    : "";
  const mentionRows = mentions.length
    ? mentions
        .map(
          (message) => `
        <button class="mention-row" data-action="goto-message" data-message="${message.id}" data-channel="${message.channel}">
          ${avatar(message.author, message.role === "human" ? "#4b5a6b" : "#3f5a48", "avatar-xs")}
          <div class="mention-main">
            <div class="mention-head"><strong>${esc(message.author)}</strong><span>${message.channel === "team" ? "团队群" : "协作群"}</span><span>${timeLabel(message.at)}</span></div>
            <p>${esc(String(message.text ?? "").slice(0, 90))}</p>
          </div>
          <span class="mention-go">${ico("chevron", "ico-sm")}</span>
        </button>`,
        )
        .join("")
    : "";

  el.main.innerHTML = `
    <div class="view-page">
      ${pageHead("与我相关", "我手上的事和 @ 我的消息", "")}
      <div class="page-note">${ico("info", "ico-sm")}人和 Agent @ 你，都会落到这里。所有对话都靠 @ 建立联系。</div>
      <section class="panel">
        <div class="panel-head"><div><h3>我手上的事</h3><span>${tasks.length + plans.length} 件</span></div></div>
        ${tasks.length ? `<div class="related-list">${taskRows}</div>` : ""}
        ${plans.length ? `<div class="related-list">${planRows}</div>` : ""}
        ${!tasks.length && !plans.length ? `<p class="page-hint">手上没有待办。想给自己列计划去「计划」，接别人的活去「任务」。</p>` : ""}
      </section>
      <section class="panel">
        <div class="panel-head"><div><h3>@ 我的消息</h3><span>${mentions.length} 条</span></div></div>
        ${mentions.length ? `<div class="mention-list">${mentionRows}</div>` : `<p class="page-hint">还没有人 @ 你。在群里输入 @ 可以叫人，也可以叫 Agent。</p>`}
      </section>
    </div>`;
}

function assetsHtml(p) {
  const files = p.files ?? [];
  const folders = Array.isArray(p.assetFolders) && p.assetFolders.length ? [...p.assetFolders] : ["未分类"];
  for (const file of files) {
    const folder = file.folder || "未分类";
    if (!folders.includes(folder)) folders.push(folder);
  }
  const groups = folders.map((folder) => ({
    folder,
    items: files.filter((file) => (file.folder || "未分类") === folder),
  }));
  state.assetOpenFolders = state.assetOpenFolders ?? new Set();

  const card = (file) => `
        <article class="asset-card">
          <span class="asset-icon">${ico("file")}</span>
          <div class="asset-copy">
            <strong title="${esc(file.name)}">${esc(file.name)}</strong>
            <span>${esc(file.by)} · ${timeLabel(file.at)} · ${esc(file.size)}</span>
          </div>
          ${
            file.path || file.key
              ? `<button class="icon-btn asset-del" data-action="delete-file" data-id="${esc(file.id)}" title="删除文件">${ico("x")}</button>
                 <a class="asset-open" href="/api/projects/${encodeURIComponent(p.id)}/files/${encodeURIComponent(file.id)}/download" title="打开 / 下载">${ico("chevron", "ico-sm")}</a>`
              : file.storage === "remote"
                ? `<button class="icon-btn asset-del" data-action="delete-file" data-id="${esc(file.id)}" title="只删登记，不动对方的文件">${ico("x")}</button>
                   <span class="asset-demo" title="文件在 ${esc(file.remoteAgent ?? "Agent")} 的电脑上，这里只记名字">远端</span>`
                : `<span class="asset-demo">示例</span>`
          }
        </article>`;

  el.main.innerHTML = `
    <div class="view-page">
      ${pageHead(
        "资产",
        `${files.length} 份资料`,
        `<select class="asset-folder-pick" id="assetFolderPick" title="上传到哪个文件夹">
           ${folders.map((folder) => `<option value="${esc(folder)}">${esc(folder)}</option>`).join("")}
         </select>
         <button class="btn btn-ghost btn-sm" data-action="new-folder">新建文件夹</button>
         <button class="btn btn-ghost btn-sm" data-action="upload-file">${ico("upload", "ico-sm")}上传文件</button>`,
      )}
      <input type="file" id="assetFile" multiple hidden />
      ${groups
        .map(
          ({ folder, items }) => `
        <section class="asset-folder">
          <button class="asset-folder-head" type="button" data-action="toggle-folder" data-folder="${esc(folder)}" title="点击折叠或展开">
            <span class="folder-caret">${state.assetOpenFolders.has(folder) ? "▾" : "▸"}</span>
            <strong>${esc(folder)}</strong><span>${items.length} 份</span>
          </button>
          ${
            state.assetOpenFolders.has(folder)
              ? items.length
                ? `<div class="asset-grid">${items.map(card).join("")}</div>`
                : `<p class="page-hint">这个文件夹还是空的。</p>`
              : ""
          }
        </section>`,
        )
        .join("")}
    </div>`;
}

function renderView() {
  const p = project();
  if (!p) return renderHome();
  if (state.view === "collab") renderCollab();
  else if (state.view === "team") renderTeam();
  else if (state.view === "plan") planHtml(p);
  else if (state.view === "tasks") tasksHtml(p);
  else if (state.view === "related") {
    relatedHtml(p);
    markMentionsSeen();
  }
  else if (state.view === "assets") assetsHtml(p);
  else activityHtml(p);
}

/* ---------- 右栏 ---------- */

function stepMark(task) {
  if (task.state === "done") return `<span class="mark"><span class="check-dot">${ico("check")}</span></span>`;
  if (task.state === "running") return `<span class="mark"><span class="spinner"></span></span>`;
  return `<span class="mark"><span class="todo"></span></span>`;
}

const STATE_TEXT = { done: "已完成", running: "进行中", todo: "待做" };

function renderSteps(p) {
  const done = p.tasks.filter((t) => t.state === "done").length;
  const running = p.tasks.filter((t) => t.state === "running").length;

  const steps = p.tasks.length
    ? p.tasks
        .map(
          (task) => `
        <div class="step ${task.state}">
          ${stepMark(task)}
          <div class="txt">
            <div class="head" data-action="toggle-task" data-task="${task.id}">
              <span>${esc(task.title)}</span>
              <span class="state">· ${STATE_TEXT[task.state] ?? ""}</span>
              ${ico("chevron")}
            </div>
            ${task.note ? `<div class="note">${esc(task.note)}</div>` : ""}
            <div class="owner">${esc(task.owner)}</div>
          </div>
        </div>`,
        )
        .join("")
    : `<div class="empty"><div class="art">${ico("task", "ico-lg")}</div><div class="big">还没有任务</div><p>在「任务」里派一件事，人或 Agent 接了就显示在这里。</p></div>`;

  el.rail.innerHTML = `
    <div class="rail-tabs">
      <button class="on" data-rail="steps">任务</button>
      <button data-rail="files">资料</button>
      <button data-rail="members">成员</button>
    </div>
    <div class="rail-body">
      <div class="rail-h">
        <h3>任务</h3>
        <span>${done}/${p.tasks.length} 完成</span>
        <button class="btn btn-ghost btn-sm" data-action="assign-task">${ico("plus", "ico-sm")}派任务</button>
      </div>
      ${
        running
          ? `<div class="running-banner"><span class="spinner"></span><span>有 ${running} 件事正在进行</span></div>`
          : ""
      }
      ${steps}
    </div>`;
}

function renderFiles(p) {
  const rows = p.files.length
    ? p.files
        .map(
          (file) => `
        <div class="file-row">
          <span class="fi">${ico("file")}</span>
          <div class="who">
            <strong title="${esc(file.name)}">${esc(file.name)}</strong>
            <span>${esc(file.by)} · ${timeLabel(file.at)} · ${esc(file.size)}</span>
          </div>
        </div>`,
        )
        .join("")
    : `<div class="empty"><div class="art">${ico("folder", "ico-lg")}</div><div class="big">资料区是空的</div><p>把报告、表格、访谈记录放进来，助手才有东西可看。</p></div>`;

  el.rail.innerHTML = `
    <div class="rail-tabs">
      <button data-rail="steps">任务</button>
      <button class="on" data-rail="files">资料</button>
      <button data-rail="members">成员</button>
    </div>
    <div class="rail-body">
      <div class="rail-h">
        <h3>资料</h3>
        <span>${p.files.length} 份</span>
        <button class="btn btn-ghost btn-sm" data-action="add-file">${ico("plus", "ico-sm")}添加</button>
      </div>
      ${rows}
      <div class="dropzone">${ico("upload")}<span>把文件拖到这里，助手读得到里面的内容（预览版先登记名字）</span></div>
    </div>`;
}

function renderMembers(p) {
  const humans = p.members
    .map(
      (m) => `
      <div class="member-row">
        ${avatar(m.name, m.color)}
        <div class="who"><strong>${esc(m.name)}</strong><span>${esc(m.role)}</span></div>
        <span class="chip">人</span>
      </div>`,
    )
    .join("");

  const bots = p.assistants
    .map((a) => {
      const models = Array.isArray(a.models) ? a.models : [];
      const modelLine = models.length
        ? `模型：<b>${esc(a.model || models[0].label || models[0].id || "默认")}</b>${models.length > 1 ? ` · 可选 ${models.slice(0, 4).map((m) => esc(m.label || m.id)).join("、")}` : ""}`
        : "";
      return `
      <div class="assistant-row">
        ${avatar(a.name, a.color)}
        <div class="who">
          <strong>${esc(a.name)}</strong><em>${esc(a.role)}</em>
          <span>${esc(a.note ?? "")} · 由 ${esc(a.owner)} 的账号运行</span>
          ${modelLine ? `<span class="member-model">${modelLine}</span>` : ""}
        </div>
        <i class="live ${a.status === "ready" ? "on" : ""}"></i>
      </div>`;
    })
    .join("");

  el.rail.innerHTML = `
    <div class="rail-tabs">
      <button data-rail="steps">任务</button>
      <button data-rail="files">资料</button>
      <button class="on" data-rail="members">成员</button>
    </div>
    <div class="rail-body">
      <div class="rail-h">
        <h3>成员</h3>
        <span>${p.members.length} 人 · ${p.assistants.length} 位 Agent</span>
        <button class="btn btn-ghost btn-sm" data-action="add-assistant">${ico("plus", "ico-sm")}接入 Agent</button>
      </div>
      ${humans}
      ${bots || `<div class="empty" style="padding:24px 8px"><div class="big">还没有助手</div><p>接一位进来，它就能在协作群里接活。</p></div>`}
    </div>`;
}

const CONFIG_META = {
  instructions: { title: "指令", desc: "设定项目背景与规范，让 AI 与你高效协作", icon: "pen" },
  connectors: { title: "连接器", desc: "连接外部服务，扩展 AI 能力", icon: "plug" },
  experts: { title: "专家", desc: "配置项目专家，为成效提供更专业的服务", icon: "users" },
  skills: { title: "技能", desc: "配置技能，让 AI 精准执行任务", icon: "spark" },
  schedules: { title: "定时任务", desc: "让 AI 按计划自动执行任务", icon: "calendar" },
};

function renderRail() {
  const p = project();
  if (!p) {
    el.rail.innerHTML = `
      <div class="rail-body">
        <div class="empty" style="padding-top:60px">
          <div class="art">${ico("target", "ico-lg")}</div>
          <div class="big">开工之后这里会亮起来</div>
          <p>进了项目之后，指令、连接器、专家、技能和定时任务都放在这里。</p>
        </div>
      </div>`;
    return;
  }

  const config = p.config ?? {};
  const cards = Object.entries(CONFIG_META)
    .map(([section, meta]) => {
      const list = config[section] ?? [];
      const active = list.filter((item) => item.enabled !== false).length;
      return `
        <button class="config-card" data-action="config" data-section="${section}">
          <span class="cfg-icon">${ico(meta.icon)}</span>
          <span class="cfg-copy"><strong>${meta.title}</strong><small>${meta.desc}</small></span>
          <span class="cfg-count">${active ? `${active} 项` : "未配置"}</span>
          <span class="cfg-add">${ico("plus", "ico-sm")}</span>
        </button>`;
    })
    .join("");

  const people = [...p.members, ...p.assistants].slice(0, 6);
  el.rail.innerHTML = `
    <div class="config-head">
      <h3>项目配置</h3>
      <button class="icon-btn" data-action="toggle-rail" title="收起项目配置" aria-label="收起项目配置">${ico("panel")}</button>
    </div>
    <div class="rail-body config-body">
      ${cards}
      <button class="config-card" data-action="parallel">
        <span class="cfg-icon">${ico("folder")}</span>
        <span class="cfg-copy"><strong>并行工作区</strong><small>${p.parallel ? "每位 Agent 独立 worktree" : "开启后互不覆盖"}</small></span>
        <span class="cfg-count">${p.parallel ? "已开启" : "未开启"}</span>
        <span class="cfg-add">${ico("chevron", "ico-sm")}</span>
      </button>
      <div class="rail-members">
        <div class="rail-members-head"><span>协作成员</span><button class="btn btn-ghost btn-sm" data-action="add-assistant">${ico("plus", "ico-sm")}接入 Agent</button></div>
        <div class="member-stack">
          ${people
            .map((person) => {
              // 远端 Agent 掉线只置灰，不从名单里消失：知道它属于谁，也知道它现在不在。
              const offline = person.transport === "remote" && person.online === false;
              const models = Array.isArray(person.models) ? person.models : [];
              const modelHint = models.length
                ? ` · 模型 ${person.model || models[0].label || models[0].id}${models.length > 1 ? `（可选 ${models.map((m) => m.label || m.id).join("、")}）` : ""}`
                : "";
              const title = offline
                ? `${person.name}（离线，跑在 ${person.owner ?? "别人"} 的电脑上）${modelHint}`
                : `${person.name}${modelHint}`;
              return `<span title="${esc(title)}" class="${offline ? "is-offline" : ""}">${avatar(person.name, person.color ?? "#3a3a40", "avatar-xs")}</span>`;
            })
            .join("")}
          <span class="member-more">${p.members.length + p.assistants.length} 人</span>
        </div>
        ${
          (() => {
            const reported = (p.assistants ?? []).filter((a) => Array.isArray(a.models) && a.models.length);
            if (!reported.length) return "";
            return `<div class="rail-models">
              <div class="rail-models-head">Agent 自报的模型</div>
              ${reported
                .map(
                  (a) => `<div class="rail-model-row">
                    <strong>${esc(a.name)}</strong>
                    <span>在用 ${esc(a.model || a.models[0].label || a.models[0].id)}</span>
                    <small>可选 ${a.models.map((m) => esc(m.label || m.id)).join(" · ")}</small>
                  </div>`,
                )
                .join("")}
            </div>`;
          })()
        }
      </div>
      ${(() => {
        const tasks = p.tasks ?? [];
        const files = p.files ?? [];
        const recent = (p.messages ?? []).slice(-3).reverse();
        const todo = tasks.filter((task) => task.status !== "done" && task.status !== "archived").length;
        return `
        <div class="rail-extra">
          <div class="rail-extra-head">项目速览</div>
          <div class="rail-goal">${esc(p.goal || "还没写项目目标")}</div>
          <div class="rail-stats">
            <div><strong>${todo}</strong><span>待办任务</span></div>
            <div><strong>${files.length}</strong><span>资料文件</span></div>
            <div><strong>${p.assistants.length}</strong><span>接入助手</span></div>
          </div>
          <div class="rail-extra-head">最近动态 <button data-view="activity">查看全部</button></div>
          ${
            recent.length
              ? recent
                  .map(
                    (m) => `<div class="rail-activity">
                      <strong>${esc(m.author || "系统")}</strong>
                      <span>${esc(String(m.text ?? "").replace(/\s+/g, " ").slice(0, 46))}</span>
                    </div>`,
                  )
                  .join("")
              : `<div class="rail-activity"><span>还没有动态。</span></div>`
          }
        </div>`;
      })()}
    </div>`;
}

/* ---------- 总渲染 ---------- */

let lastViewKey = "";

function render() {
  document.querySelector(".app")?.classList.toggle("rail-collapsed", state.railCollapsed);
  // 轮询刷新会把 innerHTML 重写一遍，滚动位置得自己留住，否则页面老是跳回顶部。
  const viewKey = `${state.activeId ?? ""}|${state.view ?? ""}|${state.taskArchive ? 1 : 0}${state.planArchive ? 1 : 0}`;
  const keepTop = viewKey === lastViewKey ? el.main?.scrollTop ?? 0 : 0;
  lastViewKey = viewKey;

  renderSidebar();
  renderTopbar();
  if (project()) renderView();
  else renderHome();
  if (keepTop && el.main) el.main.scrollTop = keepTop;
  renderRail();
}

/* ---------- 交互 ---------- */

async function send() {
  const p = project();
  const box = $("#composer");
  if (!p || !box) return;
  const text = box.value.trim();
  if (!text) return;
  const isTeam = state.view === "team";
  state[isTeam ? "teamDraft" : "draft"] = "";
  state.stickBottom = true;
  try {
    await api(`/api/projects/${p.id}/messages`, {
      method: "POST",
      body: {
        text,
        channel: isTeam ? "team" : "collab",
        assistantId: isTeam ? undefined : state.targetAgent || undefined,
      },
    });
    await loadState();
    $("#composer")?.focus();
  } catch (error) {
    toast(error.message);
  }
}

async function createProject() {
  const box = $("#homeInput");
  const sentence = box?.value.trim() ?? "";
  if (!sentence) return toast("先写一句你想做的事");
  try {
    const { project: created } = await api("/api/projects", { method: "POST", body: { sentence } });
    state.homeDraft = "";
    state.activeId = created.id;
    state.view = "activity";
    state.stickBottom = true;
    await loadState();
    toast("项目建好了");
  } catch (error) {
    toast(error.message);
  }
}

async function answer(messageId, optionId, text = "") {
  const p = project();
  if (!p || !optionId) return toast("先点一个选项");
  const trimmed = String(text ?? "").trim();
  if (optionId === "custom" && !trimmed) return toast("先写一句再发");
  // ACP 权限请求一旦发出去就是「选了某项」，空值会被助手当成拒绝，所以这里硬挡一道。
  const target = (p.messages ?? []).find((m) => m.id === messageId);
  if (optionId !== "custom" && target?.acpRequestId && !target.options?.some((o) => o.id === optionId)) {
    return toast("先在上面选一个选项，再点「就按这个」");
  }
  state.stickBottom = true;
  try {
    await api(`/api/projects/${p.id}/answers`, { method: "POST", body: { messageId, optionId, text: trimmed } });
    delete state.picks[messageId];
    await loadState();
  } catch (error) {
    toast(error.message);
  }
}

async function messageAction(kind, messageId) {
  const p = project();
  if (!p) return;
  try {
    await api(`/api/projects/${p.id}/messages/${messageId}/${kind}`, { method: "POST", body: {} });
    await loadState();
  } catch (error) {
    toast(error.message);
  }
}

async function changeConfig(method, section, extra = {}) {
  const p = project();
  if (!p) return;
  try {
    await api(`/api/projects/${p.id}/config`, { method, body: { section, ...extra } });
    await loadState();
    configModal(section);
  } catch (error) {
    toast(error.message);
  }
}

async function toggleTask(taskId) {
  const task = project()?.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const me = state.data?.me?.name ?? "我";
  if (task.owner !== me) return toast(`这活是派给 ${task.owner} 的，得 ${task.owner} 自己勾。`);
  try {
    await api(`/api/tasks/${taskId}`, { method: "PATCH", body: { done: task.state !== "done" } });
    await loadState();
  } catch (error) {
    toast(error.message);
  }
}

async function archiveTask(taskId, on) {
  try {
    await api(`/api/tasks/${taskId}`, { method: "PATCH", body: { archived: on } });
    await loadState();
    toast(on ? "已归档，在「看归档」里能找到" : "已移出归档");
  } catch (error) {
    toast(error.message);
  }
}

async function archivePlan(itemId, on) {
  try {
    await api(`/api/plan/${itemId}`, { method: "PATCH", body: { archived: on } });
    await loadState();
    toast(on ? "已归档" : "已移出归档");
  } catch (error) {
    toast(error.message);
  }
}

async function togglePlan(itemId) {
  const item = (project()?.plan ?? []).find((row) => row.id === itemId);
  if (!item) return;
  try {
    await api(`/api/plan/${itemId}`, { method: "PATCH", body: { done: item.state !== "done" } });
    await loadState();
  } catch (error) {
    toast(error.message);
  }
}

async function createPlan() {
  const p = project();
  const input = $("#planInput");
  const title = input?.value.trim() ?? state.planDraft.trim();
  if (!p || !title) return toast("先写一句计划");
  try {
    await api(`/api/projects/${p.id}/plan`, { method: "POST", body: { title } });
    state.planDraft = "";
    await loadState();
    $("#planInput")?.focus();
  } catch (error) {
    toast(error.message);
  }
}

async function publishAnnouncement() {
  const p = project();
  if (!p) return;
  const title = $("#annTitle")?.value.trim() ?? "";
  const text = $("#annText")?.value.trim() ?? "";
  if (!title) return toast("公告得有个标题");
  if (!text) return toast("写清楚要成员做什么");
  try {
    await api(`/api/projects/${p.id}/announcements`, { method: "POST", body: { title, text } });
    state.annOpen = false;
    await loadState();
    toast("公告发出来了");
  } catch (error) {
    toast(error.message);
  }
}


/* ---------- 弹窗 ---------- */

function showRunLog(runId) {
  const p = project();
  const message = p?.messages.find((item) => item.id === runId);
  const ex = (state.data?.executions ?? []).find((item) => item.runId === runId);
  const steps = (message?.lines ?? []).map((line) => `· ${line}`).join("\n") || "· 没有步骤记录";
  const output = ex?.output?.trim() || message?.text || "这一轮还没有写回内容。";
  const status = ex
    ? ex.status === "done"
      ? "完成"
      : ex.status === "waiting"
        ? "等你确认"
        : ex.status === "stopped"
          ? "已停止"
          : "进行中"
    : message?.stopped
      ? "已停止"
      : "历史运行";
  openModal(
    "运行日志",
    `<p class="modal-note">${esc(message?.title ?? "这次运行")} · ${esc(status)}${ex?.step ? ` · ${esc(ex.step)}` : ""}</p>
     <div class="field"><label>步骤</label><pre class="gateway-code">${esc(steps)}</pre></div>
     <div class="field"><label>回话 / 输出</label><pre class="gateway-code">${esc(output)}</pre></div>
     <div class="modal-actions"><button class="btn btn-ghost" data-action="close-modal">关闭</button></div>`,
  );
}

function openModal(title, html) {
  el.modalTitle.textContent = title;
  el.modalBody.innerHTML = html;
  el.modal.hidden = false;
}

function closeModal() {
  stopLoginPoll();
  stopExecPoll();
  el.modal.hidden = true;
  el.modalBody.innerHTML = "";
}

/* ---------- 谁在干活：Orca 式 Agent 看板 ---------- */

function stopExecPoll() {
  if (!state.execPoll) return;
  clearInterval(state.execPoll);
  state.execPoll = null;
}

async function openExecutions() {
  el.modalTitle.textContent = "谁在干活";
  el.modalBody.innerHTML = `<p class="modal-note">正在看看谁在干活…</p>`;
  el.modal.hidden = false;
  try {
    state.data = await api("/api/state");
  } catch {
    /* 用已有数据先渲染 */
  }
  renderExecutions();
  stopExecPoll();
  state.execPoll = setInterval(async () => {
    if (el.modal.hidden || el.modalTitle.textContent !== "谁在干活") return stopExecPoll();
    try {
      state.data = await api("/api/state");
      renderExecutions();
    } catch {
      /* 下一轮再试 */
    }
  }, 2500);
}

/* ---------- 并行工作区 ---------- */

async function openParallel() {
  const p = project();
  if (!p) return;
  el.modalTitle.textContent = "并行工作区";
  el.modalBody.innerHTML = `<p class="modal-note">正在读取工作区…</p>`;
  el.modal.hidden = false;
  await renderParallel();
}

async function renderParallel() {
  const p = project();
  if (!p || el.modalTitle.textContent !== "并行工作区") return;
  let data;
  try {
    data = await api(`/api/projects/${p.id}/worktrees`);
  } catch (error) {
    el.modalBody.innerHTML = `<p class="modal-note">读取失败：${esc(error.message)}</p>`;
    return;
  }
  const enabled = Boolean(data.enabled);
  const list = data.worktrees ?? [];
  el.modalBody.innerHTML = `
    <div class="parallel-head">
      <div class="parallel-copy">
        <b>${enabled ? "已开启并行" : "并行还没开"}</b>
        <p>开启后，每位 Agent 在独立 worktree 里干活，互不覆盖；做完可以逐个合并或丢弃。</p>
      </div>
      <button class="btn ${enabled ? "btn-ghost" : "btn-dark"} btn-sm" data-action="parallel-toggle" data-enabled="${enabled ? "0" : "1"}">${enabled ? "关闭并行" : "开启并行"}</button>
    </div>
    <div class="exec-list">
      ${
        list
          .map(
            (wt) => `
        <div class="exec-card">
          <div class="exec-top">
            <strong>${esc(wt.agentName)}</strong>
            <span class="exec-state">${wt.changed ? `${wt.changed} 个改动` : "没有改动"}</span>
            <span class="exec-time">${wt.ahead ? `领先 ${wt.ahead} 次提交` : ""}</span>
          </div>
          <div class="exec-project">${esc(wt.branch)}</div>
          ${
            wt.error
              ? `<div class="exec-output">${esc(wt.error)}</div>`
              : `<div class="parallel-actions">
                  <button class="btn btn-ghost btn-sm" data-action="parallel-merge" data-agent="${esc(wt.agentId)}" ${wt.changed || wt.ahead ? "" : "disabled"}>合并到 main</button>
                  <button class="btn btn-ghost btn-sm" data-action="parallel-discard" data-agent="${esc(wt.agentId)}">丢弃</button>
                </div>`
          }
        </div>`,
          )
          .join("") || `<p class="modal-note">项目里还没有 Agent，先接入一位。</p>`
      }
    </div>`;
}

function renderExecutions() {
  if (el.modalTitle.textContent !== "谁在干活") return;
  const list = state.data?.executions ?? [];
  const meta = {
    working: { text: "干活中", cls: "working" },
    waiting: { text: "等你确认", cls: "waiting" },
    done: { text: "完成", cls: "done" },
    stopped: { text: "已停止", cls: "stopped" },
  };
  if (!list.length) {
    el.modalBody.innerHTML = `
      <div class="exec-empty">
        <b>现在没有 Agent 在干活</b>
        <p>在项目里发一句话，它就会出现在这里，能看到它走到哪一步、正在写什么。</p>
      </div>`;
    return;
  }
  el.modalBody.innerHTML = `
    <p class="modal-note">谁在干活、干到哪一步都在这。点一张卡片，进入那条消息看完整过程。</p>
    <div class="exec-list">
      ${list
        .map((ex) => {
          const m = meta[ex.status] ?? meta.done;
          const seconds = Math.max(0, Math.round((Date.now() - (ex.startedAt ?? Date.now())) / 1000));
          return `
          <button class="exec-card ${m.cls}" data-action="goto-execution" data-exec-project="${esc(ex.projectId)}" data-run="${esc(ex.runId)}">
            <div class="exec-top">
              <span class="exec-dot ${m.cls}"></span>
              <strong>${esc(ex.agentName)}</strong>
              <span class="exec-state">${m.text}</span>
              <span class="exec-time">${seconds}s</span>
            </div>
            <div class="exec-project">${esc(ex.projectName)} · ${esc(ex.step || "")}</div>
            ${ex.output ? `<div class="exec-output">${esc(ex.output.slice(-180))}</div>` : ""}
          </button>`;
        })
        .join("")}
    </div>`;
}

/* ---------- 助手登录：不用命令行，点一下就走完授权 ---------- */

function stopLoginPoll() {
  if (!state.loginPoll) return;
  clearInterval(state.loginPoll);
  state.loginPoll = null;
}

async function openLoginModal() {
  openModal(
    "让助手在这里干活",
    `<div class="login-wait"><div class="login-spinner"></div><div class="login-copy"><b>正在看它有没有登录…</b><p>稍等一下。</p></div></div>`,
  );
  try {
    const result = await api("/api/agents/codebuddy/auth");
    if (result.loggedIn) {
      showLoginStatus({ status: "success", message: "已经登录好了，可以直接干活", url: "" });
      return;
    }
  } catch {}
  if (el.modal.hidden) return;
  openModal(
    "让助手在这里干活",
    `
    <div class="login-hero">
      <div class="login-icon">${ico("spark", "ico-lg")}</div>
      <div class="login-copy">
        <b>登录一次，以后都在这里直接干活</b>
        <p>不用输命令。点下面的按钮，浏览器会打开腾讯云授权页，用微信、iOA 或 GitHub 登录就行。</p>
      </div>
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-action="close-modal">稍后再说</button>
      <button class="btn btn-dark" data-action="login-start">打开授权页面</button>
    </div>`,
  );
}

function loginStatusHtml(status) {
  const waiting = status.status === "starting" || status.status === "waiting";
  const done = status.status === "success";
  return `
    <div class="login-wait">
      <div class="login-spinner ${waiting ? "" : done ? "done" : "bad"}">${waiting ? "" : done ? "✓" : "!"}</div>
      <div class="login-copy">
        <b>${esc(status.message || (waiting ? "正在准备授权页面…" : "登录状态未知"))}</b>
        <p>${
          waiting
            ? "网页里登录完回到这里就行，这里会自动变成「登录好了」。"
            : done
              ? "现在回去发一句话，它就会用真实模型回答。"
              : "可以重试一次，或者稍后再说。"
        }</p>
      </div>
    </div>
    ${status.url ? `<a class="login-link" href="${esc(status.url)}" target="_blank" rel="noopener">再打开一次授权页 ↗</a>` : ""}
    <div class="modal-actions">
      ${status.status === "failed" ? '<button class="btn btn-ghost" data-action="login-start">重试</button>' : ""}
      <button class="btn ${done ? "btn-dark" : "btn-ghost"}" data-action="${done ? "login-done" : "login-cancel"}">${
        done ? "回去干活" : "取消"
      }</button>
    </div>`;
}

function showLoginStatus(status) {
  if (el.modal.hidden) return;
  el.modalBody.innerHTML = loginStatusHtml(status);
  if (status.status === "success" || status.status === "failed") stopLoginPoll();
  if (status.status === "success") loadState();
}

async function startLogin() {
  stopLoginPoll();
  $("#modalTitle").textContent = "正在登录助手";
  el.modalBody.innerHTML = loginStatusHtml({ status: "starting", message: "正在准备授权页面…", url: "" });
  try {
    const status = await api("/api/agents/codebuddy/login/start", { method: "POST", body: {} });
    showLoginStatus(status);
    if (status.status === "waiting") {
      if (status.url) window.open(status.url, "_blank", "noopener");
      state.loginPoll = setInterval(async () => {
        try {
          showLoginStatus(await api("/api/agents/codebuddy/login/status"));
        } catch {}
      }, 2000);
    }
  } catch (error) {
    showLoginStatus({ status: "failed", message: error.message, url: "" });
  }
}

/* ---------- 全局 Agent 设置：先配人，再进项目调用 ---------- */

async function openAgentSettings() {
  state.editingAgentId = null;
  el.modalTitle.textContent = "Agent 设置";
  el.modalBody.innerHTML = `<div class="login-wait"><div class="login-spinner"></div><div class="login-copy"><b>正在读取 Agent 配置…</b><p>稍等一下。</p></div></div>`;
  el.modal.hidden = false;
  await loadAgentSettings();
}

async function scanAgents(force = false) {
  // 8 秒没回来就当失败：宁可让用户点“重新检测”，也别一直转。
  const scan = await Promise.race([
    api(force ? "/api/agents/scan?refresh=1" : "/api/agents/scan"),
    new Promise((_, reject) => setTimeout(() => reject(new Error("检测超时")), 8000)),
  ]);
  return scan.items ?? [];
}

// 「重新检测」的真身：跳过缓存扫一遍本机助手，同时重读模型清单。
// 只扫助手是不够的——新加的模型写在 models.json 里，跟助手探测完全是两条路，
// 不重读模型的话用户点完看不到任何变化，就会以为按钮是装饰。
async function rescanAgents() {
  if (!state.agentSettings) return;
  const button = $('[data-action="agent-rescan"]');
  const select = $("#agInstance");
  const hint = $("#agInstanceHint");
  const before = countModelEntries(state.agentSettings.models);

  if (button) button.disabled = true;
  state.agentSettings.scanLoaded = false;
  if (hint) hint.textContent = "正在检测本机助手并重读模型清单，稍等一下…";

  let scanOk = true;
  try {
    const [items, models] = await Promise.all([
      scanAgents(true).catch((error) => {
        scanOk = false;
        return null;
      }),
      api("/api/settings/models?refresh=1").catch(() => null),
    ]);
    if (items) state.agentSettings.scan = items;
    if (models) state.agentSettings.models = models;
  } finally {
    state.agentSettings.scanLoaded = true;
    if (button) button.disabled = false;
  }

  const after = countModelEntries(state.agentSettings.models);
  const assistants = usableScans(state.agentSettings.scan).length;
  refreshAgentFormScan(state.agentSettings.scan);

  if (!scanOk) toast("助手检测失败或超时，模型清单已重新读取");
  else if (after && after !== before) toast(`重新检测完成 · ${assistants} 个助手 · 模型清单 ${after} 条（有更新）`);
  else if (after) toast(`重新检测完成 · ${assistants} 个助手 · 模型清单 ${after} 条，无变化`);
  else toast(`重新检测完成 · ${assistants} 个助手 · 没有读到自定义模型`);
}

function countModelEntries(models) {
  return (models?.providers ?? []).reduce((sum, provider) => sum + (provider.models?.length ?? 0), 0);
}

async function loadAgentSettings() {
  try {
    const [config, models, gateway] = await Promise.all([
      api("/api/settings/agents"),
      api("/api/settings/models"),
      api("/api/gateway/token"),
    ]);
    state.agentSettings = {
      agents: config.agents ?? [],
      scan: state.agentSettings?.scan ?? [],
      scanLoaded: state.agentSettings?.scanLoaded ?? false,
      models,
      gatewayToken: gateway.token ?? "",
    };
    if (el.modal.hidden || el.modalTitle.textContent !== "Agent 设置") return;
    renderAgentSettings();
    // 扫本机助手要几秒，不挡着设置页先出来；扫完只补下拉框，不冲掉正在填的表单。
    // 加硬超时：请求万一挂住，界面也不会永远停在“正在检测”。
    scanAgents()
      .then((items) => {
        if (!state.agentSettings) return;
        state.agentSettings.scan = items;
        state.agentSettings.scanLoaded = true;
        if (!el.modal.hidden && el.modalTitle.textContent === "Agent 设置") refreshAgentFormScan(state.agentSettings.scan);
      })
      .catch(() => {
        if (!state.agentSettings) return;
        state.agentSettings.scanLoaded = true;
        if (!el.modal.hidden && el.modalTitle.textContent === "Agent 设置") refreshAgentFormScan(state.agentSettings.scan);
      });
  } catch (error) {
    if (!el.modal.hidden) {
      el.modalBody.innerHTML = `
        <p class="modal-note">读取失败：${esc(error.message)}</p>
        <div class="modal-actions"><button class="btn btn-ghost" data-action="settings-agents">重试</button></div>`;
    }
  }
}

function usableScans(items) {
  return (items ?? []).filter((item) => {
    const id = item.instanceId ?? item.name;
    return Boolean(id) && id !== "demo" && item.status === "configured";
  });
}

function unavailableHint(items) {
  const rest = (items ?? []).filter((item) => (item.instanceId ?? item.name) !== "demo" && item.status !== "configured");
  if (!rest.length) return "";
  return `不可用：${rest
    .map((item) => {
      const detail = item.message ? ` · ${item.message}` : "";
      return `${item.name || item.instanceId}（${describeStatus(item.status)}${detail}）`;
    })
    .join("、")}`;
}

function instanceOptionsHtml(items, selected, editingDemo = false, scanLoaded = true) {
  if (!scanLoaded) return '<option value="">正在检测本机助手…</option>';
  const values = new Set(usableScans(items).map((item) => item.instanceId ?? item.name));
  if (editingDemo) values.add("demo");
  if (!values.size) return '<option value="">没有可用的执行器</option>';
  return [...values]
    .map((value) => {
      const item = items.find((s) => (s.instanceId ?? s.name) === value);
      const label = value === "demo" ? "Arrow 演示助手（演示，不会真干活）" : item?.name ?? value;
      return `<option value="${esc(value)}" ${value === selected ? "selected" : ""}>${esc(label)}</option>`;
    })
    .join("");
}

function instanceHintText(items, editingDemo = false, scanLoaded = true) {
  if (!scanLoaded) return "正在检测本机助手，稍等一下…";
  if (usableScans(items).length) {
    return editingDemo
      ? "当前是演示助手，不会真正干活；换成下面任意一个真实执行器再保存。"
      : "这里选的是真正干活的助手；身份和能力由上面两项决定。";
  }
  return state.data?.host?.mode === "cloud"
    ? "云端实例没有本机 CLI。请先在「模型」页添加 API 模型，或从电脑接入远端 Agent。"
    : `没检测到可用的本机助手${missingExecutorHint(items)}。`;
}

// 提示语里别写死「装 CodeBuddy 或 Codex」——换台电脑扫到的可能完全不一样。
// 优先列出这次真正扫到、但还不可用的那些，扫不到任何东西时才给通用建议。
function missingExecutorHint(items) {
  const pending = (items ?? []).filter(
    (item) => (item.instanceId ?? item.name) !== "demo" && item.status !== "configured",
  );
  if (!pending.length) return "。先安装或登录一个命令行 Agent，或在「模型」页添加 API 模型";
  const names = pending
    .slice(0, 3)
    .map((item) => `${item.name || item.instanceId}（${describeStatus(item.status)}）`)
    .join("、");
  return `：${names}。修好其中任意一个，或在「模型」页添加 API 模型`;
}

function describeStatus(status) {
  const map = {
    needs_install: "需要安装",
    needs_login: "需要登录",
    not_found: "没找到",
    not_acp: "不是 ACP 接口",
    failed: "检测失败",
    unknown: "状态未知",
  };
  return map[status] ?? status ?? "未知";
}

function emptyExecutorText(items) {
  return state.data?.host?.mode === "cloud"
    ? "云端实例没有本机 CLI。要真跑：添加一个 OpenAI 兼容 API 模型，或改用本机 localhost:4930 上的 Codex / CodeBuddy。"
    : `没检测到本机 CLI${missingExecutorHint(items)}。`;
}

// 扫描慢，回来时只补下拉框，不重绘整张表单，免得把已经输入的名字/身份冲掉。
function refreshAgentFormScan(items) {
  const select = $("#agInstance");
  if (!select) return;
  const editing = (state.agentSettings?.agents ?? []).find((a) => a.id === state.editingAgentId);
  const editingDemo = editing?.instanceId === "demo";
  const scanLoaded = state.agentSettings?.scanLoaded ?? false;
  const real = usableScans(items);
  const current = select.value;
  const selected = current || editing?.instanceId || real[0]?.instanceId || "";
  select.innerHTML = instanceOptionsHtml(items, selected, editingDemo, scanLoaded);
  const hint = $("#agInstanceHint");
  if (hint) hint.textContent = instanceHintText(items, editingDemo, scanLoaded);
  const more = $("#agInstanceMore");
  if (more) {
    const text = unavailableHint(items);
    more.textContent = text;
    more.hidden = !text;
  }
  const empty = $("#agInstanceEmpty");
  if (empty) {
    empty.hidden = !scanLoaded || usableScans(items).length > 0;
    const text = $("#agInstanceEmptyText");
    if (text) text.textContent = emptyExecutorText(items);
  }
  select.dispatchEvent(new Event("change"));
}

function modelListFor(instanceId) {
  const provider = (state.agentSettings?.models?.providers ?? []).find((item) => item.instanceId === instanceId);
  const list = provider?.models ?? [];
  return [{ id: "", label: "跟随默认", note: "用这个 CLI 自己的默认模型" }, ...list];
}

function modelTriggerHtml(instanceId, modelId) {
  const list = modelListFor(instanceId);
  const model = list.find((item) => (item.id || "") === (modelId || "")) ?? list[0];
  const brand = modelBrand(model);
  return `<span class="model-mark brand-${brand.key}" id="agModelMark">${brand.svg ?? `<span>${esc(brand.mark)}</span>`}</span>
    <span class="model-trigger-copy"><strong id="agModelLabel">${esc(model.label ?? model.id ?? "跟随默认")}</strong></span>`;
}

// 这个助手的模型清单为什么是空的：直接用服务端报回的真实原因，不猜。
function providerEntry(instanceId) {
  return (state.agentSettings?.models?.providers ?? []).find((item) => item.instanceId === instanceId) ?? null;
}

function modelReasonText(instanceId) {
  const provider = providerEntry(instanceId);
  if (!provider) return "";
  const hasModels = (provider.models ?? []).length > 0;
  if (hasModels) return provider.reason ? `注意：${provider.reason}` : "";
  const label = provider.label ?? instanceId;
  return `${label} 没有检测到可用模型${provider.reason ? `：${provider.reason}` : ""}。选中后会回落到该 CLI 的默认模型。`;
}

function modelMenuHtml(instanceId, modelId) {
  return modelListFor(instanceId)
    .map((model) => {
      const brand = modelBrand(model);
      const active = (model.id || "") === (modelId || "");
      return `<button class="model-row ${active ? "active" : ""}" type="button" data-ag-model="${esc(model.id ?? "")}">
        <span class="model-mark brand-${brand.key}">${brand.svg ?? `<span>${esc(brand.mark)}</span>`}</span>
        <span class="model-copy"><strong>${esc(model.label ?? model.id ?? "跟随默认")}</strong></span>
      </button>`;
    })
    .join("");
}

function refreshAgentModelPicker(instanceId, modelId) {
  const hidden = $("#agModel");
  if (hidden) hidden.value = modelId ?? "";
  const list = modelListFor(instanceId);
  const model = list.find((item) => (item.id || "") === (modelId || "")) ?? list[0];
  const brand = modelBrand(model);
  const mark = $("#agModelMark");
  const label = $("#agModelLabel");
  if (mark) {
    mark.className = `model-mark brand-${brand.key}`;
    mark.innerHTML = brand.svg ?? `<span>${esc(brand.mark)}</span>`;
  }
  if (label) label.textContent = model.label ?? model.id ?? "跟随默认";
  const menu = $("#agModelMenu");
  if (menu) menu.innerHTML = modelMenuHtml(instanceId, modelId);
  const reason = $("#agModelReason");
  if (reason) {
    const text = modelReasonText(instanceId);
    reason.textContent = text;
    reason.hidden = !text;
  }
}

function renderAgentSettings() {
  const settings = state.agentSettings ?? { agents: [], scan: [], models: { providers: [], agents: [] } };
  const { agents, scan, models } = settings;
  const modelInfo = (agent) =>
    (models?.agents ?? []).find((item) => item.id === agent.id) ?? {
      model: agent.model ?? "",
      providerLabel: agent.instanceId || "未连接",
      providerKind: "other",
    };
  const editing = agents.find((a) => a.id === state.editingAgentId);
  const editingDemo = editing?.instanceId === "demo";
  const scanLoaded = settings.scanLoaded ?? false;
  const realScan = usableScans(scan);
  const selectedInstance = editing?.instanceId ?? realScan[0]?.instanceId ?? "";
  const selectedModel = editing
    ? modelInfo(editing).model || ""
    : (models?.providers ?? []).find((item) => item.instanceId === selectedInstance)?.current || "";
  const options = instanceOptionsHtml(scan, selectedInstance, editingDemo, scanLoaded);

  const modelOptionsFor = (instanceId, selected = "") => {
    const provider = (models?.providers ?? []).find((item) => item.instanceId === instanceId);
    const list = provider?.models ?? [];
    const current = selected || provider?.current || list[0]?.id || "";
    if (!list.length) return '<option value="">跟随默认</option>';
    return list
      .map((model) => `<option value="${esc(model.id)}" ${model.id === current ? "selected" : ""}>${esc(model.label ?? model.id)}</option>`)
      .join("");
  };

  const rows = agents
    .map((agent) => {
      const info = modelInfo(agent);
      const provider = (models?.providers ?? []).find((item) => item.instanceId === agent.instanceId);
      const modelLabel =
        (provider?.models ?? []).find((item) => item.id === info.model)?.label || info.model || "未选模型";
      const canPick = Boolean(provider) && provider.kind !== "demo";
      const isDemo = agent.instanceId === "demo";
      return `
      <div class="agent-row">
        <div class="who">
          <strong>${esc(agent.name)}${agent.primary ? '<span class="badge warn">主 Agent</span>' : ""}${isDemo ? '<span class="badge">演示</span>' : ""}</strong>
          <span>${esc(agent.role)}${agent.capability ? ` · ${esc(agent.capability)}` : ""}${isDemo ? " · 不会真正干活" : ""}</span>
          <button class="model-pill" data-action="agent-model" data-id="${esc(agent.id)}" ${canPick ? "" : "disabled"}>
            <span class="model-provider">${esc(info.providerLabel ?? provider?.label ?? "未连接")}</span>
            <span class="model-name">${esc(modelLabel)}</span>
            ${canPick ? ico("chevron", "ico-sm") : ""}
          </button>
        </div>
        <div class="row-actions">
          ${agent.primary ? "" : `<button class="btn btn-ghost btn-sm" data-action="agent-primary" data-id="${esc(agent.id)}">设为主</button>`}
          <button class="btn btn-ghost btn-sm" data-action="agent-edit" data-id="${esc(agent.id)}">编辑</button>
          <button class="icon-btn" data-action="agent-delete" data-id="${esc(agent.id)}" title="删除" aria-label="删除">${ico("x")}</button>
        </div>
      </div>`;
    })
    .join("");

  el.modalBody.innerHTML = `
    <p class="modal-note">先在这里配好 Agent（身份、能力、连接哪个助手），再去项目里「接入 Agent」直接调用。每位 Agent 的模型分开设置，换模型不会影响别人。</p>
    <div class="agent-settings-list">${rows || '<p class="modal-note">还没有配置 Agent，用下面的表单加一个。</p>'}</div>
    <div class="agent-form">
      <div class="field"><label>名字</label><input id="agName" value="${esc(editing?.name ?? "")}" placeholder="例如：小淀" autocomplete="off" /></div>
      <div class="field"><label>身份</label><input id="agRole" value="${esc(editing?.role ?? "")}" placeholder="例如：资料负责人" autocomplete="off" /></div>
      <div class="field"><label>能力</label><input id="agCapability" value="${esc(editing?.capability ?? "")}" placeholder="例如：读资料、列缺口、出提纲" autocomplete="off" /></div>
      <div class="field"><label>产物文件夹</label><input id="agArtifactFolder" value="${esc(editing?.artifactFolder ?? "")}" placeholder="例如：报表、代码（留空自动判断）" autocomplete="off" />
        <div class="hint">Agent 生成的文件放哪儿；项目里没有这个文件夹会自动建。</div>
      </div>
      <div class="field">
        <label>连接本机助手</label>
        <select id="agInstance">${options}</select>
        <div class="hint" id="agInstanceHint">${esc(instanceHintText(scan, editingDemo, scanLoaded))}</div>
        <button class="btn btn-ghost btn-sm" type="button" data-action="agent-rescan">重新检测</button>
        <div class="hint tz-dim" id="agInstanceMore"${unavailableHint(scan) ? "" : " hidden"}>${esc(unavailableHint(scan))}</div>
        <div class="agent-empty" id="agInstanceEmpty"${scanLoaded && !realScan.length ? "" : " hidden"}>
          <strong>这个实例没有可用的执行器</strong>
          <p id="agInstanceEmptyText">${esc(emptyExecutorText(scan))}</p>
          <button class="btn btn-dark btn-sm" type="button" data-action="open-models-settings">去添加 API 模型</button>
        </div>
      </div>
      <div class="field">
        <label>调用模型</label>
        <button class="model-trigger" type="button" id="agModelBtn" aria-haspopup="listbox" aria-expanded="false">
          ${modelTriggerHtml(selectedInstance, selectedModel)}
          ${ico("chevron", "ico-sm")}
        </button>
        <input type="hidden" id="agModel" value="${esc(selectedModel)}" />
        <div class="model-menu" id="agModelMenu" hidden>${modelMenuHtml(selectedInstance, selectedModel)}</div>
        <div class="hint" id="agModelReason" ${modelReasonText(selectedInstance) ? "" : "hidden"}>${esc(modelReasonText(selectedInstance))}</div>
        <div class="hint">只对这个 Agent 生效；换模型不会影响其他 Agent。</div>
      </div>
      <label class="checkline"><input type="checkbox" id="agPrimary" ${editing?.primary ? "checked" : ""} />设为主 Agent</label>
    </div>
    <div class="gateway-box">
      <div class="gateway-head">
        <strong>把 Arrow 当成一个 Agent 接入</strong>
        <span>外部脚本或别的编排器可以直接调它干活</span>
      </div>
      <div class="gateway-token">
        <code>${esc(settings.gatewayToken ?? "—")}</code>
        <button class="btn btn-ghost btn-sm" data-action="gateway-copy">复制 token</button>
        <button class="btn btn-ghost btn-sm" data-action="gateway-rotate">换一个</button>
      </div>
      <pre class="gateway-code">curl -X POST http://localhost:${location.port || 4930}/api/gateway/run \\
  -H "content-type: application/json" \\
  -H "x-tongzhou-token: ${esc(settings.gatewayToken ?? "TOKEN")}" \\
  -d '{"prompt":"看一下这个项目还差什么","wait":true}'</pre>
      <div class="hint">地址和 Agent 清单见 <code>/api/gateway/manifest</code>。外部调用遇到要授权写盘的动作会直接拒绝，不会偷偷改文件。</div>
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-action="close-modal">关闭</button>
      <button class="btn btn-dark" data-action="agent-save">${editing ? "更新 Agent" : "保存 Agent"}</button>
    </div>`;

  const instanceSelect = $("#agInstance");
  instanceSelect?.addEventListener("change", () => {
    const provider = (state.agentSettings?.models?.providers ?? []).find((item) => item.instanceId === instanceSelect.value);
    refreshAgentModelPicker(instanceSelect.value, provider?.current || "");
  });

  const modelBtn = $("#agModelBtn");
  const modelMenu = $("#agModelMenu");
  modelBtn?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!modelMenu) return;
    const open = modelMenu.hidden;
    modelMenu.hidden = !open;
    modelBtn.setAttribute("aria-expanded", String(open));
  });
  modelMenu?.addEventListener("click", (event) => {
    const row = event.target.closest("[data-ag-model]");
    if (!row) return;
    refreshAgentModelPicker($("#agInstance")?.value ?? "", row.dataset.agModel ?? "");
    modelMenu.hidden = true;
    modelBtn?.setAttribute("aria-expanded", "false");
  });
}

/* ---------- 每位 Agent 自己的模型 ---------- */

function openAgentModel(agentId) {
  const agent = (state.agentSettings?.agents ?? []).find((item) => item.id === agentId);
  if (!agent) return;
  renderAgentModelPicker(agentId, false);
}

const MODEL_MARK_SVG = {
  openai:
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path fill="currentColor" fill-opacity=".9" fill-rule="evenodd" transform="matrix(1 0 0 1 0.5 0.56)" d="M5.7531 5.4113L5.7531 3.9987C5.7531 3.88 5.7981 3.7906 5.9019 3.7313L8.7412 2.0963C9.1281 1.8731 9.5888 1.7694 10.0644 1.7694C11.8481 1.7694 12.9781 3.1519 12.9781 4.6231C12.9781 4.7275 12.9781 4.8463 12.9631 4.965L10.0194 3.2406C9.9394 3.1897 9.8466 3.1627 9.7519 3.1627C9.6571 3.1627 9.5643 3.1897 9.4844 3.2406L5.7531 5.4113ZM12.3838 10.9113L12.3838 7.5375C12.3837 7.3294 12.2944 7.1813 12.1156 7.0769L8.3844 4.9062L9.6031 4.2075C9.6473 4.1784 9.699 4.163 9.7519 4.163C9.8047 4.163 9.8565 4.1784 9.9006 4.2075L12.74 5.8431C13.5581 6.3181 14.1081 7.3294 14.1081 8.3106C14.1081 9.4406 13.4394 10.4812 12.3831 10.9125L12.3838 10.9113ZM4.8763 7.9394L3.6575 7.2256C3.5531 7.1662 3.5081 7.0769 3.5081 6.9581L3.5081 3.6869C3.5081 2.0963 4.7269 0.8919 6.3775 0.8919C7.0025 0.8919 7.5819 1.1 8.0725 1.4719L5.1437 3.1669C4.9656 3.2706 4.8763 3.4194 4.8763 3.6275L4.8763 7.9388L4.8763 7.9394ZM7.5 9.455L5.7531 8.4738L5.7531 6.3925L7.5 5.4113L9.2469 6.3925L9.2469 8.4738L7.5 9.455ZM8.6225 13.9738C7.9975 13.9738 7.4181 13.7662 6.9275 13.3944L9.8563 11.6994C10.0344 11.5956 10.1237 11.4469 10.1237 11.2387L10.1237 6.9275L11.3575 7.6412C11.4619 7.7006 11.5063 7.79 11.5063 7.9088L11.5063 11.1794C11.5063 12.77 10.2725 13.9738 8.6225 13.9738ZM5.0994 10.6594L2.2594 9.0237C1.4419 8.5481 0.8919 7.5375 0.8919 6.5562C0.8899 5.9987 1.0544 5.4533 1.3643 4.9897C1.6742 4.5262 2.1153 4.1657 2.6313 3.9544L2.6313 7.3438C2.6312 7.5519 2.7206 7.7006 2.8987 7.805L6.6156 9.9606L5.3969 10.6594C5.3527 10.6885 5.301 10.704 5.2481 10.704C5.1952 10.704 5.1435 10.6885 5.0994 10.6594ZM4.9356 13.0969C3.2556 13.0969 2.0219 11.8338 2.0219 10.2725C2.0219 10.1538 2.0369 10.035 2.0512 9.9163L4.98 11.61C5.1588 11.7144 5.3369 11.7144 5.515 11.61L9.2462 9.455L9.2462 10.8675C9.2463 10.9862 9.2025 11.0756 9.0981 11.135L6.2588 12.77C5.8719 12.9931 5.4113 13.0969 4.9356 13.0969ZM8.6225 14.8656C9.4791 14.8657 10.3094 14.5699 10.9731 14.0283C11.6367 13.4866 12.0928 12.7324 12.2644 11.8931C13.9294 11.4619 15 9.9 15 8.31C15 7.2694 14.5544 6.2587 13.7513 5.53C13.8256 5.2175 13.87 4.9056 13.87 4.5938C13.87 2.4681 12.1456 0.8769 10.1537 0.8769C9.7525 0.8769 9.3663 0.9363 8.9788 1.0706C8.285 0.3878 7.3516 0.0035 6.3781 0C5.5214 -0 4.691 0.2959 4.0274 0.8376C3.3638 1.3794 2.9077 2.1338 2.7362 2.9731C1.0706 3.4044 0 4.9656 0 6.5562C0 7.5975 0.4456 8.6081 1.2487 9.3362C1.1744 9.6488 1.13 9.9613 1.13 10.2731C1.13 12.3988 2.8544 13.9894 4.8463 13.9894C5.2475 13.9894 5.6337 13.93 6.0212 13.7963C6.7151 14.4794 7.6488 14.8637 8.6225 14.8669L8.6225 14.8656Z"/></svg>',
  claude:
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path fill="currentColor" transform="matrix(1 0 0 1 0.598475 0.59801)" d="M2.9052 9.8444L5.8178 8.2086L5.8659 8.068L5.8178 7.9903L5.6772 7.9903L5.1886 7.9607L3.5232 7.9163L2.0799 7.857L0.6809 7.7831L0.3293 7.709L0 7.276L0.0333 7.0576L0.3293 6.8578L0.7513 6.8948L1.6876 6.9577L3.0939 7.0539L4.1117 7.1132L5.6216 7.2723L5.8623 7.2723L5.8956 7.176L5.8141 7.1169L5.7513 7.0576L4.2968 6.0732L2.7238 5.0296L1.8986 4.43L1.4507 4.1265L1.2249 3.8416L1.1288 3.2198L1.5322 2.772L2.0762 2.809L2.2131 2.8459L2.7646 3.2679L3.9415 4.1783L5.4773 5.3108L5.7031 5.4995L5.7919 5.4366L5.803 5.3922L5.7031 5.222L4.8667 3.712L3.9748 2.1761L3.5787 1.5396L3.4752 1.1583C3.4359 1.011 3.4147 0.8593 3.4122 0.7068L3.8749 0.0814L4.1302 0L4.7445 0.0814L5.0036 0.3072L5.3849 1.1805L6.0029 2.5573L6.9615 4.4263L7.2426 4.9814L7.3944 5.4959L7.45 5.655L7.5462 5.655L7.5462 5.5661L7.6239 4.5114L7.7682 3.2198L7.9088 1.5544L7.957 1.0844L8.1901 0.5218L8.6527 0.2183L9.0117 0.3922L9.3078 0.8141L9.2671 1.0881L9.0894 2.2317L8.7453 4.0229L8.5195 5.222L8.6491 5.222L8.8008 5.0703L9.4077 4.2635L10.4255 2.9903L10.877 2.4833L11.4026 1.9244L11.7393 1.658L12.3759 1.658L12.8459 2.3538L12.6349 3.0717L11.9799 3.9044L11.4359 4.6077L10.6549 5.6587L10.1664 6.4988L10.2108 6.5654L10.3256 6.5543L12.0872 6.1805L13.0383 6.0066L14.1745 5.8104L14.689 6.051L14.7445 6.2953L14.5409 6.7949L13.327 7.0947L11.9022 7.3796L9.7816 7.883L9.7556 7.9015L9.7852 7.9385L10.74 8.0273L11.1472 8.0495L12.1464 8.0495L14.008 8.1864L14.4965 8.5084L14.7889 8.9007L14.7408 9.2005L13.9895 9.5817L12.9792 9.3411L10.6179 8.7786L9.8074 8.575L9.6964 8.575L9.6964 8.6416L10.37 9.3004L11.606 10.4181L13.153 11.8578L13.2308 12.213L13.0309 12.4943L12.82 12.4647L11.4581 11.4432L10.9325 10.9807L9.7445 9.9814L9.6668 9.9814L9.6668 10.085L9.9406 10.4846L11.3877 12.6572L11.4617 13.3233L11.3582 13.5417L10.9843 13.6712L10.5735 13.5972L9.726 12.4092L8.8526 11.0695L8.1494 9.8704L8.0643 9.9184L7.6498 14.3966L7.4536 14.626L7.0021 14.8L6.6284 14.515L6.4285 14.0524L6.6284 13.142L6.8689 11.9539L7.065 11.0102L7.2426 9.8371L7.3463 9.4485L7.3389 9.4225L7.2538 9.4336L6.3693 10.6476L5.0221 12.4647L3.9562 13.6046L3.7009 13.7045L3.2605 13.475L3.3012 13.068L3.5492 12.7052L5.0221 10.8326L5.9103 9.6705L6.484 9.0006L6.484 8.9044L6.447 8.9044L2.5351 11.447L1.8393 11.5358L1.5396 11.2545L1.5766 10.7919L1.7172 10.6401L2.8941 9.8296L2.8904 9.8296L2.9052 9.8444Z"/></svg>',
  deepseek:
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path fill="currentColor" transform="matrix(1 0 0 1 0 1.92752)" d="M15.8318 1.0087C15.6624 0.924 15.5893 1.0855 15.4903 1.1676C15.4565 1.1941 15.4278 1.2285 15.399 1.2603C15.1514 1.5303 14.8621 1.7077 14.4838 1.6865C13.9311 1.6548 13.4591 1.8322 13.0421 2.2637C12.9534 1.7315 12.6589 1.4138 12.2104 1.2099C11.9754 1.104 11.7384 0.9981 11.5739 0.7678C11.4594 0.6036 11.4283 0.4209 11.3707 0.2409C11.3343 0.1323 11.2979 0.0211 11.1755 0.0026C11.0421 -0.0186 10.9901 0.0952 10.9378 0.1906C10.7293 0.5798 10.6482 1.0087 10.6565 1.443C10.6744 2.42 11.0788 3.1984 11.8817 3.7518C11.9731 3.8153 11.9966 3.8789 11.9678 3.9715C11.9132 4.1622 11.8477 4.3475 11.7904 4.5382C11.754 4.66 11.6994 4.6864 11.5713 4.6335C11.1308 4.4455 10.7502 4.1675 10.4136 3.8312C9.8427 3.2672 9.3263 2.645 8.6826 2.1578C8.5336 2.0455 8.3804 1.9386 8.2235 1.8375C7.5666 1.1861 8.3096 0.6513 8.4817 0.5877C8.6614 0.5215 8.5443 0.2938 7.9627 0.2965C7.3812 0.2991 6.8494 0.4977 6.1715 0.7625C6.0723 0.8022 5.968 0.8313 5.8614 0.8552C5.2458 0.736 4.6071 0.7095 3.9395 0.7863C2.6828 0.9293 1.679 1.5356 0.9409 2.5709C0.0546 3.8153 -0.1543 5.2292 0.1016 6.704C0.3697 8.2583 1.1471 9.5451 2.3412 10.5512C3.5797 11.5944 5.0059 12.1054 6.6329 12.0075C7.6212 11.9492 8.7213 11.8142 9.9625 10.7419C10.2755 10.9007 10.6042 10.9643 11.149 11.0119C11.569 11.0516 11.9731 10.9907 12.2859 10.9245C12.776 10.8186 12.7419 10.3553 12.5649 10.2705C11.1281 9.5874 11.4435 9.8654 11.1569 9.6404C11.887 8.7587 12.9872 7.8425 13.4174 4.8744C13.4515 4.6388 13.4227 4.4905 13.4174 4.2999C13.4148 4.1834 13.4406 4.1383 13.5714 4.1251C13.9311 4.0828 14.2806 3.9821 14.6013 3.8021C15.532 3.2831 15.9076 2.4306 15.9963 1.4085C16.0096 1.2523 15.9937 1.0908 15.8318 1.0087ZM7.7202 10.207C6.3281 9.0896 5.6526 8.7216 5.3736 8.7375C5.1128 8.7534 5.1598 9.0579 5.217 9.2564C5.2769 9.4524 5.3554 9.5874 5.4649 9.7595C5.5404 9.8734 5.5927 10.0428 5.3891 10.1699C4.9407 10.4532 4.1612 10.0746 4.1248 10.0561C3.2173 9.5106 2.4584 8.7904 1.9239 7.8055C1.4076 6.8576 1.1081 5.8409 1.0584 4.7553C1.0452 4.4932 1.121 4.4005 1.3762 4.3528C1.7122 4.2873 2.0568 4.2784 2.3958 4.3264C3.817 4.5382 5.0271 5.1869 6.0411 6.2142C6.62 6.7993 7.0579 7.4984 7.5093 8.1815C7.9889 8.9069 8.5052 9.598 9.1622 10.1646C9.3942 10.3632 9.5792 10.5141 9.7566 10.6253C9.2221 10.6862 8.3301 10.6995 7.7202 10.207ZM8.3877 5.825C8.3877 5.7085 8.4791 5.6158 8.5939 5.6158C8.6199 5.6162 8.6433 5.6207 8.6641 5.629C8.7036 5.6442 8.7375 5.6711 8.7613 5.7061C8.7851 5.7412 8.7976 5.7826 8.7971 5.825C8.7975 5.8523 8.7924 5.8793 8.7822 5.9047C8.7721 5.93 8.757 5.953 8.7378 5.9725C8.7187 5.9919 8.6959 6.0074 8.6707 6.018C8.6455 6.0286 8.6185 6.0341 8.5912 6.0341C8.5641 6.0341 8.5372 6.0286 8.5121 6.0179C8.4871 6.0073 8.4645 5.9918 8.4455 5.9724C8.4265 5.9529 8.4117 5.9298 8.4017 5.9045C8.3918 5.8792 8.387 5.8521 8.3877 5.825ZM10.4606 6.9106C10.3278 6.9662 10.1948 7.0138 10.0667 7.0191C9.8688 7.0297 9.6523 6.9476 9.5352 6.847C9.3525 6.6908 9.2221 6.6034 9.1674 6.3307C9.144 6.2142 9.1569 6.0342 9.1777 5.9309C9.2247 5.7085 9.1724 5.5655 9.0189 5.4358C8.8938 5.3298 8.7346 5.3007 8.5598 5.3007C8.4946 5.3007 8.4347 5.2716 8.3904 5.2478C8.3688 5.2374 8.3495 5.2227 8.3339 5.2046C8.3182 5.1865 8.3065 5.1653 8.2994 5.1425C8.2923 5.1196 8.29 5.0955 8.2927 5.0717C8.2954 5.0479 8.3029 5.0249 8.3149 5.0042C8.3331 4.9671 8.4218 4.8771 8.4427 4.8612C8.6799 4.7235 8.9537 4.7685 9.2065 4.8718C9.4412 4.9697 9.6182 5.1498 9.8741 5.404C10.1349 5.7111 10.1819 5.7959 10.3302 6.0262C10.4477 6.2062 10.5546 6.3916 10.6274 6.6034C10.672 6.7358 10.6145 6.8443 10.4606 6.9106Z"/></svg>',
  kimi:
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" transform="matrix(1 0 0 1 1.6 2.00099)" d="M13.3331 1.3357L13.3331 1.3351C13.333 1.1112 13.2766 0.891 13.1691 0.6946C13.0615 0.498 12.9062 0.3317 12.7175 0.2108C12.5288 0.09 12.3127 0.0186 12.0892 0.0032C11.8656 -0.0123 11.6418 0.0288 11.4383 0.1225C11.2347 0.2162 11.0581 0.3597 10.9245 0.5396C10.7909 0.7195 10.7047 0.9301 10.6739 1.152C10.643 1.374 10.6685 1.6001 10.7479 1.8097C10.8274 2.0192 10.9582 2.2054 11.1285 2.351C10.9625 2.571 10.7618 2.8044 10.7618 2.8044C10.7618 2.8044 11.8025 2.671 11.9971 2.6711C12.1726 2.6711 12.3464 2.6366 12.5085 2.5695C12.6706 2.5024 12.8179 2.404 12.942 2.2799C13.0661 2.1559 13.1645 2.0085 13.2316 1.8464C13.2986 1.6845 13.3331 1.511 13.3331 1.3357ZM7.1247 0.4657L5.1542 5.074L2.3034 5.0743L2.3034 0.5384L0 0.5384L0 12.0524L2.3034 12.0517L2.3034 7.3437L6.456 7.3437C6.8811 7.3441 7.289 7.1756 7.5899 6.8753C7.8803 6.5855 8.0482 6.1958 8.06 5.7868L8.06 12.2197L10.33 12.219L10.33 7.343C10.3295 6.7412 10.0901 6.1642 9.6645 5.7387C9.2389 5.3132 8.6618 5.0741 8.06 5.0737L6.1516 5.0739L6.5453 5.0737C6.8855 5.0737 7.2182 4.9737 7.5021 4.7862C7.786 4.5987 8.0085 4.332 8.142 4.0191L9.662 0.4657L7.1247 0.4657Z"/></svg>',
  glm:
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path fill="currentColor" fill-opacity=".9" transform="matrix(1 0 0 1 1.25 2.375)" d="M6.8092 0L5.5837 1.6613L0.3675 1.6613L1.5922 0L6.81 0L6.8092 0ZM13.08 9.5895L11.856 11.25L6.6577 11.25L7.8802 9.5895L13.0807 9.5895L13.08 9.5895ZM13.5 0L5.211 11.25L0 11.25L8.289 0L13.5 0Z"/></svg>',
  hunyuan:
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" transform="matrix(1 0 0 1 0.0499878 0)" d="M2.328 2.3442C0.776 3.9062 0 5.7914 0 7.9999C0 10.2084 0.776 12.0936 2.328 13.6555C3.0736 14.4059 3.9336 14.9842 4.9079 15.3904C5.8824 15.7967 6.8972 15.9998 7.9521 15.9998C9.007 15.9998 10.0217 15.7967 10.9962 15.3904C11.9705 14.9842 12.8305 14.4059 13.5761 13.6555C15.1281 12.0936 15.9041 10.2084 15.9041 7.9999C15.9041 5.7914 15.1281 3.9062 13.5761 2.3442C12.8305 1.5938 11.9705 1.0155 10.9962 0.6094C10.0217 0.2031 9.007 0 7.9521 0C6.8972 0 5.8824 0.2031 4.9079 0.6094C3.9336 1.0155 3.0736 1.5938 2.328 2.3442ZM4.0184 6.0598C4.2834 5.7703 4.4304 5.3887 4.4303 4.9962C4.4303 4.128 3.7318 3.4251 2.8693 3.4251C2.5839 3.4257 2.3041 3.5047 2.0604 3.6533C1.8652 3.7724 1.6992 3.9326 1.5735 4.122C1.8821 3.6077 2.2535 3.1286 2.6826 2.6967C4.0802 1.2902 5.9757 0.5 7.9521 0.5C8.4404 0.5 8.9239 0.5482 9.3961 0.6421C11.7879 1.2034 13.5711 3.3631 13.572 5.9442C13.572 8.2268 12.3208 10.1746 10.3376 10.9804C10.0311 11.117 9.5453 11.2012 9.1886 11.2012C7.8134 11.2012 6.6995 10.0802 6.6995 8.6962C6.6995 8.5266 6.7162 8.3609 6.7482 8.2007C7.1328 8.071 7.5358 8.0038 7.9418 8.0016L7.9501 8.0016C10.0084 8.002 11.675 6.323 11.675 4.2529L11.675 4.2346C11.6747 4.1743 11.673 4.1131 11.67 4.0536C11.6702 4.0586 11.6705 4.0637 11.6707 4.0687C11.5971 2.5063 10.592 1.2156 9.2087 0.7204C9.2108 0.7212 9.213 0.722 9.2151 0.7227C8.8414 0.5882 8.44 0.5118 8.0218 0.5037C9.5896 0.5425 10.8479 1.8305 10.8479 3.4167C10.8479 4.7551 9.935 5.9183 8.6369 6.2522C7.6489 6.4831 6.9192 7.2667 6.7482 8.2007C6.6729 8.2265 6.5978 8.2544 6.5241 8.2851C6.0721 8.4735 5.6614 8.7497 5.3155 9.0979C4.9695 9.446 4.6951 9.8593 4.5079 10.3142C4.3207 10.7691 4.2244 11.2567 4.2244 11.749C4.2244 12.2413 4.3207 12.7289 4.5079 13.1838C4.6951 13.6386 4.9695 14.052 5.3155 14.4001C5.6614 14.7483 6.0721 15.0244 6.5241 15.2129C6.9761 15.4013 7.4605 15.4983 7.9498 15.4983C7.846 15.4983 7.7424 15.4962 7.6392 15.4919C4.7401 15.3298 2.4358 12.9116 2.4358 9.9507C2.4334 8.4965 3.0017 7.0995 4.0184 6.0598ZM7.2466 15.4656C7.3769 15.4778 7.5078 15.4866 7.6392 15.4919C7.6483 15.4925 7.6574 15.493 7.6665 15.4934C7.5255 15.488 7.3855 15.4787 7.2466 15.4656ZM7.2466 15.4656C7.0884 15.4507 6.9311 15.4308 6.7748 15.4056C6.9305 15.4305 7.0878 15.4506 7.2466 15.4656ZM8.0077 0.5003C8.034 0.5005 8.0602 0.5008 8.0864 0.5013C8.081 0.5015 8.0756 0.5016 8.0702 0.5018C8.0493 0.5011 8.0285 0.5006 8.0077 0.5003Z"/></svg>',
  minimax:
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" transform="matrix(1 0 0 1 0 1.00008)" d="M6.49 11.5982L6.49 6.4421L6.491 6.4421L6.4839 6.4381L6.4739 6.4381L6.4739 3.016C6.484 2.4406 6.4739 1.8543 6.494 1.2779C6.554 0.7756 7.5926 0.6806 7.6296 1.381C7.6197 4.1717 7.6197 6.9774 7.6197 9.7721C7.6617 10.1364 8.4181 10.3365 8.4182 9.4049C8.4143 8.3653 8.4176 7.3222 8.4209 6.2785C8.4262 4.626 8.4314 2.9724 8.4081 1.33C8.3901 0.0222 6.4229 -0.6673 5.7745 0.9127C5.6704 1.1107 5.6784 1.6043 5.683 1.888C5.6838 1.9369 5.6845 1.9795 5.6845 2.0134C5.6845 4.2307 5.6945 6.4491 5.6945 8.6675C5.6945 9.568 5.6845 10.4575 5.6845 11.3581C5.5354 12.1226 4.6068 12.1336 4.6168 11.3701C4.6268 10.7828 4.6268 10.1884 4.6268 9.602C4.6268 9.1397 4.6168 8.6715 4.6168 8.1982C4.6168 7.4677 4.6268 6.7333 4.6268 6.0028C4.6268 5.6326 4.6168 5.2684 4.6168 4.9022C4.6068 4.5049 4.3467 4.1397 4.2366 4.0246C3.9494 3.6994 3.6502 3.5113 3.2 3.5513C2.1603 3.6254 1.8822 4.4239 1.8821 5.4045C1.8822 6.1869 1.8822 6.9624 1.8721 7.7379C1.665 8.6785 0.7855 8.2912 0.7955 7.7159C0.7997 7.5913 0.7997 7.4647 0.7996 7.3376C0.7994 7.1359 0.7993 6.9327 0.8165 6.7333C0.8585 6.0769 0 6.1799 0 6.6182L0 7.959C0.054 9.561 2.3975 9.8822 2.6846 7.948C2.6746 7.5088 2.6746 7.0815 2.6746 6.6412C2.6856 6.0839 2.6746 5.5305 2.6967 4.9652C2.7067 4.5439 3.1749 4.2007 3.5652 4.4929C3.7653 4.636 3.8153 4.8171 3.8153 5.0462L3.8153 6.8774C3.8153 7.4025 3.8141 7.9279 3.8129 8.4539C3.8104 9.5091 3.808 10.5665 3.8153 11.6282C3.8253 12.894 6.1418 13.3443 6.49 11.5982ZM9.5308 1.2519L9.5308 6.402L9.5338 6.402L9.5338 10.9929C9.5338 11.5802 9.5338 12.1556 9.5128 12.7319C9.4638 13.2452 8.4251 13.3303 8.3871 12.6278L8.3871 11.152C8.3551 10.7977 7.6477 10.5986 7.5986 11.4361L7.5986 12.6799C7.6166 13.9867 9.5939 14.6771 10.2412 13.0982C10.337 12.9008 10.3287 12.4123 10.3239 12.1286C10.323 12.0772 10.3223 12.0325 10.3223 11.9975L10.3223 1.491C10.4804 0.7166 11.409 0.7166 11.399 1.48C11.3889 2.0664 11.3889 2.6497 11.3889 3.2471L11.3889 7.94C11.421 8.6304 11.8182 9.3138 12.8068 9.2908C13.8555 9.2058 14.1346 8.4203 14.1346 7.4257L14.1346 5.1043C14.3408 4.1527 15.2313 4.5509 15.2113 5.1163C15.2062 5.2581 15.2074 6.0234 15.2087 6.886C15.2105 8.0678 15.2126 9.4323 15.1993 9.626C15.1613 10.2844 16.0098 10.1804 16.0098 9.7401L16.0098 4.8871C15.9608 3.2851 13.6243 2.9639 13.3342 4.8981L13.3342 6.1969C13.3342 6.343 13.3349 6.4882 13.3356 6.6326C13.3377 7.0502 13.3398 7.4621 13.3241 7.8739C13.3031 8.3022 12.8358 8.6374 12.4556 8.3522C12.2545 8.1981 12.1954 8.029 12.1955 7.7889C12.2055 7.1825 12.2055 6.5741 12.2054 5.9678C12.1999 5.1785 12.1999 4.3862 12.1999 3.5938C12.2 2.801 12.2 2.008 12.1945 1.2179C12.1844 -0.0489 9.869 -0.5062 9.5308 1.2519Z"/></svg>',
  auto:
    '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path fill="currentColor" fill-opacity=".7" fill-rule="evenodd" transform="matrix(1 0 0 1 0.895385 0.380517)" d="M12.2132 4.6692Q10.9913 2.5528 8.6307 1.9203Q6.2701 1.2878 4.1536 2.5097Q2.7604 3.3141 1.9723 4.7052Q1.2066 6.0568 1.2026 7.6101Q1.2025 7.6406 1.2022 7.6988Q1.2014 7.8919 1.2059 8.0117Q1.3213 7.951 1.5104 7.8418Q1.592 7.7947 1.6356 7.7697L2.774 7.1167L3.3711 8.1577L2.2326 8.8106Q2.1906 8.8347 2.1106 8.8809Q1.6768 9.1315 1.4842 9.2033Q1.0266 9.3741 0.6429 9.1964Q0.1745 8.9796 0.0523 8.4531Q0 8.228 0.0023 7.6937Q0.0025 7.6365 0.0026 7.607Q0.0074 5.7391 0.9282 4.1137Q1.8774 2.4383 3.5536 1.4705Q6.1005 0 8.9413 0.7612Q11.782 1.5223 13.2524 4.0692L12.2132 4.6692ZM9.028 10.3888L8.4488 8.4195L5.7585 8.4195L5.1793 10.3888L4.028 10.0502L5.2459 5.9095Q5.4276 5.2914 5.9435 4.9054Q6.4594 4.5194 7.1036 4.5194Q7.7479 4.5194 8.2638 4.9054Q8.7796 5.2914 8.9614 5.9095L10.1793 10.0502L9.028 10.3888ZM7.8102 6.2481L8.0959 7.2195L6.1114 7.2195L6.3971 6.2481Q6.5526 5.7194 7.1036 5.7194Q7.6547 5.7194 7.8102 6.2481ZM5.5766 13.3182Q3.216 12.6857 1.9941 10.5692L0.9549 11.1692Q2.4253 13.7161 5.266 14.4773Q8.1067 15.2385 10.6536 13.768Q12.3324 12.7988 13.2818 11.12Q14.2027 9.4914 14.2047 7.6206Q14.2048 7.591 14.2049 7.5333Q14.2064 6.9981 14.1536 6.7727Q14.0301 6.2453 13.5599 6.0296Q13.175 5.853 12.7173 6.0262Q12.5248 6.0991 12.0916 6.3522Q12.0112 6.3992 11.9691 6.4236L10.8345 7.0818L11.4367 8.1198L12.5713 7.4616Q12.6151 7.4362 12.697 7.3883Q12.8856 7.2781 13.0007 7.2169Q13.0054 7.3368 13.0049 7.53Q13.0048 7.5884 13.0047 7.6194Q13.0031 9.175 12.2372 10.5293Q11.449 11.9232 10.0536 12.7288Q7.9372 13.9507 5.5766 13.3182Z"/></svg>',
  step:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="6" height="6" fill="currentColor"/><rect x="12" y="12" width="6" height="6" fill="currentColor"/><rect x="12" y="5" width="6" height="6" fill="currentColor" opacity=".55"/><rect x="5" y="12" width="6" height="6" fill="currentColor" opacity=".55"/></svg>',
};

function modelBrand(model) {
  const text = `${model?.id ?? ""} ${model?.label ?? ""}`.toLowerCase();
  if (!String(model?.id ?? "").trim()) return { key: "auto", svg: MODEL_MARK_SVG.auto };
  if (text.includes("kimi")) return { key: "kimi", svg: MODEL_MARK_SVG.kimi };
  if (text.includes("deepseek")) return { key: "deepseek", svg: MODEL_MARK_SVG.deepseek };
  if (text.includes("minimax")) return { key: "minimax", svg: MODEL_MARK_SVG.minimax };
  if (text.includes("glm") || text.includes("zhipu")) return { key: "glm", svg: MODEL_MARK_SVG.glm };
  if (text.includes("claude") || text.includes("anthropic")) return { key: "claude", svg: MODEL_MARK_SVG.claude };
  if (text.includes("gpt") || text.includes("openai") || /\bo[34]\b/.test(text)) return { key: "openai", svg: MODEL_MARK_SVG.openai };
  if (text.includes("step")) return { key: "step", svg: MODEL_MARK_SVG.step };
  if (text.includes("xiaomi")) return { key: "xiaomi", mark: "mi" };
  if (text.includes("gemini")) return { key: "gemini", mark: "G" };
  if (text.includes("hunyuan") || /\bhy[34]/.test(text)) return { key: "hunyuan", svg: MODEL_MARK_SVG.hunyuan };
  if (text.includes("qwen")) return { key: "qwen", mark: "Q" };
  return { key: "custom", mark: String(model?.label ?? model?.id ?? "?").slice(0, 1).toUpperCase() };
}

// 设置弹窗（settings.js）复用同一套品牌图标，避免两处映射各写一份。
window.arrowModelBrand = modelBrand;

function renderAgentModelPicker(agentId, customMode) {
  const settings = state.agentSettings;
  const agent = (settings?.agents ?? []).find((item) => item.id === agentId);
  if (!agent) return;
  const models = settings.models ?? { providers: [], agents: [] };
  const provider = (models.providers ?? []).find((item) => item.instanceId === agent.instanceId);
  const info = (models.agents ?? []).find((item) => item.id === agentId);
  const current = info?.model ?? agent.model ?? "";
  const list = provider?.models ?? [];
  el.modalTitle.textContent = "选择模型";
  el.modalBody.innerHTML = `
    <p class="modal-note">${esc(agent.name)} 连接的是 <b>${esc(provider?.label ?? agent.instanceId)}</b>。模型只对这个 Agent 生效，不会改别的 Agent。</p>
    <div class="model-picker">
      ${
        list
          .map((model) => {
            const brand = modelBrand(model);
            return `
        <button class="model-row ${model.id === current ? "active" : ""}" data-action="model-choose" data-id="${esc(agentId)}" data-model="${esc(model.id)}">
          <span class="model-mark brand-${brand.key}">${brand.svg ?? `<span>${esc(brand.mark)}</span>`}</span>
          <span class="model-copy"><strong>${esc(model.label)}</strong></span>
        </button>`;
          })
          .join("") ||
        `<p class="modal-note">这个助手没有公布模型清单，可以直接填模型 ID。</p>`
      }
      <button class="model-row custom" data-action="model-custom" data-id="${esc(agentId)}">
        <span class="model-mark brand-custom"><span>+</span></span>
        <span class="model-copy"><strong>配置自定义模型</strong></span>
      </button>
      ${
        customMode
          ? `<div class="field"><label>模型 ID</label><input id="customModel" value="${esc(current)}" placeholder="例如 gpt-6-sol" autocomplete="off" /><div class="hint">填这个助手真正认识的模型 ID。</div></div>
             <button class="btn btn-dark" data-action="model-custom-save" data-id="${esc(agentId)}">使用这个模型</button>`
          : ""
      }
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-action="settings-agents">返回 Agent 设置</button>
      <button class="btn btn-ghost" data-action="close-modal">关闭</button>
    </div>`;
}

async function chooseAgentModel(agentId, model) {
  try {
    await api("/api/settings/models", { method: "PATCH", body: { agentId, model } });
    toast("模型已切换，只对这个 Agent 生效");
    await loadAgentSettings();
    renderAgentModelPicker(agentId, false);
  } catch (error) {
    toast(error.message);
  }
}

async function saveAgent() {
  const instanceId = $("#agInstance")?.value ?? "";
  if (!instanceId) return toast("先选一个真正干活的助手：本机 CodeBuddy/Codex，或先添加 API 模型");
  if (instanceId === "demo") return toast("演示助手不会真正干活，请换成真实执行器");
  const body = {
    id: state.editingAgentId || undefined,
    name: $("#agName")?.value.trim() ?? "",
    role: $("#agRole")?.value.trim() ?? "协作助手",
    capability: $("#agCapability")?.value.trim() ?? "",
    artifactFolder: $("#agArtifactFolder")?.value.trim() ?? "",
    instanceId,
    model: $("#agModel")?.value ?? "",
    primary: Boolean($("#agPrimary")?.checked),
  };
  if (!body.name) return toast("给 Agent 起个名字");
  try {
    await api("/api/settings/agents", { method: "POST", body });
    state.editingAgentId = null;
    await loadAgentSettings();
    await loadState();
    toast("Agent 已保存");
  } catch (error) {
    toast(error.message);
  }
}

function targetAgentModal() {
  const p = project();
  if (!p) return toast("先选一个项目");
  if (!p.assistants.length) return toast("项目里还没有 Agent，先接入一个");
  const rows = [
    `
    <button class="pick-row ${!state.targetAgent ? "on" : ""}" data-action="set-target" data-id="" data-name="自动">
      <span class="pick-name">自动</span>
      <span class="pick-desc">由这个项目的主 Agent 接；没设主 Agent 时按项目默认走</span>
    </button>`,
    ...p.assistants.map(
      (a) => `
      <button class="pick-row ${state.targetAgent === a.id ? "on" : ""}" data-action="set-target" data-id="${a.id}" data-name="${esc(a.name)}">
        ${avatar(a.name, a.color, "avatar-xs")}
        <span class="pick-name">${esc(a.name)}${a.primary ? '<i class="primary-tag">主</i>' : ""}</span>
        <span class="pick-desc">${esc(a.role)}${a.capability ? ` · ${esc(a.capability)}` : ""}</span>
      </button>`,
    ),
  ].join("");
  openModal("这句话派给谁", `<div class="pick-list">${rows}</div>`);
}

function handoffModal(messageId, fromName, mode) {
  const p = project();
  if (!p) return;
  const isReview = mode === "review";
  const agents = p.assistants.filter((a) => a.name !== fromName);
  const people = (p.members ?? []).filter((m) => m.name !== fromName && m.name !== "我");
  if (!agents.length && !people.length) return toast("项目里没有别人，先加成员或接一位 Agent");
  state.handoffDraft = { messageId, fromName, mode };
  state.handoffTo = "";
  openModal(
    isReview ? `请谁复核 ${fromName}` : `交给谁接着做`,
    `
    <div class="field">
      <label>${isReview ? "复核人" : "接手人"}</label>
      <div class="pick-list">
        ${people
          .map(
            (m) => `
          <button class="pick-row" data-action="handoff-to" data-id="member:${esc(m.name)}">
            ${avatar(m.name, m.color ?? "#6b5a45", "avatar-xs")}
            <span class="pick-name">${esc(m.name)}</span>
            <span class="pick-desc">成员 · 会 @ 他本人</span>
          </button>`,
          )
          .join("")}
        ${agents
          .map(
            (a) => `
          <button class="pick-row" data-action="handoff-to" data-id="${a.id}">
            ${avatar(a.name, a.color, "avatar-xs")}
            <span class="pick-name">${esc(a.name)}${a.primary ? '<i class="primary-tag">主</i>' : ""}</span>
            <span class="pick-desc">${esc(a.role)}${a.capability ? ` · ${esc(a.capability)}` : ""}</span>
          </button>`,
          )
          .join("")}
      </div>
    </div>
    <div class="field">
      <label>${isReview ? "重点看什么" : "补充说明"}</label>
      <input id="handoffNote" placeholder="${isReview ? "例如：只看数据口径对不对" : "例如：接着写第三章，别改前面的"}" autocomplete="off" />
      <div class="hint">${isReview ? "会 @ 他本人，逐条挑问题，不重写整份。" : "会 @ 接手的人，把上一位的产出一起带过去。"}</div>
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-action="close-modal">取消</button>
      <button class="btn btn-dark" data-action="handoff-go">${isReview ? "请它复核" : "交过去"}</button>
    </div>`,
  );
}

function addTaskModal() {
  openModal(
    "加一步",
    `
    <div class="field">
      <label>这一步要做什么</label>
      <input id="taskTitle" placeholder="例如：整理访谈记录" autocomplete="off" />
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-action="close-modal">取消</button>
      <button class="btn btn-dark" data-action="create-task">加上</button>
    </div>`,
  );
  setTimeout(() => $("#taskTitle")?.focus(), 30);
}

function assignTaskModal() {
  const p = project();
  if (!p) return;
  const people = uniquePeople(p);
  openModal(
    "派任务",
    `
    <p class="modal-note">任务派给别人（人或 Agent）。完成打勾后，会自动出现在「成员动态」。</p>
    <div class="field">
      <label>要做的事</label>
      <input id="assignTitle" placeholder="例如：把访谈记录拆成问题清单" autocomplete="off" />
    </div>
    <div class="field">
      <label>负责人</label>
      <select id="assignOwner">
        ${people
          .map((person) => `<option value="${esc(person.name)}">${esc(person.name)}（${person.kind === "agent" ? "Agent" : "成员"} · ${esc(person.role)}）</option>`)
          .join("")}
      </select>
    </div>
    <div class="field-row">
      <div class="field">
        <label>截止</label>
        <input id="assignDue" placeholder="例如：本周五 / 12月8日" autocomplete="off" />
      </div>
      <div class="field">
        <label>来源</label>
        <select id="assignSource">
          <option>我派的</option>
          <option>公告</option>
          <option>协作群</option>
          <option>团队群</option>
        </select>
      </div>
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-action="close-modal">取消</button>
      <button class="btn btn-dark" data-action="create-assigned-task">派出去</button>
    </div>`,
  );
  setTimeout(() => $("#assignTitle")?.focus(), 30);
}

function addFileModal() {
  const p = project();
  const folders = ["未分类", ...((p?.assetFolders ?? []).filter((f) => f !== "未分类"))];
  openModal(
    "添加资料",
    `
    <div class="field">
      <label>放进哪个文件夹</label>
      <select id="addFileFolder">
        ${folders.map((folder) => `<option value="${esc(folder)}">${esc(folder)}</option>`).join("")}
      </select>
    </div>
    <div class="field">
      <label>选择文件</label>
      <input type="file" id="addFileInput" multiple />
      <div class="hint">文件会真的上传到这个项目；只写名字不算上传。</div>
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-action="close-modal">取消</button>
      <button class="btn btn-dark" data-action="create-file">上传</button>
    </div>`,
  );
}

function configModal(section) {
  const meta = CONFIG_META[section];
  const p = project();
  if (!meta || !p) return;
  const items = p.config?.[section] ?? [];
  openModal(
    meta.title,
    `
    <p class="modal-note">${meta.desc}。改动会立刻存到这个项目里。</p>
    <div class="config-list">
      ${
        items.length
          ? items
              .map(
                (item) => `
          <div class="config-item">
            <button class="switch ${item.enabled !== false ? "on" : ""}" data-action="config-toggle" data-section="${section}" data-item="${item.id}" title="启用或停用">${ico("check", "ico-sm")}</button>
            <div class="who"><strong>${esc(item.label)}</strong><span>${esc(item.detail || "暂无说明")}</span></div>
            <button class="icon-btn" data-action="config-remove" data-section="${section}" data-item="${item.id}" title="删除">${ico("x")}</button>
          </div>`,
              )
              .join("")
          : `<p class="modal-note">这一类还没有内容，下面加一条。</p>`
      }
    </div>
    <div class="config-form">
      <input id="cfgLabel" placeholder="名称，例如：评审口径" autocomplete="off" />
      <input id="cfgDetail" placeholder="说明，可以不填" autocomplete="off" />
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-action="close-modal">取消</button>
      <button class="btn btn-dark" data-action="config-add" data-section="${section}">添加</button>
    </div>`,
  );
  setTimeout(() => $("#cfgLabel")?.focus(), 30);
}

function inviteModal() {
  const net = state.data?.net ?? {};
  const code = String(net.code ?? "");
  const urls = net.urls ?? [];
  const links = urls.map((url) => `${url}/?join=${encodeURIComponent(code)}&project=${encodeURIComponent(project()?.id ?? "")}`);
  openModal(
    "邀请同事加入",
    `
    <p class="modal-note">同一局域网里的另一台机器打开下面的地址，填配对码和名字，就接到同一个工作区。谁说的话、谁被 @、公告谁看过，都按人分开记。</p>
    <div class="invite-grid">
      <div><span class="invite-label">配对码</span><div class="invite-code" id="inviteCode">${esc(code || "—")}</div></div>
      <div><span class="invite-label">这台机器</span><div class="invite-line">${esc(net.machine ?? "本机")} · 端口 ${esc(net.port ?? "")}</div></div>
    </div>
    ${
      links.length
        ? links
            .map(
              (link, index) =>
                `<span class="invite-label">在另一台机器打开${links.length > 1 ? `（地址 ${index + 1}）` : ""}</span><div class="invite-link" data-invite-link>${esc(link)}</div>`,
            )
            .join("")
        : `<div class="invite-empty">没找到局域网地址。先确认两台机器连的是同一个网络，或直接用上面的配对码手动加入。</div>`
    }
    <div class="modal-actions">
      <button class="btn btn-ghost" data-action="rotate-code">换一个配对码</button>
      <button class="btn btn-ghost" data-action="close-modal">关闭</button>
      <button class="btn btn-dark" data-action="copy-invite">复制邀请</button>
    </div>`,
  );
}

const STATUS_MAP = {
  configured: { text: "可以直接用", tone: "ok", can: true, desc: "已经在这台电脑上，接进来就能干活" },
  needs_login: { text: "要先登录", tone: "warn", can: false, desc: "点一下「在这里登录」，网页授权一次就好" },
  needs_license: { text: "要单位授权", tone: "warn", can: false, desc: "需要你们单位开通授权" },
  needs_install: { text: "还没装", tone: "", can: false, desc: "还没装，接的时候会帮你装上" },
  not_acp: { text: "这个版本不行", tone: "", can: false, desc: "它只能自己开窗口，没法在这里接" },
  not_found: { text: "这台电脑没有", tone: "", can: false, desc: "这台电脑上没找到它" },
  unknown: { text: "待确认", tone: "", can: false, desc: "暂时看不出能不能用" },
};

const AGENT_NAMES = { buddycn: "CodeBuddy 桌面版" };

function executorLabel(agent) {
  const id = String(agent?.instanceId ?? "");
  const provider = (state.agentSettings?.models?.providers ?? []).find((item) => item.instanceId === id);
  if (provider && provider.kind !== "demo") return provider.label ?? id;
  if (id === "demo") return "演示（不会真干活）";
  if (id === "codebuddy") return "CodeBuddy Code · 本机";
  if (id === "codex") return "Codex · 本机";
  if (id.startsWith("api:")) return "API 模型";
  return id || "未连接";
}

function executorAvailable(agent) {
  const id = String(agent?.instanceId ?? "");
  if (id === "demo" || !id) return false;
  if (id.startsWith("api:")) return true;
  const scan = state.agentSettings?.scan ?? [];
  if (!scan.length) return true; // 还没扫完，先别拦
  const match = scan.find((item) => (item.instanceId ?? item.name) === id);
  if (!match) return false;
  return match.status === "configured";
}

function agentModelLabel(agent) {
  const id = String(agent?.instanceId ?? "");
  if (id === "demo") return "无（演示）";
  if (agent?.model) return agent.model;
  const provider = (state.agentSettings?.models?.providers ?? []).find((item) => item.instanceId === id);
  return provider?.current || provider?.models?.[0]?.label || "跟随该 CLI 的默认模型";
}

function agentModelSource(agent) {
  const id = String(agent?.instanceId ?? "");
  if (id === "demo") return "演示数据，不会真的调用模型";
  if (id.startsWith("api:")) return "来自你在「模型」页添加的 API 模型";
  if (id === "codebuddy") return "来自本机 CodeBuddy Code 的登录与配置";
  if (id === "codex") return "来自本机 Codex 的登录与配置";
  if (id === "claude") return "来自本机 Claude Code 的登录与配置";
  return "来自本机执行器的配置";
}

function assistantModal() {
  const all = [...(state.data?.agents ?? [])].sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)));
  const configured = all.filter((agent) => agent.instanceId !== "demo");
  const hiddenDemo = all.length - configured.length;
  openModal(
    "接入 Agent",
    `
    <p class="modal-note">这些是你配置过、或从本机检测到的 Agent。点「接入」会先确认执行器和模型，不会直接拉进项目；模型不对就点「设置」先改。</p>
    <div class="agent-settings-list">
      ${
        configured.length
          ? configured
              .map((agent) => {
                const available = executorAvailable(agent);
                return `
            <div class="agent-row">
              <div class="who">
                <strong>${esc(agent.name)}${agent.primary ? '<span class="badge warn">主 Agent</span>' : ""}</strong>
                <span>${esc(agent.role)}${agent.capability ? ` · ${esc(agent.capability)}` : ""}</span>
                <span class="agent-exec">执行：${esc(executorLabel(agent))}${available ? "" : " · 本实例不可用"}</span>
                <span class="agent-exec">模型：${esc(agentModelLabel(agent))}</span>
                <span class="agent-exec">${esc(agentModelSource(agent))}</span>
              </div>
              <div class="row-actions">
                <button class="btn btn-ghost btn-sm" data-action="agent-setup" data-id="${esc(agent.id)}">设置</button>
                <button class="btn btn-dark btn-sm" data-action="agent-add-confirm" data-id="${esc(agent.id)}" ${available ? "" : 'disabled title="这个执行器在当前实例上不可用"'}>接入</button>
              </div>
            </div>`;
              })
              .join("")
          : '<p class="modal-note">还没有真正能干活的 Agent。先去「Agent 设置」接一个本机 CodeBuddy/Codex，或在「模型」页添加 API 模型。</p>'
      }
    </div>
    ${hiddenDemo ? `<p class="modal-note">已隐藏 ${hiddenDemo} 个演示 Agent（小淀/小舟）。可在「Agent 设置」里删除，或改接真实执行器。</p>` : ""}
    <div class="modal-actions">
      <button class="btn btn-ghost btn-sm" data-action="settings-agents">Agent 设置</button>
      <button class="btn btn-ghost" data-action="close-modal">关闭</button>
    </div>`,
  );
}

function openAgentConfirm(agentId) {
  const agent = (state.data?.agents ?? []).find((a) => a.id === agentId);
  if (!agent) return toast("没找到这个 Agent");
  const available = executorAvailable(agent);
  openModal(
    "确认接入",
    `
    <p class="modal-note">接入后，在当前项目里 @ <b>${esc(agent.name)}</b> 就会真的调用下面的执行器和模型。</p>
    <div class="agent-confirm">
      <div><span>执行器</span><strong>${esc(executorLabel(agent))}</strong></div>
      <div><span>模型</span><strong>${esc(agentModelLabel(agent))}</strong></div>
      <div><span>来源</span><strong>${esc(agentModelSource(agent))}</strong></div>
      <div><span>状态</span><strong>${available ? "当前实例可用" : "当前实例不可用"}</strong></div>
    </div>
    <p class="modal-note">${
      available
        ? "如果这不是你想要的模型，先点「先设置」改，再回来接入。"
        : "当前实例跑不了这个执行器；先换执行器，或在「模型」页添加 API 模型。"
    }</p>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-action="agent-setup" data-id="${esc(agent.id)}">先设置</button>
      <button class="btn btn-ghost" data-action="close-modal">取消</button>
      <button class="btn btn-dark" data-action="call-agent" data-id="${esc(agent.id)}" ${available ? "" : "disabled"}>确认接入</button>
    </div>`,
  );
}

async function callAgent(agentId) {
  const p = project();
  if (!p) return toast("先选一个项目");
  const agent = (state.data?.agents ?? []).find((a) => a.id === agentId);
  if (!agent) return toast("没找到这个 Agent");
  if (!executorAvailable(agent)) return toast("这个执行器在当前实例上不可用，换一个或先接 API 模型");
  try {
    const result = await api(`/api/projects/${p.id}/assistants`, {
      method: "POST",
      body: {
        name: agent.name,
        role: agent.role,
        capability: agent.capability,
        instanceId: agent.instanceId,
        color: agent.color,
        primary: agent.primary,
        agentId: agent.id,
      },
    });
    closeModal();
    await loadState();
    toast(result.duplicate ? `${agent.name} 已经在项目里了` : `${agent.name} 已加入项目`);
  } catch (error) {
    toast(error.message);
  }
}

/* ---------- 事件 ---------- */

document.addEventListener("click", async (event) => {
  // 模型菜单：点外面收起。
  if (!event.target.closest("#agModelMenu, #agModelBtn")) {
    const menu = $("#agModelMenu");
    if (menu && !menu.hidden) {
      menu.hidden = true;
      $("#agModelBtn")?.setAttribute("aria-expanded", "false");
    }
  }
  // 身份卡：点卡片外面就收起（和 @ 补全浮层一个规矩）。
  if (state.identityOpen && !event.target.closest("#identityPop, [data-action=\"identity\"]")) {
    state.identityOpen = false;
    renderSidebar();
  }
  const target = event.target.closest("[data-action], [data-project], [data-view], [data-rail], [data-filter]");
  if (!target) {
    if (event.target === el.modal) closeModal();
    return;
  }

  const projectId = target.dataset.project;
  if (projectId) {
    if (projectId !== state.activeId) {
      state.targetAgent = "";
      state.view = "activity";
    }
    state.activeId = projectId;
    state.stickBottom = true;
    state.resetScroll = true;
    render();
    return;
  }

  if (target.dataset.view) {
    state.view = target.dataset.view;
    state.stickBottom = true;
    state.resetScroll = true;
    render();
    return;
  }

  if (target.dataset.rail) {
    state.railTab = target.dataset.rail;
    renderRail();
    return;
  }

  if (target.dataset.filter) {
    state.filter = target.dataset.filter;
    renderSidebar();
    return;
  }

  const action = target.dataset.action;
  if (!action) return;

  if (action === "home") {
    state.activeId = null;
    state.filter = "all";
    render();
    return;
  }
  if (action === "close-modal") return closeModal();
  if (action === "add-assistant") return assistantModal();
  if (action === "call-agent") return callAgent(target.dataset.id);
  if (action === "parallel") return openParallel();
  if (action === "parallel-toggle") {
    const p = project();
    if (!p) return;
    const enabled = target.dataset.enabled === "1";
    try {
      await api(`/api/projects/${p.id}/parallel`, { method: "POST", body: { enabled } });
      await loadState();
      await renderParallel();
      toast(enabled ? "并行已开启，每位 Agent 各用一个工作区" : "并行已关闭");
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  if (action === "parallel-merge") {
    const p = project();
    if (!p) return;
    try {
      await api(`/api/projects/${p.id}/worktrees/${target.dataset.agent}/merge`, { method: "POST", body: {} });
      await loadState();
      await renderParallel();
      toast("已合并到 main");
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  if (action === "parallel-discard") {
    const p = project();
    if (!p) return;
    try {
      await api(`/api/projects/${p.id}/worktrees/${target.dataset.agent}/discard`, { method: "POST", body: {} });
      await loadState();
      await renderParallel();
      toast("已丢弃这个工作区");
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  if (action === "executions") return openExecutions();
  if (action === "goto-execution") {
    const projectId = target.dataset.execProject;
    const runId = target.dataset.run;
    closeModal();
    state.activeId = projectId;
    state.view = "collab";
    await loadState();
    setTimeout(() => {
      const anchor = document.getElementById(`msg-${runId}`);
      const node = anchor?.firstElementChild ?? anchor;
      node?.scrollIntoView({ block: "center", behavior: "smooth" });
      if (!anchor) toast("这条运行记录已经不在聊天里了");
    }, 220);
    return;
  }
  if (action === "goto-message") {
    const channel = target.dataset.channel === "team" ? "team" : "collab";
    state.view = channel;
    await loadState();
    setTimeout(() => {
      const anchor = document.getElementById(`msg-${target.dataset.message}`);
      (anchor?.firstElementChild ?? anchor)?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 220);
    return;
  }
  if (action === "settings-agents") return openAgentSettings();
  if (action === "agent-rescan") return rescanAgents();
  if (action === "open-models-settings") {
    closeModal();
    if (window.arrowOpenSettings) window.arrowOpenSettings("models");
    else toast("打开 设置 → 模型 页添加");
    return;
  }
  if (action === "agent-model") return openAgentModel(target.dataset.id);
  if (action === "model-choose") return chooseAgentModel(target.dataset.id, target.dataset.model);
  if (action === "model-custom") {
    renderAgentModelPicker(target.dataset.id, true);
    return;
  }
  if (action === "model-custom-save") {
    const model = $("#customModel")?.value.trim() ?? "";
    if (!model) return toast("先填模型 ID");
    return chooseAgentModel(target.dataset.id, model);
  }
  if (action === "agent-edit") {
    state.editingAgentId = target.dataset.id ?? null;
    return renderAgentSettings();
  }
  if (action === "agent-add-confirm") {
    return openAgentConfirm(target.dataset.id);
  }
  if (action === "agent-setup") {
    const id = target.dataset.id ?? null;
    state.editingAgentId = id;
    el.modalTitle.textContent = "Agent 设置";
    el.modal.hidden = false;
    el.modalBody.innerHTML = `<div class="login-wait"><div class="login-spinner"></div><div class="login-copy"><b>正在读取 Agent 配置…</b><p>稍等一下。</p></div></div>`;
    await loadAgentSettings();
    return;
  }
  if (action === "agent-delete") {
    try {
      await api(`/api/settings/agents/${target.dataset.id}`, { method: "DELETE", body: {} });
      await loadAgentSettings();
      await loadState();
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  if (action === "agent-primary") {
    try {
      await api(`/api/settings/agents/${target.dataset.id}/primary`, { method: "POST", body: {} });
      await loadAgentSettings();
      await loadState();
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  if (action === "agent-save") return saveAgent();
  if (action === "gateway-copy") {
    const token = state.agentSettings?.gatewayToken ?? "";
    if (!token) return toast("还没拿到 token");
    try {
      await navigator.clipboard.writeText(token);
      toast("token 已复制");
    } catch {
      toast(`复制失败，手动抄一下：${token}`);
    }
    return;
  }
  if (action === "gateway-rotate") {
    try {
      const { token } = await api("/api/gateway/token", { method: "POST", body: {} });
      if (state.agentSettings) state.agentSettings.gatewayToken = token;
      renderAgentSettings();
      toast("已换新 token，旧的就失效了");
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  if (action === "add-task") return addTaskModal();
  if (action === "add-file") return addFileModal();
  if (action === "send") return send();
  if (action === "jump-latest") return jumpToLatest();
  if (action === "pick-target") return targetAgentModal();
  if (action === "set-target") {
    state.targetAgent = target.dataset.id ?? "";
    closeModal();
    renderCollab();
    toast(state.targetAgent ? `这句话交给 ${target.dataset.name ?? "指定 Agent"}` : "改回自动派活");
    return;
  }
  if (action === "handoff") return handoffModal(target.dataset.message, target.dataset.from, target.dataset.mode);
  if (action === "handoff-to") {
    state.handoffTo = target.dataset.id;
    document
      .querySelectorAll('[data-action="handoff-to"]')
      .forEach((node) => node.classList.toggle("on", node.dataset.id === target.dataset.id));
    return;
  }
  if (action === "handoff-go") {
    const p = project();
    if (!p) return;
    const toId = state.handoffTo;
    if (!toId) return toast("先选一位");
    try {
      await api(`/api/projects/${p.id}/handoff`, {
        method: "POST",
        body: {
          toId,
          fromName: state.handoffDraft?.fromName,
          sourceMessageId: state.handoffDraft?.messageId,
          mode: state.handoffDraft?.mode,
          note: $("#handoffNote")?.value.trim() ?? "",
        },
      });
      closeModal();
      state.stickBottom = true;
      await loadState();
      toast(state.handoffDraft?.mode === "review" ? "已请它复核" : "已交接过去");
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  if (action === "create-project") return createProject();
  if (action === "logs") return showRunLog(target.dataset.message);
  if (action === "compare") return toast("预览版还没有对比视图");

  if (action === "focus-announce") {
    state.view = "activity";
    state.annOpen = true;
    render();
    $("#annTitle")?.focus();
    return;
  }
  if (action === "close-announce") {
    state.annOpen = false;
    render();
    return;
  }
  if (action === "publish-announcement") return publishAnnouncement();
  if (action === "read-announcement") return markAnnouncementRead(target.dataset.id);
  if (action === "toggle-plan") return togglePlan(target.dataset.item);
  if (action === "create-plan") return createPlan();
  if (action === "assign-task") return assignTaskModal();
  if (action === "create-assigned-task") {
    const p = project();
    const title = $("#assignTitle")?.value.trim();
    if (!p || !title) return toast("写一句要派的事");
    try {
      await api(`/api/projects/${p.id}/tasks`, {
        method: "POST",
        body: {
          title,
          owner: $("#assignOwner")?.value ?? "我",
          due: $("#assignDue")?.value.trim() ?? "",
          source: $("#assignSource")?.value ?? "我派的",
        },
      });
      closeModal();
      state.view = "tasks";
      await loadState();
      toast("派下去了");
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  if (action === "team-ask") {
    const text = target.dataset.text ?? "";
    state.view = "team";
    state.teamDraft = text;
    render();
    return send();
  }
  if (action === "config") return configModal(target.dataset.section);
  if (action === "invite") {
    state.identityOpen = false;
    renderSidebar();
    return inviteModal();
  }
  if (action === "toggle-rail") {
    state.railCollapsed = !state.railCollapsed;
    render();
    return;
  }
  if (action === "toggle-guide") {
    state.guideOpen = !state.guideOpen;
    renderCollab();
    return;
  }
  if (action === "toggle-theme") {
    const root = document.documentElement;
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    root.dataset.theme = next;
    try { localStorage.setItem("tongzhou-theme", next); } catch { /* 隐私模式忽略 */ }
    toast(next === "dark" ? "已切到深色" : "已切到浅色");
    return;
  }
  if (action === "copy-invite") {
    const links = [...document.querySelectorAll("[data-invite-link]")]
      .map((node) => node.textContent.trim())
      .filter(Boolean);
    const code = $("#inviteCode")?.textContent?.trim() || "";
    const text = [
      "加入 Arrow 协作台（需要在同一局域网）",
      ...links,
      code ? `配对码：${code}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    if (!text) {
      toast("还没有可复制的地址或配对码");
      return;
    }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => toast("邀请已复制，发给同事就行"))
        .catch(() => toast("复制失败，请手动选中地址"));
    } else {
      toast("浏览器不支持自动复制，请手动选中地址");
    }
    return;
  }
  if (action === "rotate-code") {
    try {
      await api("/api/net/code", { method: "POST", body: {} });
      await loadState();
      inviteModal();
      toast("配对码已换新，旧的用不了了");
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  if (action === "join-cancel") {
    closeJoinGate();
    return;
  }
  if (action === "login-switch") {
    setAuthMode(authMode === "login" ? "register" : "login");
    return;
  }
  if (action === "logout") {
    try {
      await api("/api/auth/logout", { method: "POST", body: {} });
    } catch {
      /* 没登录也当退出成功 */
    }
    location.reload();
    return;
  }
  if (action === "identity") {
    state.identityOpen = !state.identityOpen;
    renderSidebar();
    return;
  }
  if (action === "identity-close") {
    state.identityOpen = false;
    renderSidebar();
    return;
  }
  if (action === "config-add") {
    const label = $("#cfgLabel")?.value.trim();
    const detail = $("#cfgDetail")?.value.trim();
    if (!label) return toast("先写上名称");
    return changeConfig("POST", target.dataset.section, { label, detail });
  }
  if (action === "config-remove") return changeConfig("DELETE", target.dataset.section, { itemId: target.dataset.item });
  if (action === "config-toggle") {
    const item = project()?.config?.[target.dataset.section]?.find((row) => row.id === target.dataset.item);
    if (!item) return;
    return changeConfig("PATCH", target.dataset.section, { itemId: item.id, enabled: item.enabled === false });
  }

  if (action === "pick") {
    state.picks[target.dataset.message] = target.dataset.option;
    render();
    return;
  }

  if (action === "confirm") return answer(target.dataset.message, target.dataset.option);
  if (action === "custom-send") {
    const messageId = target.dataset.message;
    const box = document.getElementById(`custom-${messageId}`);
    return answer(messageId, "custom", box?.value ?? "");
  }
  if (action === "stop") return messageAction("stop", target.dataset.message);
  if (action === "revert") return messageAction("revert", target.dataset.message);
  if (action === "member-progress") {
    const name = target.dataset.name;
    const p = project();
    if (!p || !name) return;
    const list = (p.tasks ?? []).filter((task) => task.owner === name);
    const doneCount = list.filter((task) => task.state === "done").length;
    const pct = list.length ? Math.round((doneCount / list.length) * 100) : 0;
    const rows = list.length
      ? list
          .map(
            (task) => `<div class="plan-row ${task.state}">
              <span class="plan-check ${task.state === "done" ? "on" : ""}">${ico("check", "ico-sm")}</span>
              <div class="plan-main"><div class="plan-title">${esc(task.title)}</div><span>${task.state === "done" ? "已完成" : task.state === "running" ? "在做" : "还没做"}</span></div>
            </div>`,
          )
          .join("")
      : `<p class="page-hint">这位还没有任务。</p>`;
    openModal(
      `${name} 的进度`,
      `<p class="modal-note">完成 ${doneCount}/${list.length}，${pct}%</p>
       <div class="plan-progress"><i style="width:${pct}%"></i></div>
       <div class="plan-list" style="margin-top:12px">${rows}</div>`,
    );
    return;
  }
  if (action === "toggle-task") return toggleTask(target.dataset.task);
  if (action === "archive-task") return archiveTask(target.dataset.task, target.dataset.on === "1");
  if (action === "archive-plan") return archivePlan(target.dataset.item, target.dataset.on === "1");
  if (action === "toggle-task-archive") {
    state.taskArchive = !state.taskArchive;
    return render();
  }
  if (action === "toggle-plan-archive") {
    state.planArchive = !state.planArchive;
    return render();
  }

  if (action === "login-help") return openLoginModal();
  if (action === "login-start") return startLogin();
  if (action === "login-done") {
    stopLoginPoll();
    closeModal();
    return;
  }
  if (action === "login-cancel") {
    stopLoginPoll();
    api("/api/agents/codebuddy/login/cancel", { method: "POST", body: {} }).catch(() => {});
    closeModal();
    return;
  }

  if (action === "quick" || action === "scene") {
    const text = target.dataset.text ?? "";
    if (action === "scene") {
      state.homeDraft = text;
      renderHome();
      $("#homeInput")?.focus();
      return;
    }
    state.draft = text;
    return send();
  }

  if (action === "goto-question") {
    const node = document.querySelector(`[data-action="pick"][data-message="${target.dataset.message}"]`);
    node?.closest(".card")?.scrollIntoView({ block: "center", behavior: "smooth" });
    return;
  }

  if (action === "toggle-ask") {
    const p = project();
    if (!p) return;
    try {
      await api(`/api/projects/${p.id}/settings`, { method: "PATCH", body: { askBeforeRun: p.askBeforeRun === false } });
      await loadState();
      toast(p.askBeforeRun === false ? "已打开：助手会先问你" : "已关闭：助手自己往下做");
    } catch (error) {
      toast(error.message);
    }
    return;
  }

  if (action === "create-task") {
    const title = $("#taskTitle")?.value.trim();
    const p = project();
    if (!title || !p) return toast("写上这一步要做什么");
    try {
      await api(`/api/projects/${p.id}/tasks`, { method: "POST", body: { title } });
      closeModal();
      state.railTab = "steps";
      await loadState();
    } catch (error) {
      toast(error.message);
    }
    return;
  }

  if (action === "upload-file") {
    $("#assetFile")?.click();
    return;
  }

  if (action === "delete-file") {
    const p = project();
    if (!p) return;
    if (!window.confirm("删除这份资料？工作区里的文件也会一起删掉。")) return;
    try {
      await api(`/api/projects/${p.id}/files/${target.dataset.id}`, { method: "DELETE", body: {} });
      await loadState();
      toast("已删除");
    } catch (error) {
      toast(error.message);
    }
    return;
  }

  if (action === "new-folder") {
    const p = project();
    if (!p) return;
    const name = window.prompt("新建文件夹名字");
    if (!name?.trim()) return;
    try {
      await api(`/api/projects/${p.id}/folders`, { method: "POST", body: { name: name.trim() } });
      await loadState();
      toast("文件夹建好了");
    } catch (error) {
      toast(error.message);
    }
    return;
  }

  if (action === "create-file") {
    const files = Array.from($("#addFileInput")?.files ?? []);
    if (!files.length) return toast("先选一个文件");
    closeModal();
    await uploadAssets(files, $("#addFileFolder")?.value || "未分类");
    state.railTab = "files";
    return;
  }

  if (action === "toggle-folder") {
    const name = target.dataset.folder;
    if (!name) return;
    state.assetOpenFolders = state.assetOpenFolders ?? new Set();
    if (state.assetOpenFolders.has(name)) state.assetOpenFolders.delete(name);
    else state.assetOpenFolders.add(name);
    render();
    return;
  }

  if (action === "reset") {
    try {
      await api("/api/reset", { method: "POST", body: {} });
      state.activeId = null;
      state.picks = {};
      state.seen = new Set();
      await loadState();
      toast("已恢复示例数据");
    } catch (error) {
      toast(error.message);
    }
  }
});

async function uploadAssets(files, folderOverride = "") {
  const p = project();
  if (!p || !files.length) return;
  const folder = folderOverride || $("#assetFolderPick")?.value || "未分类";
  let done = 0;
  for (const file of files) {
    try {
      const response = await fetch(`/api/projects/${p.id}/files/upload`, {
        method: "POST",
        headers: {
          "x-file-name": encodeURIComponent(file.name),
          "x-file-folder": encodeURIComponent(folder),
          "content-type": file.type || "application/octet-stream",
        },
        body: file,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "上传失败");
      done += 1;
    } catch (error) {
      toast(`${file.name} 上传失败：${error.message}`);
    }
  }
  if (done) {
    toast(`已上传 ${done} 个文件到「${folder}」`);
    await loadState();
  }
  const input = $("#assetFile");
  if (input) input.value = "";
}

document.addEventListener("change", (event) => {
  if (event.target?.id === "assetFile") uploadAssets([...(event.target.files ?? [])]);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !el.modal.hidden) closeModal();
});

window.addEventListener("resize", () => {
  const list = $("#messages");
  if (!list) return;
  list.classList.remove("short");
  if (list.scrollHeight <= list.clientHeight + 2) list.classList.add("short");
});

/* ---------- 实时 ---------- */

let reloadTimer = null;

// 把短时间内的多次变更合并成一次拉取；已经有排队就不再重置，避免消息多时一直不刷新。
function scheduleReload(delay = 260) {
  if (document.hidden || reloadTimer) return;
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    loadState().catch(() => {});
  }, delay);
}

function connectEvents() {
  state.events?.close?.();
  // 没登录就别连实时通道：云端模式下必然 401，只会刷一屏报错。
  if (state.data?.needsLogin) return;
  const source = new EventSource("/api/events");
  state.events = source;
  source.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.type === "state") scheduleReload();
      if (payload.type === "notify" && payload.kind === "mention") {
        const where = payload.channel === "team" ? "团队群" : "协作群";
        toast(`${payload.author} 在${where} @ 了你`);
        scheduleReload(150);
      }
    } catch {
      /* 忽略脏消息 */
    }
  };
  source.onerror = () => {
    source.close();
    if (state.events === source) state.events = null;
    // 没登录时别反复重连，登录成功后 connectEvents 会重新建立。
    if (!state.data?.needsLogin) setTimeout(connectEvents, 3000);
  };
}

/* ---------- 加入协作台 ---------- */

function joinCodeFromUrl() {
  return new URLSearchParams(location.search).get("join") ?? "";
}

function openJoinGate(code) {
  const gate = $("#joinGate");
  if (!gate) return;
  gate.hidden = false;
  if (code) $("#joinCode").value = code.toUpperCase();
  setTimeout(() => ($(code ? "#joinName" : "#joinCode") ?? $("#joinCode"))?.focus(), 60);
}

function closeJoinGate() {
  const gate = $("#joinGate");
  if (gate) gate.hidden = true;
  history.replaceState(null, "", location.pathname);
}

$("#joinForm")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = $("#joinCode").value.trim();
  const name = $("#joinName").value.trim();
  const projectId = new URLSearchParams(location.search).get("project") ?? "";
  const error = $("#joinErr");
  error.hidden = true;
  const button = $("#joinSubmit");
  if (button) button.disabled = true;
  try {
    await api("/api/session/join", { method: "POST", body: { code, name, projectId } });
    closeJoinGate();
    if (projectId) state.activeId = projectId;
    await loadState();
    toast(`已以「${name}」加入`);
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  } finally {
    if (button) button.disabled = false;
  }
});

/* ---------- 登录 / 注册 ---------- */

let authMode = "login";

function syncAuthGate() {
  const gate = $("#loginGate");
  if (!gate) return;
  const needs = Boolean(state.data?.needsLogin);
  gate.hidden = !needs;
  if (needs) {
    const host = $("#loginHost");
    if (host) host.textContent = `当前服务：${location.origin}`;
    setTimeout(() => $("#loginEmail")?.focus(), 60);
  }
}

function setAuthMode(mode) {
  authMode = mode === "register" ? "register" : "login";
  const register = authMode === "register";
  if ($("#loginTitle")) $("#loginTitle").textContent = register ? "注册账号" : "登录协作台";
  if ($("#loginNameField")) $("#loginNameField").hidden = !register;
  if ($("#loginPassword")) $("#loginPassword").autocomplete = register ? "new-password" : "current-password";
  if ($("#loginSubmit")) $("#loginSubmit").textContent = register ? "注册并进入" : "登录";
  const switcher = $('[data-action="login-switch"]');
  if (switcher) switcher.textContent = register ? "已有账号？去登录" : "还没有账号？注册一个";
  if ($("#loginErr")) $("#loginErr").hidden = true;
}

$("#loginForm")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const error = $("#loginErr");
  const button = $("#loginSubmit");
  if (error) error.hidden = true;
  if (button) button.disabled = true;
  try {
    const body = {
      email: $("#loginEmail").value.trim(),
      password: $("#loginPassword").value,
      ...(authMode === "register" ? { name: $("#loginName").value.trim() } : {}),
    };
    await api(authMode === "register" ? "/api/auth/register" : "/api/auth/login", { method: "POST", body });
    if ($("#loginGate")) $("#loginGate").hidden = true;
    await loadState();
    render();
    connectEvents();
    toast(`欢迎，${state.data?.me?.name ?? ""}`);
  } catch (err) {
    if (error) {
      error.textContent = err.message;
      error.hidden = false;
    }
  } finally {
    if (button) button.disabled = false;
  }
});

// 进「与我相关」就算看过这些 @，角标随即清零。
async function markMentionsSeen() {
  const p = project();
  if (!p || !(p.mentionUnread > 0)) return;
  if (Date.now() - state.seenSent < 800) return;
  state.seenSent = Date.now();
  try {
    await api("/api/mentions/seen", { method: "POST", body: { projectId: p.id } });
    await loadState();
  } catch {
    /* 下次再试 */
  }
}

try {
  const savedTheme = localStorage.getItem("tongzhou-theme");
  if (savedTheme === "dark" || savedTheme === "light") document.documentElement.dataset.theme = savedTheme;
} catch {
  /* 隐私模式忽略 */
}

/* 右栏宽度：拖左边缘调整，双击复位；按浏览器记住。 */
const RAIL_WIDTH_KEY = "tz.railWidth";

function setRailWidth(px) {
  document.documentElement.style.setProperty("--rail-w", `${px}px`);
  try {
    localStorage.setItem(RAIL_WIDTH_KEY, String(px));
  } catch {
    /* 隐私模式忽略 */
  }
}

(function initRailGrip() {
  try {
    const saved = Number(localStorage.getItem(RAIL_WIDTH_KEY));
    if (saved >= 280) document.documentElement.style.setProperty("--rail-w", `${saved}px`);
  } catch {
    /* 隐私模式忽略 */
  }
  const grip = document.getElementById("railGrip");
  if (!grip) return;
  let dragging = false;
  grip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    dragging = true;
    grip.classList.add("dragging");
    grip.setPointerCapture(event.pointerId);
  });
  grip.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const width = Math.min(Math.max(window.innerWidth - event.clientX, 300), 680);
    document.documentElement.style.setProperty("--rail-w", `${Math.round(width)}px`);
  });
  const finish = (event) => {
    if (!dragging) return;
    dragging = false;
    grip.classList.remove("dragging");
    const current = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--rail-w")) || 384;
    setRailWidth(Math.round(current));
    if (event && event.pointerId !== undefined && grip.hasPointerCapture(event.pointerId)) {
      grip.releasePointerCapture(event.pointerId);
    }
  };
  grip.addEventListener("pointerup", finish);
  grip.addEventListener("pointercancel", finish);
  grip.addEventListener("dblclick", () => setRailWidth(384));
})();

loadState()
  .then(() => {
    const requested = new URLSearchParams(location.search).get("project");
    const valid = state.data?.projects.some((p) => p.id === requested);
    if (valid) state.activeId = requested;
    else if (state.data?.projects?.[0]) state.activeId = state.data.projects[0].id;
    render();
    connectEvents();
    if (joinCodeFromUrl()) openJoinGate(joinCodeFromUrl());
    setInterval(() => {
      if (!document.hidden) loadState().catch(() => {});
    }, 30_000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) loadState().catch(() => {});
    });
  })
  .catch(() => {
    el.main.innerHTML = `<div class="empty"><div class="big">连不上服务</div><p>确认服务已经启动，然后刷新这一页。</p></div>`;
  });
