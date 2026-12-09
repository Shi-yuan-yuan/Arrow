// 自检：node app/tools/diff-parse-test.mjs
// 覆盖常见 git diff 形态，任何一条不符合预期就以非 0 退出。

import { parseUnifiedDiff, parseUntracked, syntheticFile, diffSummary } from "../diff.mjs";

let failed = 0;
function check(name, ok, detail = "") {
  if (ok) {
    console.log(`  ok   ${name}`);
    return;
  }
  failed += 1;
  console.log(`  FAIL ${name}${detail ? ` —— ${detail}` : ""}`);
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(name, a === b, `期望 ${b}，实际 ${a}`);
}

// 1. 普通修改：一个文件两个 hunk，行号要连上
const plain = `diff --git a/src/app.js b/src/app.js
index 1111111..2222222 100644
--- a/src/app.js
+++ b/src/app.js
@@ -1,4 +1,5 @@ function boot() {
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 const d = 5;
 export { a };
@@ -10,3 +11,3 @@
 x
-y
+z
 w`;
{
  const { files } = parseUnifiedDiff(plain);
  eq("普通修改：文件数", files.length, 1);
  const file = files[0];
  eq("普通修改：路径", file.path, "src/app.js");
  eq("普通修改：状态", file.status, "modified");
  eq("普通修改：增删行数", [file.additions, file.deletions], [3, 2]);
  eq("普通修改：hunk 数", file.hunks.length, 2);
  const first = file.hunks[0];
  eq("普通修改：hunk 头数字", [first.oldStart, first.oldCount, first.newStart, first.newCount], [1, 4, 1, 5]);
  eq("普通修改：hunk 区段名", first.section, "function boot() {");
  eq(
    "普通修改：首 hunk 行号",
    first.lines.map((line) => [line.type, line.oldNo, line.newNo]),
    [
      ["ctx", 1, 1],
      ["del", 2, null],
      ["add", null, 2],
      ["add", null, 3],
      ["ctx", 3, 4],
      ["ctx", 4, 5],
    ],
  );
}

// 2. 新增文件
const added = `diff --git a/docs/new.md b/docs/new.md
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/docs/new.md
@@ -0,0 +1,3 @@
+# 标题
+
+正文`;
{
  const { files } = parseUnifiedDiff(added);
  eq("新增文件：状态", files[0]?.status, "added");
  eq("新增文件：路径", files[0]?.path, "docs/new.md");
  eq("新增文件：增行数", files[0]?.additions, 3);
  eq("新增文件：旧行号为空", files[0]?.hunks[0].lines.map((l) => l.oldNo), [null, null, null]);
}

// 3. 删除文件
const deleted = `diff --git a/old.txt b/old.txt
deleted file mode 100644
index 4444444..0000000
--- a/old.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-a
-b`;
{
  const { files } = parseUnifiedDiff(deleted);
  eq("删除文件：状态", files[0]?.status, "deleted");
  eq("删除文件：路径回退到旧路径", files[0]?.path, "old.txt");
  eq("删除文件：删行数", files[0]?.deletions, 2);
}

// 4. 重命名（无内容变化）
const renamed = `diff --git a/a/x.ts b/b/y.ts
similarity index 100%
rename from a/x.ts
rename to b/y.ts`;
{
  const { files } = parseUnifiedDiff(renamed);
  eq("重命名：状态", files[0]?.status, "renamed");
  eq("重命名：新路径", files[0]?.path, "b/y.ts");
  eq("重命名：旧路径", files[0]?.oldPath, "a/x.ts");
  eq("重命名：hunk 为空", files[0]?.hunks.length, 0);
}

// 5. 二进制文件
const binary = `diff --git a/img/logo.png b/img/logo.png
index 5555555..6666666 100644
Binary files a/img/logo.png and b/img/logo.png differ`;
{
  const { files } = parseUnifiedDiff(binary);
  eq("二进制：标记", files[0]?.binary, true);
  eq("二进制：hunk 为空", files[0]?.hunks.length, 0);
}

// 6. 中文/带空格路径（git 八进制转义 + 引号）
const quoted = `diff --git "a/\\346\\226\\207\\346\\241\\243/\\346\\226\\260 \\346\\226\\207\\344\\273\\266.md" "b/\\346\\226\\207\\346\\241\\243/\\346\\226\\260 \\346\\226\\207\\344\\273\\266.md"
new file mode 100644
--- /dev/null
+++ "b/\\346\\226\\207\\346\\241\\243/\\346\\226\\260 \\346\\226\\207\\344\\273\\266.md"
@@ -0,0 +1 @@
+hi`;
{
  const { files } = parseUnifiedDiff(quoted);
  eq("转义路径：还原中文", files[0]?.path, "文档/新 文件.md");
}

// 7. hunk 正文里出现 --- / +++（不应被当成文件头）
const tricky = `diff --git a/notes.txt b/notes.txt
--- a/notes.txt
+++ b/notes.txt
@@ -1,2 +1,2 @@
--- 旧的
+++ 新的
 same`;
{
  const { files } = parseUnifiedDiff(tricky);
  eq("正文里的 ---：仍是单文件", files.length, 1);
  eq("正文里的 ---：删除行内容", files[0]?.hunks[0].lines[0], { type: "del", oldNo: 1, newNo: null, text: "-- 旧的" });
  eq("正文里的 ---：新增行内容", files[0]?.hunks[0].lines[1], { type: "add", oldNo: null, newNo: 1, text: "++ 新的" });
}

// 8. 多文件 + CRLF + 结尾无换行提示
const multi = [
  "diff --git a/one.js b/one.js",
  "--- a/one.js",
  "+++ b/one.js",
  "@@ -1 +1 @@",
  "-a",
  "+b",
  "\\ No newline at end of file",
  "diff --git a/two.js b/two.js",
  "--- a/two.js",
  "+++ b/two.js",
  "@@ -1,1 +1,2 @@",
  " keep",
  "+added",
  "",
].join("\r\n");
{
  const { files, additions, deletions } = parseUnifiedDiff(multi);
  eq("多文件：文件数", files.length, 2);
  eq("多文件：累计增删", [additions, deletions], [2, 1]);
  eq("多文件：无换行提示单列", files[0]?.hunks[0].lines.at(-1)?.type, "note");
  eq("多文件：第二个文件路径", files[1]?.path, "two.js");
}

// 9. 截断提示行不影响解析
{
  const { files } = parseUnifiedDiff(`${plain}\n…（diff 过长，已截断）`);
  eq("截断提示：仍解析出 1 个文件", files.length, 1);
}

// 10. 未跟踪文件合成为全新增，空内容/二进制不炸
{
  const file = syntheticFile({ path: "new.txt", content: "a\nb\n", bytes: 4 });
  eq("合成新文件：全为 add", file.hunks[0].lines.map((l) => l.newNo), [1, 2]);
  eq("合成新文件：增行数", file.additions, 2);
  eq("合成新文件：空内容", syntheticFile({ path: "e.txt", content: "" }).hunks.length, 0);
  eq("合成新文件：二进制", syntheticFile({ path: "b.bin", binary: true }).binary, true);
}

// 11. 汇总
{
  const summary = diffSummary(parseUnifiedDiff(plain).files);
  eq("汇总：文件数", summary.files, 1);
  eq("汇总：增删", [summary.additions, summary.deletions], [3, 2]);
}

// 12. 空输入
{
  eq("空输入：没有文件", parseUnifiedDiff("").files.length, 0);
  eq("null 输入：没有文件", parseUnifiedDiff(null).files.length, 0);
}

// 13. 未跟踪文件名：普通、带空格、中文八进制转义
{
  const status = [
    " M src/app.js",
    '?? "\\346\\226\\207\\346\\241\\243 \\346\\226\\260.md"',
    "?? plain.txt",
    "?? 中文无空格.txt",
    "",
  ].join("\n");
  eq("未跟踪：只取未跟踪并还原路径", parseUntracked(status), ["文档 新.md", "plain.txt", "中文无空格.txt"]);
}

console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
