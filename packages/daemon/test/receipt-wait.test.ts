import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";

const key = { packageId: "writer", capabilityId: "save", idempotencyKey: "one" };

it("pins a running receipt across a daemon shutdown and key replacement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-wait-pin-"));
  const daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 }), client = new DaemonClient({ stateDir: dir });
  const writer = new ReceiptStore();
  try {
    await daemon.start();
    writer.open(join(dir, "receipts.sqlite"));
    const original = writer.claim({ ...key, protocol: "cli" }).receipt;
    writer.markDispatched(original.id);
    const observed = vi.spyOn(daemon.receiptStore, "get");
    const wait = client.waitForReceipt(key, { timeoutMs: 4000 });
    void wait.catch(() => {});
    await expect.poll(() => observed.mock.calls).toContainEqual([key]);
    await daemon.close();
    writer.finish(original.id, { state: "unknown" });
    const retry = writer.claim({ ...key, protocol: "cli" }, true).receipt;
    writer.finish(retry.id, { state: "completed" });
    expect(await wait).toMatchObject({ id: original.id, state: "unknown" });
    expect(await client.waitForReceipt(key)).toMatchObject({ id: retry.id, state: "completed" });
  } finally { await client.close(); await daemon.close(); writer.close(); await rm(dir, { recursive: true, force: true }); }
});

it("waits for creation, reports deadlines, and cancels observations independently of execution", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-wait-first-")), stateDir = join(dir, "state");
  const client = new DaemonClient({ stateDir }), writer = new ReceiptStore();
  try {
    const lookup = vi.spyOn(client, "getReceipt");
    const wait = client.waitForReceipt(key, { timeoutMs: 3000 });
    void wait.catch(() => {});
    await expect.poll(() => lookup.mock.calls.length).toBeGreaterThan(0);
    await expect(access(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    writer.open(join(stateDir, "receipts.sqlite"));
    const receipt = writer.claim({ ...key, protocol: "cli" }).receipt;
    await expect(client.waitForReceipt(receipt.id, { timeoutMs: 120 })).rejects.toMatchObject({
      status: 408, message: expect.stringContaining(receipt.id + " (last observed state accepted)"),
    });
    const stop = new AbortController();
    const cancelled = client.waitForReceipt(receipt.id, { signal: stop.signal });
    stop.abort(new Error("observer left"));
    await expect(cancelled).rejects.toThrow("observer left");
    expect(writer.get(receipt.id)?.state).toBe("accepted");
    writer.finish(receipt.id, { state: "failed", error: "fixture finished" });
    expect(await wait).toMatchObject({ id: receipt.id, state: "failed", error: "fixture finished" });
    const closed = client.waitForReceipt("missing");
    await client.close();
    await expect(closed).rejects.toThrow(/closed/);
  } finally { await client.close(); writer.close(); await rm(dir, { recursive: true, force: true }); }
});
