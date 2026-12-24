import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const root = "D:/superpupercinema/ui/showcase";
const port = 5173;
const sections = ["full"];
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function listFiles() {
  const out = {};
  for (const section of sections) {
    const dir = path.join(root, section);
    const walk = (current, prefix) => {
      if (!fs.existsSync(current)) return [];
      const files = [];
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const rel = prefix ? prefix + "/" + entry.name : entry.name;
        if (entry.isDirectory()) files.push(...walk(path.join(current, entry.name), rel));
        else if (entry.name.endsWith(".html")) files.push(rel);
      }
      return files;
    };
    out[section] = walk(dir, "").sort();
  }
  return out;
}

http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/api/list") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(listFiles()));
      return;
    }
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === "/") pathname = "/index.html";
    const rel = pathname.replace(/^\/+/, "");
    const file = path.resolve(root, rel);
    if (!file.startsWith(path.resolve(root))) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    fs.stat(file, (err, stat) => {
      let target = file;
      if (!err && stat.isDirectory()) target = path.join(file, "index.html");
      fs.readFile(target, (readErr, data) => {
        if (readErr) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }
        res.writeHead(200, {
          "content-type": types[path.extname(target).toLowerCase()] || "application/octet-stream",
          "cache-control": "no-store",
        });
        res.end(data);
      });
    });
  })
  .listen(port, "127.0.0.1", () => {
    console.log(`Showcase: http://127.0.0.1:${port}/`);
  });
