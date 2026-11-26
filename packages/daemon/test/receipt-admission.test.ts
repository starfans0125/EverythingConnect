import { createServer, type RequestListener } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../dist/index.js";

const key = { packageId: "reports", capabilityId: "store", idempotencyKey: "one-report" };
async function setup(ctx: TestContext, handler?: RequestListener) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-receipt-admission-"));
  const client = new DaemonClient({ stateDir, fallback: false }), daemon = new EverythingConnectDaemon({ stateDir, port: 0, driverLimits: { maxConcurrentPerPackage: 1 } });
  const requests: string[] = [];
  const service = createServer((req, res) => { requests.push(req.method + " " + req.url); if (handler) handler(req, res); else res.end('{"saved":true}'); });
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r)); const addr = service.address(); if (!addr || typeof addr === "string") throw new Error("Missing fixture port");
  await daemon.start(); const blocker = new DatabaseSync(join(stateDir, "receipts.sqlite"), { timeout: 0 });
  ctx.onTestFinished(async () => { if (blocker.isTransaction) blocker.exec("ROLLBACK"); blocker.close(); service.closeAllConnections();
    await client.close(); await daemon.close(); await new Promise<void>(r => service.close(() => r())); await rm(stateDir, { recursive: true, force: true }); });
  const url = "http://127.0.0.1:" + addr.port, cap = { name: "Report", description: "", inputSchema: { type: "object" }, evidence: [] };
  const pkg = await client.register({ irVersion: "2.0", id: "reports", name: "Reports", description: "", version: "1", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [
      { ...cap, id: "store", safetyLevel: "mutating", binding: { type: "http", method: "POST", urlTemplate: url + "/save" } },
      { ...cap, id: "hold", safetyLevel: "read-only", binding: { type: "http", method: "GET", urlTemplate: url + "/hold" } },
    ] });
  return { client, daemon, blocker, requests, pkg };
}

it("services HTTP while a fresh reservation waits for SQLite, and replays its completed result under another writer", async ctx => {
  const { client, daemon, blocker, requests } = await setup(ctx);
  const entered = vi.spyOn(daemon.receiptStore, "claim"); blocker.exec("BEGIN IMMEDIATE");
  const pending = client.call(key); void pending.catch(() => {});
  await expect.poll(() => entered.mock.calls.length).toBeGreaterThan(0);
  expect((await client.health())?.ok).toBe(true); expect(await client.getReceipt(key)).toBeUndefined(); expect(requests).toEqual([]);
  blocker.exec("COMMIT"); const done = await pending;
  expect(done).toMatchObject({ ok: true, output: { saved: true }, receiptState: "completed" });
  blocker.exec("BEGIN IMMEDIATE");
  expect(await client.call(key)).toMatchObject({ deduplicated: true, receiptId: done.receiptId, output: { saved: true } });
  expect(requests).toEqual(["POST /save"]);
});

it("cancels a blocked reservation without leaving an accepted receipt or executing the operation", async ctx => {
  const { daemon, client, blocker, requests } = await setup(ctx);
  const entered = vi.spyOn(daemon.receiptStore, "claim"); blocker.exec("BEGIN IMMEDIATE");
  const stop = new AbortController(), pending = daemon.call(key, stop.signal).catch(error => error);
  await expect.poll(() => entered.mock.calls.length).toBeGreaterThan(0); stop.abort(new Error("caller left"));
  expect((await pending).message).toBe("caller left"); blocker.exec("COMMIT");
  expect(await client.getReceipt(key)).toBeUndefined(); expect(requests).toEqual([]);
});

it("rechecks the registered capability before consuming a reviewed retry waiting for a writer", async ctx => {
  const { daemon, client, blocker, requests, pkg } = await setup(ctx);
  const previous = daemon.receiptStore.claim({ ...key, protocol: "cli" }).receipt;
  daemon.receiptStore.markDispatched(previous.id); daemon.receiptStore.finish(previous.id, { state: "unknown" });
  const entered = vi.spyOn(daemon.receiptStore, "claim"); blocker.exec("BEGIN IMMEDIATE");
  const pending = client.call({ ...key, protocol: "cli", retryOf: previous.id }).catch(error => error);
  await expect.poll(() => entered.mock.calls.length).toBeGreaterThan(0);
  await client.updatePackage(pkg.id, { ...pkg, exposedProtocols: { ...pkg.exposedProtocols, cli: false } });
  blocker.exec("COMMIT");
  expect(await pending).toMatchObject({ status: 409 }); expect(await client.getReceipt(key)).toMatchObject({ id: previous.id, state: "unknown" });
  expect((await client.getReceipt(previous.id))?.retriedBy).toBeUndefined(); expect(requests).toEqual([]);
});
