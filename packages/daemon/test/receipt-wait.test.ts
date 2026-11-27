import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { DaemonClient, DaemonRequestError, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";

const key = { packageId: "writer", capabilityId: "save", idempotencyKey: "one" };

it("shares exact history reads across observers while keeping result bodies, job options and cancellation independent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-shared-history-")), path = join(dir, "receipts.sqlite");
  const writer = new ReceiptStore(), reader = new ReceiptStore(), stop = new AbortController();
  try {
    writer.open(path); reader.open(path); const original = writer.claim({ ...key, protocol: "cli" }).receipt;
    const observe = (includeResult: boolean, availableJobs = false, signal = AbortSignal.any([])) =>
      reader.waitForHistory(key, 3000, signal, { includeResult, availableJobs });
    const body = Array.from({ length: 12 }, () => observe(true)), metadata = observe(false), available = observe(true, true);
    const leaving = observe(true, false, stop.signal).catch(error => error);
    await expect.poll(() => reader.getHistoryWaitLoad()).toMatchObject({ groups: 3, subscriptions: 15, versionReaders: 1 });
    stop.abort(new Error("reader left")); expect((await leaving).message).toBe("reader left");
    writer.finish(original.id, { state: "completed", cachedResult: { pages: [0] } });
    const results = await Promise.all(body), detail = await available;
    expect(await metadata).not.toHaveProperty("cachedResult");
    expect(detail).toMatchObject({ id: original.id, resultEvidence: "verified", cachedResult: { pages: [0] } });
    for (const row of results) expect(row).toMatchObject({ id: original.id, cachedResult: { pages: [0] } });
    (results[0].cachedResult as { pages: number[] }).pages.push(8);
    expect(results[1].cachedResult).toEqual({ pages: [0] });
    expect(reader.getHistoryWaitLoad()).toEqual({ groups: 0, subscriptions: 0, firstGroups: 0, versionReaders: 0 });
  } finally { reader.close(); writer.close(); await rm(dir, { recursive: true, force: true }); }
});

it("detects replacement of an already observed history row even if its state and ID match", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-history-identity-")), path = join(dir, "receipts.sqlite");
  const store = new ReceiptStore();
  try {
    store.open(path); const r = store.claim({ ...key, protocol: "cli" }).receipt;
    const waiting = store.waitForHistory(r.id, 2000, AbortSignal.any([]), { includeResult: true }).catch(error => error);
    await expect.poll(() => store.getHistoryWaitLoad().groups).toBe(1);
    const db = new DatabaseSync(path);
    try { db.prepare("UPDATE task_receipts SET created_at=? WHERE id=?").run("2000-01-01T00:00:00.000Z", r.id); }
    finally { db.close(); }
    expect(await waiting).toMatchObject({ status: 503, receiptId: r.id });
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

it("uses authenticated, identity-bound long polls across short HTTP timeouts and propagates a read refusal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-client-history-")), daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const reader = new DaemonClient({ stateDir: dir, requestTimeoutMs: 260 }), writer = new ReceiptStore();
  try {
    await daemon.start(); writer.open(join(dir, "receipts.sqlite"));
    const original = writer.claim({ ...key, protocol: "cli", requestFingerprint: "original" }).receipt;
    const unauthorized = await fetch(daemon.url + "/api/receipt-wait", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(unauthorized.status).toBe(401); await unauthorized.text();
    const waiting = vi.spyOn(daemon.receiptStore, "waitForHistory"), stop = new AbortController();
    const inspect = reader.waitForReceipt(key, { timeoutMs: 3000, includeResult: true });
    const cancelled = reader.waitForReceipt(key, { timeoutMs: 3000, signal: stop.signal }).catch(error => error);
    await expect.poll(() => waiting.mock.calls.length).toBeGreaterThanOrEqual(3);
    stop.abort(new Error("left")); expect((await cancelled).message).toBe("left");
    for (const [id, time, , options] of waiting.mock.calls) {
      expect(id).toBe(original.id); expect(time).toBeLessThan(260);
      expect(options?.expected).toMatchObject({ id: original.id, createdAt: original.createdAt, requestFingerprint: "original" });
      expect(options?.expected).not.toHaveProperty("cachedResult");
    }
    writer.finish(original.id, { state: "completed", cachedResult: { ok: true, output: false } });
    expect(await inspect).toMatchObject({ id: original.id, state: "completed", resultEvidence: "verified", cachedResult: { output: false } });
    expect(daemon.receiptStore.getHistoryWaitLoad().subscriptions).toBe(0);
    const denied = writer.claim({ ...key, idempotencyKey: "denied", protocol: "cli" }).receipt;
    waiting.mockImplementationOnce(async () => { throw new DaemonRequestError(403, "history access denied"); });
    await expect(reader.waitForReceipt(denied.id, { timeoutMs: 2000 })).rejects.toMatchObject({ status: 403, receiptId: denied.id });
  } finally { await reader.close(); await daemon.close(); writer.close(); await rm(dir, { recursive: true, force: true }); }
});

it("probes a withdrawn wait route once and continues through the original ID", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-old-history-")), daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const reader = new DaemonClient({ stateDir: dir, fallback: false }), writer = new ReceiptStore();
  try {
    await daemon.start(); writer.open(join(dir, "receipts.sqlite")); const original = writer.claim({ ...key, protocol: "cli" }).receipt;
    const route = vi.spyOn(daemon.receiptStore, "waitForHistory").mockRejectedValue(new DaemonRequestError(404, "Unknown API route or method"));
    const reads = vi.spyOn(daemon.receiptStore, "get"), waiting = reader.waitForReceipt(key, { timeoutMs: 3000 });
    await expect.poll(() => reads.mock.calls.filter(([target]) => target === original.id).length).toBeGreaterThanOrEqual(2);
    writer.finish(original.id, { state: "failed" });
    const retry = writer.claim({ ...key, protocol: "cli" }).receipt; writer.finish(retry.id, { state: "completed" });
    expect(await waiting).toMatchObject({ id: original.id, state: "failed" });
    expect(route).toHaveBeenCalledTimes(1);
  } finally { await reader.close(); await daemon.close(); writer.close(); await rm(dir, { recursive: true, force: true }); }
});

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
