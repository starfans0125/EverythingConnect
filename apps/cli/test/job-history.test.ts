import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "@everything-connect/daemon";

it("finds an unkeyed accepted job by service identifier in the authenticated daemon and the offline CLI", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-cli-job-directory-")), stateDir = join(root, "state"), client = new DaemonClient({ stateDir });
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 }), cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const run = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, [cli, ...args, "--json"], { env: { ...process.env, ECONNECT_HOME: stateDir } })).stdout);
  let calls = 0;
  const service = createServer((req, res) => {
    calls++; if (req.method === "POST") res.writeHead(202, { Location: "/status?signed=fixture-private", "Operation-Id": "A-17" }).end();
    else res.end('{"state":"running"}');
  });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); service.closeAllConnections();
    if (service.listening) await new Promise<void>(r => service.close(() => r())); await rm(root, { recursive: true, force: true }); });
  expect(await run("jobs")).toEqual({ items: [] }); expect(await readdir(root)).toEqual([]);
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r)); const a = service.address(); if (!a || typeof a === "string") throw new Error("Missing service");
  await client.register({ irVersion: "2.0", id: "reports", name: "Reports", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [{ id: "make", name: "Make", description: "", safetyLevel: "mutating", inputSchema: { type: "object" }, evidence: [],
      binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + a.port + "/make", headers: { Authorization: "Bearer example-private" },
        job: { statusUrlHeader: "Location", handleHeader: "Operation-Id", statePointer: "/state", terminalStates: ["done"], maxPolls: 1, pollIntervalMs: 20 } } }] });
  const call = await client.call({ packageId: "reports", capabilityId: "make" }); expect(call.receiptState).toBe("unknown");
  const legacy = new ReceiptStore(); legacy.open(join(stateDir, "receipts.sqlite"));
  const old = legacy.create({ packageId: "reports", capabilityId: "make", protocol: "cli" }); legacy.markDispatched(old.id);
  legacy.recordJob(old.id, { packageId: "reports", capabilityId: "make", steps: [], handle: "old-17" }); legacy.finish(old.id, { state: "unknown" }); legacy.close();
  await daemon.start(); await new Promise<void>(r => service.close(() => r()));
  const unauthenticated = await fetch(daemon.url + "/api/jobs/search", { method: "POST", body: "{}" });
  expect(unauthenticated.status).toBe(401); await unauthenticated.text();
  const online = await client.listJobs({ handle: "A-17" });
  expect(online.items).toMatchObject([{ receiptId: call.receiptId, state: "pending", handle: "A-17" }]);
  expect(JSON.stringify(online)).not.toMatch(/fixture-private|example-private|requestDigest|idempotency/);
  const handlePage = await client.listJobHandles({ handle: "old-17" }); expect(handlePage.items).toMatchObject([{ receiptId: old.id, handle: "old-17" }]);
  expect((await client.listJobs({ handle: "old-17" })).items).toHaveLength(0);
  await daemon.close(); await client.close();
  const cold = await run("jobs", "--package", "reports", "--handle", "A-17"); expect(cold).toEqual(online);
  expect(await run("observe-job", cold.items[0].receiptId, cold.items[0].monitorId, "--recorded-only")).toMatchObject({ state: "pending", source: "recorded" });
  expect(await run("jobs", "--state", "completed")).toEqual({ items: [] }); expect(calls).toBe(2);
  expect(await run("jobs", "--recorded-handles", "--handle", "old-17")).toEqual(handlePage);
  expect(handlePage.items[0]).not.toHaveProperty("monitorId");
  const db = new DatabaseSync(join(stateDir, "receipts.sqlite"));
  try { db.prepare("INSERT INTO receipt_jobs(receipt_id,reference) VALUES(?,?)").run(old.id, "{}"); } finally { db.close(); }
  const failure = await run("receipt", old.id, "--available-jobs").catch(error => error);
  expect(failure.code).toBe(1);
  expect(JSON.parse(failure.stdout)).toMatchObject({ id: old.id, jobs: [{ handle: "old-17" }], jobEvidenceIssues: [{ kind: "handle", ordinal: 2 }] });
}, 10_000);
