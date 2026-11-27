import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../dist/index.js";
import { readCallReceiptStream } from "../src/call-receipt.js";

const request = { packageId: "reports", capabilityId: "save", args: { title: "交接报告" }, retainResult: true };

async function setup(ctx: TestContext, online: boolean) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-call-admission-"));
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 }), client = new DaemonClient({ stateDir }), reader = new DaemonClient({ stateDir });
  let count = 0, finish!: () => void, enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const service = createServer((req, res) => { req.resume(); count++; finish = () => res.end("original report"); enter(); });
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r));
  ctx.onTestFinished(async () => { service.closeAllConnections(); await client.close(); await reader.close(); await daemon.close();
    await new Promise<void>(r => service.close(() => r())); await rm(stateDir, { recursive: true, force: true }); });
  const addr = service.address(); if (!addr || typeof addr === "string") throw new Error("Missing report service");
  if (online) await daemon.start();
  await client.register({ irVersion: "2.0", id: "reports", name: "Reports", description: "", version: "1", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{ id: "save", name: "Save report", description: "",
      safetyLevel: "mutating", evidence: [], inputSchema: { type: "object" }, binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + addr.port + "/reports" } }] });
  return { stateDir, client, reader, daemon, entered, finish: () => finish(), count: () => count };
}

it.for([true, false])("hands off an unkeyed foreground call after durable admission (daemon %s)", async (online, ctx) => {
  const { client, reader, entered, finish, count } = await setup(ctx, online);
  const attempt = client.callWithReceipt(request), reference = (await attempt.receipt)!;
  expect(reference.receipt).toMatchObject({ packageId: request.packageId, capabilityId: request.capabilityId, requestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(JSON.stringify(reference)).not.toContain(request.args.title);
  await entered;
  expect(await reader.getReceipt(reference)).toMatchObject({ id: reference.receipt.id, state: "dispatched" });
  const copy = structuredClone(reference); reference.receipt.id = "edited by caller";
  finish(); const result = await attempt.result;
  expect(result).toMatchObject({ ok: true, receiptId: copy.receipt.id, resultRetained: true, output: "original report" });
  expect(await reader.getReceipt(copy, { includeResult: true })).toMatchObject({ id: result.receiptId, resultEvidence: "verified", cachedResult: { auditId: result.auditId } });
  expect(count()).toBe(1);
});

it("recovers by the original reference after shutdown with one external write", async ctx => {
  const { client, reader, daemon, entered, count } = await setup(ctx, true);
  const attempt = client.callWithReceipt(request), saved = attempt.result.catch(error => error);
  await entered; const reference = (await attempt.receipt)!; await daemon.close();
  expect(await saved).toMatchObject({ receiptId: reference.receipt.id });
  expect(await reader.waitForReceipt(reference, { timeoutMs: 1000 })).toMatchObject({ id: reference.receipt.id, state: "unknown" });
  expect(count()).toBe(1);
});

it("publishes only the matching keyed attempt and keeps a cancelled join independent", async ctx => {
  const { client, entered, finish, count } = await setup(ctx, true);
  const body = { ...request, idempotencyKey: "report" }, original = client.callWithReceipt(body);
  await entered; const reference = await original.receipt;
  const stop = new AbortController(), joined = client.callWithReceipt({ ...body, joinWaitMs: 2000 }, stop.signal);
  expect(await joined.receipt).toEqual(reference);
  stop.abort(new Error("observer left")); await expect(joined.result).rejects.toThrow("observer left");
  const mismatch = client.callWithReceipt({ ...body, args: { different: true } });
  expect(await mismatch.receipt).toBeUndefined(); await expect(mismatch.result).rejects.toMatchObject({ status: 409 });
  finish(); await expect(original.result).resolves.toMatchObject({ ok: true });
  const replay = client.callWithReceipt(body);
  expect(await replay.receipt).toEqual(reference); expect(await replay.result).toMatchObject({ deduplicated: true, receiptId: reference!.receipt.id });
  expect(count()).toBe(1);
});

it("decodes split Unicode frames and rejects a wrong request tag or another result ID", async () => {
  const id = "780da9aa-9dd8-42b2-91ef-2ebf0b5143a1", body = { ...request, packageId: "报告" };
  const reference = { format: "ec-receipt-reference/1", receipt: { id: "receipt", packageId: body.packageId, capabilityId: body.capabilityId,
    dryRun: false, protocol: "http", createdAt: "2026-11-20T00:00:00.000Z", requestFingerprint: "a".repeat(64) } };
  const admission = { format: "ec-call-admission/1", requestId: id, source: "created", reference };
  const result = { ok: true, output: "已保存", receiptId: reference.receipt.id, receiptState: "completed" };
  async function* frame(...values: unknown[]) { for (const byte of Buffer.from(values.map(v => JSON.stringify(v) + "\n").join(""))) yield Uint8Array.of(byte); }
  const seen: unknown[] = [], take = (v: unknown) => { seen.push(v); };
  await expect(readCallReceiptStream(frame(admission, result), id, body, take)).resolves.toEqual(result);
  await expect(readCallReceiptStream(frame({ ...admission, requestId: "other" }, result), id, body, take)).rejects.toMatchObject({ status: 502 });
  await expect(readCallReceiptStream(frame(admission, { ...result, receiptId: "other" }), id, body, take)).rejects.toMatchObject({ status: 502, receiptId: "receipt" });
  await expect(readCallReceiptStream(frame(admission), id, body, take)).rejects.toMatchObject({ status: 502, receiptId: "receipt" });
  expect(seen).toHaveLength(3);
});
