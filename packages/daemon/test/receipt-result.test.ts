import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ReceiptStore } from "../dist/index.js";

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
