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
  const picked = state.picks[message.id] ?? message.options?.find((o) => o.recommend)?.id ?? null;
  const pickedOption = (message.options ?? []).find((o) => o.id === picked);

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
      ${message.consequence ? `<p class="ask-cons">${esc(message.consequence)}</p>` : ""}
      ${answered ? "" : `<div class="opts">${options}</div>`}
      ${answered ? "" : message.reason ? `<p class="reason">分析理由：${esc(message.reason.replace(/^推荐\s*[A-Z]：/, ""))}</p>` : ""}
      ${
        answered
          ? cancelled
            ? `<div class="picked-line">这一步已经停止，这个选择不用再管了。</div>`
            : `<div class="picked-line">${ico("check", "ico-sm")}你选了「<b>${esc(message.answer.label)}</b>」，后面的步骤都按它做。</div>`
          : `
            <p class="decide">按 ${esc(pickedOption?.letter ?? "它")} 定下来（之后每一步都按它做）</p>
            <button class="btn btn-dark" data-action="confirm" data-message="${message.id}" data-option="${picked ?? ""}">就按这个</button>
            <p class="hint">也可以直接在下面回一句，比如「选 B」。</p>`
      }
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
        <button class="btn btn-ghost btn-sm" data-action="logs">看日志</button>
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
          <button class="asset-folder-head" type="button" data-action="toggle-folder" data-folder="${esc(folder)}">
            <span class="folder-caret ${state.assetOpenFolders.has(folder) ? "open" : ""}">${ico("chevron", "ico-sm")}</span>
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

async function answer(messageId, optionId) {
  const p = project();
  if (!p || !optionId) return toast("先点一个选项");
  state.stickBottom = true;
  try {
    await api(`/api/projects/${p.id}/answers`, { method: "POST", body: { messageId, optionId } });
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

async function scanAgents() {
  // 8 秒没回来就当失败：宁可让用户点“重新检测”，也别一直转。
  const scan = await Promise.race([
    api("/api/agents/scan"),
    new Promise((_, reject) => setTimeout(() => reject(new Error("检测超时")), 8000)),
  ]);
  return scan.items ?? [];
}

async function rescanAgents() {
  if (!state.agentSettings) return;
  state.agentSettings.scanLoaded = false;
  const select = $("#agInstance");
  if (select) select.innerHTML = instanceOptionsHtml([], "", false, false);
  const hint = $("#agInstanceHint");
  if (hint) hint.textContent = "正在检测本机助手，稍等一下…";
  try {
    state.agentSettings.scan = await scanAgents();
  } catch {
    state.agentSettings.scan = [];
    toast("检测失败或超时，请确认本机服务在跑");
  }
  state.agentSettings.scanLoaded = true;
  refreshAgentFormScan(state.agentSettings.scan);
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
  return `未找到 / 不可用：${rest
    .map((item) => `${item.name || item.instanceId}（${item.status === "not_acp" ? "不是 ACP" : "未找到"}）`)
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
    : "没检测到可用的本机助手。先安装/登录 CodeBuddy Code 或 Codex，或在「模型」页添加 API 模型。";
}

function emptyExecutorText() {
  return state.data?.host?.mode === "cloud"
    ? "Trae 云端没有本机 CLI。要真跑：添加一个 OpenAI 兼容 API 模型，或改用本机 localhost:4930 上的 Codex / CodeBuddy。"
    : "没检测到本机 CLI。先安装/登录 CodeBuddy Code 或 Codex，或在「模型」页添加 API 模型。";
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
    if (text) text.textContent = emptyExecutorText();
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
    <span class="model-trigger-copy"><strong id="agModelLabel">${esc(model.label ?? model.id ?? "跟随默认")}</strong><small id="agModelNote">${esc(model.note ?? "")}</small></span>`;
}

function modelMenuHtml(instanceId, modelId) {
  return modelListFor(instanceId)
    .map((model) => {
      const brand = modelBrand(model);
      const active = (model.id || "") === (modelId || "");
      return `<button class="model-row ${active ? "active" : ""}" type="button" data-ag-model="${esc(model.id ?? "")}">
        <span class="model-mark brand-${brand.key}">${brand.svg ?? `<span>${esc(brand.mark)}</span>`}</span>
        <span class="model-copy"><strong>${esc(model.label ?? model.id ?? "跟随默认")}</strong><small>${esc(model.note ?? "")}</small></span>
        ${active ? '<span class="model-check">✓</span>' : ""}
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
  const note = $("#agModelNote");
  if (mark) {
    mark.className = `model-mark brand-${brand.key}`;
    mark.innerHTML = brand.svg ?? `<span>${esc(brand.mark)}</span>`;
  }
  if (label) label.textContent = model.label ?? model.id ?? "跟随默认";
  if (note) note.textContent = model.note ?? "";
  const menu = $("#agModelMenu");
  if (menu) menu.innerHTML = modelMenuHtml(instanceId, modelId);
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
      <div class="field">
        <label>连接本机助手</label>
        <select id="agInstance">${options}</select>
        <div class="hint" id="agInstanceHint">${esc(instanceHintText(scan, editingDemo, scanLoaded))}</div>
        <button class="btn btn-ghost btn-sm" type="button" data-action="agent-rescan">重新检测</button>
        <div class="hint tz-dim" id="agInstanceMore"${unavailableHint(scan) ? "" : " hidden"}>${esc(unavailableHint(scan))}</div>
        <div class="agent-empty" id="agInstanceEmpty"${scanLoaded && !realScan.length ? "" : " hidden"}>
          <strong>这个实例没有可用的执行器</strong>
          <p id="agInstanceEmptyText">${esc(emptyExecutorText())}</p>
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
  deepseek:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.2 12.6c2.9-.5 5.2-2 7-4.4 2.6 3.5 5.4 5 8.6 4.6-.8 3.6-3.8 6.2-7.6 6.2-3.4 0-6.3-2.3-8-6.4Z" fill="currentColor"/><circle cx="9.2" cy="12.4" r="1.1" fill="#0b0d12"/></svg>',
  step:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="6" height="6" fill="currentColor"/><rect x="12" y="12" width="6" height="6" fill="currentColor"/><rect x="12" y="5" width="6" height="6" fill="currentColor" opacity=".55"/><rect x="5" y="12" width="6" height="6" fill="currentColor" opacity=".55"/></svg>',
};

function modelBrand(model) {
  const text = `${model?.id ?? ""} ${model?.label ?? ""}`.toLowerCase();
  if (text.includes("kimi")) return { key: "kimi", mark: "K" };
  if (text.includes("deepseek")) return { key: "deepseek", svg: MODEL_MARK_SVG.deepseek };
  if (text.includes("step")) return { key: "step", svg: MODEL_MARK_SVG.step };
  if (text.includes("xiaomi")) return { key: "xiaomi", mark: "mi" };
  if (text.includes("claude")) return { key: "claude", mark: "A" };
  if (text.includes("gemini")) return { key: "gemini", mark: "G" };
  if (text.includes("glm")) return { key: "glm", mark: "G" };
  if (text.includes("hunyuan") || /\bhy[34]/.test(text)) return { key: "hunyuan", mark: "H" };
  if (text.includes("qwen")) return { key: "qwen", mark: "Q" };
  if (text.includes("gpt") || text.includes("openai")) return { key: "openai", mark: "O" };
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
            const recommended = (model.tags ?? []).includes("推荐");
            return `
        <button class="model-row ${model.id === current ? "active" : ""}" data-action="model-choose" data-id="${esc(agentId)}" data-model="${esc(model.id)}">
          <span class="model-mark brand-${brand.key}">${brand.svg ?? `<span>${esc(brand.mark)}</span>`}</span>
          <span class="model-copy"><strong>${esc(model.label)}</strong><small>${esc(model.note ?? "")}</small></span>
          ${recommended ? '<span class="model-tag">推荐</span>' : ""}
          ${model.id === current ? '<span class="model-check">✓</span>' : ""}
        </button>`;
          })
          .join("") ||
        `<p class="modal-note">这个助手没有公布模型清单，可以直接填模型 ID。</p>`
      }
      <button class="model-row custom" data-action="model-custom" data-id="${esc(agentId)}">
        <span class="model-mark brand-custom"><span>+</span></span>
        <span class="model-copy"><strong>配置自定义模型</strong><small>填这个助手认识的模型 ID</small></span>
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
  if (action === "logs") return toast("预览版还没有日志视图");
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
