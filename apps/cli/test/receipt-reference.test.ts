import { execFile } from "node:child_process";
import { createServer } from "node:http";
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

it("prints an unkeyed reference before completion and keeps it usable after losing the original HTTP connection", async ctx => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-cli-admitted-")), env = { ...process.env, ECONNECT_HOME: stateDir };
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 }), client = new DaemonClient({ stateDir });
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url)), exec = promisify(execFile);
  let entered!: () => void, writes = 0;
  const dispatched = new Promise<void>(r => { entered = r; }), service = createServer(req => { req.resume(); writes++; entered(); });
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r));
  ctx.onTestFinished(async () => { service.closeAllConnections(); await client.close(); await daemon.close();
    await new Promise<void>(r => service.close(() => r())); await rm(stateDir, { recursive: true, force: true }); });
  const addr = service.address(); if (!addr || typeof addr === "string") throw new Error("Missing report service");
  await daemon.start();
  await client.register({ irVersion: "2.0", id: "reports", name: "Reports", description: "", version: "1", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{ id: "save", name: "Save", description: "", safetyLevel: "mutating",
      inputSchema: { type: "object" }, evidence: [], binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + addr.port + "/report" } }] });
  const call = exec(process.execPath, [cli, "call", "reports", "save", "--print-receipt-ref", "--retain-result", "--json"], { env, timeout: 8000 });
  const ended = call.catch(error => error as { stdout: string; stderr: string });
  let lines = "";
  call.child.stderr!.on("data", text => { lines += text; });
  await dispatched; await expect.poll(() => lines.endsWith("\n")).toBe(true);
  const reference = JSON.parse(lines);
  expect(await client.getReceipt(reference)).toMatchObject({ state: "dispatched" });
  await daemon.close(); const finished = await ended;
  expect(JSON.parse(finished.stderr)).toEqual(reference); expect(JSON.parse(finished.stdout).receiptId).toBe(reference.receipt.id);
  const follow = exec(process.execPath, [cli, "receipt-ref", "-", "--json"], { env, timeout: 6000 });
  follow.child.stdin!.end(finished.stderr);
  expect(JSON.parse((await follow).stdout)).toMatchObject({ id: reference.receipt.id, state: "unknown" });
  expect(writes).toBe(1);
}, 15_000);
