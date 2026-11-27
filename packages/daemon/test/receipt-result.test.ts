import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";

const input = { packageId: "report", capabilityId: "read", protocol: "cli" };
it("binds explicit result views to their selector and original identity before delivery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-result-view-")), daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const client = new DaemonClient({ stateDir: dir });
  try {
    await daemon.start(); const store = daemon.receiptStore;
    const first = store.claim({ ...input, idempotencyKey: "first", requestFingerprint: "first" }).receipt;
    const second = store.claim({ ...input, idempotencyKey: "second", requestFingerprint: "second" }).receipt;
    store.finish(first.id, { state: "completed", cachedResult: false });
    store.finish(second.id, { state: "completed", cachedResult: { pages: 2 } });
    const valid = store.get(first.id, false, true)!, other = store.get(second.id, false, true)!;
    const get = vi.spyOn(store, "get");
    get.mockReturnValueOnce(other);
    await expect(client.getReceipt(first.id, { includeResult: true })).rejects.toMatchObject({ status: 502, receiptId: first.id });
    get.mockReturnValueOnce({ ...valid, requestFingerprint: "replaced" });
    await expect(client.getReceipt(first.id, { includeResult: true, expected: first })).rejects.toMatchObject({ status: 502, receiptId: first.id });
    const { cachedResult: _body, ...missing } = valid;
    get.mockReturnValueOnce(missing);
    await expect(client.getReceipt(first.id, { includeResult: true })).rejects.toMatchObject({ status: 502 });
    get.mockReturnValueOnce(valid);
    await expect(client.getReceipt(first.id)).rejects.toMatchObject({ status: 502 });
    expect(await client.getReceipt(first.id, { includeResult: true, expected: first })).toMatchObject({ cachedResult: false });
  } finally { await client.close(); await daemon.close(); await rm(dir, { recursive: true, force: true }); }
});
it.for(["disk", "memory"])("returns the exact retained JSON only when explicitly requested in %s", async (kind, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-saved-result-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  if (kind === "disk") store.open(path);
  const ids: string[] = [], payloads = [false, null, 0, "", { pages: [1, 2] }];
  for (const [index, payload] of payloads.entries()) {
    const r = store.claim({ ...input, idempotencyKey: "r" + index }).receipt; ids.push(r.id);
    expect(store.get(r.id, false, true)?.resultAvailable).toBe(false);
    store.finish(r.id, { state: "completed", cachedResult: payload });
    expect(store.get(r.id)).not.toHaveProperty("cachedResult"); expect(store.get(r.id)).not.toHaveProperty("resultAvailable");
    expect(store.get(r.id, false, true)).toMatchObject({ resultAvailable: true, resultEvidence: kind === "disk" ? "verified" : "session", cachedResult: payload });
  }
  if (kind === "memory") store.open(path);
  store.close(); store.open(path);
  for (const [i, id] of ids.entries()) expect(store.get(id, false, true)).toMatchObject({ resultEvidence: "verified", cachedResult: payloads[i] });
  expect(store.list().every(r => !Object.hasOwn(r, "cachedResult"))).toBe(true);
});

it("distinguishes absent, oversized, unsealed and damaged bodies", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-result-boundaries-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.open(path); const none = store.create(input); store.finish(none.id, { state: "completed" });
  expect(store.get(none.id, false, true)).toMatchObject({ state: "completed", resultAvailable: false });
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE task_receipts SET result_json=? WHERE id=?").run("false", none.id);
    expect(store.get(none.id, false, true)).toMatchObject({ resultEvidence: "unsealed", cachedResult: false });
    db.prepare("UPDATE task_receipts SET result_json=? WHERE id=?").run(JSON.stringify("x".repeat(550000)), none.id);
    expect(store.get(none.id, false, true)).toMatchObject({ resultAvailable: false, resultOmitted: "size-limit" });
    db.prepare("UPDATE task_receipts SET result_json='{' WHERE id=?").run(none.id);
    expect(() => store.get(none.id, false, true)).toThrow(/retained result/);
    const sealed = store.claim({ ...input, idempotencyKey: "sealed" }).receipt;
    store.finish(sealed.id, { state: "completed", cachedResult: { pages: 3 } });
    db.prepare("UPDATE task_receipts SET result_json='null' WHERE id=?").run(sealed.id);
    expect(store.get(sealed.id)?.state).toBe("completed"); expect(() => store.get(sealed.id, false, true)).toThrow(/verify/);
  } finally { db.close(); }
});

it("marks volatile calls, finds their receipts in the same client and adopts them when persistence returns", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-session-result-")), path = join(dir, "receipts.sqlite");
  const local = new DaemonClient({ stateDir: dir }), cold = new DaemonClient({ stateDir: dir }); let calls = 0;
  const service = createServer((_req, res) => { calls++; res.end("saved"); });
  ctx.onTestFinished(async () => { await local.close(); await cold.close(); service.closeAllConnections(); await new Promise<void>(r => service.close(() => r())); await rm(dir, { recursive: true, force: true }); });
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r)); const a = service.address(); if (!a || typeof a === "string") throw new Error("Missing service");
  await local.register({ irVersion: "2.0", id: "report", name: "Report", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{ id: "save", name: "Save", description: "", inputSchema: { type: "object" },
      safetyLevel: "mutating", evidence: [], binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + a.port + "/save" } }] });
  await mkdir(path);
  const body = { packageId: "report", capabilityId: "save" }, result = await local.call(body), id = result.receiptId!;
  expect(result).toMatchObject({ ok: true, receiptStorage: "session", receiptState: "completed" });
  expect(await local.getReceipt(id)).toMatchObject({ id, state: "completed", receiptStorage: "session" });
  await expect(local.call({ ...body, idempotencyKey: "durable" })).rejects.toMatchObject({ status: 503 }); expect(calls).toBe(1);
  await expect(local.call({ ...body, retainResult: true })).rejects.toMatchObject({ status: 503 }); expect(calls).toBe(1);
  await rename(path, join(dir, "unavailable-directory"));
  expect(await local.listReceipts()).toMatchObject([{ id, receiptStorage: "session" }]); expect(await cold.getReceipt(id)).toBeUndefined();
  const persisted = await local.call({ ...body, idempotencyKey: "durable" }); expect(persisted.ok).toBe(true); expect(persisted.receiptStorage).toBeUndefined();
  const adopted = await cold.getReceipt(id); expect(adopted).toMatchObject({ state: "completed" }); expect(adopted).not.toHaveProperty("receiptStorage");
  expect(calls).toBe(2);
});

it("durably retains an explicitly requested ordinary result and keeps independent calls independent", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-unkeyed-retained-")), path = join(dir, "receipts.sqlite"), seed = new ReceiptStore();
  seed.open(path); seed.close();
  const client = new DaemonClient({ stateDir: dir }), after = new DaemonClient({ stateDir: dir }), db = new DatabaseSync(path);
  let n = 0, large = false;
  const service = createServer((_req, res) => { ++n; res.end(large ? "x".repeat(550000) : JSON.stringify({ number: n })); });
  ctx.onTestFinished(async () => { db.close(); await client.close(); await after.close(); service.closeAllConnections(); await new Promise<void>(r => service.close(() => r())); await rm(dir, { recursive: true, force: true }); });
  db.exec("CREATE TABLE sampled(receipt,stage,sync)");
  for (const [event, name] of [["INSERT", "new"], ["UPDATE OF state", "change"]]) db.exec("CREATE TRIGGER sample_" + name + " AFTER " + event +
    " ON task_receipts BEGIN INSERT INTO sampled SELECT NEW.id,NEW.state,synchronous FROM pragma_synchronous; END");
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r)); const a = service.address(); if (!a || typeof a === "string") throw new Error("Missing service");
  await client.register({ irVersion: "2.0", id: "report", name: "Report", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{ id: "save", name: "Save", description: "", inputSchema: { type: "object" }, safetyLevel: "mutating",
      evidence: [], binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + a.port + "/save" } }] });
  const body = { packageId: "report", capabilityId: "save" }, retained = { ...body, retainResult: true };
  const one = await client.call(retained), two = await client.call(retained), plain = await client.call(body);
  expect(one).toMatchObject({ ok: true, resultRetained: true, output: { number: 1 } });
  expect(two).toMatchObject({ ok: true, resultRetained: true, output: { number: 2 } }); expect(two.receiptId).not.toBe(one.receiptId);
  const sync = (id: string) => db.prepare("SELECT sync FROM sampled WHERE receipt=? ORDER BY rowid").all(id).map(r => r.sync);
  expect(sync(one.receiptId!)).toEqual([2,2,2]); expect(sync(plain.receiptId!)).toEqual([1,1,1]);
  large = true; const big = await client.call(retained);
  expect(big).toMatchObject({ ok: true, resultRetained: false, receiptState: "completed" }); expect(String(big.output)).toHaveLength(550000);
  await client.close();
  expect(await after.getReceipt(one.receiptId!, { includeResult: true })).toMatchObject({ resultEvidence: "verified", resultAvailable: true, cachedResult: { output: { number: 1 } } });
  expect((await after.getReceipt(one.receiptId!))?.idempotencyKey).toBeUndefined();
  expect((await after.getReceipt(big.receiptId!, { includeResult: true }))?.resultAvailable).toBe(false);
  expect((await after.getReceipt(plain.receiptId!, { includeResult: true }))?.resultAvailable).toBe(false);
  db.prepare("UPDATE task_receipts SET result_json='{}' WHERE id=?").run(two.receiptId!);
  await expect(after.getReceipt(two.receiptId!, { includeResult: true })).rejects.toMatchObject({ status: 503, receiptId: two.receiptId });
  expect(n).toBe(4);
});

it("acknowledges a deferred unkeyed save only after commit and recovers its body from the retired writer", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-unkeyed-result-witness-")), path = join(dir, "receipts.sqlite");
  const writer = new ReceiptStore(), reader = new DaemonClient({ stateDir: dir }); writer.open(path);
  const db = new DatabaseSync(path);
  ctx.onTestFinished(async () => { if (db.isTransaction) db.exec("ROLLBACK"); db.close(); writer.close(); await reader.close(); await rm(dir, { recursive: true, force: true }); });
  const first = writer.create({ ...input, retainResult: true }); writer.markDispatched(first.id, first, true);
  db.exec("BEGIN IMMEDIATE"); const pending = writer.finishExecution(first, "dispatched", { state: "completed", cachedResult: false }, { waitForWriter: true, reportRetention: true });
  expect(db.prepare("SELECT state FROM task_receipts WHERE id=?").get(first.id)?.state).toBe("dispatched");
  db.exec("COMMIT"); expect(await pending).toBe(true);
  const other = writer.create({ ...input, retainResult: true }); writer.markDispatched(other.id, other, true);
  db.exec("CREATE TRIGGER skip_finish BEFORE UPDATE OF state ON task_receipts WHEN NEW.state='completed' BEGIN SELECT RAISE(IGNORE); END");
  expect(() => writer.finishExecution(other, "dispatched", { state: "completed", cachedResult: null }, { waitForWriter: true, reportRetention: true })).toThrow();
  writer.close();
  expect(await reader.getReceipt(other.id, { includeResult: true })).toMatchObject({ outcomeSource: "writer-checkpoint", resultEvidence: "writer-checkpoint", resultAvailable: true, cachedResult: null });
  db.exec("DROP TRIGGER skip_finish");
  await reader.recoverReceipt(other.id);
  expect(await reader.getReceipt(other.id, { includeResult: true })).toMatchObject({ resultEvidence: "verified", resultAvailable: true, cachedResult: null });
});
