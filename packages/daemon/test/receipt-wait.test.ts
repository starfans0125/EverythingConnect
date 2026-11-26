import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";

const key = { packageId: "writer", capabilityId: "save", idempotencyKey: "one" };

it("keeps the observation deadline responsive while a legacy database is exclusively locked", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-wait-lock-")), path = join(dir, "receipts.sqlite");
  const store = new ReceiptStore(), client = new DaemonClient({ stateDir: dir });
  try {
    store.open(path);
    const receipt = store.create({ ...key, protocol: "cli" });
    store.finish(receipt.id, { state: "completed" });
    store.close();
    const blocker = new DatabaseSync(path);
    try {
      blocker.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
      const started = performance.now();
      await expect(client.waitForReceipt(receipt.id, { timeoutMs: 90 })).rejects.toMatchObject({ status: 408 });
      expect(performance.now() - started).toBeLessThan(900);
      const wait = client.waitForReceipt(receipt.id, { timeoutMs: 1500 });
      const unlock = setTimeout(() => blocker.exec("COMMIT"), 70);
      try { expect(await wait).toMatchObject({ id: receipt.id, state: "completed" }); }
      finally { clearTimeout(unlock); }
    } finally { blocker.close(); }
  } finally { store.close(); await client.close(); await rm(dir, { recursive: true, force: true }); }
});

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
    await expect(client.waitForReceipt("missing", { timeoutMs: 60 })).rejects.toMatchObject({ status: 408 });
    await expect(access(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    const wait = client.waitForReceipt(key, { timeoutMs: 3000 });
    void wait.catch(() => {});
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
