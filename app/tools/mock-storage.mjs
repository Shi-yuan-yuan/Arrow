import * as NodeHttp from "node:http";

let doc = null;
const store = new Map();
NodeHttp.createServer((req, res) => {
  const url = String(req.url);
  // 顺带模拟 PostgREST：/rest/v1/<table>
  if (url.startsWith("/rest/v1/")) {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(doc ? [{ doc }] : []));
    }
    if (req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c)).on("end", () => {
        try {
          doc = JSON.parse(Buffer.concat(chunks).toString()).doc;
        } catch {
          doc = null;
        }
        console.log("DB SAVE");
        res.writeHead(201);
        res.end();
      });
      return;
    }
  }
  const key = decodeURIComponent(url.replace("/storage/v1/object/tongzhou/", ""));
  if (req.method === "POST") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
      store.set(key, Buffer.concat(chunks));
      console.log("PUT", key, Buffer.concat(chunks).length, "bytes");
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    return;
  }
  if (req.method === "GET") {
    const value = store.get(key);
    if (!value) {
      res.writeHead(404);
      return res.end();
    }
    console.log("GET", key);
    res.writeHead(200, { "content-type": "text/plain", "content-length": value.length });
    return res.end(value);
  }
  if (req.method === "DELETE") {
    store.delete(key);
    console.log("DELETE", key);
    res.writeHead(200);
    return res.end();
  }
  res.writeHead(405);
  res.end();
}).listen(4941, "127.0.0.1", () => console.log("mock storage on 4941"));
