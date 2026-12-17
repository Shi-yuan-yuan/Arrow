# Arrow 架构说明书 v4.0

本目录保存内部技术文档《Arrow 多 Agent 协作平台架构说明书》v4.0 的成品与源文件。

- `Arrow架构说明书_v4.0.pdf` / `.docx`：成品，59 页，17 章，9 幅插图，33 张表格。
- `src/`：文档源文件。
  - `m01.md`～`m07.md`：按章拆分的正文（`m01.md` 为第一章，`m01b.md` 为第二、三章，其余依次对应后续章节）。
  - `build.py`：读取 `m*.md` 生成 DOCX（以 v3.0 文档为样式模板，输出路径见脚本头部）。
  - `figs.py`、`figs/`：插图的生成脚本与 PNG 产物。
  - `pages.ps1`、`export_pdf.ps1`、`toc_fill.py`：用 Word 实测标题页码、导出 PDF 并回填目录页码的辅助脚本。

重新生成时，先调整 `build.py`、`pages.ps1`、`export_pdf.ps1` 与 `toc_fill.py` 中的绝对路径，再依次执行：

1. `python build.py`
2. `powershell -File pages.ps1`
3. `python toc_fill.py`
4. `powershell -File pages.ps1`（复核分页是否稳定）
5. `powershell -File export_pdf.ps1`
