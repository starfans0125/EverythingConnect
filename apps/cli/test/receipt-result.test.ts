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
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args, "--json"], { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 16_000 });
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
  const invalid = await run("call-once", "unused", "reports", "create", "--print-join-receipt").catch(error => error);
  expect(invalid.code).toBe(1); expect(invalid.stderr).toContain("--print-join-receipt requires --join"); expect(calls).toBe(0);
  const original = reader.call(key); void original.catch(() => {}); await started;
  const first = (await reader.getReceipt(key))!;
  const unauthenticated = await fetch(daemon.url + "/api/receipts/result", { method: "POST", body: JSON.stringify({ receiptId: first.id }) });
  expect(unauthenticated.status).toBe(401); await unauthenticated.text();
  const short = await run("receipt", first.id, "--result", "--wait", "80").catch(error => error);
  expect(short.code).toBe(1); expect(JSON.parse(short.stdout)).toMatchObject({ status: 408, receiptId: first.id, receiptState: "dispatched" });
  const observed = vi.spyOn(daemon.receiptStore, "get");
  const waiting = run("receipt-key", "one", "reports", "create", "--wait", "8000", "--result"); void waiting.catch(() => {});
  const following = vi.spyOn(daemon.receiptStore, "waitForExecution");
  const joined = run("call-once", "one", "reports", "create", "--join", "8000", "--print-join-receipt"); void joined.catch(() => {});
  let notice = "";
  joined.child.stderr!.on("data", chunk => { notice += String(chunk); });
  await Promise.race([
    expect.poll(() => ({
      requestedResult: observed.mock.calls.some(args => args[2] === true),
      joins: following.mock.calls.length,
      notice: notice.trim(),
    }), { timeout: 6000 }).toEqual({ requestedResult: true, joins: 1,
      notice: JSON.stringify({ receiptId: first.id, receiptState: "dispatched" }) }),
    waiting.then(() => { throw new Error("Receipt reader exited before completion was released"); }),
    joined.then(() => { throw new Error("Joined call exited before completion was released"); }),
  ]);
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
}, 30_000);

it("explicitly retains independent CLI outputs and returns the actual oversized output with an unsuccessful archive status", async ctx => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-cli-save-result-")), client = new DaemonClient({ stateDir });
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url)), options = { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 8000, maxBuffer: 4 * 1024 * 1024 };
  const run = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, [cli, ...args, "--json"], options)).stdout);
  let large = false, posts = 0;
  const service = createServer((_req, res) => { posts++; res.end(large ? "x".repeat(550000) : JSON.stringify({ report: posts })); });
  ctx.onTestFinished(async () => {
    await client.close();
    service.closeAllConnections();
    await new Promise<void>(r => service.close(() => r()));
    // Windows can briefly hold the receipt DB open as the CLI exits.
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r)); const a = service.address(); if (!a || typeof a === "string") throw new Error("Missing report service");
  await client.register({ irVersion: "2.0", id: "reports", name: "Reports", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{ id: "create", name: "Create", description: "", inputSchema: { type: "object" },
      safetyLevel: "mutating", evidence: [], binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + a.port + "/create" } }] });
  const first = await run("call", "reports", "create", "--retain-result");
  expect(first).toMatchObject({ resultRetained: true, ok: true, output: { report: 1 } });
  expect(await run("receipt", first.receiptId, "--result")).toMatchObject({ resultEvidence: "verified", cachedResult: { output: { report: 1 } } });
  large = true; const failure = await run("call", "reports", "create", "--retain-result").catch(error => error);
  expect(failure.code).toBe(1);
  const second = JSON.parse(failure.stdout);
  expect(second).toMatchObject({ ok: true, resultRetained: false, receiptState: "completed" }); expect(second.output.length).toBe(550000);
  expect(second.receiptId).not.toBe(first.receiptId); expect(posts).toBe(2);
}, 30_000); // Three sequential CLI processes, each with an 8 s deadline.
