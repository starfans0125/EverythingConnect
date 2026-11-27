import { createServer, type RequestListener } from "node:http";
import { renameSync } from "node:fs";
import { access, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi, type TestContext } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DaemonClient, EverythingConnectControlMcpServer, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";

const key = { packageId: "reports", capabilityId: "store", idempotencyKey: "one-report" };
async function setup(ctx: TestContext, handler?: RequestListener, concurrency = 1) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-receipt-admission-"));
  const client = new DaemonClient({ stateDir, fallback: false }), daemon = new EverythingConnectDaemon({ stateDir, port: 0, driverLimits: { maxConcurrentPerPackage: concurrency } });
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
  return { client, daemon, blocker, requests, pkg, stateDir };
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

it.for(["complete", "change", "cancel"])("resolves a contended dispatch without delivering a stale or cancelled write (%s)", async (mode, ctx) => {
  let begin!: () => void, release!: () => void;
  const holding = new Promise<void>(r => { begin = r; });
  const { daemon, client, blocker, requests, pkg } = await setup(ctx, (req, res) => {
    if (req.url === "/hold") { release = () => res.end("first"); begin(); } else res.end("stored");
  });
  const held = client.call({ packageId: "reports", capabilityId: "hold" }); void held.catch(() => {}); await holding;
  const stop = new AbortController(), call = daemon.call(key, stop.signal); void call.catch(() => {});
  await expect.poll(() => daemon.health().driverLoad?.queued).toBe(1);
  const entered = vi.spyOn(daemon.receiptStore, "markDispatched"); blocker.exec("BEGIN IMMEDIATE"); release();
  await expect.poll(() => entered.mock.calls.length).toBeGreaterThan(0);
  expect(await client.getReceipt(key)).toMatchObject({ state: "accepted" }); expect(requests).toEqual(["GET /hold"]);
  if (mode === "change") await client.updatePackage(pkg.id, { ...pkg, capabilities: pkg.capabilities.map(c => c.id === "store" ? { ...c, name: "Revised" } : c) });
  if (mode === "cancel") stop.abort();
  blocker.exec("COMMIT"); await held;
  const result = await call;
  if (mode === "complete") {
    expect(result).toMatchObject({ ok: true, receiptState: "completed" }); expect(requests).toEqual(["GET /hold", "POST /save"]);
  } else {
    expect(result).toMatchObject({ ok: false, receiptState: mode === "cancel" ? "cancelled" : "failed" });
    expect(requests).toEqual(["GET /hold"]);
  }
});

it("commits one dispatch transition for independent parallel read steps", async ctx => {
  const { client, daemon, requests, pkg, blocker } = await setup(ctx, undefined, 2);
  const read = (id: string) => ({ ...pkg.capabilities[1], id, binding: { type: "http" as const, method: "GET", urlTemplate: (pkg.capabilities[1].binding as { urlTemplate: string }).urlTemplate + "/" + id } });
  await client.updatePackage(pkg.id, { ...pkg, capabilities: [read("a"), read("b"), { ...pkg.capabilities[1], id: "batch",
    binding: { type: "pipeline", parallel: true, steps: [{ id: "one", capabilityId: "a" }, { id: "two", capabilityId: "b" }] } }] });
  const mark = daemon.receiptStore.markDispatched.bind(daemon.receiptStore); let locked = false, committed = 0;
  vi.spyOn(daemon.receiptStore, "markDispatched").mockImplementation((id, expected) => {
    if (!locked) { blocker.exec("BEGIN IMMEDIATE"); locked = true; }
    mark(id, expected); committed++;
  });
  const pending = client.call({ packageId: "reports", capabilityId: "batch" }); void pending.catch(() => {});
  await expect.poll(() => locked && daemon.health().driverLoad?.active).toBe(2);
  expect(requests).toEqual([]); blocker.exec("COMMIT"); const result = await pending;
  expect(result).toMatchObject({ ok: true, receiptState: "completed" }); expect(committed).toBe(1);
  expect(requests.sort()).toEqual(["GET /hold/a", "GET /hold/b"]);
});

it("shares SQLite probes across a burst and removes only the cancelled requests", async ctx => {
  const { daemon, client, blocker, requests } = await setup(ctx, undefined, 8);
  const attempts = vi.spyOn(daemon.receiptStore, "claim"); blocker.exec("BEGIN IMMEDIATE");
  const stops = Array.from({ length: 24 }, () => new AbortController());
  const calls = stops.map((stop, i) => daemon.call({ ...key, idempotencyKey: "batch-" + i }, stop.signal).catch(error => error));
  await expect.poll(async () => (await client.health())?.receiptWriteLoad?.reservations).toBe(24);
  for (const stop of stops.slice(0, 4)) stop.abort(new Error("withdrawn"));
  await delay(180);
  expect(attempts).toHaveBeenCalledTimes(24);
  expect((await client.health())?.receiptWriteLoad).toEqual({ opens: 0, reservations: 20, dispatches: 0, jobRecords: 0 });
  expect(requests).toEqual([]); blocker.exec("COMMIT");
  const responses = await Promise.all(calls);
  expect(responses.slice(0, 4).map(r => r.message)).toEqual(Array(4).fill("withdrawn"));
  expect(responses.slice(4).every(r => r.ok && r.receiptState === "completed")).toBe(true);
  expect(requests).toHaveLength(20); expect(daemon.receiptStore.getReceiptWriteLoad().reservations).toBe(0);
  expect(await client.getReceipt({ ...key, idempotencyKey: "batch-0" })).toBeUndefined();
});

it("retains independent write deadlines and rejects outstanding waiters when their store closes", async ctx => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-receipt-write-deadlines-")), path = join(stateDir, "receipts.sqlite"), store = new ReceiptStore();
  store.open(path); const blocker = new DatabaseSync(path);
  ctx.onTestFinished(async () => { if (blocker.isTransaction) blocker.exec("ROLLBACK"); blocker.close(); store.close(); await rm(stateDir, { recursive: true, force: true }); });
  vi.useFakeTimers();
  try {
    blocker.exec("BEGIN IMMEDIATE");
    const reserve = (id: string) => store.reserveExecution({ ...key, protocol: "cli", idempotencyKey: id }, false, undefined);
    const older = reserve("older").catch(error => error);
    await vi.advanceTimersByTimeAsync(2400); const newer = reserve("newer");
    await vi.advanceTimersByTimeAsync(610);
    expect((await older).errcode & 255).toBe(5); expect(store.getReceiptWriteLoad().reservations).toBe(1);
    blocker.exec("COMMIT"); await vi.advanceTimersByTimeAsync(60);
    const accepted = await newer; expect(accepted.created).toBe(true); store.finish(accepted.receipt.id, { state: "completed" });
    blocker.exec("BEGIN IMMEDIATE"); const closed = reserve("closed").catch(error => error); store.close();
    expect((await closed).message).toMatch(/closed/); expect(store.getReceiptWriteLoad().reservations).toBe(0);
    blocker.exec("COMMIT"); store.open(path);
    expect(store.get({ ...key, idempotencyKey: "closed" })).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it("keeps cold unkeyed calls durable through an exclusive lock and serves other event-loop work", async ctx => {
  const { daemon, blocker, stateDir, requests } = await setup(ctx);
  await daemon.close(); blocker.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  const local = new DaemonClient({ stateDir }), after = new DaemonClient({ stateDir });
  try {
    const original = local.call({ packageId: "reports", capabilityId: "store" }); void original.catch(() => {});
    await delay(75); expect(requests).toEqual([]);
    blocker.exec("COMMIT"); const result = await original;
    expect(result).toMatchObject({ ok: true, receiptState: "completed" }); await local.close();
    expect(await after.getReceipt(result.receiptId!)).toMatchObject({ state: "completed" });
    expect(requests).toEqual(["POST /save"]);
  } finally { await local.close(); await after.close(); }
});

it("returns a storage error for an expired cold unkeyed call instead of delivering without a durable receipt", async ctx => {
  const { daemon, blocker, stateDir, requests } = await setup(ctx);
  await daemon.close(); blocker.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  const local = new DaemonClient({ stateDir });
  try {
    await expect(local.call({ packageId: "reports", capabilityId: "store" })).rejects.toMatchObject({ status: 503 });
    expect(requests).toEqual([]); blocker.exec("COMMIT"); expect(await local.listReceipts()).toEqual([]);
  } finally { await local.close(); }
}, 8000);

it("shares cold opens, honors individual withdrawal and refuses a replaced database", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-original-receipt-open-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  store.open(path); store.close(); const blocker = new DatabaseSync(path);
  ctx.onTestFinished(async () => { if (blocker.isOpen) blocker.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  blocker.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  const stop = new AbortController(), cancelled = store.openWhenAvailable(path, { signal: stop.signal }).catch(error => error);
  const original = store.openWhenAvailable(path).catch(error => error);
  expect(store.getReceiptWriteLoad().opens).toBe(2); stop.abort(new Error("reader left")); expect((await cancelled).message).toBe("reader left");
  expect(store.getReceiptWriteLoad().opens).toBe(1);
  // Switch files before the next open probe, including on hosts that disallow renaming an open database.
  if (process.platform === "win32") blocker.close();
  renameSync(path, join(dir, "original.sqlite"));
  const replacement = new DatabaseSync(path); replacement.exec("CREATE TABLE other(id INTEGER)"); replacement.close();
  expect(await original).toMatchObject({ status: 503 }); expect(store.getReceiptWriteLoad().opens).toBe(0);
  const read = new DatabaseSync(path, { readOnly: true });
  try { expect(read.prepare("SELECT name FROM sqlite_schema").all().map(row => row.name)).toEqual(["other"]); } finally { read.close(); }
});

it("can shut down a daemon while its initial receipt database is locked and release its discovery reservation", async ctx => {
  const { daemon, stateDir, blocker } = await setup(ctx); await daemon.close();
  blocker.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  const waiting = new EverythingConnectDaemon({ stateDir, port: 0 }), next = new EverythingConnectDaemon({ stateDir, port: 0 });
  try {
    const started = waiting.start().catch(error => error);
    await expect.poll(() => waiting.receiptStore.getReceiptWriteLoad().opens).toBe(1);
    await waiting.close(); expect((await started).message).toMatch(/shutting down/);
    await expect(access(join(stateDir, "daemon.json"))).rejects.toMatchObject({ code: "ENOENT" });
    blocker.exec("COMMIT"); await next.start(); expect(next.health().ok).toBe(true);
  } finally { await waiting.close(); await next.close(); }
});

it("keeps writable MCP tool discovery responsive while its first call waits for durable storage", async ctx => {
  const { daemon, stateDir, blocker, requests } = await setup(ctx); await daemon.close();
  blocker.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  const server = new EverythingConnectControlMcpServer({ stateDir }), agent = new Client({ name: "receipt-admission", version: "1" });
  const [a,b] = InMemoryTransport.createLinkedPair(), cold = new DaemonClient({ stateDir });
  try {
    await server.connect(b); await agent.connect(a);
    expect((await agent.listTools()).tools.some(t => t.name === "ec_call_capability")).toBe(true);
    const call = agent.callTool({ name: "ec_call_capability", arguments: { ...key } });
    await expect.poll(() => server.receiptStore.getReceiptWriteLoad().opens).toBe(2);
    expect((await agent.listTools()).tools.length).toBeGreaterThan(0); expect(requests).toEqual([]);
    blocker.exec("COMMIT"); const reply = await call;
    expect(reply.isError).not.toBe(true);
    const block = Array.isArray(reply.content) && reply.content.find(c => c.type === "text");
    const result = JSON.parse(block.text); expect(result).toMatchObject({ ok: true, receiptState: "completed" });
    await server.close(); expect(await cold.getReceipt(result.receiptId)).toMatchObject({ state: "completed" });
    expect(requests).toEqual(["POST /save"]);
  } finally { await agent.close(); await server.close(); await cold.close(); }
});

it.for(["reservation", "dispatch"])("confirms the idempotency binding in the same transaction as %s before any service write", async (phase, ctx) => {
  const { client, blocker, requests } = await setup(ctx);
  const event = phase === "reservation" ? "AFTER INSERT ON task_receipts" : "AFTER UPDATE OF state ON task_receipts WHEN NEW.state='dispatched'";
  blocker.exec("CREATE TRIGGER alter_binding " + event + " BEGIN UPDATE task_receipts SET idempotency_key=NULL WHERE id=NEW.id; END");
  const call = () => client.call(key);
  if (phase === "reservation") {
    await expect(call()).rejects.toMatchObject({ status: 503 });
    expect(blocker.prepare("SELECT count(*) AS n FROM task_receipts").get()?.n).toBe(0);
  } else {
    expect(await call()).toMatchObject({ ok: false, errorKind: "admission_rejected", receiptState: "failed" });
    expect(await client.getReceipt(key)).toMatchObject({ state: "failed", idempotencyKey: key.idempotencyKey });
  }
  expect(requests).toEqual([]); blocker.exec("DROP TRIGGER alter_binding");
  const saved = await call(); expect(saved.ok).toBe(true);
  expect(await call()).toMatchObject({ ok: true, deduplicated: true, receiptId: saved.receiptId });
  expect(requests).toEqual(["POST /save"]);
});

it("rolls back a rewritten retry link together with key transfer and successor creation", async ctx => {
  const { daemon, blocker } = await setup(ctx), store = daemon.receiptStore, input = { ...key, protocol: "cli" };
  const first = store.claim(input).receipt; store.finish(first.id, { state: "unknown" });
  const second = store.claim(input, false, first.id).receipt; store.finish(second.id, { state: "unknown" });
  blocker.exec("CREATE TRIGGER alter_link AFTER INSERT ON receipt_retries BEGIN UPDATE receipt_retries SET scope='changed' WHERE previous_id=NEW.previous_id; END");
  expect(() => store.claim(input, false, second.id)).toThrow(/record the retry/);
  expect(store.get(key)).toMatchObject({ id: second.id, state: "unknown", retryOf: first.id });
  expect(store.get(second.id)?.retriedBy).toBeUndefined(); expect(store.list()).toHaveLength(2);
});

it("rejects a substituted terminal result and recovers the original response across daemon restart", async ctx => {
  const { daemon, client, stateDir, blocker, requests } = await setup(ctx);
  const cold = new DaemonClient({ stateDir }), next = new EverythingConnectDaemon({ stateDir, port: 0 });
  try {
    blocker.exec(`CREATE TRIGGER replace_body AFTER UPDATE OF state ON task_receipts WHEN NEW.state='completed'
      BEGIN UPDATE task_receipts SET result_json='{"ok":true,"output":"changed"}' WHERE id=NEW.id; END`);
    const rejected = await client.call(key).catch(error => error);
    expect(rejected).toMatchObject({ status: 503, receiptId: expect.any(String) });
    const id = rejected.receiptId;
    const raw = () => blocker.prepare("SELECT state,result_json FROM task_receipts WHERE id=?").get(id);
    expect(raw()).toMatchObject({ state: "dispatched", result_json: null }); expect(requests).toEqual(["POST /save"]);
    await expect(client.call(key)).rejects.toMatchObject({ receiptId: id, status: 409 });
    await daemon.close();
    expect(await cold.getReceipt(id)).toMatchObject({ state: "completed", outcomeSource: "writer-checkpoint" });
    await next.start();
    expect(raw()).toMatchObject({ state: "dispatched", result_json: null });
    expect(await client.call(key)).toMatchObject({ ok: true, deduplicated: true, receiptId: id, output: { saved: true } });
    expect(raw()?.result_json).toBeNull();
    blocker.exec("DROP TRIGGER replace_body");
    expect(await client.recoverReceipt(id)).toMatchObject({ state: "completed" });
    expect(JSON.parse(String(raw()?.result_json)).output).toEqual({ saved: true });
    expect(requests).toEqual(["POST /save"]);
  } finally { await next.close(); await cold.close(); }
});

it.for(["body", "key", "state", "marker", "proof"])("rejects a damaged completed receipt before replay or redelivery (%s)", async (fault, ctx) => {
  const { client, blocker, requests } = await setup(ctx), first = await client.call(key);
  expect(first).toMatchObject({ ok: true, receiptState: "completed" });
  const statements = {
    body: "UPDATE task_receipts SET result_json='{\"ok\":true,\"output\":\"changed\"}' WHERE id=?",
    key: "UPDATE task_receipts SET idempotency_key='other' WHERE id=?",
    state: "UPDATE task_receipts SET state='failed' WHERE id=?",
    marker: "UPDATE task_receipts SET result_seal=NULL WHERE id=?",
    proof: "DELETE FROM receipt_result_proofs WHERE receipt_id=?",
  };
  blocker.prepare(statements[fault as keyof typeof statements]).run(first.receiptId!);
  await expect(client.call(key)).rejects.toMatchObject({ status: 503, receiptId: first.receiptId });
  if (fault === "key") await expect(client.call({ ...key, idempotencyKey: "other" })).rejects.toMatchObject({ status: 503 });
  expect(requests).toEqual(["POST /save"]);
});
