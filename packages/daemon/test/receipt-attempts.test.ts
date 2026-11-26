import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { DaemonClient, ReceiptStore } from "../dist/index.js";

const key = { packageId: "notes", capabilityId: "append", idempotencyKey: "entry-42" };
const input = { ...key, protocol: "cli", requestFingerprint: "same request" };

it.for(["memory", "disk"])("keeps each retry linked to its original job through restart (%s)", async (backend, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-attempt-links-")), path = join(dir, "receipts.sqlite");
  const store = new ReceiptStore(), cold = new DaemonClient({ stateDir: dir });
  ctx.onTestFinished(async () => { store.close(); await cold.close(); await rm(dir, { recursive: true, force: true }); });
  if (backend === "disk") store.open(path);
  const first = store.claim(input).receipt;
  store.markDispatched(first.id);
  const job = { packageId: key.packageId, capabilityId: key.capabilityId, handle: 127, steps: [] };
  store.recordJob(first.id, job); store.finish(first.id, { state: "unknown" });
  expect(store.claim(input)).toMatchObject({ created: false, receipt: { id: first.id } });
  const second = store.claim(input, true).receipt;
  store.finish(second.id, { state: "failed" });
  const third = store.claim(input).receipt;
  store.markDispatched(third.id); store.finish(third.id, { state: "completed", cachedResult: { ok: true } });
  expect(store.get(first.id)).toMatchObject({ retriedBy: second.id, jobs: [job], state: "unknown" });
  expect(store.get(second.id)).toMatchObject({ retryOf: first.id, retriedBy: third.id, state: "failed" });
  expect(store.get(key)).toMatchObject({ id: third.id, retryOf: second.id, state: "completed" });
  expect(store.list().some(row => row.retryOf || row.retriedBy || row.jobs || row.cachedResult)).toBe(false);
  if (backend === "memory") store.open(path);
  store.close();
  expect(await cold.getReceipt(first.id)).toMatchObject({ retriedBy: second.id, jobs: [job] });
  expect(await cold.getReceipt(second.id)).toMatchObject({ retryOf: first.id, retriedBy: third.id });
  expect(await cold.getReceipt(key)).toMatchObject({ id: third.id, retryOf: second.id });
});

it("rolls back the key transfer if SQLite cannot record the relationship", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-attempt-rollback-")), path = join(dir, "receipts.sqlite");
  const store = new ReceiptStore(); store.open(path);
  const db = new DatabaseSync(path);
  ctx.onTestFinished(async () => { db.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const first = store.claim(input).receipt;
  store.finish(first.id, { state: "cancelled" });
  const second = store.claim(input).receipt;
  store.finish(second.id, { state: "unknown" });
  db.exec("CREATE TRIGGER skip_retry BEFORE INSERT ON receipt_retries BEGIN SELECT RAISE(IGNORE); END");
  expect(() => store.claim(input, true)).toThrow(/record the retry/);
  expect(store.list(10)).toHaveLength(2);
  expect(store.get(key)).toMatchObject({ id: second.id, state: "unknown", retryOf: first.id });
  expect(store.get(second.id)).not.toHaveProperty("retriedBy");
  db.exec("DROP TRIGGER skip_retry");
  const third = store.claim(input, true).receipt;
  expect(store.get(second.id)).toMatchObject({ retriedBy: third.id });
});
