# -*- coding: utf-8 -*-
"""生成 v3.0 文档所需插图（PNG，200 dpi，宽 15.5 cm 以内）。"""
import os
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch, FancyArrowPatch, Polygon
from matplotlib import font_manager

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "figs")
os.makedirs(OUT, exist_ok=True)

FP = r"C:\Windows\Fonts\msyh.ttc"
FONT = font_manager.FontProperties(fname=FP)
plt.rcParams["font.family"] = FONT.get_name()
plt.rcParams["axes.unicode_minus"] = False

INK = "#1f2328"
MUT = "#5b6470"
LINE = "#2b2b2b"
FILL = "#f4f6f9"
ACC = "#2f5d8a"
ACCF = "#e8eff6"
WARN = "#8a4b2f"
WARNF = "#f8efe9"


def canvas(w, h):
    fig = plt.figure(figsize=(w, h), dpi=200)
    ax = fig.add_axes([0, 0, 1, 1])
    ax.set_xlim(0, 100)
    ax.set_ylim(0, 100)
    ax.axis("off")
    return fig, ax, 100


def box(ax, x, y, w, h, text, fc=FILL, ec=LINE, fs=7.6, color=INK, bold=False,
        ls="-", lw=0.8, r=0.7, lsp=1.32):
    p = FancyBboxPatch((x, y), w, h, boxstyle=f"round,pad=0,rounding_size={r}",
                       fc=fc, ec=ec, lw=lw, ls=ls, mutation_aspect=1)
    ax.add_patch(p)
    ax.text(x + w / 2, y + h / 2, text, ha="center", va="center", fontsize=fs,
            color=color, fontweight="bold" if bold else "normal", linespacing=lsp)


def diamond(ax, cx, cy, w, h, text, fc="#ffffff", fs=7.2, ec=LINE):
    pts = [(cx, cy + h / 2), (cx + w / 2, cy), (cx, cy - h / 2), (cx - w / 2, cy)]
    ax.add_patch(Polygon(pts, closed=True, fc=fc, ec=ec, lw=0.8))
    ax.text(cx, cy, text, ha="center", va="center", fontsize=fs, color=INK, linespacing=1.2)


def arrow(ax, x1, y1, x2, y2, label=None, ls="-", color=LINE, lw=0.9, fs=7.0,
          lx=0, ly=0, ha="center", va="center", style="-|>", rad=0.0, short=False):
    a = FancyArrowPatch((x1, y1), (x2, y2), arrowstyle=style, mutation_scale=8,
                        lw=lw, color=color, linestyle=ls, shrinkA=0.5 if not short else 0,
                        shrinkB=1.2, connectionstyle=f"arc3,rad={rad}")
    ax.add_patch(a)
    if label:
        ax.text((x1 + x2) / 2 + lx, (y1 + y2) / 2 + ly, label, fontsize=fs, color=MUT,
                ha=ha, va=va)


def save(fig, name):
    path = os.path.join(OUT, name)
    fig.savefig(path, dpi=200, facecolor="white")
    plt.close(fig)
    print("wrote", name)


# ---------------------------------------------------------------- 图 2-1 三层结构
def fig2_1():
    fig, ax, H = canvas(6.2, 5.0)
    labels = [
        (88.5, "终端与\n感知层"),
        (68.5, "表现层"),
        (45.0, "服务层"),
        (23.0, "执行层"),
        (7.2, "数据与\n基础设施层"),
    ]
    for y, t in labels:
        ax.text(4.5, y, t, ha="center", va="center", fontsize=6.6, color=MUT, linespacing=1.25)

    box(ax, 11, 83, 86, 12,
        "终端设备：个人计算机 / 浏览器窗口 / Electron 桌面窗口\n"
        "输入输出：键盘、鼠标、显示屏、文件选择与剪贴板；网络接口",
        fc="#f7f7f7", ec=LINE, fs=6.8)
    box(ax, 11, 63, 86, 12,
        "React 界面（Zustand 状态管理，Vite 构建至 app/public）\n"
        "对话流 · 任务与计划 · 资料区 · 差异审阅 · 检查点 · 设置",
        fc=ACCF, ec=ACC, fs=6.8)
    box(ax, 11, 37, 86, 18,
        "Node.js 单进程服务（无第三方运行时依赖）\n"
        "HTTP 路由与静态托管 · SSE 实时推送 · 身份认证与权限\n"
        "业务编排 · ACP 会话管理 · 工作区与租约 · 存储抽象",
        fc=FILL, ec=LINE, fs=6.8)
    box(ax, 11, 17, 86, 13,
        "Agent 执行：ACP 子进程（stdio 上的 JSON-RPC）· Codex CLI · 自定义 API · 远端 Agent\n"
        "版本控制：Git 仓库、worktree、检查点与差异采集",
        fc=WARNF, ec=WARN, fs=6.8)
    box(ax, 11, 2, 86, 10.5,
        "本地：db.json · secrets.local.json · workspaces/ · 对象文件\n"
        "云端：Supabase 状态表 · Supabase Storage；底层为操作系统与文件系统",
        fc="#f7f7f7", ec=LINE, fs=6.6)

    def bi(y1, y2, label):
        arrow(ax, 43, y1, 43, y2)
        arrow(ax, 52, y2, 52, y1)
        ax.text(56, (y1 + y2) / 2, label, ha="left", va="center", fontsize=6.2, color=MUT)

    bi(83, 75, "输入事件 / 界面渲染")
    bi(63, 55, "HTTP + SSE")
    bi(37, 30, "JSON-RPC / 文件与 Git")
    bi(17, 12.5, "读写 / 持久化")
    save(fig, "fig2-1.png")


# ---------------------------------------------------------------- 图 4-1 写链
def fig4_1():
    fig, ax, H = canvas(6.1, 4.9)
    box(ax, 16, 88, 68, 9, "save(next = db)：clearTimeout(saveTimer)；setTimeout(…, 80)\n80 毫秒内再调用会重置计时，只写最后一次", fc="#ffffff")
    arrow(ax, 50, 88, 50, 81.5, "到点后", lx=3, ly=0, ha="left")
    box(ax, 12, 70, 76, 11.5, "store.save(splitSecrets(next))\n落盘前剥掉 customModels[].apiKey，写入本机 secrets.local.json，返回不含 Key 的副本", fc=FILL)
    arrow(ax, 50, 70, 50, 63.5, "", lx=0, ly=0)
    box(ax, 8, 51, 84, 12.5, "enqueue(task)\nnext = writeChain.then(task, task)　·　writeChain = next.catch(() => {})　·　return next\n前一个写成功或失败都会接着跑 task；调用方拿到的是 next（本次写入的 Promise）", fc="#ffffff")
    arrow(ax, 50, 51, 50, 46)
    ax.text(50, 47.6, "按后端二选一", fontsize=7.0, color=MUT, ha="center", va="bottom")
    arrow(ax, 50, 46, 27, 40.5, rad=0)
    arrow(ax, 50, 46, 73, 40.5, rad=0)
    box(ax, 2, 4, 48, 36,
        "fileStore（默认）\n\n"
        "(1) JSON.stringify(doc, null, 2)\n"
        "　 （在队列里做，写的是执行那一刻的快照）\n"
        "(2) atomicWrite：写 <db>.tmp-<pid>-<ts>\n"
        "(3) renameSync(tmp, db) 覆盖目标\n"
        "　 失败时：rmSync(db) 后重新 renameSync\n"
        "(4) writeSeq += 1；lastWriteError = null",
        fc="#ffffff", fs=7.2)
    box(ax, 52, 4, 46, 36,
        "supabaseStore（配了 URL 与 KEY）\n\n"
        "for attempt in 0..2：\n"
        "(1) GET ?id=eq.main&select=rev\n"
        "(2) POST ?id=eq.main&rev=eq.<current>\n"
        "　 命中 0 行 → 下一轮重试\n"
        "(3) 第 3 次仍失败 → throw\n"
        "无 rev 列时退回 ?on_conflict=id 的 upsert",
        fc="#ffffff", fs=7.2)
    box(ax, 2, 0.5, 96, 3.4,
        "失败时：本次写入的 Promise reject，writeChain 不中断；内存里的 db 不回滚，下一次 save 仍会带上全部状态",
        fc=WARNF, ec=WARN, fs=6.9, color=WARN, r=0.4)
    save(fig, "fig4-1.png")


# ---------------------------------------------------------------- 图 4-2 乐观锁时序
def seq_diagram(name, w, h, actors, msgs, notes=(), top_pad=9.5, bottom_pad=8.0):
    fig, ax, H = canvas(w, h)
    top = H - top_pad
    bottom = bottom_pad
    xs = {}
    for a in actors:
        xs[a[0]] = a[1]
        box(ax, a[1] - a[2] / 2, top - 7, a[2], 7, a[3], fc=ACCF, ec=ACC, fs=7.5, bold=False)
        ax.plot([a[1], a[1]], [bottom, top - 7], ls=(0, (3, 2.5)), lw=0.7, color=MUT, zorder=0)
    span = top - 8.5 - bottom
    n = len(msgs)
    step = span / max(n, 1)
    for i, m in enumerate(msgs):
        y = top - 8.5 - step * (i + 0.62)
        kind = m[0]
        if kind == "self":
            _, who, text = m
            x = xs[who]
            box(ax, x - 18, y - 2.0, 37, 4.0, text, fc="#ffffff", fs=6.2, r=0.4, lsp=1.12)
            ax.plot([x, x], [y + 2.0, y + 2.8], lw=0.7, color=LINE)
            continue
        _, s, t, text, *rest = m
        ls = rest[0] if rest else "-"
        x1, x2 = xs[s], xs[t]
        arrow(ax, x1, y, x2, y, ls=ls, color=LINE if ls == "-" else MUT)
        mid = (x1 + x2) / 2
        ax.text(mid, y + 0.9, text, ha="center", va="bottom", fontsize=6.9, color=INK)
    for (x, y, w2, text, fc, ec, color) in notes:
        box(ax, x, y, w2, 5.0, text, fc=fc, ec=ec, fs=6.9, color=color, r=0.4)
    save(fig, name)


def fig4_2():
    actors = [("S", 24, 30, "server.mjs（写队列里的一次 save）"),
              ("P", 76, 30, "PostgREST　/tongzhou_state")]
    msgs = [
        ("arrow", "S", "P", "(1) GET ?id=eq.main&select=rev"),
        ("arrow", "P", "S", "(2) rev = 7", "--"),
        ("arrow", "S", "P", "(3) POST ?id=eq.main&rev=eq.7　{id, doc, rev: 8, updated_at}"),
        ("arrow", "P", "S", "(4) 200 []：条件没命中（别人已把 rev 推到 8）", "--"),
        ("self", "S", "attempt=0 失败，重读再试"),
        ("arrow", "S", "P", "(5) GET ?id=eq.main&select=rev"),
        ("arrow", "P", "S", "(6) rev = 8", "--"),
        ("arrow", "S", "P", "(7) POST ?id=eq.main&rev=eq.8　{…, rev: 9}"),
        ("arrow", "P", "S", "(8) 200 [{rev: 9}] → writeSeq = 9，返回", "--"),
    ]
    notes = [(2, 0.8, 96, "三次都没命中（或 HTTP 非 2xx）：lastWriteError 记原因，Promise reject，由 save() 的 catch 打印「保存状态失败」",
              WARNF, WARN, WARN)]
    seq_diagram("fig4-2.png", 6.1, 4.3, actors, msgs, notes=notes, top_pad=8.8, bottom_pad=8.2)


# ---------------------------------------------------------------- 图 6-1 personOf 判定
def fig6_1():
    fig, ax, H = canvas(6.1, 5.0)
    box(ax, 26, 87, 48, 7, "HTTP 请求 req（非白名单接口且未登录已在路由层 401）", fc="#ffffff")
    arrow(ax, 50, 87, 50, 83)
    diamond(ax, 50, 75.5, 50, 12, "accountFromCookie(req) 取到账号？")
    arrow(ax, 75, 75.5, 80, 75.5)
    ax.text(77.2, 77.0, "是", fontsize=7, color=MUT, ha="center", va="bottom")
    box(ax, 77.5, 70.5, 22, 10, "返回 account\n{id, name, color,\naccount: true}", fc=ACCF, ec=ACC, fs=6.8)
    arrow(ax, 50, 69.5, 50, 65.5)
    ax.text(52, 67.5, "否", fontsize=7, color=MUT, ha="left", va="center")
    diamond(ax, 50, 58, 56, 13, "authRequired() ？\nserver.mjs:177　const authRequired = () => true", fs=6.9)
    arrow(ax, 78, 58, 74.5, 57.5)
    ax.text(77.3, 59.5, "是", fontsize=7, color=MUT, ha="center", va="bottom")
    box(ax, 74.5, 52, 25, 11, "返回 guest\n{id: \"guest\", name: \"访客\",\nguest: true}", fc=WARNF, ec=WARN, fs=6.8, color=WARN)
    arrow(ax, 50, 51.5, 50, 45.5, ls=(0, (3, 2)), color=MUT)
    ax.text(52, 48.5, "否（当前不可达）", fontsize=7, color=WARN, ha="left", va="center")
    box(ax, 8, 36, 84, 9.5,
        "读 cookie tz_pid → 在 db.people 里按 id 找，找到即返回该 person\n"
        "（/api/session/join 写的就是这个 cookie；/api/state 与 /api/events 也会尝试 setPersonCookie）",
        fc="#fafafa", ec=MUT, ls=(0, (3, 2)), fs=7.0, color=MUT)
    arrow(ax, 38, 36, 30, 29.5, ls=(0, (3, 2)), color=MUT)
    arrow(ax, 62, 36, 70, 29.5, ls=(0, (3, 2)), color=MUT)
    box(ax, 4, 19, 44, 10, "请求来自 127.0.0.1 或 ::1\n→ 返回 db.me（本机默认「我」）", fc="#fafafa", ec=MUT, fs=7.0, color=MUT)
    box(ax, 52, 19, 44, 10, "其他地址（或取不到 IP）\n→ 返回 guest", fc="#fafafa", ec=MUT, fs=7.0, color=MUT)
    box(ax, 4, 1.5, 92, 12.5,
        "当前实现：authRequired() 恒返回 true，未登录请求在第二步即返回 guest；\n"
        "下划线部分的分支不会执行：tz_pid 写入后不会被后续请求读取。\n"
        "personOf 的返回值决定消息作者、未读数、管理员判断，是全系统权限的起点。",
        fc=WARNF, ec=WARN, fs=7.0, color=WARN)
    save(fig, "fig6-1.png")


# ---------------------------------------------------------------- 图 7-1 推送数据流
def fig7_1():
    fig, ax, H = canvas(6.1, 4.3)
    box(ax, 1, 62, 22, 16, "内存状态 db\n唯一数据源\n所有修改先写入内存", fc=ACCF, ec=ACC, fs=7.4)
    arrow(ax, 23, 70, 28, 70)
    box(ax, 28, 62, 28, 16, "broadcast()\n120ms 防抖\n即使 0 个客户端在线\n也会到点执行", fc=FILL, fs=7.2)
    arrow(ax, 56, 70, 61, 70)
    box(ax, 61, 60, 38, 20, "flushDelta()\nseq = ++pushSeq\ncollectDelta()：逐项目、逐消息\n做 JSON.stringify 签名比对", fc=FILL, fs=7.2)
    arrow(ax, 68, 60, 20, 48.5)
    arrow(ax, 78, 60, 50, 48.5)
    arrow(ax, 88, 60, 80, 48.5)
    box(ax, 1, 28, 32, 20,
        "(1) SSE 实时帧 data: {type:\"delta\", …}\n每个客户端一份\nupserts / removed / meta / order\n+ devices、executions、online\n按收件人补 isAdmin、mentionUnread",
        fc="#ffffff", fs=7.0)
    box(ax, 35, 28, 30, 20,
        "(2) deltaLog 数组（最多 200 条）\n{seq, projects:[{id,\n  upserts, removed}],\n removedProjects}\n不存 meta 与 order",
        fc="#ffffff", fs=7.0)
    box(ax, 67, 28, 32, 20,
        "(3) pushedMeta / pushedMessages\n每个项目元信息、每条消息的\nJSON 签名\n下一次 collectDelta 的比对基线",
        fc="#ffffff", fs=7.0)
    arrow(ax, 50, 28, 50, 20.5)
    box(ax, 14, 3, 84, 16,
        "GET /api/state?since=N：取 deltaLog 中 seq > N 的帧，按项目合并 upserts 与 removed，\n"
        "再用当前 db 重新补上 meta（含 isAdmin、mentionUnread）与 order，作为一帧 delta 返回",
        fc=FILL, fs=7.0)
    save(fig, "fig7-1.png")


# ---------------------------------------------------------------- 图 7-2 前端接收与补拉
def fig7_2():
    fig, ax, H = canvas(6.1, 3.9)
    box(ax, 2, 87, 34, 10, "reload()：GET /api/state\n若返回的 seq < lastSeq 则丢弃这份快照", fc="#ffffff", fs=7.0)
    box(ax, 1, 30, 22, 38, "EventSource\n/api/events\nonmessage 按\ntype 分派", fc=ACCF, ec=ACC, fs=7.4)
    box(ax, 30, 72, 38, 14, "type = \"delta\" → applyDelta()\nseq <= lastSeq：丢弃\n否则 mergeDelta()，lastSeq = seq", fc="#ffffff", fs=7.0)
    box(ax, 30, 40, 38, 14, "type = \"hello\" {seq}\nseq > lastSeq → catchUp()\nGET /api/state?since=lastSeq", fc="#ffffff", fs=7.0)
    box(ax, 30, 6, 38, 14, "onerror → close()，live = false\n重连后重新收 hello\n（没登录时不再重连）", fc="#ffffff", fs=7.0)
    arrow(ax, 22.5, 58, 30, 78)
    arrow(ax, 23, 49, 30, 47)
    arrow(ax, 22.5, 40, 30, 14)
    diamond(ax, 86, 47, 22, 14, "响应带 reset ?")
    arrow(ax, 68, 47, 75, 47)
    arrow(ax, 86, 54, 86, 91.2, style="-")
    arrow(ax, 86, 91.2, 36.3, 91.2)
    ax.text(87.5, 70, "是：缓冲里已没有\n需要的增量，\n整包重拉", fontsize=6.7, color=WARN, ha="left", va="center", linespacing=1.3)
    ax.text(86, 37.5, "否：按 delta 合并\n（走上面 delta 分支）", fontsize=6.7, color=MUT, ha="center", va="top", linespacing=1.3)
    save(fig, "fig7-2.png")


# ---------------------------------------------------------------- 图 9-1 会话与模型切换
def fig9_1():
    fig, ax, H = canvas(6.1, 5.0)
    ax.text(30, 96, "同一会话键下模型变了", fontsize=8.2, color=INK, ha="center", va="center", fontweight="bold")
    box(ax, 3, 86, 54, 7, "existing 存在，且 wantedModel 与 existing.model 不同", fc="#ffffff", fs=7.0)
    arrow(ax, 30, 86, 30, 83)
    diamond(ax, 30, 76, 44, 12, "providerKind(instanceId) === \"codex\" ?")
    arrow(ax, 52, 76, 60, 76)
    ax.text(56, 77.6, "是", fontsize=7, color=MUT, ha="center", va="bottom")
    box(ax, 60, 70, 39, 14,
        "applyModelToClient(existing, model)\n.then(() => existing)\n.catch(() => existing)\n切换失败也继续用原会话",
        fc=ACCF, ec=ACC, fs=6.9)
    arrow(ax, 30, 70, 30, 67)
    ax.text(32, 68.5, "否", fontsize=7, color=MUT, ha="left", va="center")
    diamond(ax, 30, 61, 30, 11, "existing.busy ?")
    arrow(ax, 15, 61, 11, 53.2)
    ax.text(11.4, 58.4, "是", fontsize=7, color=MUT, ha="center", va="bottom")
    box(ax, 1, 40, 21, 13, "reject {code:\"busy\"}\n会话繁忙，\n当前轮次结束后再切换", fc=WARNF, ec=WARN, fs=6.5, color=WARN)
    arrow(ax, 30, 55.5, 30, 38.6)
    ax.text(32, 50, "否", fontsize=7, color=MUT, ha="left", va="center")
    box(ax, 4, 22, 50, 16,
        "existing.close()：杀掉终端与子进程、删缓存\n重新 spawn → initialize\n→ session/new 或 session/load\n→ applyModelToClient（CodeBuddy 除外）",
        fc="#ffffff", fs=6.9)
    box(ax, 58, 22, 41, 44,
        "applyModelToClient 的三级判定\n\n"
        "(1) client.configOptions 中找\n"
        "　 id / configId / name 为 \"model\" 的项\n"
        "　 取值不含 → reject model_unknown\n"
        "　 否则发 session/set_config_option\n"
        "　 {sessionId, configId:\"model\", value}\n"
        "(2) 否则看 client.models.availableModels\n"
        "　 校验后发 session/set_model {modelId}\n"
        "(3) 两样都没有 → resolve(false)",
        fc=FILL, fs=6.7)
    box(ax, 2, 2, 96, 16,
        "每次新建会话也会调一次 applyModelToClient（CodeBuddy 除外，它的模型由 --model 启动参数决定，\n"
        "会话与模型绑死；模型对不上就 session/new 开新会话）。session/new 返回的 configOptions、models\n"
        "以及运行中下发的 config_option_update 都写回 client，供上面的判定使用。",
        fc="#ffffff", fs=6.9)
    save(fig, "fig9-1.png")


# ---------------------------------------------------------------- 图 10-1 一轮执行时序
def fig10_1():
    actors = [("B", 12, 18, "浏览器\n（React 前端）"),
              ("S", 40, 26, "server.mjs\nscheduleRealReply"),
              ("A", 68, 22, "ACP 子进程\nCodeBuddy 等 CLI"),
              ("W", 92, 14, "工作区\n与 git")]
    msgs = [
        ("arrow", "B", "S", "(1) POST /api/projects/:id/messages　（@助手）"),
        ("self", "S", "(2) parseMentions → dispatchAgentMentions\n    → scheduleRealReply"),
        ("arrow", "S", "W", "(3) acquireWorkspaceLease（同目录串行）"),
        ("arrow", "S", "W", "(4) recordCheckpoint + snapshotWorkspace"),
        ("arrow", "S", "A", "(5) openAcpSession：spawn → initialize → session/new 或 session/load（5 秒）"),
        ("arrow", "A", "S", "(6) sessionId、configOptions、models", "--"),
        ("arrow", "S", "A", "(7) session/prompt {sessionId, prompt:[{type:\"text\",text}]}"),
        ("arrow", "A", "S", "(8) session/update：agent_message_chunk / agent_thought_chunk /\n    tool_call(_update) / usage_update / session_info_update …", "--"),
        ("arrow", "A", "S", "(9) session/request_permission（反向请求，一轮可来多次）", "--"),
        ("arrow", "S", "B", "(10) question 卡片（SSE 推送，30 分钟无人答自动取消）"),
        ("arrow", "B", "S", "(11) POST …/answers {optionId}"),
        ("arrow", "S", "A", "(12) JSON-RPC 应答 {outcome:{outcome:\"selected\", optionId}}"),
        ("arrow", "A", "S", "(13) session/prompt 返回 {stopReason}", "--"),
        ("arrow", "S", "W", "(14) touchedSince / captureTurnDiff / finishCheckpoint"),
        ("arrow", "S", "B", "(15) run 卡改为 result 卡；写会话账本；save()；broadcast()"),
        ("arrow", "S", "W", "(16) workspaceLeases.release(token)"),
        ("self", "S", "(17) 若有派单：逐条 scheduleRealReply(dispatchedBy=本助手)"),
    ]
    seq_diagram("fig10-1.png", 6.1, 8.0, actors, msgs, notes=(), top_pad=9.5, bottom_pad=3.5)


# ---------------------------------------------------------------- 图 10-2 状态机
def fig10_2():
    fig, ax, H = canvas(6.1, 4.3)
    ax.text(2, 95, "executions.status（内存状态；用于进行中界面与停止操作）", fontsize=7.8, color=INK, ha="left", va="center", fontweight="bold")
    box(ax, 3, 72, 20, 12, "working", fc=ACCF, ec=ACC, fs=7.4)
    box(ax, 38, 72, 20, 12, "waiting", fc=ACCF, ec=ACC, fs=7.4)
    box(ax, 72, 72, 20, 12, "done", fc=FILL, fs=7.4)
    box(ax, 38, 52, 20, 12, "stopped", fc=WARNF, ec=WARN, fs=7.4, color=WARN)
    arrow(ax, 23, 78, 38, 78)
    ax.text(30.5, 79.6, "收到权限请求", fontsize=6.6, color=MUT, ha="center", va="bottom")
    arrow(ax, 38, 75.5, 23, 75.5)
    ax.text(30.5, 71.4, "选定选项 / 超时取消", fontsize=6.6, color=MUT, ha="center", va="top")
    arrow(ax, 58, 78, 72, 78)
    ax.text(65, 79.6, "prompt 返回", fontsize=6.6, color=MUT, ha="center", va="bottom")
    arrow(ax, 13, 72, 13, 54, rad=0)
    arrow(ax, 13, 54, 38, 57.5, rad=0)
    ax.text(10, 63, "stopRun\n或 prompt 抛错", fontsize=6.6, color=MUT, ha="center", va="center", linespacing=1.25)
    arrow(ax, 48, 72, 48, 64)
    ax.text(49.2, 68, "停止 / 进程退出", fontsize=6.6, color=MUT, ha="left", va="center")
    ax.text(62, 50, "服务重启后 executions 清空，\n界面以 run 卡的 stopped / interrupted 字段为准", fontsize=6.6, color=MUT, ha="left", va="center", linespacing=1.3)
    ax.plot([2, 98], [42, 42], color="#d6dbe2", lw=0.8)
    ax.text(2, 36, "run 卡（存于 project.messages，随状态文档落盘）", fontsize=7.8, color=INK, ha="left", va="center", fontweight="bold")
    box(ax, 5, 19, 36, 12, "kind:\"run\"　stopped:false\nlines: [\"接收任务\", …]", fc=ACCF, ec=ACC, fs=6.9)
    box(ax, 61, 19, 36, 12, "kind:\"result\"\ntext、files、diff、usage", fc=FILL, fs=6.9)
    box(ax, 5, 3, 36, 12, "stopped:true　interrupted / redirected\n或 stopReason: \"cancelled\"", fc=WARNF, ec=WARN, fs=6.6, color=WARN)
    arrow(ax, 41, 25, 61, 25)
    ax.text(51, 26.4, "正常结束", fontsize=6.7, color=MUT, ha="center", va="bottom")
    arrow(ax, 19, 19, 19, 15)
    ax.text(20.2, 17, "stopRun / 取消", fontsize=6.7, color=MUT, ha="left", va="center")
    ax.text(46, 9, "重发（resendRun）沿用原 prompt，\n新开一张 run 卡，旧卡保持 stopped。", fontsize=6.6, color=MUT, ha="left", va="center", linespacing=1.3)
    save(fig, "fig10-2.png")


if __name__ == "__main__":
    fig2_1()
    fig4_1()
    fig4_2()
    fig6_1()
    fig7_1()
    fig7_2()
    fig9_1()
    fig10_1()
    fig10_2()
