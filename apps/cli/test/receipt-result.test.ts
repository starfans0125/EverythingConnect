import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";

it("waits for an original keyed call through the CLI and reads its verified output again with the daemon and service offline", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-cli-receipt-result-")), stateDir = join(root, "state");
  const reader = new DaemonClient({ stateDir }), daemon = new EverythingConnectDaemon({ stateDir, port: 0 });
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args, "--json"], { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 8000 });
  let calls = 0, entered!: () => void, complete: (() => void) | undefined;
  const started = new Promise<void>(r => { entered = r; });
  const service = createServer((_req, res) => { calls++; complete = () => res.end('{"pages":0}'); entered(); });
  ctx.onTestFinished(async () => { complete?.(); await reader.close(); await daemon.close(); service.closeAllConnections();
    if (service.listening) await new Promise<void>(r => service.close(() => r())); await rm(root, { recursive: true, force: true }); });
  const absent = await run("receipt", "missing", "--result").catch(error => error);
  expect(absent.code).toBe(1); expect(JSON.parse(absent.stdout)).toMatchObject({ ok: false, status: 404 }); expect(await readdir(root)).toEqual([]);
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r)); const addr = service.address(); if (!addr || typeof addr === "string") throw new Error("Missing service");
  await daemon.start(); await reader.register({ irVersion: "2.0", id: "reports", name: "Reports", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{ id: "create", name: "Create", description: "", inputSchema: { type: "object" },
      safetyLevel: "mutating", evidence: [], binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + addr.port + "/create" } }] });
  const key = { packageId: "reports", capabilityId: "create", idempotencyKey: "one" };
  const original = reader.call(key); void original.catch(() => {}); await started;
  const first = (await reader.getReceipt(key))!;
  const unauthenticated = await fetch(daemon.url + "/api/receipts/result", { method: "POST", body: JSON.stringify({ receiptId: first.id }) });
  expect(unauthenticated.status).toBe(401); await unauthenticated.text();
  const short = await run("receipt", first.id, "--result", "--wait", "80").catch(error => error);
  expect(short.code).toBe(1); expect(JSON.parse(short.stdout)).toMatchObject({ status: 408, receiptId: first.id, receiptState: "dispatched" });
  const observed = vi.spyOn(daemon.receiptStore, "get");
  const waiting = run("receipt-key", "one", "reports", "create", "--wait", "3000", "--result"); void waiting.catch(() => {});
  const following = vi.spyOn(daemon.receiptStore, "waitForExecution");
  const joined = run("call-once", "one", "reports", "create", "--join", "3000"); void joined.catch(() => {});
  await expect.poll(() => observed.mock.calls.some(args => args[2] === true)).toBe(true);
  await expect.poll(() => following.mock.calls.length).toBe(1);
  complete!(); expect((await original).receiptId).toBe(first.id);
  expect(JSON.parse((await joined).stdout)).toMatchObject({ ok: true, receiptId: first.id, joined: true, deduplicated: true, output: { pages: 0 } });
  expect(JSON.parse((await waiting).stdout)).toMatchObject({ id: first.id, resultAvailable: true, resultEvidence: "verified", cachedResult: { ok: true, output: { pages: 0 } } });
  await daemon.close(); service.closeAllConnections(); await new Promise<void>(r => service.close(() => r()));
  expect(JSON.parse((await run("receipt", first.id)).stdout)).not.toHaveProperty("cachedResult");
  const cold = JSON.parse((await run("receipt", first.id, "--result")).stdout);
  expect(cold.resultEvidence).toBe("verified"); expect(cold.cachedResult.output).toEqual({ pages: 0 });
  const db = new DatabaseSync(join(stateDir, "receipts.sqlite")); try { db.prepare("UPDATE task_receipts SET result_json='false' WHERE id=?").run(first.id); } finally { db.close(); }
  const damaged = await run("receipt", first.id, "--result").catch(error => error);
  expect(damaged.code).toBe(1); expect(JSON.parse(damaged.stdout)).toMatchObject({ ok: false, status: 503, receiptId: first.id }); expect(calls).toBe(1);
}, 12_000);
