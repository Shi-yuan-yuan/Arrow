// Minimal Yjs collab server for the prototype.
// Serves a static page and hosts a single Yjs room via y-websocket.

import * as NodeHttp from "node:http";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import { WebSocketServer } from "ws";
import { setupWSConnection } from "@y/websocket-server/utils";

const PORT = Number(process.env.PORT ?? 4919);
const PUBLIC_DIR = NodePath.join(process.cwd(), "public");
const NODE_MODULES_DIR = NodePath.join(process.cwd(), "node_modules");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const server = NodeHttp.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
  // Decide the root from the URL path (always forward slashes), before path.normalize
  // turns separators into backslashes on Windows.
  const isModule = pathname.startsWith("/node_modules/");
  const relative = pathname.replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
  const clean = NodePath.normalize(relative);
  const filePath = isModule
    ? NodePath.join(NODE_MODULES_DIR, clean.slice("node_modules".length))
    : NodePath.join(PUBLIC_DIR, clean);

  if (!filePath.startsWith(PUBLIC_DIR) && !filePath.startsWith(NODE_MODULES_DIR)) {
    res.writeHead(403).end("Forbidden");
    return;
  }

  NodeFs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404).end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[NodePath.extname(filePath)] ?? "application/octet-stream" });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });
wss.on("connection", (ws, req) => setupWSConnection(ws, req));

server.listen(PORT, () => {
  console.log(`collab prototype: http://localhost:${PORT}`);
  console.log(`websocket room: ws://localhost:${PORT}/proto-room`);
});
