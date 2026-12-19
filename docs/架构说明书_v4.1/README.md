# Arrow 架构说明书 v4.1

本目录保存内部技术文档《Arrow 多 Agent 协作平台架构说明书》v4.1 的成品与源文件。

- `Arrow架构说明书_v4.1.pdf` / `.docx`：成品，71 页，17 章，9 幅插图，38 张表格。
- `Arrow架构说明书_v4.1.md`：由 `src/m*.md` 导出的单文件 Markdown 源。
- `Arrow架构说明书_v4.0.docx`：v4.0 成品，仅作为 v4.1 的样式模板保留。
- `src/`：文档源文件。
  - `m01.md`、`m01b.md`、`m02.md`～`m07.md`：按章拆分的正文。
  - `build.py`：读取 `m*.md` 生成 DOCX（以 v4.0 文档为样式模板）。
  - `export_md.py`：把拆分源导出为单文件标准 Markdown。
  - `figs.py`、`figs/`：插图的生成脚本与 PNG 产物。
  - `toc_pages.json`：标题到 PDF 页码的映射，用于回填目录。

重新生成时，使用 Python 虚拟环境安装 `python-docx`，并确保 `libreoffice`、`pdftotext`、`pdfinfo` 在 `PATH` 中：

1. `python build.py`
2. `libreoffice --headless --convert-to pdf --outdir .. Arrow架构说明书_v4.1.docx`
3. 按 PDF 实测标题页码更新 `toc_pages.json`
4. 再次执行 `python build.py` 与第 2 步，复核目录页码
5. `python export_md.py`
