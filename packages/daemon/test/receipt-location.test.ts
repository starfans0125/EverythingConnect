import { createServer, type RequestListener } from "node:http";
import { mkdir, mkdtemp, rename, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, type TestContext } from "vitest";
import { callCapability, DaemonClient, receiptReference, ReceiptStore, SafetyGuard } from "../dist/index.js";
import { DriverDispatcher } from "@everything-connect/drivers";

const target = { packageId: "reports", capabilityId: "save" };

async function fixture(ctx: TestContext, handle: RequestListener = (_req, res) => res.end("saved"), persistLocalAudit = false, redirectParent = process.platform === "win32") {
  const root = await mkdtemp(join(tmpdir(), "ec-receipt-location-"));
  const current = join(root, "current"), ready = join(root, "ready"), previous = join(root, "previous");
  const state = join(current, "state"), other = join(ready, "state"), archive = join(previous, "state");
  if (redirectParent) {
    // Windows locks open database files. Switch the parent junction while both physical stores remain usable.
    await mkdir(previous);
    await symlink(previous, current, "junction");
  }
  const clients: DaemonClient[] = [];
  function open(stateDir: string) { const c = new DaemonClient({ stateDir, persistLocalAudit }); clients.push(c); return c; }
  let writes = 0;
  const service = createServer((req, res) => { writes++; handle(req, res); });
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r));
  ctx.onTestFinished(async () => {
    service.closeAllConnections(); await Promise.allSettled(clients.map(c => c.close())); await new Promise<void>(r => service.close(() => r()));
    await rm(root, { recursive: true, force: true });
  });
  const address = service.address(); if (!address || typeof address === "string") throw new Error("Missing report service");
  const pkg = { irVersion: "2.0", id: "reports", name: "Reports", description: "", version: "1", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [{ id: "save", name: "Save", description: "",
      inputSchema: { type: "object" }, evidence: [], safetyLevel: "mutating", binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + address.port + "/save" } }] };
  const writer = open(state), replacement = open(other);
  await writer.register(pkg); await replacement.register(pkg);
  const prepared = await replacement.call({ ...target, idempotencyKey: "prepared" }); await replacement.close();
  const swap = async () => {
    if (redirectParent) {
      await unlink(current);
      await symlink(ready, current, "junction");
    } else {
      await rename(current, previous);
      await rename(ready, current);
    }
  };
  return { writer, state, archive, open, swap, prepared, writes: () => writes };
}

it.for(process.platform === "win32" ? [true] : [false, true])("refuses stale replay and new dispatch after replacing a receipt directory (redirect parent %s)", async (redirect, ctx) => {
  const { writer, state, archive, open, swap, prepared, writes } = await fixture(ctx, undefined, false, redirect);
  const previous = await writer.call({ ...target, idempotencyKey: "previous" });
  await swap();
  for (const call of [{ ...target, idempotencyKey: "previous" }, { ...target, idempotencyKey: "fresh" }, target, { ...target, retainResult: true }]) {
    await expect(writer.call(call)).rejects.toMatchObject({ status: 503 });
  }
  expect(writes()).toBe(2);
  const now = open(state), old = open(archive);
  expect(await now.getReceipt(prepared.receiptId!)).toMatchObject({ state: "completed" });
  expect(await old.getReceipt(previous.receiptId!)).toMatchObject({ state: "completed" });
  const saved = await now.call({ ...target, idempotencyKey: "fresh" }); expect(saved.receiptState).toBe("completed");
  await writer.close();
  expect(await now.getReceipt(saved.receiptId!)).toMatchObject({ state: "completed" });
  expect(await old.getReceipt(saved.receiptId!)).toBeUndefined(); expect(writes()).toBe(3);
});

it.for([false, true])("reports the original receipt when the directory moves after dispatch (persistent audit %s)", async (audit, ctx) => {
  let hold = false, entered!: () => void, finish!: () => void;
  const dispatched = new Promise<void>(resolve => { entered = resolve; });
  const { writer, state, archive, open, swap, writes } = await fixture(ctx, (_req, res) => {
    if (hold) { finish = () => res.end("original report"); entered(); } else res.end("prepared");
  }, audit);
  hold = true;
  const completion = writer.call({ ...target, idempotencyKey: "in-flight" }).catch(error => error);
  await dispatched; await swap(); finish();
  const result = await completion;
  expect(result).toMatchObject({ receiptState: "completed", receiptStoreUnavailable: true });
  if (audit) expect(result).toMatchObject({ status: 503, auditId: expect.any(String) });
  else expect(result).toMatchObject({ ok: true, output: "original report" });
  expect(await open(state).getReceipt(result.receiptId)).toBeUndefined();
  expect(await open(archive).getReceipt(result.receiptId, { includeResult: true })).toMatchObject({
    state: "completed", resultEvidence: "verified", cachedResult: { ok: true, output: "original report", auditId: result.auditId },
  });
  expect(writes()).toBe(2);
});

it("stops a queued write before dispatch and preserves its failed original reservation", async ctx => {
  const { writer, state, archive, open, swap, writes } = await fixture(ctx);
  const receipts = new ReceiptStore(), guard = new SafetyGuard(), dispatcher = new DriverDispatcher();
  receipts.open(join(state, "receipts.sqlite"));
  let enter!: () => void, resume!: () => void;
  const pending = new Promise<void>(r => { enter = r; }), release = new Promise<void>(r => { resume = r; });
  try {
    const result = callCapability(writer.registry, dispatcher, guard, { ...target, idempotencyKey: "queued" }, {
      beforeDriverStart: async () => { enter(); await release; },
    }, receipts);
    void result.catch(() => {});
    await pending; await swap(); resume();
    const call = await result;
    expect(call).toMatchObject({ ok: false, receiptState: "failed", receiptStoreUnavailable: true });
    expect(await open(archive).getReceipt(call.receiptId!)).toMatchObject({ state: "failed" });
    expect(await open(state).getReceipt(call.receiptId!)).toBeUndefined(); expect(writes()).toBe(1);
  } finally { resume(); await guard.close(); await dispatcher.close(); receipts.close(); }
});

it("fences held history reads, pending waits and targeted recovery to their opened file", async ctx => {
  const { writer, state, archive, open, swap, writes } = await fixture(ctx);
  const receipts = new ReceiptStore(); receipts.open(join(state, "receipts.sqlite"));
  try {
    const done = await writer.call({ ...target, idempotencyKey: "done" });
    const waiting = receipts.claim({ ...target, protocol: "cli", idempotencyKey: "waiting" }).receipt;
    const watch = receipts.waitForHistory(waiting.id, 3000, AbortSignal.any([])).catch(error => error);
    await expect.poll(() => receipts.getHistoryWaitLoad().subscriptions).toBe(1); await swap();
    for (const read of [() => receipts.get(done.receiptId!, false, true), () => receipts.list(), () => receipts.recoverReceipt(done.receiptId!),
      () => receipts.findByIdempotencyKey(target.packageId, target.capabilityId, "done"), () => receipts.pageJobs(), () => receipts.pageJobHandles()]) {
      expect(read).toThrowError(expect.objectContaining({ status: 503 }));
    }
    expect(await watch).toMatchObject({ status: 503 });
    expect(await open(archive).getReceipt(done.receiptId!, { includeResult: true })).toMatchObject({ cachedResult: { output: "saved" } });
    expect(writes()).toBe(2);
  } finally { receipts.close(); }
});

it("follows the previous failed attempt through a reviewed retry only for its actual released key", async ctx => {
  const { state, open } = await fixture(ctx), store = new ReceiptStore(), client = open(state);
  store.open(join(state, "receipts.sqlite"));
  try {
    const input = { ...target, protocol: "cli", idempotencyKey: "retry-example", requestFingerprint: "one" };
    const original = store.claim(input).receipt, reference = receiptReference(original);
    store.finish(original.id, { state: "failed", error: "report unavailable" });
    const next = store.claim(input, false, original.id).receipt; store.finish(next.id, { state: "completed", cachedResult: "later" });
    expect(await client.getReceipt(reference, { includeResult: true })).toMatchObject({ id: original.id, state: "failed", resultAvailable: false, retriedBy: next.id });
    await expect(client.getReceipt({ ...reference, receipt: { ...reference.receipt, idempotencyKey: "other" } }, { includeResult: true }))
      .rejects.toMatchObject({ status: 412, receiptId: original.id });
  } finally { store.close(); }
});

it("keeps cold reads responsive through an exclusive lock and cancels only one observer", async ctx => {
  const { writer, state, open } = await fixture(ctx);
  const saved = await writer.call({ ...target, retainResult: true }), ref = receiptReference((await writer.getReceipt(saved.receiptId!))!);
  await writer.close();
  const reader = open(state), lock = new DatabaseSync(join(state, "receipts.sqlite")), stop = new AbortController();
  try {
    lock.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
    const start = performance.now(), selected = reader.getReceipt(ref, { includeResult: true }), listed = reader.listReceipts(10);
    const left = reader.getReceipt(ref, stop.signal).catch(e => e);
    void selected.catch(() => {}); void listed.catch(() => {});
    await delay(75); expect(performance.now() - start).toBeLessThan(1200);
    stop.abort(new Error("observer left")); expect((await left).message).toBe("observer left");
    lock.exec("ROLLBACK");
    expect(await selected).toMatchObject({ id: ref.receipt.id, cachedResult: { output: "saved" } });
    expect(await listed).toMatchObject([{ id: ref.receipt.id }]);
    const remote = new DaemonClient({ stateDir: state, fallback: false });
    try { await expect(remote.waitForReceipt(ref, { timeoutMs: 130 })).rejects.toMatchObject({ status: 503, receiptId: ref.receipt.id }); }
    finally { await remote.close(); }
  } finally { if (lock.isTransaction) lock.exec("ROLLBACK"); lock.close(); }
});

it("rejects a substitute instead of following it after a cold read has started waiting for the original file", async ctx => {
  const { writer, state, open, swap } = await fixture(ctx);
  const first = await writer.call({ ...target, idempotencyKey: "original" }); await writer.close();
  const lock = new DatabaseSync(join(state, "receipts.sqlite"));
  try {
    lock.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
    const waiting = open(state).getReceipt(first.receiptId!).catch(e => e);
    await delay(65); await swap(); lock.exec("ROLLBACK");
    expect(await waiting).toMatchObject({ status: 503 });
  } finally { if (lock.isTransaction) lock.exec("ROLLBACK"); lock.close(); }
});
