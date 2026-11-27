import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const check = (dir: string, wait = "0") => promisify(execFile)(process.execPath, [cli, "health", "--state-dir", dir, "--json", "--wait-ms", wait]);

it("checks offline, starting and online daemons without creating state on offline probes", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-readiness-")), cold = join(dir, "unused"), daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const client = new DaemonClient({ stateDir: dir });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  await expect(check(cold)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"offline"') });
  await expect(access(cold)).rejects.toMatchObject({ code: "ENOENT" });
  const marker = join(dir, "daemon.json");
  await writeFile(marker, JSON.stringify({ pid: process.pid, token: randomBytes(32).toString("hex") }), { mode: 0o600 });
  await expect(check(dir)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"starting"') });
  const pending = client.readiness(5000);
  await rm(marker); await daemon.start();
  expect(await pending).toMatchObject({ status: "online", health: { pid: process.pid } });
  const load = await promisify(execFile)(process.execPath, [cli, "load", "--state-dir", dir, "--json", "--limit", "1"]);
  expect(JSON.parse(load.stdout)).toMatchObject({ totals: { active: 0, queued: 0 }, packages: [], truncated: false });
  expect(JSON.parse((await check(dir)).stdout)).toMatchObject({ status: "online", health: { ok: true, packageCount: 0 } });
}, 20_000);

it("keeps a single deadline for a silent peer and honors cancellation", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-silent-health-")), client = new DaemonClient({ stateDir: dir });
  const server = createServer(() => {});
  ctx.onTestFinished(async () => { await client.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await rm(dir, { recursive: true, force: true }); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const addr = server.address(); if (!addr || typeof addr === "string") throw new Error("Missing port");
  await writeFile(join(dir, "daemon.json"), JSON.stringify({ pid: process.pid, token: randomBytes(32).toString("hex"), port: addr.port }), { mode: 0o600 });
  expect(await client.readiness(150)).toEqual({ status: "unresponsive" });
  const request = once(server, "request"), stop = new AbortController(), pending = client.readiness(5000, stop.signal);
  await request; stop.abort(new Error("probe cancelled"));
  await expect(pending).rejects.toThrow("probe cancelled");
});

it("reports cache activity and reads externally updated data after a CLI clear", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-cache-cli-")), daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const client = new DaemonClient({ stateDir: dir, fallback: false });
  let revision = 1, reads = 0;
  const server = createServer((_req, res) => { reads++; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ revision })); });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await rm(dir, { recursive: true, force: true }); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const addr = server.address(); if (!addr || typeof addr === "string") throw new Error("Missing port");
  await daemon.start();
  await client.register({ irVersion: "2.0", id: "reports", name: "Reports", version: "1", description: "", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [{ id: "read", name: "Read",
      description: "", safetyLevel: "read-only", cacheTtlMs: 60_000, inputSchema: { type: "object" }, evidence: [],
      binding: { type: "http", method: "GET", urlTemplate: "http://127.0.0.1:" + addr.port } }] });
  const read = () => client.call({ packageId: "reports", capabilityId: "read" });
  const cache = async (action: string) => JSON.parse((await promisify(execFile)(process.execPath, [cli, "cache", action, "--state-dir", dir, "--json"])).stdout);
  expect(await read()).toMatchObject({ ok: true, output: { revision: 1 } }); revision = 2;
  expect(await read()).toMatchObject({ cacheHit: true, output: { revision: 1 } });
  expect(await cache("status")).toMatchObject({ entries: 1, hits: 1, misses: 1 });
  expect((await fetch(daemon.url + "/api/drivers/cache/clear", { method: "POST" })).status).toBe(401);
  expect(await cache("clear")).toMatchObject({ releasedEntries: 1, cache: { entries: 0, bytes: 0, hits: 1 } });
  expect(await read()).toMatchObject({ ok: true, output: { revision: 2 } }); expect(reads).toBe(2);
}, 20_000);
