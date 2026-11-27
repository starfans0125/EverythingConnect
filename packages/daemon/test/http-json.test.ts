import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../dist/index.js";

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
