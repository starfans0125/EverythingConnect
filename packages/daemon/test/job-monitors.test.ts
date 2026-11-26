import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { DriverJobMonitor } from "@everything-connect/drivers";
import { DaemonClient, ReceiptStore } from "../dist/index.js";

const request = { packageId: "reports", capabilityId: "build", protocol: "cli", idempotencyKey: "first", requestFingerprint: "fixture" };
const monitor = (): DriverJobMonitor => ({ packageId: "producer", capabilityId: "submit", steps: ["report","create"], handle: 0,
  capabilityRevision: "b".repeat(64), proof: { version: 1, method: "GET", address: "template", authorization: true,
    nonce: randomUUID(), requestDigest: "d".repeat(64), notBefore: Date.now() } });
const root = "a".repeat(64), time = new Date().toISOString();

it.for(["memory", "SQLite"])("preserves each accepted monitor and its terminal observation independently of the parent in %s", async (backend, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-monitor-data-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore(), cold = new DaemonClient({ stateDir: dir });
  ctx.onTestFinished(async () => { store.close(); await cold.close(); await rm(dir, { recursive: true, force: true }); });
  if (backend === "SQLite") store.open(path);
  const receipt = store.claim(request).receipt, sealed = monitor();
  expect(() => store.recordJobMonitor(receipt, root, sealed)).toThrow(/dispatch/);
  store.markDispatched(receipt.id);
  const id = store.recordJobMonitor(receipt, root, sealed);
  expect(store.recordJobMonitor(receipt, root, sealed)).toBe(id);
  const next = store.recordJobMonitor(receipt, root, { ...monitor(), steps: ["report","publish"] });
  expect(next).not.toBe(id);
  expect(() => store.getJobMonitor(receipt.id)).toThrow(/Multiple/);
  expect(() => store.getJobMonitor(receipt.id, "f".repeat(64))).toThrow(/Unknown job monitor/);
  const due = Date.now()+60000;
  store.saveJobObservation(receipt.id, id, { state: "pending", observedAt: time, nextCheckAt: due });
  store.saveJobObservation(receipt.id, id, { state: "pending", observedAt: time, nextCheckAt: due - 40000 });
  expect(store.getJobMonitor(receipt.id, id).observation?.nextCheckAt).toBe(due);
  const output = { b: false, a: 0 };
  store.saveJobObservation(receipt.id, id, { state: "completed", observedAt: time, output });
  store.saveJobObservation(receipt.id, id, { state: "completed", observedAt: new Date().toISOString(), output: { a: 0, b: false } });
  store.saveJobObservation(receipt.id, id, { state: "unavailable", observedAt: time, error: "later network loss" });
  expect(() => store.saveJobObservation(receipt.id, id, { state: "failed", observedAt: time, error: "contradiction" })).toThrow(/different terminal/);
  store.finish(receipt.id, { state: "unknown" });
  expect(store.get(receipt.id)?.state).toBe("unknown");
  expect(store.getJobMonitor(receipt.id, id)).toMatchObject({ rootRevision: root, observation: { observedAt: time, state: "completed", outputAvailable: true, output } });
  if (backend === "memory") store.open(path);
  store.close();
  const details = await cold.getReceipt(receipt.id);
  expect(details?.jobMonitors).toHaveLength(2);
  expect(details?.jobMonitors?.find(m => m.id === id)).toMatchObject({ handle: 0, observation: { state: "completed", outputAvailable: true } });
  expect(JSON.stringify(details)).not.toContain(sealed.proof.nonce);
  expect(details?.jobMonitors?.find(m => m.id === id)?.observation).not.toHaveProperty("output");
  expect((await cold.listReceipts())[0]).not.toHaveProperty("jobMonitors");
  expect(store.getJobMonitor(receipt.id, id, path).observation?.output).toEqual(output);
});

it("refuses to reuse a copied or damaged monitor and never guesses one for legacy handles", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-monitor-scope-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  expect(() => store.getJobMonitor("missing", undefined, path)).toThrow(/Unknown receipt/);
  expect(await readdir(dir)).toEqual([]);
  store.open(path); const a = store.create(request), b = store.create({ ...request, idempotencyKey: "second" });
  store.markDispatched(a.id); store.markDispatched(b.id);
  store.recordJob(b.id, { packageId: "producer", capabilityId: "submit", steps: ["create"], handle: 0 });
  expect(() => store.getJobMonitor(b.id)).toThrow(/No verified/);
  const id = store.recordJobMonitor(a, root, monitor());
  store.saveJobObservation(a.id, id, { state: "completed", observedAt: time, output: "proof" });
  const db = new DatabaseSync(path);
  try {
    db.prepare("INSERT INTO receipt_job_monitors SELECT ?,id,descriptor,observation,seal,result FROM receipt_job_monitors WHERE receipt_id=?").run(b.id, a.id);
    expect(() => store.getJobMonitor(b.id, id)).toThrow(/verify job/);
    db.prepare("UPDATE receipt_job_monitors SET result=? WHERE receipt_id=?").run('"changed"', a.id);
    expect(store.get(a.id)?.jobMonitors?.[0].observation?.state).toBe("completed");
    expect(() => store.getJobMonitor(a.id, id)).toThrow(/verify job/);
    const original = { state: "completed" as const, observedAt: new Date().toISOString(), output: "proof" };
    expect(() => store.saveJobObservation(a.id, id, original)).toThrow(/verify job/);
    expect(() => store.saveJobObservation(a.id, id, { ...original, output: "changed" }, true)).toThrow(/different terminal/);
    store.saveJobObservation(a.id, id, original, true);
    expect(store.getJobMonitor(a.id, id).observation).toMatchObject({ observedAt: time, output: "proof", outputAvailable: true });
    db.prepare("UPDATE receipt_job_monitors SET observation='{}' WHERE receipt_id=?").run(a.id);
    expect(() => store.get(a.id)).toThrow(/verify job/);
  } finally { db.close(); }
});

it("stores only a result commitment for unkeyed and oversized jobs until an eligible matching output is explicitly saved", () => {
  const store = new ReceiptStore(); store.open(":memory:");
  try {
    const r = store.create({ packageId: "reports", capabilityId: "build", protocol: "cli" }); store.markDispatched(r.id);
    const id = store.recordJobMonitor(r, root, monitor());
    store.saveJobObservation(r.id, id, { state: "completed", observedAt: time, output: null });
    expect(store.getJobMonitor(r.id, id).observation).toMatchObject({ outputAvailable: false });
    expect(store.getJobMonitor(r.id, id).observation).not.toHaveProperty("output");
    store.saveJobObservation(r.id, id, { state: "completed", observedAt: time, output: null }, true);
    expect(store.getJobMonitor(r.id, id).observation).toMatchObject({ outputAvailable: true, output: null });
    const big = store.recordJobMonitor(r, root, monitor());
    store.saveJobObservation(r.id, big, { state: "completed", observedAt: time, output: "x".repeat(600000) }, true);
    expect(store.getJobMonitor(r.id, big).observation).toMatchObject({ state: "completed", outputAvailable: false });
  } finally { store.close(); }
});

it.for(["memory", "SQLite"])("shares one verified probe across job waiters and releases cancelled subscriptions in %s", async (backend, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-job-watch-share-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  if (backend === "SQLite") store.open(path);
  const receipt = store.create(request); store.markDispatched(receipt.id);
  const id = store.recordJobMonitor(receipt, root, monitor()), current = store.getJobMonitor(receipt.id, id, path, false);
  const probe = vi.spyOn(store, "getJobMonitor"), stop = new AbortController();
  const cancelled = store.waitForJobChange(current, path, stop.signal).catch(error => error);
  const live = new AbortController(), waiting = Array.from({ length: 32 }, () => store.waitForJobChange(current, path, live.signal));
  expect(store.getJobWaitLoad()).toEqual({ subscriptions: 33, monitorGroups: 1, registrationGroups: 0, versionReaders: backend === "SQLite" ? 1 : 0 });
  stop.abort(); expect((await cancelled).name).toBe("AbortError");
  expect(store.getJobWaitLoad().subscriptions).toBe(32);
  const due = Date.now() + 5000;
  store.saveJobObservation(receipt.id, id, { state: "pending", observedAt: time, nextCheckAt: due });
  const results = await Promise.all(waiting);
  expect(probe).toHaveBeenCalledTimes(1);
  results[0].monitor.steps.push("other"); expect(results[1].monitor.steps).toEqual(current.monitor.steps);
  const next = store.waitForJobChange(results[1], path, live.signal);
  store.saveJobObservation(receipt.id, id, { state: "pending", observedAt: time, nextCheckAt: due + 1000 });
  expect((await next).observation?.nextCheckAt).toBe(due + 1000); expect(probe).toHaveBeenCalledTimes(2);
  const closed = store.waitForJobChange(await next, path, live.signal).catch(error => error);
  store.close(); expect((await closed).message).toMatch(/store closed/i);
  expect(store.getJobWaitLoad()).toEqual({ subscriptions: 0, monitorGroups: 0, registrationGroups: 0, versionReaders: 0 });
});

it("detects other SQLite writers through a short version probe and leaves the WAL available for checkpoint", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-job-watch-version-")), path = join(dir, "receipts.sqlite");
  const writer = new ReceiptStore(), reader = new ReceiptStore();
  ctx.onTestFinished(async () => { reader.close(); writer.close(); await rm(dir, { recursive: true, force: true }); });
  writer.open(path);
  const receipt = writer.create(request); writer.markDispatched(receipt.id);
  const id = writer.recordJobMonitor(receipt, root, monitor()), snapshot = reader.getJobMonitor(receipt.id, id, path, false);
  const probe = vi.spyOn(reader, "getJobMonitor"), abort = new AbortController();
  vi.useFakeTimers();
  try {
    const changed = reader.waitForJobChange(snapshot, path, abort.signal);
    await vi.advanceTimersByTimeAsync(800); expect(probe).toHaveBeenCalledTimes(1);
    const db = new DatabaseSync(path, { timeout: 0 });
    try { expect(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy).toBe(0); } finally { db.close(); }
    writer.saveJobObservation(receipt.id, id, { state: "completed", observedAt: time, output: "body" });
    await vi.advanceTimersByTimeAsync(160);
    const current = await changed;
    expect(current.observation).toMatchObject({ state: "completed", outputAvailable: true });
    expect(current.observation).not.toHaveProperty("output"); expect(probe).toHaveBeenCalledTimes(2);
  } finally { abort.abort(); vi.useRealTimers(); }
});

it("pins a selected monitor, rejects ambiguous registration and stops when a writer finishes without a monitor", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-job-selection-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore(), cold = new DaemonClient({ stateDir: dir });
  ctx.onTestFinished(async () => { await cold.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  store.open(path); const r = store.create(request); store.markDispatched(r.id);
  const signal = AbortSignal.timeout(2000), choose = store.waitForJobRegistration(r.id, undefined, path, signal);
  expect(store.getJobWaitLoad()).toMatchObject({ subscriptions: 1, registrationGroups: 1, monitorGroups: 0 });
  const first = store.recordJobMonitor(r, root, monitor());
  const selected = await choose; expect(selected.id).toBe(first);
  const completion = store.waitForJobChange(selected, path, signal);
  const other = store.recordJobMonitor(r, root, monitor()); store.saveJobObservation(r.id, other, { state: "completed", observedAt: time, output: "other" });
  store.saveJobObservation(r.id, first, { state: "completed", observedAt: time, output: "first" });
  expect((await completion).id).toBe(first);
  await expect(cold.observeJob({ receiptId: r.id, recordedOnly: true, waitMs: 1000 })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Multiple") });
  const ordinary = store.create({ ...request, idempotencyKey: "ordinary" });
  const waiting = store.waitForJobRegistration(ordinary.id, undefined, path, signal);
  store.finish(ordinary.id, { state: "completed" });
  await expect(waiting).rejects.toMatchObject({ status: 409, message: expect.stringContaining("No verified") });
  await expect(cold.observeJob({ receiptId: ordinary.id, recordedOnly: true, waitMs: 1000 })).rejects.toMatchObject({ status: 409 });
  await expect(cold.observeJob({ receiptId: "absent", recordedOnly: true, waitMs: 1000 })).rejects.toMatchObject({ status: 404 });
});

it("keeps an initial job lookup responsive under an exclusive lock and verifies the output when storage returns", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-job-wait-busy-")), path = join(dir, "receipts.sqlite");
  const writer = new ReceiptStore(), client = new DaemonClient({ stateDir: dir });
  ctx.onTestFinished(async () => { writer.close(); await client.close(); await rm(dir, { recursive: true, force: true }); });
  writer.open(path); const r = writer.create(request); writer.markDispatched(r.id);
  const monitorId = writer.recordJobMonitor(r, root, monitor()); writer.saveJobObservation(r.id, monitorId, { state: "completed", observedAt: time, output: 0 });
  writer.finish(r.id, { state: "completed" }); writer.close();
  const blocker = new DatabaseSync(path), options = { receiptId: r.id, monitorId, recordedOnly: true, waitMs: 1000 };
  let responsive = false;
  try {
    blocker.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
    const tick = setTimeout(() => { responsive = true; }, 15);
    try { await expect(client.observeJob({ ...options, waitMs: 80 })).rejects.toMatchObject({ status: 503, receiptId: r.id, message: expect.stringContaining("remained busy") }); }
    finally { clearTimeout(tick); }
    expect(responsive).toBe(true);
    const reading = client.observeJob(options), unlock = setTimeout(() => blocker.exec("COMMIT"), 60);
    try { expect(await reading).toMatchObject({ state: "completed", source: "recorded", monitorId, output: 0 }); }
    finally { clearTimeout(unlock); }
    blocker.prepare("UPDATE receipt_job_monitors SET result='1' WHERE receipt_id=? AND id=?").run(r.id, monitorId);
    await expect(client.observeJob(options)).rejects.toMatchObject({ status: 503, message: expect.stringContaining("verify") });
  } finally { blocker.close(); }
});
