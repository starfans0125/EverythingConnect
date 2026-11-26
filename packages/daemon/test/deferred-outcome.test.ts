import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";
import { createServer } from "node:http";

const input = { packageId: "notes", capabilityId: "save", protocol: "cli", requestFingerprint: "same" };
async function fixture(ctx: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "ec-deferred-receipt-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  store.open(path);
  const db = new DatabaseSync(path);
  ctx.onTestFinished(async () => { store.close(); db.close(); await rm(dir, { recursive: true, force: true }); });
  return { store, db, path };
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
