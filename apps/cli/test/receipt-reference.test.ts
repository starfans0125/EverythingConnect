import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "@everything-connect/daemon";

it("hands an exact attempt to another CLI process across restart and refuses a different result", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-ref-")), file = join(dir, "attempt.json");
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url)), exec = promisify(execFile);
  const run = (args: string[], input?: string) => {
    const pending = exec(process.execPath, [cli, ...args], { env: { ...process.env, ECONNECT_HOME: dir }, timeout: 8000 });
    pending.child.stdin?.end(input); return pending;
  };
  const daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 }), client = new DaemonClient({ stateDir: dir }), writer = new ReceiptStore();
  ctx.onTestFinished(async () => { writer.close(); await client.close(); await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  const key = { packageId: "reports", capabilityId: "save", idempotencyKey: "report-1" };
  writer.open(join(dir, "receipts.sqlite"));
  const task = writer.claim({ ...key, protocol: "cli", requestFingerprint: "original" }).receipt;
  await daemon.start();
  const reference = JSON.parse((await run(["receipt-key", key.idempotencyKey, key.packageId, key.capabilityId, "--reference"])).stdout);
  expect(reference).toMatchObject({ format: "ec-receipt-reference/1", receipt: { id: task.id, packageId: key.packageId, requestFingerprint: "original" } });
  expect(reference.receipt).not.toHaveProperty("state");
  expect(await client.getReceipt(reference)).toMatchObject({ state: "accepted" });
  await writeFile(file, JSON.stringify(reference));
  const wait = client.waitForReceipt(reference, { timeoutMs: 4000, includeResult: true });
  void wait.catch(() => {});
  await expect.poll(() => daemon.receiptStore.getHistoryWaitLoad().subscriptions).toBe(1);
  await daemon.close();
  writer.finish(task.id, { state: "completed", cachedResult: { report: "original report" } });
  expect(await wait).toMatchObject({ id: task.id, cachedResult: { report: "original report" } });
  const read = ["receipt-ref", file, "--wait", "1000", "--result", "--json"];
  expect(JSON.parse((await run(read)).stdout)).toMatchObject({ id: task.id, resultEvidence: "verified", cachedResult: { report: "original report" } });
  const wrong = { ...reference, receipt: { ...reference.receipt, requestFingerprint: "from another run" } };
  await expect(run(["receipt-ref", "-", "--result", "--json"], JSON.stringify(wrong))).rejects.toMatchObject({
    stdout: expect.stringContaining('"status": 412'), stderr: expect.not.stringContaining("original report"),
  });
}, 15_000);
