import { createServer, type RequestListener } from "node:http";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../dist/index.js";

async function service(ctx: TestContext, handle: RequestListener) {
  const s = createServer(handle);
  await new Promise<void>(resolve => s.listen(0, "127.0.0.1", resolve));
  ctx.onTestFinished(async () => { s.closeAllConnections(); await new Promise<void>(resolve => s.close(() => resolve())); });
  const addr = s.address(); if (!addr || typeof addr === "string") throw new Error("Missing fixture port");
  return "http://127.0.0.1:" + addr.port;
}
const cap = { name: "Report", description: "", safetyLevel: "mutating", inputSchema: { type: "object" }, evidence: [] };
const base = { irVersion: "2.0", id: "reports", name: "Reports", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
  exposedProtocols: { cli: true, mcp: true, acp: false } };
const receiptKey = { packageId: base.id, capabilityId: "report", idempotencyKey: "create-once" };

it.for([false,true])("observes an accepted pipeline job after a client restart without continuing its remaining steps (daemon %s)", { timeout: 15_000 }, async (online, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-observe-service-")), writer = new DaemonClient({ stateDir: root }), reader = new DaemonClient({ stateDir: root, fallback: !online });
  const daemon = online ? new EverythingConnectDaemon({ stateDir: root, port: 0 }) : undefined;
  ctx.onTestFinished(async () => { await reader.close(); await writer.close(); await daemon?.close(); await rm(root, { recursive: true, force: true }); });
  let submits = 0, tail = 0, reads = 0, waiting!: () => void, available = false;
  const started = new Promise<void>(r => { waiting = r; });
  const origin = await service(ctx, (req,res) => {
    if (req.url === "/new") { submits++; res.writeHead(202).end('{"id":"original","state":"queued"}'); }
    else if (req.url === "/tail") { tail++; res.end("unexpected"); }
    else { reads++; expect(req.method).toBe("GET"); expect(req.url).toBe("/status/original"); waiting();
      if (available) res.end('{"state":"done","result":{"saved":17}}'); }
  });
  const leaf = { ...cap, id: "start", binding: { type: "http", method: "POST", urlTemplate: origin + "/new",
    job: { handlePointer: "/id", statusUrlTemplate: origin + "/status/{{handle}}", statePointer: "/state", terminalStates: ["done"], resultPointer: "/result", pollIntervalMs: 20 } } };
  const registered = await writer.register({ ...base, capabilities: [leaf, { ...cap, id: "tail", binding: { type: "http", method: "POST", urlTemplate: origin+"/tail" } },
    { ...cap, id: "report", binding: { type: "pipeline", steps: [{ id: "create", capabilityId: "start" }, { id: "publish", capabilityId: "tail" }] } }] });
  const stop = new AbortController(), call = writer.call(receiptKey, stop.signal).catch(error => error);
  await started; stop.abort(); await call; await writer.close(); available = true; await daemon?.start();
  const original = await reader.getReceipt(receiptKey);
  expect(original).toMatchObject({ state: "unknown", jobMonitors: [{ steps: ["create"], handle: "original", method: "GET" }] });
  const id = original!.id, job = original!.jobMonitors![0].id;
  if (daemon) {
    const unauthorized = await fetch(daemon.url+"/api/jobs/observe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ receiptId: id }) });
    expect(unauthorized.status).toBe(401); await unauthorized.text();
  }
  expect(await reader.observeJob({ receiptId: id, recordedOnly: true })).toMatchObject({ state: "accepted", source: "recorded" });
  expect(reads).toBe(1);
  const live = await reader.observeJob({ receiptId: id, monitorId: job, save: true, waitMs: 1000 });
  expect(live).toMatchObject({ receiptId: id, monitorId: job, source: "service", state: "completed", steps: ["create"], output: { saved: 17 }, saved: true });
  expect(await reader.getReceipt(id)).toMatchObject({ state: "unknown", jobMonitors: [{ observation: { state: "completed", outputAvailable: true } }] });
  await reader.updatePackage(base.id, { ...registered, capabilities: registered.capabilities.map(c => c.id === "tail" ? { ...c, name: "Changed subsequent step" } : c) });
  expect(await reader.observeJob({ receiptId: id })).toMatchObject({ state: "completed", source: "recorded", output: { saved: 17 } });
  await expect(reader.observeJob({ receiptId: id, refresh: true })).rejects.toMatchObject({ status: 412 });
  expect(await reader.observeJob({ receiptId: id, recordedOnly: true, includeOutput: false })).not.toHaveProperty("output");
  expect([submits, reads, tail]).toEqual([1,2,0]);
});

it("honors the service delay across restart and bounds waits and cancellation without sending another status or submit", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-observe-delay-")), client = new DaemonClient({ stateDir: root });
  ctx.onTestFinished(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  let submits = 0, gets = 0;
  const origin = await service(ctx, (req,res) => {
    if (req.method === "POST") { submits++; res.writeHead(202).end('{"id":0}'); }
    else { gets++; res.writeHead(202, { "Retry-After": "60" }).end('{"state":"active"}'); }
  });
  await client.register({ ...base, capabilities: [{ ...cap, id: "report", binding: { type: "http", method: "POST", urlTemplate: origin + "/new",
    job: { handlePointer: "/id", statusUrlTemplate: origin + "/status/{{jobId}}", statePointer: "/state", terminalStates: ["done"], maxPolls: 1, pollIntervalMs: 20 } } }] });
  const result = await client.call(receiptKey); expect(result.receiptState).toBe("unknown"); const receiptId = result.receiptId!;
  expect(await client.observeJob({ receiptId, recordedOnly: true })).toMatchObject({ state: "pending", source: "recorded" });
  expect(await client.observeJob({ receiptId })).toMatchObject({ state: "deferred", source: "schedule" });
  expect(await client.observeJob({ receiptId, waitMs: 80 })).toMatchObject({ state: "deferred", waitExpired: true });
  const stop = new AbortController(), running = client.observeJob({ receiptId, waitMs: 5000 }, stop.signal).catch(error => error);
  await delay(40); stop.abort();
  expect((await running).name).toBe("AbortError"); expect([submits,gets]).toEqual([1,1]);
});

it("reads an absent monitor without initializing a new state directory", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-observe-empty-")), stateDir = join(root,"empty"), reader = new DaemonClient({ stateDir });
  ctx.onTestFinished(async () => { await reader.close(); await rm(root, { recursive: true, force: true }); });
  await expect(reader.observeJob({ receiptId: "absent", recordedOnly: true })).rejects.toMatchObject({ status: 404 });
  await expect(readdir(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps an unarchived live result in its session and saves the same bytes when storage returns", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-session-job-archive-")), path = join(root, "receipts.sqlite");
  const client = new DaemonClient({ stateDir: root }), cold = new DaemonClient({ stateDir: root });
  ctx.onTestFinished(async () => { await client.close(); await cold.close(); await rm(root, { recursive: true, force: true }); });
  let submissions = 0, reads = 0;
  const origin = await service(ctx, (req, res) => {
    if (req.method === "POST") { submissions++; res.writeHead(202).end('{"id":7}'); }
    else res.end(++reads === 1 ? '{"phase":"pending"}' : '{"phase":"done","data":false}');
  });
  await client.register({ ...base, capabilities: [{ ...cap, id: "report", binding: { type: "http", method: "POST", urlTemplate: origin + "/submit",
    job: { handlePointer: "/id", statusUrlTemplate: origin + "/status/{{handle}}", statePointer: "/phase", terminalStates: ["done"], resultPointer: "/data", maxPolls: 1, pollIntervalMs: 20 } } }] });
  await mkdir(path);
  const first = await client.call({ packageId: base.id, capabilityId: "report" }), receiptId = first.receiptId!;
  expect(first).toMatchObject({ receiptStorage: "session", receiptState: "unknown" });
  const live = await client.observeJob({ receiptId, save: true, refresh: true, waitMs: 1000 });
  expect(live).toMatchObject({ state: "completed", source: "service", saved: false, saveStatus: 503, output: false, receiptStorage: "session" });
  expect(await client.observeJob({ receiptId, recordedOnly: true })).toMatchObject({ source: "recorded", receiptStorage: "session", output: false });
  expect(await client.observeJob({ receiptId, save: true })).toMatchObject({ source: "recorded", saved: false, output: false });
  await rename(path, join(root, "unavailable-directory"));
  const archived = await client.observeJob({ receiptId, save: true, includeOutput: false });
  expect(archived).toMatchObject({ source: "recorded", state: "completed", saved: true, outputAvailable: true });
  expect(archived).not.toHaveProperty("output"); expect(archived).not.toHaveProperty("receiptStorage");
  await client.close();
  expect(await cold.observeJob({ receiptId, recordedOnly: true })).toMatchObject({ state: "completed", output: false });
  expect((await cold.getReceipt(receiptId))?.state).toBe("unknown"); expect([submissions, reads]).toEqual([1,2]);
});

it.for(["released", "deadline"])("keeps the live response while a cold observation archive is exclusively locked (%s)", async (mode, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-cold-job-archive-")), initial = new DaemonClient({ stateDir: root }), observer = new DaemonClient({ stateDir: root });
  let blocker: DatabaseSync | undefined, unlock: NodeJS.Timeout | undefined, submits = 0, reads = 0;
  ctx.onTestFinished(async () => { clearTimeout(unlock); if (blocker?.isTransaction) blocker.exec("ROLLBACK"); blocker?.close();
    await initial.close(); await observer.close(); await rm(root, { recursive: true, force: true }); });
  const origin = await service(ctx, (req, res) => {
    if (req.method === "POST") { submits++; res.writeHead(202).end('{"id":7}'); }
    else if (++reads === 1) res.end('{"phase":"pending"}');
    else {
      blocker!.exec("BEGIN EXCLUSIVE");
      if (mode === "released") unlock = setTimeout(() => blocker!.exec("COMMIT"), 80);
      res.end('{"phase":"done","data":{"pages":0}}');
    }
  });
  await initial.register({ ...base, capabilities: [{ ...cap, id: "report", binding: { type: "http", method: "POST", urlTemplate: origin + "/new",
    job: { handlePointer: "/id", statusUrlTemplate: origin + "/jobs/{{handle}}", statePointer: "/phase", terminalStates: ["done"], resultPointer: "/data", maxPolls: 1, pollIntervalMs: 20 } } }] });
  const original = await initial.call(receiptKey); await initial.close();
  blocker = new DatabaseSync(join(root, "receipts.sqlite")); blocker.exec("PRAGMA journal_mode=DELETE");
  const receiptId = original.receiptId!, live = await observer.observeJob({ receiptId, refresh: true, save: true, waitMs: mode === "released" ? 1500 : 190 });
  expect(live).toMatchObject({ state: "completed", source: "service", output: { pages: 0 }, saved: mode === "released" });
  if (mode === "deadline") { expect(live).toMatchObject({ waitExpired: true, saveStatus: 503 }); blocker.exec("COMMIT"); }
  expect(await observer.observeJob({ receiptId, recordedOnly: true })).toMatchObject({ state: mode === "released" ? "completed" : "pending" });
  expect((await observer.getReceipt(receiptId))?.state).toBe("unknown"); expect([submits, reads]).toEqual([1,2]);
});

it.for(["held", "retry-after"])("returns another writer's verified result while the live status GET is %s", async (mode, ctx) => {
  const root = await mkdtemp(join(tmpdir(), "ec-wait-other-writer-")), writer = new DaemonClient({ stateDir: root }), reader = new DaemonClient({ stateDir: root });
  ctx.onTestFinished(async () => { await reader.close(); await writer.close(); await rm(root, { recursive: true, force: true }); });
  let submissions = 0, reads = 0, start!: () => void, observe!: () => void, closed!: () => void, complete!: () => void;
  const originalReading = new Promise<void>(r => { start = r; }), observerReading = new Promise<void>(r => { observe = r; });
  const disconnected = new Promise<void>(r => { closed = r; });
  const origin = await service(ctx, (req, res) => {
    if (req.method === "POST") { submissions++; res.writeHead(202).end('{"id":17}'); }
    else if (++reads === 1) { complete = () => res.end('{"phase":"done","result":false}'); start(); }
    else { res.once("close", closed); if (mode === "retry-after") res.writeHead(202, { "Retry-After": "60" }).end('{"phase":"running"}'); observe(); }
  });
  await writer.register({ ...base, capabilities: [{ ...cap, id: "report", binding: { type: "http", method: "POST", urlTemplate: origin + "/submit",
    job: { handlePointer: "/id", statusUrlTemplate: origin + "/status/{{handle}}", statePointer: "/phase", terminalStates: ["done"], resultPointer: "/result", pollIntervalMs: 20 } } }] });
  const call = writer.call(receiptKey); await originalReading;
  const receiptId = (await reader.getReceipt(receiptKey))!.id, watching = reader.observeJob({ receiptId, waitMs: 2000, save: true });
  await observerReading; complete(); expect(await call).toMatchObject({ ok: true });
  const result = await watching;
  expect(result).toMatchObject({ state: "completed", source: "recorded", output: false, saved: true }); expect(result.waitExpired).toBeUndefined();
  await disconnected;
  if (mode === "retry-after") {
    expect(await reader.observeJob({ receiptId, refresh: true, waitMs: 80 })).toMatchObject({ state: "deferred", waitExpired: true });
  }
  expect([submissions, reads]).toEqual([1,2]);
});

it("adopts a longer retry time recorded by a second writer before sending another live GET", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-cross-process-cooldown-")), writer = new DaemonClient({ stateDir: root }), reader = new DaemonClient({ stateDir: root });
  const stop = new AbortController();
  ctx.onTestFinished(async () => { stop.abort(); await writer.close(); await reader.close(); await rm(root, { recursive: true, force: true }); });
  let reads = 0, begun!: () => void, release!: () => void;
  const originalReading = new Promise<void>(r => { begun = r; });
  const origin = await service(ctx, (req, res) => {
    if (req.method === "POST") res.writeHead(202).end('{"id":3}');
    else if (++reads === 1) { release = () => res.writeHead(429, { "Retry-After": "60" }).end(); begun(); }
    else { res.writeHead(202).end('{"state":"running"}'); release(); }
  });
  await writer.register({ ...base, capabilities: [{ ...cap, id: "report", binding: { type: "http", method: "POST", urlTemplate: origin + "/submit",
    job: { handlePointer: "/id", statusUrlTemplate: origin + "/status/{{handle}}", statePointer: "/state", terminalStates: ["done"], pollIntervalMs: 100 } } }] });
  const call = writer.call(receiptKey, stop.signal).catch(error => error); await originalReading;
  const receiptId = (await reader.getReceipt(receiptKey))!.id;
  const seen = await reader.observeJob({ receiptId, refresh: true, waitMs: 500 });
  expect(seen).toMatchObject({ state: "deferred", waitExpired: true }); expect(seen.nextCheckAt).toBeGreaterThan(Date.now() + 50_000);
  stop.abort(); await call; expect(reads).toBe(2);
});

it("revalidates a queued status GET against a retry time committed by the original worker", async ctx => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-job-queued-cooldown-")), writer = new DaemonClient({ stateDir });
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0, driverLimits: { maxConcurrentPerPackage: 1 } }), client = new DaemonClient({ stateDir, fallback: false });
  ctx.onTestFinished(async () => { await writer.close(); await client.close(); await daemon.close(); await rm(stateDir, { recursive: true, force: true }); });
  let arrived!: () => void, occupying!: () => void, throttle!: () => void, release!: () => void, reads = 0;
  const originalReading = new Promise<void>(r => { arrived = r; }), occupied = new Promise<void>(r => { occupying = r; });
  const origin = await service(ctx, (req, res) => {
    if (req.url === "/submit") res.writeHead(202).end('{"id":7}');
    else if (req.url === "/hold") { release = () => res.end("done"); occupying(); }
    else if (++reads === 1) { throttle = () => res.writeHead(429, { "Retry-After": "60" }).end(); arrived(); }
    else res.end('{"state":"done","result":"early"}');
  });
  await writer.register({ ...base, capabilities: [{ ...cap, id: "report", binding: { type: "http", method: "POST", urlTemplate: origin + "/submit",
    job: { handlePointer: "/id", statusUrlTemplate: origin + "/status/{{handle}}", statePointer: "/state", terminalStates: ["done"], maxPolls: 1, pollIntervalMs: 20 } } },
    { ...cap, id: "hold", safetyLevel: "read-only", binding: { type: "http", method: "GET", urlTemplate: origin + "/hold" } }] });
  const original = writer.call(receiptKey); await originalReading;
  const receiptId = (await writer.getReceipt(receiptKey))!.id;
  await daemon.start();
  const held = client.call({ packageId: base.id, capabilityId: "hold" }); await occupied;
  const queued = client.observeJob({ receiptId, refresh: true });
  await expect.poll(() => daemon.health().driverLoad?.queued).toBe(1);
  throttle(); await original;
  const committed = await client.observeJob({ receiptId, recordedOnly: true });
  expect(committed).toMatchObject({ httpStatus: 429 });
  release(); await held;
  expect(await queued).toMatchObject({ state: "deferred", nextCheckAt: committed.nextCheckAt }); expect(reads).toBe(1);
});

it("recovers the server's retry time across restart from an incomplete throttling response", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-job-rate-headers-")), writer = new DaemonClient({ stateDir: root }), reader = new DaemonClient({ stateDir: root });
  ctx.onTestFinished(async () => { await reader.close(); await writer.close(); await rm(root, { recursive: true, force: true }); });
  let submissions = 0, reads = 0;
  const origin = await service(ctx, (req, res) => {
    if (req.method === "POST") { submissions++; res.writeHead(202).end('{"id":3}'); }
    else { reads++; res.writeHead(503, { "Retry-After": "60" }).flushHeaders(); }
  });
  await writer.register({ ...base, capabilities: [{ ...cap, id: "report", binding: { type: "http", method: "POST", urlTemplate: origin + "/new",
    job: { handlePointer: "/id", statusUrlTemplate: origin + "/status/{{handle}}", statePointer: "/state", terminalStates: ["done"], maxPolls: 1, pollIntervalMs: 20 } } }] });
  const original = await writer.call(receiptKey, AbortSignal.timeout(1500));
  expect(original.receiptState).toBe("unknown"); await writer.close();
  const receiptId = original.receiptId!, recorded = await reader.observeJob({ receiptId, recordedOnly: true });
  expect(recorded).toMatchObject({ state: "unavailable", httpStatus: 503 });
  expect(recorded.nextCheckAt).toBeGreaterThan(Date.now() + 50_000);
  expect(await reader.observeJob({ receiptId })).toMatchObject({ state: "deferred", nextCheckAt: recorded.nextCheckAt });
  expect([submissions, reads]).toEqual([1,1]);
});

it("archives a previously uncached result and only repairs the body when the service confirms the recorded terminal result", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-observe-archive-")), client = new DaemonClient({ stateDir: root });
  ctx.onTestFinished(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  let submissions = 0, reads = 0, phase = "done", pages = 2;
  const origin = await service(ctx, (req, res) => {
    if (req.method === "POST") { submissions++; res.writeHead(202).end('{"id":17}'); }
    else { reads++; res.end(JSON.stringify({ phase, result: { pages } })); }
  });
  await client.register({ ...base, capabilities: [{ ...cap, id: "report", binding: { type: "http", method: "POST", urlTemplate: origin + "/new",
    job: { handlePointer: "/id", statusUrlTemplate: origin + "/status/{{handle}}", statePointer: "/phase", terminalStates: ["done"], resultPointer: "/result" } } }] });
  const result = await client.call({ packageId: base.id, capabilityId: "report" }), receiptId = result.receiptId!;
  const recorded = await client.observeJob({ receiptId, recordedOnly: true });
  expect(recorded).toMatchObject({ state: "completed", source: "recorded", outputAvailable: false });
  expect(await client.observeJob({ receiptId, save: true })).toMatchObject({ state: "completed", source: "service", output: { pages: 2 }, saved: true });
  const db = new DatabaseSync(join(root, "receipts.sqlite"));
  try { db.prepare("UPDATE receipt_job_monitors SET result=? WHERE receipt_id=?").run("null", receiptId); } finally { db.close(); }
  await expect(client.observeJob({ receiptId, recordedOnly: true })).rejects.toMatchObject({ status: 503 });
  expect(await client.observeJob({ receiptId, refresh: true })).toMatchObject({ state: "completed", source: "service", output: { pages: 2 } });
  await expect(client.observeJob({ receiptId, recordedOnly: true })).rejects.toMatchObject({ status: 503 });
  expect(await client.observeJob({ receiptId, refresh: true, save: true, includeOutput: false }))
    .toMatchObject({ state: "completed", saved: true, outputAvailable: true });
  pages = 3;
  expect(await client.observeJob({ receiptId, refresh: true, save: true }))
    .toMatchObject({ state: "completed", source: "service", output: { pages: 3 }, saved: false, saveStatus: 409, saveError: expect.any(String) });
  phase = "running";
  expect(await client.observeJob({ receiptId, refresh: true, save: true }))
    .toMatchObject({ state: "pending", saved: false, saveStatus: 409 });
  expect(await client.observeJob({ receiptId, recordedOnly: true }))
    .toMatchObject({ state: "completed", observedAt: recorded.observedAt, source: "recorded", output: { pages: 2 } });
  expect([submissions, reads]).toEqual([1,6]);
});
