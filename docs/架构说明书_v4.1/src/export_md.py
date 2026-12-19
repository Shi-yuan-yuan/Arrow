# -*- coding: utf-8 -*-
"""把按章拆分的 m*.md 源文件导出为单文件标准 Markdown（v4.1）。"""
import glob
import io
import os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(HERE), "Arrow架构说明书_v4.1.md")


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
            i += 1
            rows = []
            while i < n and not lines[i].startswith("[/TABLE]"):
                r = lines[i].strip()
                if "|" in r:
                    rows.append([c.strip().replace("|", "\\|") for c in r.split("|")])
                i += 1
            i += 1
            blocks.append(("table", rows))
        elif line.startswith("[FIG:"):
            parts = line[len("[FIG:"):-1].split("|")
            blocks.append(("fig", parts[0], parts[1]))
            i += 1
        elif line.startswith("[CAP]"):
            blocks.append(("cap", line[len("[CAP]"):].strip()))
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
            blocks.append(("p", line.strip()))
            i += 1
    return blocks


parts = [
    "# Arrow 多 Agent 协作平台架构说明书",
    "",
    "内部技术文档",
    "",
    "版本 4.1 · 2026 年 12 月",
    "",
    "代码基线 1.5.0 · 2026 年 12 月 19 日",
    "",
    "> 本文档由 `docs/架构说明书_v4.1/src/m*.md` 导出；PDF 成品为 `Arrow架构说明书_v4.1.pdf`。",
    "",
]

for path in sorted(glob.glob(os.path.join(HERE, "m*.md"))):
    for blk in parse_md(io.open(path, encoding="utf-8").read()):
        kind = blk[0]
        if kind == "h1":
            parts += ["", "---", "", "# " + blk[1], ""]
        elif kind == "h2":
            parts += ["", "## " + blk[1], ""]
        elif kind == "h3":
            parts += ["", "### " + blk[1], ""]
        elif kind == "p":
            parts += [blk[1], ""]
        elif kind == "li":
            parts += ["- " + blk[1]]
        elif kind == "cap":
            parts += ["**" + blk[1] + "**", ""]
        elif kind == "code":
            body = blk[1]
            lang = "json" if body.lstrip().startswith("{") else "text"
            parts += ["```" + lang, body, "```", ""]
        elif kind == "fig":
            parts += ["![%s](src/%s)" % (blk[2], blk[1]), "", "*%s*" % blk[2], ""]
        elif kind == "table":
            rows = blk[1]
            if not rows:
                continue
            head = rows[0]
            parts += ["| " + " | ".join(head) + " |", "| " + " | ".join(["---"] * len(head)) + " |"]
            for row in rows[1:]:
                row = (row + [""] * len(head))[: len(head)]
                parts += ["| " + " | ".join(row) + " |"]
            parts += [""]

text = "\n".join(parts).replace("\n\n\n", "\n\n")
io.open(OUT, "w", encoding="utf-8").write(text)
print("wrote", OUT, len(text), "chars")
