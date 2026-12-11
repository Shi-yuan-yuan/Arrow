import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// 版本号只认根目录 version.json，构建时注入，避免界面里再手写一份。
const version = String(
  JSON.parse(NodeFs.readFileSync(NodePath.resolve(import.meta.dirname, "../version.json"), "utf8")).version ?? "",
);

// React 前端直接构建到 app/public，由 Node 服务托管在根路径。
// 开发时用 Vite dev server，/api 反向代理到本机服务，cookie 与 SSE 都走同源。
export default defineConfig({
  base: "/",
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  resolve: {
    alias: { "@": NodePath.resolve(import.meta.dirname, "src") },
  },
  build: {
    outDir: "../app/public",
    emptyOutDir: true,
  },
  server: {
    port: 5174,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4930",
        changeOrigin: true,
      },
    },
  },
});
