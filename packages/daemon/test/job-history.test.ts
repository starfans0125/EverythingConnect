import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore, type JobHistoryQuery, type TaskReceipt } from "../dist/index.js";

const rootRevision = "a".repeat(64), time = new Date().toISOString();
function receipt(store: ReceiptStore, id: string) {
  const r = store.create({ packageId: "flow", capabilityId: "batch", protocol: "cli", id }); store.markDispatched(r.id); return r;
}
function add(store: ReceiptStore, r: TaskReceipt, step: string, handle?: string | number) {
  return store.recordJobMonitor(r, rootRevision, { packageId: "reports", capabilityId: "make", steps: [step], handle,
    capabilityRevision: "b".repeat(64), proof: { version: 1, nonce: randomUUID(), method: "GET", address: "template", authorization: false,
      notBefore: Date.now(), requestDigest: "c".repeat(64) } });
}

it.for(["memory", "SQLite"])("finds remote job state and handles across receipts with stable keyset pages in %s", async (kind, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-job-directory-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  if (kind === "SQLite") store.open(path);
  const a = receipt(store, "first"), b = receipt(store, "second");
  const pending = add(store, a, "zero", 0), accepted = add(store, a, "text", "0"), failed = add(store, b, "failed", "000"), done = add(store, b, "done");
  store.saveJobObservation(a.id, pending, { state: "pending", observedAt: time, nextCheckAt: Date.now() + 60000 });
  store.saveJobObservation(b.id, failed, { state: "failed", observedAt: time, error: "private diagnostic" });
  store.saveJobObservation(b.id, done, { state: "completed", observedAt: time, output: "private result" }, true);
  store.finish(a.id, { state: "unknown" }); store.finish(b.id, { state: "failed" });
  const all = store.pageJobs({ state: "all" });
  expect(all.items).toHaveLength(4); expect(all.nextCursor).toBeUndefined();
  expect(JSON.stringify(all)).not.toMatch(/private result|private diagnostic|requestDigest|nonce|idempotencyKey/);
  expect(store.pageJobs({ handle: "0", packageId: "reports", capabilityId: "make" }).items.map(x => x.monitorId).sort()).toEqual([pending, accepted].sort());
  expect(store.pageJobs({ packageId: "flow" }).items).toEqual([]);
  expect(store.pageJobs({ state: "failed", handle: "000" }).items).toMatchObject([{ receiptId: b.id, monitorId: failed, state: "failed", handle: "000" }]);
  expect(store.pageJobs({ state: "completed" }).items[0]).toMatchObject({ monitorId: done, rootPackageId: "flow", rootCapabilityId: "batch", outputAvailable: true });
  const first = store.pageJobs({ limit: 1 }), anchor = first.items[0];
  store.saveJobObservation(anchor.receiptId, anchor.monitorId, { state: "completed", observedAt: time, output: 7 });
  const later = store.pageJobs({ cursor: first.nextCursor });
  expect(later.items.map(x => x.monitorId)).toEqual([pending, accepted].filter(id => id !== anchor.monitorId));
  expect(later.nextCursor).toBeUndefined();
  expect(() => store.pageJobs({ cursor: first.nextCursor, state: "all" })).toThrow(/cursor/);
  expect(() => store.pageJobs({ state: "missing" } as unknown as JobHistoryQuery)).toThrow(/Invalid/);
  if (kind === "memory") store.open(path);
  store.close();
  expect(store.pageJobs({ cursor: first.nextCursor }, path)).toEqual(later);
  expect(store.pageJobs({ state: "all" }, path).items.map(x => x.monitorId)).toEqual(all.items.map(x => x.monitorId));
});

it("keeps healthy jobs discoverable around a damaged record and reports missing cursor anchors", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-job-history-damage-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  expect(store.pageJobs({}, path)).toEqual({ items: [] }); expect(await readdir(dir)).toEqual([]);
  store.open(path);
  const r = receipt(store, "multi"); add(store, r, "one", 1); add(store, r, "two", 2);
  const [bad, healthy] = store.pageJobs({ state: "all" }).items;
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE receipt_job_monitors SET observation=?,seal=NULL WHERE id=?").run("x".repeat(40000), bad.monitorId);
    const page = store.pageJobs({ state: "all", limit: 1 });
    expect(page).toMatchObject({ items: [], unreadable: [{ receiptId: r.id, monitorId: bad.monitorId }], nextCursor: expect.any(String) });
    expect(store.pageJobs({ state: "all", cursor: page.nextCursor }).items).toMatchObject([{ monitorId: healthy.monitorId }]);
    expect(() => store.getJobMonitor(r.id, bad.monitorId)).toThrow(/verify/);
    db.prepare("DELETE FROM receipt_job_monitors WHERE id=?").run(bad.monitorId);
    expect(() => store.pageJobs({ state: "all", cursor: page.nextCursor })).toThrow(/unavailable/);
  } finally { db.close(); }
});

it("merges unflushed in-memory jobs with an independent read-only disk snapshot", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-job-history-merge-")), path = join(dir, "receipts.sqlite"), disk = new ReceiptStore(), memory = new ReceiptStore();
  ctx.onTestFinished(async () => { memory.close(); disk.close(); await rm(dir, { recursive: true, force: true }); });
  disk.open(path); const d = receipt(disk, "disk"); add(disk, d, "disk"); disk.close();
  const m = receipt(memory, "memory"); add(memory, m, "memory");
  const page = memory.pageJobs({ limit: 1 }, path), second = memory.pageJobs({ cursor: page.nextCursor }, path);
  expect([page.items[0].receiptId, second.items[0].receiptId].sort()).toEqual(["disk", "memory"]);
  expect(memory.get(m.id)?.state).toBe("dispatched");
});

it("returns the same pages with analyzed indexes and older writable schemas", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-job-history-index-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.open(path); const r = receipt(store, "both"), one = add(store, r, "one", 17), two = add(store, r, "two", "17");
  const db = new DatabaseSync(path);
  try {
    const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name GLOB 'ec_job_history_*' ORDER BY name").all().map(r => String(r.name));
    expect(indexes).toEqual(["ec_job_history_handle", "ec_job_history_leaf", "ec_job_history_receipts", "ec_job_history_ref_handle", "ec_job_history_ref_leaf", "ec_job_history_ref_order", "ec_job_history_state"]);
    db.exec("ANALYZE");
    const capture = () => {
      const all = store.pageJobs({ state: "all", limit: 1 });
      return [all, store.pageJobs({ state: "all", cursor: all.nextCursor }), store.pageJobs({ handle: "17" }), store.pageJobs({ packageId: "reports" })];
    };
    const indexed = capture();
    for (const name of indexes) db.exec("DROP INDEX " + name);
    expect(capture()).toEqual(indexed);
    expect(indexed[2].items.map(j => j.monitorId).sort()).toEqual([one, two].sort());
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'ec_job_history_*'").get()).toBeUndefined();
  } finally { db.close(); }
});

it("serves an old database during an independent writer lock and resumes stopped index preparation on restart", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-job-history-upgrade-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  const first = new EverythingConnectDaemon({ stateDir: dir, port: 0 }), next = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const client = new DaemonClient({ stateDir: dir, fallback: false });
  ctx.onTestFinished(async () => { await client.close(); await first.close(); await next.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  store.open(path); const r = receipt(store, "archive"), id = add(store, r, "step", "original"); store.finish(r.id, { state: "unknown" }); store.close();
  const db = new DatabaseSync(path);
  try {
    const names = () => db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name GLOB 'ec_job_history_*'").all().map(row => String(row.name));
    for (const name of names()) db.exec("DROP INDEX " + name);
    db.exec("BEGIN IMMEDIATE");
    await first.start();
    const stopped = first.receiptStore.prepareJobHistoryIndexes();
    expect((await client.listJobs({ handle: "original" })).items).toMatchObject([{ monitorId: id }]); expect(names()).toEqual([]);
    await first.close(); expect(await stopped).toBe(false);
    await next.start(); const prepared = next.receiptStore.prepareJobHistoryIndexes();
    expect((await client.health())?.ok).toBe(true);
    db.exec("COMMIT"); expect(await prepared).toBe(true); expect(names()).toHaveLength(7);
    expect((await client.listJobs({ handle: "original" })).items).toMatchObject([{ receiptId: r.id, monitorId: id }]);
  } finally { db.close(); }
});

it.for(["memory", "SQLite"])("locates historical handles without assigning a monitor or remote outcome in %s", async (kind, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-retained-handles-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  if (kind === "SQLite") store.open(path);
  const earlier = receipt(store, "other"), owner = receipt(store, "original"), ref = { packageId: "reports", capabilityId: "make", steps: ["first"], handle: 0 };
  store.recordJob(earlier.id, { ...ref, handle: "different" });
  store.recordJob(owner.id, ref); store.recordJob(owner.id, { ...ref, steps: ["second"], handle: "0" });
  store.finish(owner.id, { state: "unknown" });
  expect(store.pageJobs()).toEqual({ items: [] });
  const page = store.pageJobHandles({ handle: "0", limit: 1 });
  expect(page.items).toMatchObject([{ receiptId: owner.id, rootPackageId: "flow", packageId: "reports", handle: "0", steps: ["second"] }]);
  expect(page.items[0]).not.toHaveProperty("state"); expect(page.items[0]).not.toHaveProperty("monitorId");
  const before = store.pageJobHandles({ handle: "0", cursor: page.nextCursor });
  expect(before.items).toMatchObject([{ handle: 0, steps: ["first"] }]); expect(before.nextCursor).toBeUndefined();
  expect(() => store.pageJobHandles({ handle: "different", cursor: page.nextCursor })).toThrow(/cursor/);
  expect(store.pageJobHandles({ capabilityId: "other" })).toEqual({ items: [] });
  if (kind === "memory") store.open(path);
  store.close(); expect(store.pageJobHandles({ handle: "0", cursor: page.nextCursor }, path)).toEqual(before);
  const db = new DatabaseSync(path, { readOnly: true });
  try { expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='receipt_job_monitors'").get()).toBeUndefined(); } finally { db.close(); }
});

it("pages past an unreadable handle with a large SQLite sequence and refuses an edited anchor", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-handle-cursor-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.open(path); const r = receipt(store, "handles");
  store.recordJob(r.id, { packageId: "reports", capabilityId: "make", steps: [], handle: "legit" });
  const db = new DatabaseSync(path);
  try {
    db.prepare("INSERT INTO receipt_jobs(sequence,receipt_id,reference) VALUES(?,?,?)").run(9007199254740995n, r.id, "broken");
    const page = store.pageJobHandles({ limit: 1 });
    expect(page).toMatchObject({ items: [], unreadable: [{ receiptId: r.id, ordinal: 2 }], nextCursor: expect.any(String) });
    expect(store.pageJobHandles({ cursor: page.nextCursor }).items[0].handle).toBe("legit");
    db.prepare("UPDATE receipt_jobs SET reference='replacement' WHERE sequence=?").run(9007199254740995n);
    expect(() => store.pageJobHandles({ cursor: page.nextCursor })).toThrow(/unavailable/);
    const received = { packageId: "reports", capabilityId: "make", steps: [], handle: "next" };
    await store.recordAcceptedJob(r.id, received); await store.recordAcceptedJob(r.id, received);
    expect(store.pageJobHandles({ handle: "next" }).items).toMatchObject([{ receiptId: r.id, handle: "next" }]);
    expect(db.prepare("SELECT count(*) AS n FROM receipt_jobs WHERE receipt_id=?").get(r.id)?.n).toBe(3);
  } finally { db.close(); }
});

it("reports damaged siblings separately in an explicitly partial receipt over local and HTTP reads", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-job-history-partial-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  const client = new DaemonClient({ stateDir: dir }), daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  store.open(path); const key = { packageId: "flow", capabilityId: "batch", idempotencyKey: "one" };
  const r = store.create({ ...key, protocol: "cli" }); store.markDispatched(r.id);
  const good = add(store, r, "good", 0), damaged = add(store, r, "other", 1);
  store.recordJob(r.id, { packageId: "reports", capabilityId: "make", steps: ["good"], handle: 0 });
  store.saveJobObservation(r.id, good, { state: "completed", observedAt: time, output: false }, true);
  store.finish(r.id, { state: "unknown" }); store.close();
  const db = new DatabaseSync(path);
  try {
    db.prepare("INSERT INTO receipt_jobs(receipt_id,reference) VALUES(?,?)").run(r.id, '{"unreadable":"private fixture"}');
    db.prepare("UPDATE receipt_job_monitors SET observation='{}',seal='invalid' WHERE id=?").run(damaged);
  } finally { db.close(); }
  for (const online of [false, true]) {
    if (online) await daemon.start();
    await expect(client.getReceipt(r.id)).rejects.toMatchObject({ status: 503 });
    const partial = await client.getReceipt(key, { availableJobs: true });
    expect(partial).toMatchObject({ id: r.id, state: "unknown", jobs: [{ handle: 0 }], jobMonitors: [{ id: good, observation: { state: "completed" } }],
      jobEvidenceIssues: [{ kind: "handle", ordinal: 2 }, { kind: "monitor", monitorId: damaged }] });
    expect(JSON.stringify(partial)).not.toContain("private fixture");
    await expect(client.observeJob({ receiptId: r.id, monitorId: damaged, recordedOnly: true })).rejects.toMatchObject({ status: 503 });
    expect(await client.observeJob({ receiptId: r.id, monitorId: good, recordedOnly: true })).toMatchObject({ state: "completed", output: false });
  }
});

it("matches an authenticated legacy receipt before falling back and propagates denied or mismatched reads", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-old-live-history-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  const client = new DaemonClient({ stateDir: dir }), onlyRemote = new DaemonClient({ stateDir: dir, fallback: false });
  store.open(path); const owner = receipt(store, "original"), id = add(store, owner, "one", "T1"); store.finish(owner.id, { state: "unknown" }); store.close();
  let route = 404, authorize = true, sample: unknown = [owner], checks = 0;
  const token = randomBytes(32).toString("hex");
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== "Bearer " + token) { res.writeHead(401).end('{"error":"denied"}'); return; }
    if (req.url === "/api/receipts?limit=1") { checks++; res.writeHead(authorize ? 200 : 403).end(JSON.stringify(authorize ? sample : { error: "denied" })); }
    else { req.resume(); res.writeHead(route).end(JSON.stringify({ error: route === 404 ? "Unknown API route or method" : "denied" })); }
  });
  ctx.onTestFinished(async () => { await client.close(); await onlyRemote.close(); store.close(); server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r())); await rm(dir, { recursive: true, force: true }); });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r)); const addr = server.address(); if (!addr || typeof addr === "string") throw new Error("Missing daemon fixture");
  await writeFile(join(dir, "daemon.json"), JSON.stringify({ pid: process.pid, token, port: addr.port }), { mode: 0o600 });
  expect(await client.listJobs()).toMatchObject({ source: "local-receipts", items: [{ receiptId: owner.id, monitorId: id }] });
  await expect(onlyRemote.listJobs()).rejects.toMatchObject({ status: 404 }); expect(checks).toBe(1);
  route = 403; await expect(client.listJobs()).rejects.toMatchObject({ status: 403 }); expect(checks).toBe(1);
  route = 404; authorize = false; await expect(client.listJobs()).rejects.toMatchObject({ status: 403 });
  authorize = true; sample = [{ ...owner, packageId: "different" }]; await expect(client.listJobs()).rejects.toMatchObject({ status: 503 });
  sample = []; await expect(client.listJobs()).rejects.toMatchObject({ status: 503 });
});
