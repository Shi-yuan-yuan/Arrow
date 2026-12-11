// 发布前校验：版本一致、前端产物完整、安装包和仓库对得上。
// 用法：
//   node scripts/check-release.mjs                 # 校验版本 + 当前构建
//   node scripts/check-release.mjs --source-only   # 只校验版本和入库策略（pre-commit 用）
//   node scripts/check-release.mjs --installer     # 连安装包一起校验
//   node scripts/check-release.mjs --version 1.4.2 # 指定期望版本
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const valueOf = (flag) => {
  const at = args.indexOf(flag);
  return at >= 0 ? String(args[at + 1] ?? "") : "";
};

const sourceOnly = has("--source-only");
const wantInstaller = has("--installer");
const expected = valueOf("--version");

const failures = [];
const warnings = [];
const ok = (message) => console.log(`  ok   ${message}`);
const fail = (message) => {
  failures.push(message);
  console.log(`  FAIL ${message}`);
};
const warn = (message) => {
  warnings.push(message);
  console.log(`  warn ${message}`);
};
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
const hashOf = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const assetRefs = (html) => [
  ...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1])),
];

console.log(`\n发布校验 · ${ROOT}`);

// 1. 版本号只有一个来源
const versionFiles = ["version.json", "app/package.json", "web/package.json", "desktop/package.json"];
const versions = [];
for (const file of versionFiles) {
  try {
    versions.push([file, String(readJson(file).version ?? "")]);
  } catch (error) {
    fail(`${file} 读不到或不是合法 JSON：${error.message}`);
  }
}
const distinct = [...new Set(versions.map(([, value]) => value))];
if (distinct.length !== 1) {
  fail(`版本号不一致：${versions.map(([file, value]) => `${file}=${value || "（空）"}`).join("，")}`);
} else {
  ok(`版本一致：${distinct[0]}`);
  if (expected && distinct[0] !== expected) {
    fail(`期望版本 ${expected}，实际 ${distinct[0]}`);
  }
}

// 2. 构建产物不入库
try {
  const tracked = execFileSync("git", ["ls-files", "app/public"], { cwd: ROOT, encoding: "utf8" }).trim();
  if (tracked) {
    fail(`app/public 仍在版本库里，应由构建生成：${tracked.split(/\r?\n/).slice(0, 5).join("，")}`);
  } else {
    ok("app/public 未入库（构建时生成）");
  }
} catch {
  warn("读不到 git 索引，跳过 app/public 入库检查");
}

// 3. 当前构建完整
const publicDir = path.join(ROOT, "app/public");
const indexFile = path.join(publicDir, "index.html");
let repoRefs = [];
if (!sourceOnly) {
  if (!fs.existsSync(indexFile)) {
    fail("app/public/index.html 不存在，先运行：cd web && npm run build");
  } else {
    const html = fs.readFileSync(indexFile, "utf8");
    repoRefs = assetRefs(html);
    if (!repoRefs.length) fail("app/public/index.html 没有引用任何 /assets/ 文件");
    for (const ref of repoRefs) {
      const file = path.join(publicDir, ref.replace(/^\//, ""));
      if (fs.existsSync(file)) ok(`构建资源存在：${ref}`);
      else fail(`index.html 引用的文件不存在：${ref}`);
    }
    const assetsDir = path.join(publicDir, "assets");
    if (fs.existsSync(assetsDir)) {
      const referenced = new Set(repoRefs.map((ref) => path.basename(ref)));
      const orphans = fs
        .readdirSync(assetsDir)
        .filter((name) => /^index-.*\.(js|css)$/.test(name) && !referenced.has(name));
      if (orphans.length) fail(`assets 里有 index.html 没引用的旧文件：${orphans.join("，")}`);
      else ok("assets 目录没有旧构建残留");
    }
  }
}

// 4. 安装包和仓库一致
if (wantInstaller) {
  const version = distinct[0] || expected;
  const unpacked = path.join(ROOT, "desktop/release/win-unpacked/resources/app");
  const packedIndex = path.join(unpacked, "public/index.html");
  if (!fs.existsSync(packedIndex)) {
    fail("安装包里没有前端，先运行：cd desktop && npm run build:nsis");
  } else if (indexFile && fs.existsSync(indexFile)) {
    const packedRefs = assetRefs(fs.readFileSync(packedIndex, "utf8"));
    if (packedRefs.join("|") !== repoRefs.join("|")) {
      fail(`安装包入口不是最新：仓库 ${repoRefs.join("，")}；安装包 ${packedRefs.join("，")}`);
    } else {
      ok("安装包前端入口与仓库一致");
    }
    for (const ref of repoRefs) {
      const repoFile = path.join(publicDir, ref.replace(/^\//, ""));
      const packedFile = path.join(unpacked, "public", ref.replace(/^\//, ""));
      if (!fs.existsSync(packedFile)) fail(`安装包缺少资源：${ref}`);
      else if (hashOf(repoFile) !== hashOf(packedFile)) fail(`安装包资源与仓库不一致：${ref}`);
      else ok(`安装包资源一致：${ref}`);
    }
  }
  for (const file of ["server.mjs", "usage.mjs", "lib/leases.mjs"]) {
    const repoFile = path.join(ROOT, "app", file);
    const packedFile = path.join(unpacked, file);
    if (!fs.existsSync(packedFile)) fail(`安装包缺少后端文件：${file}`);
    else if (hashOf(repoFile) !== hashOf(packedFile)) fail(`安装包后端与仓库不一致：${file}`);
    else ok(`安装包后端一致：${file}`);
  }
  const installer = path.join(ROOT, "desktop/release", `Arrow Setup v${version}.exe`);
  if (!fs.existsSync(installer)) fail(`找不到安装包：${path.relative(ROOT, installer)}`);
  else ok(`安装包存在：Arrow Setup v${version}.exe`);
}

if (warnings.length) console.log(`\n${warnings.length} 条提醒`);
if (failures.length) {
  console.log(`\n${failures.length} 项未通过，先修好再发布`);
  process.exit(1);
}
console.log("\n发布校验通过");
