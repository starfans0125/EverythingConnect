import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient } from "../dist/index.js";

it("waits for another process to record a POST monitor, independently of cancellation and with no extra service requests", async ctx => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-local-job-wait-")), reader = new DaemonClient({ stateDir });
  const methods: string[] = [];
  let arrived!: () => void, submit!: () => void, accept!: () => void, finish: (() => void) | undefined;
  const polling = new Promise<void>(resolve => { arrived = resolve; }), submitted = new Promise<void>(resolve => { submit = resolve; });
  const service = createServer((req, res) => {
    methods.push(req.method + " " + req.url);
    if (req.url === "/submit") { accept = () => res.writeHead(202).end('{"id":"j7"}'); submit(); }
    else { finish = () => res.end('{"phase":"done","result":{"pages":3}}'); arrived(); }
  });
  ctx.onTestFinished(async () => {
    finish?.(); await reader.close(); service.closeAllConnections();
    await new Promise<void>(resolve => service.close(() => resolve())); await rm(stateDir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
  const addr = service.address(); if (!addr || typeof addr === "string") throw new Error("Missing job fixture");
  const origin = "http://127.0.0.1:" + addr.port;
  await reader.register({ irVersion: "2.0", id: "reports", name: "Reports", description: "", version: "1", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{ id: "make", name: "Make", description: "",
      safetyLevel: "mutating", inputSchema: { type: "object" }, evidence: [], binding: { type: "http", method: "POST", urlTemplate: origin + "/submit",
        job: { method: "POST", handlePointer: "/id", statusUrlTemplate: origin + "/status/{{handle}}", statePointer: "/phase",
          terminalStates: ["done"], resultPointer: "/result", pollIntervalMs: 20 } } }] });
  const cli = fileURLToPath(new URL("../../../apps/cli/dist/index.js", import.meta.url));
  const writer = promisify(execFile)(process.execPath, [cli, "call-once", "once", "reports", "make", "--json"],
    { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 8000 });
  await Promise.race([submitted, writer.then(() => { throw new Error("Writer stopped before submitting"); })]);
  const r = await reader.getReceipt({ packageId: "reports", capabilityId: "make", idempotencyKey: "once" });
  expect(r).toMatchObject({ state: "dispatched" }); expect(r?.jobMonitors).toBeUndefined();
  const request = { receiptId: r!.id, recordedOnly: true, waitMs: 2000 };
  await expect(reader.observeJob({ ...request, waitMs: 60 })).rejects.toMatchObject({ status: 408, receiptId: r!.id, receiptState: "dispatched" });
  const stop = new AbortController();
  const cancelled = reader.observeJob(request, stop.signal).catch(error => error);
  const first = reader.observeJob(request), second = reader.observeJob({ ...request, includeOutput: false });
  const accepted = reader.observeJob({ receiptId: r!.id, until: "accepted", waitMs: 1500 });
  accept(); await polling;
  const monitor = (await reader.getReceipt(r!.id))!.jobMonitors![0];
  expect(monitor.method).toBe("POST");
  expect(await accepted).toMatchObject({ receiptId: r!.id, monitorId: monitor.id, state: "accepted", source: "recorded" });
  await expect(reader.observeJob({ receiptId: r!.id, until: "accepted", refresh: true })).rejects.toMatchObject({ status: 400 });
  expect(await reader.observeJob({ ...request, waitMs: 65 })).toMatchObject({ state: "accepted", source: "recorded", waitExpired: true });
  stop.abort(); expect((await cancelled).name).toBe("AbortError");
  await expect(reader.observeJob({ ...request, save: true })).rejects.toMatchObject({ status: 400 });
  finish!();
  expect(JSON.parse((await writer).stdout)).toMatchObject({ ok: true, output: { pages: 3 } });
  expect(await first).toMatchObject({ state: "completed", source: "recorded", output: { pages: 3 }, monitorId: monitor.id });
  const summary = await second;
  expect(summary).toMatchObject({ state: "completed", source: "recorded", outputAvailable: true }); expect(summary).not.toHaveProperty("output");
  expect(methods).toEqual(["POST /submit", "POST /status/j7"]);
}, 10000);
