import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";
import { createServer } from "node:http";
import { promisify } from "node:util";

const input = { packageId: "notes", capabilityId: "save", protocol: "cli", requestFingerprint: "same" };
async function fixture(ctx: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "ec-deferred-receipt-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  store.open(path);
  const db = new DatabaseSync(path);
  ctx.onTestFinished(async () => { store.close(); db.close(); await rm(dir, { recursive: true, force: true }); });
  return { store, db, path, dir };
}
const blockTerminal = `CREATE TRIGGER blocked_terminal BEFORE UPDATE OF state ON task_receipts
  WHEN NEW.state NOT IN ('accepted','dispatched') BEGIN SELECT RAISE(IGNORE); END`;

it("restores the original terminal state, timestamp and serialized return when receipt writes resume", async ctx => {
  const { store, db } = await fixture(ctx);
  db.exec(blockTerminal);
  const observed = { ok: true, output: ["original"] }, before = new Date().toISOString();
  for (const state of ["completed", "failed", "cancelled", "unknown"] as const) {
    const receipt = store.create({ ...input, id: state, idempotencyKey: state });
    store.markDispatched(receipt.id);
    expect(() => store.finishExecution(receipt, "dispatched", { state, durationMs: 15.4,
      ...(state === "completed" ? { cachedResult: observed } : { errorKind: "driver", error: "original error" }) })).toThrow();
  }
  const after = new Date().toISOString();
  observed.output[0] = "later mutation";
  db.exec("DROP TRIGGER blocked_terminal");
  await expect.poll(() => store.list(10).every(row => row.state === row.id), { timeout: 3000 }).toBe(true);
  for (const row of store.list(10)) {
    expect(row.updatedAt >= before && row.updatedAt <= after).toBe(true);
    expect(row.durationMs).toBe(15);
    if (row.state !== "completed") expect(row).toMatchObject({ errorKind: "driver", error: "original error" });
  }
  expect(store.claim({ ...input, idempotencyKey: "completed" })).toMatchObject({
    created: false, receipt: { id: "completed", cachedResult: { ok: true, output: ["original"] } },
  });
});

it("preserves the terminal state when a deferred result is too large and fences foreign or replaced ownership", async ctx => {
  const { store, db, path } = await fixture(ctx), other = new ReceiptStore();
  other.open(path); ctx.onTestFinished(() => other.close());
  const receipt = store.create({ ...input, idempotencyKey: "large" }), foreign = other.create(input);
  store.markDispatched(receipt.id); other.markDispatched(foreign.id);
  db.exec(blockTerminal);
  expect(() => store.finishExecution(receipt, "dispatched", { state: "completed", cachedResult: "x".repeat(600_000) })).toThrow();
  expect(() => store.finishExecution(foreign, "dispatched", { state: "completed" })).toThrow();
  expect(store.get(foreign.id)?.state).toBe("dispatched");
  db.exec("DROP TRIGGER blocked_terminal");
  store.close();
  expect(other.get(foreign.id)?.state).toBe("dispatched");
  const replay = other.claim({ ...input, idempotencyKey: "large" }, true);
  expect(replay).toMatchObject({ created: false, receipt: { state: "completed", id: receipt.id } });
  expect(replay.receipt).not.toHaveProperty("cachedResult");
});

it("keeps the loopback API responsive while another connection holds the completion write lock", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-contention-")), daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const client = new DaemonClient({ stateDir: dir, fallback: false });
  await daemon.start();
  const blocker = new DatabaseSync(join(dir, "receipts.sqlite"));
  let writes = 0, healthStatus: number | undefined, unlock: Promise<void> | undefined;
  const service = createServer((_req, res) => {
    writes++; blocker.exec("BEGIN IMMEDIATE");
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"saved":true}');
    unlock = new Promise<void>((resolve, reject) => {
      setTimeout(async () => {
        try {
          const reply = await fetch(daemon.url + "/api/health");
          healthStatus = reply.status; await reply.text(); blocker.exec("COMMIT"); resolve();
        } catch (error) { reject(error); }
      }, 50);
    });
  });
  ctx.onTestFinished(async () => {
    await unlock; blocker.close(); service.closeAllConnections(); await client.close(); await daemon.close();
    await new Promise<void>(resolve => service.close(() => resolve())); await rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
  const address = service.address(); if (!address || typeof address === "string") throw new Error("Missing fixture address");
  await client.register({ irVersion: "2.0", id: "notes", name: "Notes", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [{
      id: "save", name: "Save", description: "", safetyLevel: "mutating", inputSchema: { type: "object" }, evidence: [],
      binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + address.port + "/save" },
    }] });
  const request = { packageId: "notes", capabilityId: "save", idempotencyKey: "one" };
  const result = await client.call(request);
  expect(result).toMatchObject({ ok: true, receiptState: "completed" });
  expect(healthStatus).toBe(200);
  expect(await client.call(request)).toMatchObject({ receiptId: result.receiptId, deduplicated: true });
  expect(writes).toBe(1);
});

const run = promisify(execFile), lib = new URL("../dist/index.js", import.meta.url).href;
it.for(["close", "crash"])("preserves an observed response after writer %s and replays while the main database is still locked", async (exit, ctx) => {
  const { store, db, path, dir } = await fixture(ctx);
  const client = new DaemonClient({ stateDir: dir });
  ctx.onTestFinished(() => client.close());
  let writes = 0;
  const service = createServer((_req, res) => { writes++; res.writeHead(200, { "Content-Type": "application/json" }).end('{"note":"saved"}'); });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
  ctx.onTestFinished(async () => { service.closeAllConnections(); await new Promise<void>(resolve => service.close(() => resolve())); });
  const address = service.address(); if (!address || typeof address === "string") throw new Error("Missing fixture address");
  await client.register({ irVersion: "2.0", id: "notes", name: "Notes", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, acp: false, mcp: true }, capabilities: [{
      id: "save", name: "Save", description: "", safetyLevel: "mutating", inputSchema: { type: "object" }, evidence: [],
      binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + address.port + "/save" },
    }] });
  const key = { packageId: "notes", capabilityId: "save", idempotencyKey: "restart" };
  const unrelated = store.create(input); store.markDispatched(unrelated.id);
  db.exec(blockTerminal);
  const writer = run(process.execPath, ["--input-type=module", "-e", `
    const [lib, stateDir, key, mode] = process.argv.slice(1), { DaemonClient } = await import(lib), client = new DaemonClient({ stateDir });
    const result = await client.call(JSON.parse(key)).catch(error => error);
    if (result.status !== 503 || !result.receiptId) process.exit(81);
    if (mode === "crash") { if (process.platform === "win32") process.exit(71); process.kill(process.pid, "SIGKILL"); }
    await client.close();
  `, lib, dir, JSON.stringify(key), exit], { timeout: 9000 });
  if (exit === "crash") await expect(writer).rejects.toMatchObject(process.platform === "win32" ? { code: 71 } : { signal: "SIGKILL" }); else await writer;
  const raw = () => db.prepare("SELECT id,state,owner_id FROM task_receipts WHERE idempotency_key='restart'").get()!;
  const id = String(raw().id);
  expect(raw().state).toBe("dispatched");
  expect(await client.getReceipt(key)).toMatchObject({ id, state: "completed", outcomeSource: "writer-checkpoint" });
  expect(await client.getReceipt(id)).not.toHaveProperty("cachedResult");
  expect(await client.listReceipts(1, "completed")).toMatchObject([{ id }]);
  expect(await client.listReceipts(10, "dispatched")).toMatchObject([{ id: unrelated.id }]);
  expect(await client.listReceipts(10, "unknown")).toEqual([]);
  db.exec("BEGIN IMMEDIATE");
  try { expect(await client.call({ ...key, retryOf: id })).toMatchObject({ ok: true, deduplicated: true, receiptState: "completed", receiptId: id }); }
  finally { db.exec("COMMIT"); }
  expect(raw().state).toBe("dispatched");
  db.exec("DROP TRIGGER blocked_terminal");
  const reopened = new ReceiptStore();
  try {
    reopened.open(path);
    expect(raw()).toMatchObject({ state: "completed", owner_id: null });
    expect(reopened.get(id)).not.toHaveProperty("outcomeSource");
    expect(reopened.findByIdempotencyKey("notes", "save", "restart")?.cachedResult).toMatchObject({ ok: true, output: { note: "saved" } });
    expect(reopened.get(unrelated.id)?.state).toBe("dispatched");
    const cleanup = reopened.create(input); reopened.finish(cleanup.id, { state: "completed" });
  } finally { reopened.close(); }
  expect(await readdir(path + ".owners")).toHaveLength(1); // Only the still-active writer.
  expect(writes).toBe(1);
});

it.for(["before", "hot rollback journal", "after"])("only recovers a committed terminal observation when the writer exits at %s", async (phase, ctx) => {
  const { db, dir, path } = await fixture(ctx), key = { ...input, idempotencyKey: "boundary" };
  db.exec(blockTerminal);
  const writer = run(process.execPath, ["--input-type=module", "-e", `
    import { StatementSync, DatabaseSync } from "node:sqlite";
    const [lib, path, json, phase] = process.argv.slice(1), { ReceiptStore } = await import(lib), store = new ReceiptStore();
    store.open(path); const receipt = store.claim(JSON.parse(json)).receipt; store.markDispatched(receipt.id);
    const stop = () => { if (process.platform === "win32") process.exit(71); process.kill(process.pid, "SIGKILL"); };
    const execute = DatabaseSync.prototype.exec, run = StatementSync.prototype.run;
    let saving = false;
    StatementSync.prototype.run = function(...args) {
      const info = run.apply(this, args);
      if (this.sourceSQL.startsWith("INSERT INTO terminal_outcomes")) { saving = true; if (phase !== "after") stop(); }
      return info;
    };
    DatabaseSync.prototype.exec = function(sql) {
      if (phase === "hot rollback journal" && sql === "BEGIN IMMEDIATE" && this.prepare("PRAGMA application_id").get().application_id === 0x45435731) {
        execute.call(this, "PRAGMA cache_size=2; PRAGMA cache_spill=ON");
      }
      const r = execute.call(this, sql); if (saving && sql === "COMMIT") stop(); return r;
    };
    store.finishExecution(receipt, "dispatched", { state: "completed", cachedResult: { ok: true, output: phase === "hot rollback journal" ? "x".repeat(470000) : "saved" } });
  `, lib, path, JSON.stringify(key), phase], { timeout: 8000 });
  await expect(writer).rejects.toMatchObject(process.platform === "win32" ? { code: 71 } : { signal: "SIGKILL" });
  const raw = () => db.prepare("SELECT state FROM task_receipts WHERE idempotency_key='boundary'").get()?.state;
  expect(raw()).toBe("dispatched");
  const observer = new DaemonClient({ stateDir: dir });
  ctx.onTestFinished(() => observer.close());
  const expected = phase === "after" ? "completed" : "unknown";
  const lookup = () => observer.getReceipt({ packageId: key.packageId, capabilityId: key.capabilityId, idempotencyKey: key.idempotencyKey });
  if (phase === "hot rollback journal") await expect(lookup()).rejects.toMatchObject({ status: 503,
    receiptId: db.prepare("SELECT id FROM task_receipts WHERE idempotency_key='boundary'").get()?.id, message: expect.stringContaining("writable receipt store") });
  else expect(await lookup()).toMatchObject({ state: expected });
  expect(raw()).toBe("dispatched");
  db.exec("DROP TRIGGER blocked_terminal");
  const cold = new ReceiptStore();
  try {
    cold.open(path); expect(raw()).toBe(expected); expect(await lookup()).toMatchObject({ state: expected });
    const replay = cold.claim(key); expect(replay).toMatchObject({ created: false, receipt: { state: expected } });
    if (phase === "after") expect(replay.receipt.cachedResult).toEqual({ ok: true, output: "saved" });
    else expect(replay.receipt).not.toHaveProperty("cachedResult");
  } finally { cold.close(); }
});

it("drains retired outcomes in bounded batches after startup, including after a locked or damaged row", async ctx => {
  const { store, db, path } = await fixture(ctx);
  db.exec(blockTerminal);
  for (let i = 0; i < 28; i++) {
    const receipt = store.create({ ...input, id: "note-" + String(i).padStart(2, "0") });
    store.markDispatched(receipt.id);
    expect(() => store.finishExecution(receipt, "dispatched", { state: "completed", durationMs: i })).toThrow();
  }
  store.close();
  const count = () => db.prepare("SELECT count(*) AS n FROM task_receipts WHERE state='completed'").get()?.n;
  db.exec("DROP TRIGGER blocked_terminal; CREATE TRIGGER blocked_first BEFORE UPDATE OF state ON task_receipts WHEN OLD.id='note-00' BEGIN SELECT RAISE(IGNORE); END");
  const cold = new ReceiptStore(); ctx.onTestFinished(() => cold.close());
  db.exec("BEGIN IMMEDIATE");
  try {
    cold.open(path); expect(count()).toBe(0);
    expect(cold.get("note-27")).toMatchObject({ state: "completed", outcomeSource: "writer-checkpoint" });
  } finally { db.exec("COMMIT"); }
  await expect.poll(count, { timeout: 3500 }).toBe(27);
  expect(cold.get("note-00")?.outcomeSource).toBe("writer-checkpoint");
  expect(cold.get("note-27")).not.toHaveProperty("outcomeSource");
  db.exec("DROP TRIGGER blocked_first");
  await expect.poll(count, { timeout: 3500 }).toBe(28);
  expect(cold.get("note-00")).not.toHaveProperty("outcomeSource");
});

it("recovers cacheable responses exceeding the aggregate memory budget using the recorded bytes", { timeout: 20_000 }, async ctx => {
  const { store, db, path } = await fixture(ctx), ids: string[] = [];
  db.exec(blockTerminal);
  const text = "x".repeat(480_000);
  for (let i = 0; i < 24; i++) {
    const receipt = store.create({ ...input, idempotencyKey: String(i) }), response = { ok: true, output: text, sequence: i };
    ids.push(receipt.id); store.markDispatched(receipt.id);
    expect(() => store.finishExecution(receipt, "dispatched", { state: "completed", cachedResult: response })).toThrow();
    response.output = "later caller mutation";
  }
  db.exec("DROP TRIGGER blocked_terminal");
  expect(store.recoverReceipt(ids.at(-1)!)).toMatchObject({ state: "completed" });
  store.close(); store.open(path);
  for (let i = 0; i < ids.length; i++) {
    const replay = store.claim({ ...input, idempotencyKey: String(i) }, true);
    expect(replay.created).toBe(false); expect(replay.receipt.id).toBe(ids[i]);
    const result = replay.receipt.cachedResult as { output: string; sequence: number };
    expect(result.sequence).toBe(i); expect(result.output).toBe(text);
  }
});

it("preserves inconsistent checkpoint evidence and never converts it into permission to send a new write", async ctx => {
  const { store, db, dir, path } = await fixture(ctx), key = { ...input, idempotencyKey: "tamper-check" };
  const receipt = store.claim(key).receipt; store.markDispatched(receipt.id);
  const done = store.create(input); store.finish(done.id, { state: "completed" });
  db.prepare("UPDATE task_receipts SET updated_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(receipt.id);
  db.prepare("UPDATE task_receipts SET updated_at='2001-01-01T00:00:00.000Z' WHERE id=?").run(done.id);
  db.exec(blockTerminal);
  expect(() => store.finishExecution(receipt, "dispatched", { state: "completed", cachedResult: { ok: true, output: "original" } })).toThrow();
  const owner = String(db.prepare("SELECT owner_id FROM task_receipts WHERE id=?").get(receipt.id)?.owner_id);
  store.close();
  const witness = new DatabaseSync(join(path + ".owners", owner.split(":")[1] + ".sqlite"));
  const reader = new DaemonClient({ stateDir: dir }), live = new ReceiptStore();
  ctx.onTestFinished(async () => { await reader.close(); live.close(); witness.close(); });
  const bytes = witness.prepare("SELECT result_json,seal FROM terminal_outcomes WHERE id=?").get(receipt.id)!;
  witness.prepare("UPDATE terminal_outcomes SET result_json='{}' WHERE id=?").run(receipt.id);
  db.exec("DROP TRIGGER blocked_terminal"); live.open(path);
  expect(await reader.listReceipts(1, "completed")).toMatchObject([{ id: receipt.id, state: "completed" }]);
  expect(() => live.claim(key, true, receipt.id)).toThrow(/digest/);
  expect(live.claim({ ...key, requestFingerprint: "different" })).toMatchObject({ created: false, receipt: { state: "completed" } });
  expect(db.prepare("SELECT state FROM task_receipts WHERE id=?").get(receipt.id)?.state).toBe("dispatched");
  witness.prepare("UPDATE terminal_outcomes SET result_json=?,seal='invalid' WHERE id=?").run(bytes.result_json, receipt.id);
  await expect(reader.getReceipt(receipt.id)).rejects.toMatchObject({ status: 503 });
  expect(() => live.claim(key, true, receipt.id)).toThrow(/original receipt/);
  expect(db.prepare("SELECT count(*) AS n FROM task_receipts").get()?.n).toBe(2);
  witness.prepare("UPDATE terminal_outcomes SET seal=? WHERE id=?").run(bytes.seal, receipt.id);
  expect(live.claim(key)).toMatchObject({ created: false, receipt: { cachedResult: { output: "original" } } });
});

it("commits a retired writer's failure before granting a new attempt on the same key", async ctx => {
  const { store, db, path } = await fixture(ctx), key = { ...input, idempotencyKey: "repair-then-retry" };
  const receipt = store.claim(key).receipt;
  db.exec(blockTerminal);
  expect(() => store.finishExecution(receipt, "accepted", { state: "failed", errorKind: "invalid_input", error: "original reason" })).toThrow();
  store.close();
  const cold = new ReceiptStore(); cold.open(path); ctx.onTestFinished(() => cold.close());
  expect(cold.get(receipt.id)).toMatchObject({ state: "failed", error: "original reason" });
  expect(() => cold.claim(key, false, receipt.id)).toThrow(/commit the prior/);
  expect(db.prepare("SELECT count(*) AS n FROM task_receipts").get()?.n).toBe(1);
  db.exec("DROP TRIGGER blocked_terminal");
  const next = cold.claim(key, false, receipt.id);
  expect(next.created).toBe(true);
  expect(cold.get(receipt.id)).toMatchObject({ state: "failed", errorKind: "invalid_input", error: "original reason", retriedBy: next.receipt.id });
  expect(cold.claim(key, false, receipt.id)).toMatchObject({ created: false, receipt: { id: next.receipt.id } });
});
