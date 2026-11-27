import { randomBytes } from "node:crypto";
import { createServer, request } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { McpGatewayServer } from "@everything-connect/transpilers";
import { DaemonClient, EverythingConnectControlMcpServer, EverythingConnectDaemon } from "../dist/index.js";

it("rejects invalid UTF-8 before registering a package and accepts a literal replacement character", async ctx => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-json-request-"));
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 });
  const client = new DaemonClient({ stateDir, fallback: false });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); await rm(stateDir, { recursive: true, force: true }); });
  await daemon.start();
  const { token } = JSON.parse(await readFile(join(stateDir, "daemon.json"), "utf8"));
  const pkg = { irVersion: "2.0", id: "labels", name: "来宾�", version: "1", description: "", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [] };
  const bytes = Buffer.from(JSON.stringify(pkg));
  bytes[bytes.indexOf("来宾")] = 0xff;
  const response = await fetch(daemon.url + "/api/packages", { method: "POST", headers: {
    authorization: "Bearer " + token, "content-type": "application/json",
  }, body: new Uint8Array(bytes) });
  expect(response.status).toBe(400);
  const duplicate = JSON.stringify(pkg).replace('"id":"labels"', '"id":"weekly","\\u0069d":"labels"');
  const ambiguous = await fetch(daemon.url + "/api/packages", { method: "POST", headers: {
    authorization: "Bearer " + token, "content-type": "application/json",
  }, body: duplicate });
  expect(ambiguous.status).toBe(400);
  expect(await client.listPackages()).toEqual([]);
  expect((await client.register(pkg)).name).toBe(pkg.name);
});

it("rejects a damaged JSON reply and preserves the HTTP status when the error body is unreadable", async ctx => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-json-response-"));
  const client = new DaemonClient({ stateDir });
  let status = 200, requests = 0;
  const server = createServer((req, res) => {
    requests++; req.resume();
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(Buffer.concat([Buffer.from('{"error":"'), Buffer.from([0xff]), Buffer.from('"}')]));
  });
  ctx.onTestFinished(async () => { await client.close(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); await rm(stateDir, { recursive: true, force: true }); });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  await writeFile(join(stateDir, "daemon.json"), JSON.stringify({ pid: process.pid, token: randomBytes(32).toString("hex"), port: address.port }), { mode: 0o600 });
  await expect(client.health()).rejects.toMatchObject({ status: 502 });
  status = 409;
  await expect(client.health()).rejects.toMatchObject({ status: 409, message: "Daemon request failed (HTTP 409)" });
  expect(requests).toBe(2);
});

it.each(["gateway", "control"] as const)("%s MCP HTTP checks encoding and size before allocating a session", async (mode) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-mcp-json-"));
  const control = mode === "control";
  const server = control ? new EverythingConnectControlMcpServer({ stateDir, readOnly: true }) : new McpGatewayServer([]);
  try {
    const { url } = await server.listen({ maxSessions: 1 });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const post = (bytes: Buffer) => fetch(url, { headers, method: "POST", body: new Uint8Array(bytes) });
    const valid = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "读者�", version: "1" },
    } }));
    const damaged = Buffer.from(valid);
    damaged[damaged.indexOf("读者")] = 0xff;
    expect((await post(damaged)).status).toBe(400);
    const ambiguous = valid.toString().replace('"id":1', '"id":2,"id":1');
    expect((await post(Buffer.from(ambiguous))).status).toBe(400);
    const limit = (control ? 2 : 1) * 1024 * 1024;
    const oversized = Buffer.alloc(limit + 1, " ");
    expect((await post(oversized)).status).toBe(413);
    const streamed = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url, { method: "POST", headers }, res => { res.resume(); resolve(res.statusCode); });
      req.once("error", reject);
      req.write(oversized.subarray(0, 65000));
      req.end(oversized.subarray(65000));
    });
    expect(streamed).toBe(413);
    const padded = Buffer.concat([valid, Buffer.alloc(limit - valid.length, " ")]);
    const ready = await post(padded);
    expect(ready.status).toBe(200);
    expect(ready.headers.get("mcp-session-id")).toBeTruthy();
    await ready.text();
  } finally { await server.close(); await rm(stateDir, { recursive: true, force: true }); }
});

it.each(["gateway", "control"] as const)("%s MCP shutdown joins a concurrent listener startup", async mode => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-mcp-bind-"));
  const server = mode === "control" ? new EverythingConnectControlMcpServer({ stateDir, readOnly: true }) : new McpGatewayServer([]);
  try {
    const active = await server.listen();
    const previous = await server.listen();
    await previous.close();
    const opening = server.listen({ port: Number(new URL(previous.url).port) });
    const rejected = expect(opening).rejects.toThrow(/closed/i);
    const closing = server.close();
    expect(server.close()).toBe(closing);
    await Promise.all([closing, rejected]);
    await expect(fetch(active.url)).rejects.toThrow();
    await expect(fetch(previous.url)).rejects.toThrow();
    await expect(server.listen()).rejects.toThrow(/closed/i);
  } finally { await server.close(); await rm(stateDir, { recursive: true, force: true }); }
});
