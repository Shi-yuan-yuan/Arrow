# -*- coding: utf-8 -*-
"""Build the course-report edition of the Arrow architecture document (v4.2).

Base template: Arrow架构说明书_v4.0.docx (styles, section setup, header/footer).
All body content is rebuilt from m*.md.
"""
import glob
import io
import json
import os
from copy import deepcopy

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_TAB_ALIGNMENT, WD_TAB_LEADER
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor
from docx.table import Table
from docx.text.paragraph import Paragraph

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BASE = os.path.join(ROOT, "Arrow架构说明书_v4.0.docx")
OUT = os.path.join(ROOT, "Arrow架构说明书_v4.2.docx")
MD = os.path.join(HERE, "manual.md")
TOC_PAGES = os.path.join(HERE, "toc_pages.json")


# ------------------------------------------------------------------ markdown 解析
def parse_md(text):
    blocks = []
    lines = text.split("\n")
    i, n = 0, len(lines)
    while i < n:
        line = lines[i].rstrip()
        if not line.strip():
            i += 1
            continue
        if line.startswith("```"):
            i += 1
            buf = []
            while i < n and not lines[i].startswith("```"):
                buf.append(lines[i].rstrip())
                i += 1
            i += 1
            blocks.append(("code", "\n".join(buf)))
        elif line.startswith("[TABLE:"):
            widths = [float(x) for x in line[len("[TABLE:"):-1].split(",")]
            i += 1
            rows = []
            while i < n and not lines[i].startswith("[/TABLE]"):
                r = lines[i].strip()
                if "|" in r:
                    rows.append([c.strip() for c in r.split("|")])
                i += 1
            i += 1
            blocks.append(("table", rows, widths))
        elif line.startswith("[FIG:"):
            parts = line[len("[FIG:"):-1].split("|")
            blocks.append(("fig", parts[0], parts[1], float(parts[2])))
            i += 1
        elif line.startswith("[CAP] "):
            blocks.append(("cap", line[6:].strip()))
            i += 1
        elif line.startswith("### "):
            blocks.append(("h3", line[4:].strip()))
            i += 1
        elif line.startswith("## "):
            blocks.append(("h2", line[3:].strip()))
            i += 1
        elif line.startswith("# "):
            blocks.append(("h1", line[2:].strip()))
            i += 1
        elif line.startswith("- "):
            blocks.append(("li", line[2:].strip()))
            i += 1
        else:
            buf = [line.strip()]
            i += 1
            while i < n and lines[i].strip() and not lines[i].startswith(("#", "- ", "```", "[TABLE:", "[FIG:", "[CAP]", "[/TABLE]", "|")):
                buf.append(lines[i].strip())
                i += 1
            blocks.append(("p", "".join(buf)))
    return blocks


_parts = []
for _f in sorted(glob.glob(os.path.join(HERE, "m*.md"))):
    _parts.append(io.open(_f, encoding="utf-8").read())
blocks = parse_md("\n\n".join(_parts))

doc = Document(BASE)
body = doc.element.body

# 先保存模板（清空正文后仍可使用）
caption_proto = None
for p in doc.paragraphs:
    if p.text.strip().startswith("图 2-1") and p._p.find(qn("w:pPr")) is not None:
        caption_proto = deepcopy(p._p)
        break
assert caption_proto is not None

toc_ppr = {}
for p in doc.paragraphs:
    if p.style is not None and p.style.name in ("目录一级", "目录二级") and p._p.find(qn("w:pPr")) is not None:
        toc_ppr.setdefault(p.style.name, deepcopy(p._p.find(qn("w:pPr"))))
assert set(toc_ppr) == {"目录一级", "目录二级"}, toc_ppr.keys()

table_templates = {}
for t in doc.tables:
    cols = len(t.columns)
    if cols in (2, 3, 4) and cols not in table_templates:
        table_templates[cols] = deepcopy(t._tbl)
assert set(table_templates) == {2, 3, 4}, table_templates.keys()

# 清空正文，保留节属性
for child in list(body):
    if child.tag != qn("w:sectPr"):
        body.remove(child)


# ------------------------------------------------------------------ 行内格式
def set_run_fonts(run, ascii_font, east_font):
    run.font.name = ascii_font
    rpr = run._r.get_or_add_rPr()
    rf = rpr.find(qn("w:rFonts"))
    if rf is None:
        rf = OxmlElement("w:rFonts")
        rpr.insert(0, rf)
    rf.set(qn("w:ascii"), ascii_font)
    rf.set(qn("w:hAnsi"), ascii_font)
    rf.set(qn("w:eastAsia"), east_font)


def add_inline_runs(par, text):
    """Parse `code` and **bold** inline markers."""
    tokens = []
    i = 0
    buf = ""
    bold = False
    while i < len(text):
        if text.startswith("**", i):
            if buf:
                tokens.append((buf, bold, False))
                buf = ""
            bold = not bold
            i += 2
            continue
        if text[i] == "`":
            if buf:
                tokens.append((buf, bold, False))
                buf = ""
            j = text.find("`", i + 1)
            if j < 0:
                buf += text[i]
                i += 1
                continue
            tokens.append((text[i + 1:j], bold, True))
            i = j + 1
            continue
        buf += text[i]
        i += 1
    if buf:
        tokens.append((buf, bold, False))
    for seg, is_bold, is_code in tokens:
        if not seg:
            continue
        run = par.add_run(seg)
        if is_bold:
            run.bold = True
        if is_code:
            set_run_fonts(run, "Consolas", "Consolas")


def fill_cell(tc, text):
    ps = tc.findall(qn("w:p"))
    for extra in ps[1:]:
        tc.remove(extra)
    p = ps[0]
    rs = p.findall(qn("w:r"))
    proto_rpr = None
    if rs:
        rpr = rs[0].find(qn("w:rPr"))
        if rpr is not None:
            proto_rpr = deepcopy(rpr)
    for r in rs:
        p.remove(r)
    for child in list(p):
        if child.tag not in (qn("w:pPr"),):
            p.remove(child)

    def new_run(seg, code=False, bold=False):
        r = OxmlElement("w:r")
        rpr = deepcopy(proto_rpr) if proto_rpr is not None else OxmlElement("w:rPr")
        rf = rpr.find(qn("w:rFonts"))
        if code:
            if rf is None:
                rf = OxmlElement("w:rFonts")
                rpr.insert(0, rf)
            rf.set(qn("w:ascii"), "Consolas")
            rf.set(qn("w:hAnsi"), "Consolas")
            rf.set(qn("w:eastAsia"), "Consolas")
        if bold:
            b = OxmlElement("w:b")
            rpr.insert(0, b)
        r.append(rpr)
        t = OxmlElement("w:t")
        t.set(qn("xml:space"), "preserve")
        t.text = seg
        r.append(t)
        p.append(r)

    i = 0
    seg = ""
    in_code = False
    bold = False
    while i < len(text):
        if text.startswith("**", i):
            if seg:
                new_run(seg, in_code, bold)
                seg = ""
            bold = not bold
            i += 2
            continue
        if text[i] == "`":
            if seg:
                new_run(seg, in_code, bold)
                seg = ""
            in_code = not in_code
            i += 1
            continue
        seg += text[i]
        i += 1
    if seg:
        new_run(seg, in_code, bold)


# ------------------------------------------------------------------ 段落与表格
def make_para(text, style="Normal", page_break=False, keep_next=False, no_indent=False):
    p = doc.add_paragraph(style=style)
    add_inline_runs(p, text)
    if page_break:
        p.paragraph_format.page_break_before = True
    if keep_next:
        p.paragraph_format.keep_with_next = True
    if no_indent:
        p.paragraph_format.first_line_indent = Cm(0)
    return p


def make_caption(text, keep_next=False):
    p = doc.add_paragraph()
    old_ppr = p._p.find(qn("w:pPr"))
    if old_ppr is not None:
        p._p.remove(old_ppr)
    p._p.insert(0, deepcopy(caption_proto.find(qn("w:pPr"))))
    add_inline_runs(p, text)
    p.paragraph_format.keep_with_next = keep_next
    return p


def make_figure(path, caption, width_cm):
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    pf = p.paragraph_format
    pf.first_line_indent = Cm(0)
    pf.left_indent = Cm(0)
    pf.space_before = Pt(6)
    pf.space_after = Pt(2)
    pf.keep_with_next = True
    run = p.add_run()
    run.add_picture(os.path.join(HERE, path), width=Cm(width_cm))
    make_caption(caption, keep_next=False)


def make_table(rows, widths):
    cols = len(widths)
    tmpl = deepcopy(table_templates[cols])
    trs = tmpl.findall(qn("w:tr"))
    proto_h, proto_b = trs[0], trs[1]
    for tr in trs:
        tmpl.remove(tr)
    twips = [int(round(w * 566.93)) for w in widths]
    grid = tmpl.find(qn("w:tblGrid"))
    for g in list(grid):
        grid.remove(g)
    for tw in twips:
        gc = OxmlElement("w:gridCol")
        gc.set(qn("w:w"), str(tw))
        grid.append(gc)
    tblW = tmpl.find(qn("w:tblPr")).find(qn("w:tblW"))
    if tblW is not None:
        tblW.set(qn("w:w"), str(sum(twips)))
        tblW.set(qn("w:type"), "dxa")

    def build_row(proto, cells):
        tr = deepcopy(proto)
        tcs = tr.findall(qn("w:tc"))
        while len(tcs) > cols:
            tr.remove(tcs[-1])
            tcs = tcs[:-1]
        while len(tcs) < cols:
            extra = deepcopy(tcs[-1])
            tcs[-1].addnext(extra)
            tcs.append(extra)
        for idx, tc in enumerate(tcs):
            tcPr = tc.find(qn("w:tcPr"))
            if tcPr is not None:
                tcW = tcPr.find(qn("w:tcW"))
                if tcW is not None:
                    tcW.set(qn("w:w"), str(twips[idx]))
                    tcW.set(qn("w:type"), "dxa")
            fill_cell(tc, cells[idx] if idx < len(cells) else "")
        return tr

    tbl = OxmlElement("w:tbl")
    tbl.append(deepcopy(tmpl.find(qn("w:tblPr"))))
    tbl.append(deepcopy(grid))
    tbl.append(build_row(proto_h, rows[0]))
    for r in rows[1:]:
        tbl.append(build_row(proto_b, r))
    body.insert(len(body) - 1, tbl) if False else None
    # 追加到正文末尾（sectPr 之前）
    body.find(qn("w:sectPr")).addprevious(tbl)


# ------------------------------------------------------------------ 封面
def cover_line(text, font="黑体", size=16, bold=True, before=0, after=0, indent_cm=None, spacing=1.0):
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER if indent_cm is None else WD_ALIGN_PARAGRAPH.LEFT
    pf = p.paragraph_format
    pf.first_line_indent = Cm(0)
    pf.left_indent = Cm(indent_cm) if indent_cm is not None else Cm(0)
    pf.space_before = Pt(before)
    pf.space_after = Pt(after)
    pf.line_spacing = spacing
    r = p.add_run(text)
    r.bold = bold
    r.font.size = Pt(size)
    set_run_fonts(r, "Times New Roman", font)
    return p


for _ in range(5):
    cover_line("", size=12, bold=False)
cover_line("Arrow 多 Agent 协作平台", font="黑体", size=26, bold=True, before=0, after=8, spacing=1.2)
cover_line("架 构 说 明 书", font="黑体", size=34, bold=True, before=0, after=20, spacing=1.2)
cover_line("内部技术文档", font="宋体", size=16, bold=False, before=0, after=130, spacing=1.4)
cover_line("版本 4.1", font="宋体", size=14, bold=False, before=0, after=6, spacing=1.4)
cover_line("2026 年 12 月", font="宋体", size=14, bold=False, before=0, after=0, spacing=1.4)

# ------------------------------------------------------------------ 页眉与文档属性
sec = doc.sections[0]
for p in sec.header.paragraphs:
    for r in p.runs:
        r.text = ""
    if p.runs:
        p.runs[0].text = "Arrow 多 Agent 协作平台架构说明书　v4.1"
    else:
        run = p.add_run("Arrow 多 Agent 协作平台架构说明书　v4.1")
        set_run_fonts(run, "Times New Roman", "宋体")
        run.font.size = Pt(9)

doc.core_properties.title = "Arrow 多 Agent 协作平台架构说明书 v4.1"
doc.core_properties.subject = "内部技术文档"
doc.core_properties.author = ""

# ------------------------------------------------------------------ 目录
toc_title = doc.add_paragraph()
toc_title.alignment = WD_ALIGN_PARAGRAPH.CENTER
toc_title.paragraph_format.page_break_before = True
toc_title.paragraph_format.space_before = Pt(0)
toc_title.paragraph_format.space_after = Pt(18)
r = toc_title.add_run("目　录")
r.bold = True
r.font.size = Pt(18)
set_run_fonts(r, "Times New Roman", "黑体")

headings = []
for b in blocks:
    if b[0] in ("h1", "h2"):
        headings.append((b[0], b[1]))

toc_pages = {}
if os.path.exists(TOC_PAGES):
    toc_pages = json.load(io.open(TOC_PAGES, encoding="utf-8"))

for level, text in headings:
    style = "目录一级" if level == "h1" else "目录二级"
    p = doc.add_paragraph(style=style)
    old_ppr = p._p.find(qn("w:pPr"))
    if old_ppr is not None:
        p._p.remove(old_ppr)
    p._p.insert(0, deepcopy(toc_ppr[style]))
    p.paragraph_format.tab_stops.add_tab_stop(Cm(15.0), WD_TAB_ALIGNMENT.RIGHT, WD_TAB_LEADER.DOTS)
    r1 = p.add_run(text)
    r2 = p.add_run()
    r2.add_tab()
    r3 = p.add_run(str(toc_pages.get(text, "00")))

# ------------------------------------------------------------------ 正文
for blk in blocks:
    kind = blk[0]
    if kind == "h1":
        p = doc.add_paragraph(style="Heading 1")
        p.add_run(blk[1])
        p.paragraph_format.page_break_before = True
    elif kind == "h2":
        make_para(blk[1], "Heading 2", keep_next=True)
    elif kind == "h3":
        make_para(blk[1], "Heading 3", keep_next=True)
    elif kind == "p":
        make_para(blk[1], "Normal")
    elif kind == "li":
        make_para("· " + blk[1], "列表项")
    elif kind == "cap":
        make_caption(blk[1], keep_next=True)
    elif kind == "code":
        p = doc.add_paragraph(style="代码")
        p.add_run(blk[1])
    elif kind == "fig":
        make_figure(blk[1], blk[2], blk[3])
    elif kind == "table":
        make_table(blk[1], blk[2])
    else:
        raise SystemExit("未知块: " + kind)

doc.save(OUT)

# 模板的封面/页眉仍带 v4.1，构建后统一替换；章节号 4.1 不动。
try:
    fixed = Document(OUT)
    fixed.core_properties.title = "Arrow 多 Agent 协作平台架构说明书 v4.2"
    fixed.core_properties.subject = "Arrow 多 Agent 协作平台架构说明书"
    fixed.core_properties.comments = "v4.2 · 2026-12-19"
    containers = [fixed]
    for section in fixed.sections:
        containers += [section.header, section.footer, section.first_page_header, section.first_page_footer]
    for container in containers:
        for paragraph in container.paragraphs:
            for run in paragraph.runs:
                if "v4.1" in run.text:
                    run.text = run.text.replace("v4.1", "v4.2")
                if "版本 4.1" in run.text:
                    run.text = run.text.replace("版本 4.1", "版本 4.2")
    fixed.save(OUT)
except Exception as error:
    print("post-process warning:", error)
print("saved", OUT, "blocks", len(blocks), "headings", len(headings))
