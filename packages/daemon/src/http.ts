import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { decodeDocumentBytes, parseJsonDocument } from "@everything-connect/ir";
import { matchesEntityTag, MAX_JSON_INPUT_BYTES } from "@everything-connect/transpilers";
import { DaemonRequestError, hasCode } from "./registry.js";

export const maxRequestBytes = MAX_JSON_INPUT_BYTES;

export function parseJsonBytes(bytes: Uint8Array): unknown {
  return JSON.parse(decodeDocumentBytes(bytes));
}

export function respond(response: ServerResponse, status: number, value: unknown, format = "application/json"): void {
  const body = format === "application/json" ? JSON.stringify(value) : String(value);
  response.writeHead(status, {
    "Content-Type": format + "; charset=utf-8", "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

export async function requestJson(request: IncomingMessage, allowEmpty = false): Promise<unknown> {
  const isJson = /^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "");
  if (!allowEmpty && !isJson) {
    throw new DaemonRequestError(415, "Expected application/json");
  }
  if (Number(request.headers["content-length"] ?? 0) > maxRequestBytes) throw new DaemonRequestError(413, "Request exceeds 8 MiB");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > maxRequestBytes) throw new DaemonRequestError(413, "Request exceeds 8 MiB");
    chunks.push(chunk);
  }
  if (allowEmpty && size === 0) return {};
  if (!isJson) throw new DaemonRequestError(415, "Expected application/json");
  try { return parseJsonDocument(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)); }
  catch { throw new DaemonRequestError(400, "Invalid JSON body"); }
}

export function listen(server: Server, destination: { port: number; host: string } | { path: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    const error = (reason: Error) => { server.off("listening", ready); reject(reason); };
    const ready = () => { server.off("error", error); resolve(); };
    server.once("error", error);
    server.once("listening", ready);
    server.listen(destination);
  });
}

export function closeServer(server?: Server): Promise<void> {
  if (!server?.listening) return Promise.resolve();
  return new Promise(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".avif": "image/avif", ".webp": "image/webp", ".gif": "image/gif",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".wasm": "application/wasm",
};
async function staticFile(root: string, name: string) {
  const requested = resolve(root, name);
  const missing = (error: unknown) => { if (!hasCode(error, "ENOENT", "ENOTDIR")) throw error; };
  for (let attempt = 0; attempt < 3; attempt++) {
    const path = await realpath(requested).catch(missing);
    if (!path) return;
    const rel = relative(root, path);
    if (!rel || isAbsolute(rel) || rel.split(sep).some(part => part.startsWith("."))) return;
    const expected = await stat(path, { bigint: true }).catch(missing);
    if (!expected?.isFile()) return;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (!hasCode(error, "ELOOP", "ENOENT", "ENOTDIR")) throw error;
    });
    if (!handle) continue;
    try {
      const info = await handle.stat({ bigint: true });
      if (info.isFile() && info.dev === expected.dev && info.ino === expected.ino && await realpath(requested).catch(missing) === path) {
        return { path, handle, info };
      }
    } catch (error) { await handle.close(); throw error; }
    await handle.close();
  }
  throw new DaemonRequestError(503, "Studio asset changed during open");
}

export async function resolveStudioRoot(directory: string): Promise<string | undefined> {
  const root = await realpath(directory).catch(error => {
    if (hasCode(error, "ENOENT", "ENOTDIR")) return undefined;
    throw error;
  });
  if (!root) return;
  const index = await staticFile(root, "index.html");
  if (!index) return;
  await index.handle.close();
  return root;
}

export async function serveStatic(root: string, request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  let path: string;
  try { path = decodeURIComponent(url.pathname); }
  catch { throw new DaemonRequestError(400, "Invalid Studio asset URL"); }
  if (/[%\\\0]/.test(path) || path.split("/").some(part => part.startsWith("."))) return false;
  const name = path === "/" ? "index.html" : path.slice(1);
  const file = await staticFile(root, name) ?? (!extname(name) && !path.startsWith("/assets/") &&
    (request.headers.accept ?? "").includes("text/html") ? await staticFile(root, "index.html") : undefined);
  if (!file) return false;
  try {
    const { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs } = file.info;
    const identity = [dev, ino, size, mtimeNs, ctimeNs, birthtimeNs].join(":");
    const tag = 'W/"' + createHash("sha256").update(identity).digest("hex") + '"';
    const unchanged = matchesEntityTag(request.headers["if-none-match"], tag);
    response.writeHead(unchanged ? 304 : 200, {
      ETag: tag, "Content-Type": contentTypes[extname(file.path)] ?? "application/octet-stream",
      ...(!unchanged && { "Content-Length": size.toString() }), "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-cache",
      "Content-Security-Policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; " +
        "style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' " + url.origin.replace(/^http/, "ws"),
    });
    if (unchanged || request.method === "HEAD" || !size) response.end();
    else {
      const body = file.handle.createReadStream({ end: Number(file.info.size) - 1, autoClose: false });
      try { await pipeline(body, response); } finally { body.destroy(); }
    }
  } finally { await file.handle.close(); }
  return true;
}
