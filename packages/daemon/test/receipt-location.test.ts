import { createServer, type RequestListener } from "node:http";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient } from "../dist/index.js";

const target = { packageId: "reports", capabilityId: "save" };

async function fixture(ctx: TestContext, handle: RequestListener = (_req, res) => res.end("saved"), persistLocalAudit = false) {
  const root = await mkdtemp(join(tmpdir(), "ec-receipt-location-"));
  const state = join(root, "current"), other = join(root, "ready"), archive = join(root, "previous");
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
  const swap = async () => { await rename(state, archive); await rename(other, state); };
  return { writer, state, archive, open, swap, prepared, writes: () => writes };
}

it("refuses stale replay and new dispatch after replacing a direct client's receipt directory", async ctx => {
  const { writer, state, archive, open, swap, prepared, writes } = await fixture(ctx);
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
