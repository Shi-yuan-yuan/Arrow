// 把版本号同步到所有 package.json。
// 用法：node scripts/set-version.mjs 1.4.2
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const version = String(process.argv[2] ?? "").trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("版本号要写成 1.4.2 这样的三段式");
  process.exit(1);
}

const files = ["version.json", "app/package.json", "web/package.json", "desktop/package.json"];
for (const file of files) {
  const full = path.join(ROOT, file);
  const json = JSON.parse(fs.readFileSync(full, "utf8"));
  if (json.version === version) {
    console.log(`  = ${file} 已经是 ${version}`);
    continue;
  }
  json.version = version;
  fs.writeFileSync(full, `${JSON.stringify(json, null, 2)}\n`, "utf8");
  console.log(`  > ${file} -> ${version}`);
}
console.log(`版本已同步为 ${version}`);
