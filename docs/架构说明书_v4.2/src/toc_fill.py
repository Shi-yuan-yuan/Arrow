# -*- coding: utf-8 -*-
"""Write measured page numbers into the static table of contents."""
import json
from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

OUT = r"D:/Files/v5_build/manual_tmp.docx"
pages = json.load(open(r"D:\Files\v5_build\pages.json", encoding="utf-8"))
doc = Document(OUT)
toc = [p for p in doc.paragraphs if p.style and p.style.name.startswith("目录")]
if len(toc) != len(pages):
    raise SystemExit(f"count mismatch: toc={len(toc)} pages={len(pages)}")
for p, h in zip(toc, pages):
    head = p.text.split("\t")[0]
    if head != h["text"]:
        raise SystemExit(f"heading mismatch: {head!r} != {h['text']!r}")
    rs = p.runs
    if len(rs) != 3:
        raise SystemExit(f"run count: {p.text!r} {len(rs)}")
    mid = rs[1]._r
    for ch in list(mid):
        if ch.tag != qn("w:rPr"):
            mid.remove(ch)
    mid.append(OxmlElement("w:tab"))
    last = rs[2]._r
    ts = last.findall(qn("w:t"))
    for t in ts[1:]:
        last.remove(t)
    if ts:
        ts[0].text = str(h["page"])
        ts[0].set(qn("xml:space"), "preserve")
    else:
        t = OxmlElement("w:t")
        t.text = str(h["page"])
        last.append(t)
doc.save(OUT)
print("toc filled", len(toc))
