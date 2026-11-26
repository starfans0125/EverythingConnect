import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi, type TestContext } from "vitest";
import { DaemonClient, DaemonRequestError, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";

async function setup(ctx: TestContext, fallback: boolean, requestTimeoutMs?: number) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-client-job-reconnect-")), writer = new ReceiptStore();
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 }), restarted = new EverythingConnectDaemon({ stateDir, port: 0 });
  const client = new DaemonClient({ stateDir, fallback, requestTimeoutMs });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); await restarted.close(); writer.close(); await rm(stateDir, { recursive: true, force: true }); });
  writer.open(join(stateDir, "receipts.sqlite"));
  const r = writer.create({ packageId: "reports", capabilityId: "start", protocol: "cli", idempotencyKey: "once" });
  writer.markDispatched(r.id);
  const register = (handle: number) => writer.recordJobMonitor(r, "a".repeat(64), { packageId: "reports", capabilityId: "start", steps: [], handle,
    capabilityRevision: "b".repeat(64), proof: { version: 1, nonce: randomUUID(), requestDigest: "c".repeat(64), method: "POST",
      address: "template", authorization: false, notBefore: Date.now() } });
  const monitorId = register(7), record = (id: string, output: unknown) =>
    writer.saveJobObservation(r.id, id, { state: "completed", observedAt: new Date().toISOString(), output });
  await daemon.start();
  return { client, daemon, restarted, register, record, monitorId, receiptId: r.id, watch: vi.spyOn(daemon.receiptStore, "waitForJobChange") };
}

it.for([true, false])("continues waiting for the original monitor across a daemon shutdown and a second job (local fallback %s)", async (fallback, ctx) => {
  const f = await setup(ctx, fallback);
  const pending = f.client.observeJob({ receiptId: f.receiptId, recordedOnly: true, waitMs: 3000 });
  void pending.catch(() => {});
  await expect.poll(async () => (await f.client.health())?.jobWaitLoad?.monitorGroups).toBe(1);
  await f.daemon.close();
  f.record(f.register(9), "other"); f.record(f.monitorId, false);
  if (!fallback) await f.restarted.start();
  expect(await pending).toMatchObject({ receiptId: f.receiptId, monitorId: f.monitorId, state: "completed", source: "recorded", output: false });
  if (!fallback) expect((await f.client.health())?.jobWaitLoad).toEqual({ subscriptions: 0, monitorGroups: 0, registrationGroups: 0, versionReaders: 0 });
});

it("spans several transport timeouts within a single recorded wait and preserves cancellation", async ctx => {
  const f = await setup(ctx, false, 250);
  const stop = new AbortController(), opts = { receiptId: f.receiptId, recordedOnly: true, waitMs: 4000 };
  const first = f.client.observeJob(opts), cancelled = f.client.observeJob(opts, stop.signal).catch(error => error);
  void first.catch(() => {});
  await expect.poll(() => f.watch.mock.calls.length).toBeGreaterThanOrEqual(4);
  stop.abort(new Error("reader left")); expect((await cancelled).message).toBe("reader left");
  f.record(f.monitorId, 0);
  expect(await first).toMatchObject({ monitorId: f.monitorId, source: "recorded", output: 0 });
});

it("keeps the last known state if the remote daemon stays down, and does not retry a policy rejection", async ctx => {
  const f = await setup(ctx, false);
  const pending = f.client.observeJob({ receiptId: f.receiptId, recordedOnly: true, waitMs: 550 });
  await expect.poll(() => f.watch.mock.calls.length).toBeGreaterThan(0);
  await f.daemon.close();
  expect(await pending).toMatchObject({ state: "accepted", source: "recorded", waitExpired: true, waitError: expect.any(String), monitorId: f.monitorId });
  await f.restarted.start();
  const deny = vi.spyOn(f.restarted.receiptStore, "getJobMonitor").mockImplementation(() => { throw new DaemonRequestError(403, "denied"); });
  await expect(f.client.observeJob({ receiptId: f.receiptId, recordedOnly: true, waitMs: 2000 })).rejects.toMatchObject({ status: 403 });
  expect(deny).toHaveBeenCalledTimes(1);
});
