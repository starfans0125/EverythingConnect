import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(fileURLToPath(new URL("../site", import.meta.url)));
const port = Number.parseInt(process.env.SITE_PORT || "4325", 10);
const host = "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
};

const server = createServer(async (req, res) => {
  try {
    const rawPath = (req.url || "/").split("?")[0];
    const rel = rawPath === "/" ? "index.html" : rawPath.replace(/^\/+/, "");
    const target = resolve(rootDir, rel);
    if (!target.startsWith(rootDir)) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    const info = await stat(target).catch(() => null);
    const filePath = info?.isDirectory() ? join(target, "index.html") : target;
    const content = await readFile(filePath);
    const mime = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": mime,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": extname(filePath) === ".woff2" ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.end(content);
  } catch {
    res.writeHead(404).end("Not found");
  }
});

server.listen(port, host, () => {
  console.log(`EverythingConnect official site listening on http://${host}:${port}/`);
});
