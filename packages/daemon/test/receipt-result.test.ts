import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { DaemonClient, ReceiptStore } from "../dist/index.js";

const input = { packageId: "report", capabilityId: "read", protocol: "cli" };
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
  await rename(path, join(dir, "unavailable-directory"));
  expect(await local.listReceipts()).toMatchObject([{ id, receiptStorage: "session" }]); expect(await cold.getReceipt(id)).toBeUndefined();
  const persisted = await local.call({ ...body, idempotencyKey: "durable" }); expect(persisted.ok).toBe(true); expect(persisted.receiptStorage).toBeUndefined();
  const adopted = await cold.getReceipt(id); expect(adopted).toMatchObject({ state: "completed" }); expect(adopted).not.toHaveProperty("receiptStorage");
  expect(calls).toBe(2);
});
