import { createServer, type RequestListener } from "node:http";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi, type TestContext } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DaemonClient, EverythingConnectControlMcpServer, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";

const key = { packageId: "reports", capabilityId: "save", idempotencyKey: "one" };
async function setup(ctx: TestContext, handle: RequestListener, readOnly = false, startDaemon = true) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-join-call-")), daemon = new EverythingConnectDaemon({ stateDir, port: 0 }), client = new DaemonClient({ stateDir, fallback: false });
  let requests = 0;
  const service = createServer((req, res) => { requests++; handle(req, res); });
  ctx.onTestFinished(async () => { service.closeAllConnections(); await client.close(); await daemon.close(); await new Promise<void>(r => service.close(() => r())); await rm(stateDir, { recursive: true, force: true }); });
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r)); const a = service.address(); if (!a || typeof a === "string") throw new Error("Missing report service");
  if (startDaemon) await daemon.start();
  const direct = new DaemonClient({ stateDir });
  ctx.onTestFinished(() => direct.close());
  const pkg = await (startDaemon ? client : direct).register({ irVersion: "2.0", id: "reports", name: "Reports", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [{ id: "save", name: "Save", description: "", inputSchema: { type: "object" },
      safetyLevel: readOnly ? "read-only" : "mutating", evidence: [], binding: { type: "http", method: readOnly ? "GET" : "POST", urlTemplate: "http://127.0.0.1:" + a.port + "/report" } }] });
  return { client, direct, daemon, pkg, stateDir, requests: () => requests };
}

it("shares the original result and audit ID with matching callers while cancellation and timeout affect one observer", async ctx => {
  let received!: () => void, finish!: () => void; const entered = new Promise<void>(r => { received = r; });
  const { client, daemon, requests } = await setup(ctx, (_req, res) => { finish = () => res.end('{"pages":0}'); received(); });
  const original = client.call({ ...key, joinWaitMs: 1000 }); void original.catch(() => {}); await entered;
  const id = (await client.getReceipt(key))!.id;
  const observed = vi.spyOn(daemon.receiptStore, "waitForExecution");
  const observers = Array.from({ length: 12 }, () => client.call({ ...key, joinWaitMs: 3000 }));
  const stop = new AbortController(), cancelled = daemon.call({ ...key, joinWaitMs: 3000 }, stop.signal).catch(error => error);
  await expect.poll(() => observed.mock.calls.length).toBe(13);
  expect((await client.health())?.callJoinLoad).toEqual({ subscribers: 13, receipts: 1, versionReaders: 1 });
  stop.abort(new Error("left")); expect((await cancelled).message).toBe("left");
  await expect(client.call(key)).rejects.toMatchObject({ status: 409, receiptId: id });
  await expect(client.call({ ...key, joinWaitMs: 60 })).rejects.toMatchObject({ status: 408, receiptId: id, receiptState: "dispatched" });
  await expect(client.call({ ...key, args: { other: true }, joinWaitMs: 1000 })).rejects.toMatchObject({ status: 409, receiptId: id });
  finish(); const write = await original; expect(write.joined).toBeUndefined();
  const results = await Promise.all(observers);
  for (const seen of results) expect(seen).toMatchObject({ receiptId: id, auditId: write.auditId, ok: true, joined: true, deduplicated: true, output: { pages: 0 } });
  const later = await client.call({ ...key, joinWaitMs: 1000 });
  expect(later).toMatchObject({ receiptId: id, deduplicated: true }); expect(later.joined).toBeUndefined(); expect(requests()).toBe(1);
  expect((await client.health())?.callJoinLoad).toEqual({ subscribers: 0, receipts: 0, versionReaders: 0 });
});

it("pins a failed attempt across a reviewed retry and does not implicitly rerun a failed call", async ctx => {
  let finish!: () => void, received!: () => void, n = 0;
  const entered = new Promise<void>(r => { received = r; });
  const { client, daemon, requests } = await setup(ctx, (_req, res) => { if (++n === 1) { finish = () => res.writeHead(503).end(); received(); } else res.end("second"); }, true);
  const first = client.call(key); await entered;
  const r = (await client.getReceipt(key))!, observed = vi.spyOn(daemon.receiptStore, "waitForExecution");
  const following = client.call({ ...key, joinWaitMs: 3000 }).catch(error => error);
  await expect.poll(() => observed.mock.calls.length).toBe(1); finish(); expect((await first).receiptState).toBe("failed");
  await expect(client.call({ ...key, joinWaitMs: 1000 })).rejects.toMatchObject({ status: 409, receiptId: r.id, receiptState: "failed" });
  expect(requests()).toBe(1);
  const retry = await client.call({ ...key, retryOf: r.id, joinWaitMs: 1000 }); expect(retry).toMatchObject({ ok: true, output: "second" });
  expect(await following).toMatchObject({ status: 409, receiptId: r.id, receiptState: "failed" });
  expect(await client.call({ ...key, retryOf: r.id, joinWaitMs: 1000 })).toMatchObject({ receiptId: retry.receiptId, deduplicated: true });
  expect(requests()).toBe(2);
});

it("reconnects to a restarted observer across short transport waits without reserving or writing twice", async ctx => {
  let received!: () => void, finish!: () => void;
  const entered = new Promise<void>(r => { received = r; });
  const { direct, daemon, stateDir, requests } = await setup(ctx, (_req, res) => { finish = () => res.end('{"pages":3}'); received(); }, false, false);
  const reader = new DaemonClient({ stateDir, fallback: false, requestTimeoutMs: 240 }), next = new EverythingConnectDaemon({ stateDir, port: 0 });
  ctx.onTestFinished(async () => { await reader.close(); await next.close(); });
  const original = direct.call(key); await entered; await daemon.start();
  const selection = vi.spyOn(daemon.receiptStore, "reserveExecution"), subscriptions = vi.spyOn(daemon.receiptStore, "waitForExecution");
  const joined = reader.call({ ...key, joinWaitMs: 4000 });
  void joined.catch(() => {});
  await expect.poll(() => subscriptions.mock.calls.length).toBeGreaterThanOrEqual(2);
  await daemon.close();
  const admissions = vi.spyOn(next.receiptStore, "reserveExecution");
  await next.start(); finish();
  const saved = await original;
  expect(await joined).toMatchObject({ ok: true, receiptId: saved.receiptId, auditId: saved.auditId, joined: true, output: { pages: 3 } });
  expect(selection).toHaveBeenCalledTimes(1); expect(admissions).not.toHaveBeenCalled(); expect(requests()).toBe(1);
});

it("reports the selected receipt when a remote-only observer remains offline until its deadline", async ctx => {
  let received!: () => void, finish!: () => void;
  const entered = new Promise<void>(r => { received = r; });
  const { direct, client, daemon, requests } = await setup(ctx, (_req, res) => { finish = () => res.end("report"); received(); }, false, false);
  const original = direct.call(key); await entered; await daemon.start();
  const id = (await client.getReceipt(key))!.id, watch = vi.spyOn(daemon.receiptStore, "waitForExecution");
  const joined = client.call({ ...key, joinWaitMs: 500 }).catch(error => error);
  await expect.poll(() => watch.mock.calls.length).toBe(1); await daemon.close(); finish(); await original;
  expect(await joined).toMatchObject({ status: 503, receiptId: id, receiptState: "dispatched" }); expect(requests()).toBe(1);
});

it.for(["saved", "revoked", "corrupt"] as const)("uses read-only recovery after shutdown and checks the saved call (%s)", async (mode, ctx) => {
  let received!: () => void, finish!: () => void, cold!: () => void, resume!: () => void;
  const entered = new Promise<void>(r => { received = r; }), offline = new Promise<void>(r => { cold = r; }), gate = new Promise<void>(r => { resume = r; });
  const { direct, daemon, pkg, stateDir, requests } = await setup(ctx, (_req, res) => { finish = () => res.end('{"pages":0}'); received(); }, false, false);
  const reader = new DaemonClient({ stateDir }); ctx.onTestFinished(() => reader.close());
  const writing = direct.call(key); await entered; await daemon.start();
  const watch = vi.spyOn(daemon.receiptStore, "waitForExecution"), refresh = reader.registry.refresh.bind(reader.registry);
  vi.spyOn(reader.registry, "refresh").mockImplementationOnce(async () => { cold(); await gate; await refresh(); });
  const following = reader.call({ ...key, protocol: "cli", joinWaitMs: 3500, retainResult: true }).catch(error => error);
  await expect.poll(() => watch.mock.calls.length).toBe(1); await daemon.close(); await offline;
  finish(); const saved = await writing, db = new DatabaseSync(join(stateDir, "receipts.sqlite"));
  try {
    if (mode === "revoked") await direct.updatePackage(pkg.id, { ...pkg, exposedProtocols: { ...pkg.exposedProtocols, cli: false } });
    if (mode === "corrupt") db.prepare("UPDATE task_receipts SET result_json=? WHERE id=?").run('{"ok":true,"output":"changed"}', saved.receiptId!);
    db.exec("BEGIN IMMEDIATE");
    const opens = vi.spyOn(ReceiptStore.prototype, "openWhenAvailable");
    try {
      resume(); const seen = await following;
      if (mode === "saved") {
        expect(seen).toMatchObject({ joined: true, resultRetained: true, output: { pages: 0 }, receiptId: saved.receiptId, auditId: saved.auditId });
        expect(seen.receiptStorage).toBeUndefined();
      } else expect(seen).toMatchObject({ status: mode === "revoked" ? 403 : 503, receiptId: saved.receiptId });
      expect(opens).not.toHaveBeenCalled(); expect(requests()).toBe(1);
    } finally { opens.mockRestore(); }
  } finally { resume(); if (db.isTransaction) db.exec("ROLLBACK"); db.close(); }
});

it("does not resubmit a new call after its connection closes before any join receipt acknowledgement", async ctx => {
  let received!: () => void;
  const entered = new Promise<void>(r => { received = r; });
  const { direct, daemon, requests } = await setup(ctx, () => received());
  const first = direct.call({ ...key, joinWaitMs: 2000 }).catch(error => error);
  await entered; await daemon.close();
  expect(await first).toBeInstanceOf(Error); expect(requests()).toBe(1);
  expect((await direct.getReceipt(key))?.state).toBe("unknown");
});

it.for([true, false])("announces the matching receipt before completion and permits an independent handoff (HTTP %s)", async (http, ctx) => {
  let received!: () => void, finish!: () => void;
  const entered = new Promise<void>(r => { received = r; });
  const { direct, daemon, client, requests } = await setup(ctx, (_req, res) => { finish = () => res.end("report"); received(); }, false, false);
  const body = { ...key, joinWaitMs: 2000 }, first = direct.callWithJoinReceipt(body);
  await entered;
  if (http) await daemon.start();
  const reader = http ? client : direct, stop = new AbortController();
  const waiting = reader.callWithJoinReceipt(body, stop.signal);
  const notice = await waiting.joinedReceipt, active = await reader.getReceipt(key);
  expect(notice).toEqual({ receiptId: active!.id, receiptState: "dispatched" });
  stop.abort(new Error("reader left")); await expect(waiting.result).rejects.toBeInstanceOf(Error);
  finish(); const original = await first.result;
  expect(await first.joinedReceipt).toBeUndefined();
  expect(await reader.getReceipt(notice!.receiptId, { includeResult: true })).toMatchObject({ cachedResult: { output: "report", auditId: original.auditId } });
  const cached = reader.callWithJoinReceipt(body); expect(await cached.joinedReceipt).toBeUndefined();
  expect(await cached.result).toMatchObject({ receiptId: active!.id, deduplicated: true });
  const conflict = reader.callWithJoinReceipt({ ...body, args: { changed: true } });
  expect(await conflict.joinedReceipt).toBeUndefined(); await expect(conflict.result).rejects.toMatchObject({ status: 409 });
  expect(requests()).toBe(1);
});

it("keeps uncertain results reserved and rejects legacy or unkeyed joins that cannot establish request identity", async ctx => {
  const { client, daemon, requests } = await setup(ctx, (_req, res) => res.writeHead(503).end());
  const uncertain = await client.call(key); expect(uncertain.receiptState).toBe("unknown");
  await expect(client.call({ ...key, joinWaitMs: 1000 })).rejects.toMatchObject({ status: 409, receiptId: uncertain.receiptId, receiptState: "unknown" });
  const legacy = daemon.receiptStore.claim({ ...key, idempotencyKey: "legacy", protocol: "cli" }).receipt;
  await expect(client.call({ ...key, idempotencyKey: "legacy", joinWaitMs: 1000 })).rejects.toMatchObject({ status: 409, receiptId: legacy.id });
  await expect(client.call({ packageId: key.packageId, capabilityId: key.capabilityId, joinWaitMs: 1000 })).rejects.toMatchObject({ status: 400 });
  expect(requests()).toBe(1);
});

it("acknowledges an active match and authenticates each passive follow against its original identity and current exposure", async ctx => {
  let received!: () => void, finish!: () => void;
  const entered = new Promise<void>(r => { received = r; });
  const { client, daemon, stateDir, pkg, requests } = await setup(ctx, (_req, res) => { finish = () => res.end("report"); received(); });
  const { token } = JSON.parse(await readFile(join(stateDir, "daemon.json"), "utf8"));
  const body = { ...key, protocol: "cli", joinWaitMs: 1000, args: { title: "monthly" } };
  const post = (path: string, header: string, data: unknown, authenticated = true) => fetch(daemon.url + path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-EC-Call-Join": header,
      ...(authenticated && { Authorization: "Bearer " + token }) }, body: JSON.stringify(data),
  });
  const writing = client.call({ ...key, args: body.args }); await entered;
  const selected = await post("/api/call", "1", body); expect(selected.status).toBe(202);
  const { joinReceipt } = await selected.json() as { joinReceipt: Record<string, unknown> }, id = (await client.getReceipt(key))!.id;
  expect(joinReceipt).toMatchObject({ receiptId: id, state: "dispatched", version: 1, protocol: "cli", writerProtocol: "http" });
  expect(joinReceipt).not.toHaveProperty("args");
  const header = Buffer.from(JSON.stringify(joinReceipt)).toString("base64url"), path = "/api/call/follow";
  expect((await post(path, header, body, false)).status).toBe(401);
  expect((await post(path, "bad", body)).status).toBe(400);
  expect((await post(path, header, { ...body, retryOf: id })).status).toBe(400);
  expect((await post(path, header, { ...body, args: {} })).status).toBe(409);
  expect((await post(path, header, { ...body, protocol: "http" })).status).toBe(409);
  const wrong = Buffer.from(JSON.stringify({ ...joinReceipt, createdAt: "2000-01-01T00:00:00.000Z" })).toString("base64url");
  expect((await post(path, wrong, body)).status).toBe(503);
  finish(); const original = await writing;
  const followed = await post(path, header, body);
  expect(followed.status).toBe(200);
  expect(await followed.json()).toMatchObject({ receiptId: id, auditId: original.auditId, joined: true, output: "report" });
  const cached = await post("/api/call", "1", body); expect(cached.status).toBe(200); expect(await cached.json()).not.toHaveProperty("joined");
  await client.updatePackage(pkg.id, { ...pkg, exposedProtocols: { ...pkg.exposedProtocols, cli: false } });
  expect((await post(path, header, body)).status).toBe(403); expect(requests()).toBe(1);
});

it("rechecks protocol exposure before handing the saved body to a follower", async ctx => {
  let received!: () => void, finish!: () => void; const entered = new Promise<void>(r => { received = r; });
  const { client, daemon, pkg, requests } = await setup(ctx, (_req, res) => { finish = () => res.end("original"); received(); });
  const first = client.call(key); await entered;
  const observed = vi.spyOn(daemon.receiptStore, "waitForExecution"), joined = client.call({ ...key, protocol: "cli", joinWaitMs: 2000 }).catch(error => error);
  await expect.poll(() => observed.mock.calls.length).toBe(1);
  await client.updatePackage(pkg.id, { ...pkg, exposedProtocols: { ...pkg.exposedProtocols, cli: false } }); finish();
  const write = await first; expect(await joined).toMatchObject({ status: 409, receiptId: write.receiptId }); expect(requests()).toBe(1);
});

it("lets a writable Control MCP call join a matching invocation owned by the HTTP daemon", async ctx => {
  let received!: () => void, finish!: () => void; const entered = new Promise<void>(r => { received = r; });
  const { client, stateDir, requests } = await setup(ctx, (_req, res) => { finish = () => res.end("shared"); received(); });
  const control = new EverythingConnectControlMcpServer({ stateDir }), agent = new Client({ name: "joined-reports", version: "1" });
  const [a,b] = InMemoryTransport.createLinkedPair();
  try {
    await control.connect(b); await agent.connect(a); const first = client.call(key); await entered;
    const view = vi.spyOn(control.receiptStore, "waitForExecution");
    const following = agent.callTool({ name: "ec_call_capability", arguments: { ...key, joinWaitMs: 2000 } });
    await expect.poll(() => view.mock.calls.length).toBe(1); finish();
    const saved = await first, reply = await following;
    const text = Array.isArray(reply.content) && reply.content.find(block => block.type === "text");
    expect(reply.isError).not.toBe(true);
    expect(JSON.parse(text.text)).toMatchObject({ ok: true, joined: true, receiptId: saved.receiptId, auditId: saved.auditId, output: "shared" });
    expect(requests()).toBe(1);
  } finally { await agent.close(); await control.close(); }
});

it("delivers separate payloads to joined SDK callers and releases the shared wait when the store closes", async () => {
  const store = new ReceiptStore();
  try {
    const input = { ...key, requestFingerprint: "original", protocol: "cli" }, r = store.claim(input).receipt;
    const wait = () => store.waitForExecution(r, 2000, AbortSignal.any([]));
    const one = wait(), two = wait(); expect(store.getCallJoinLoad()).toEqual({ subscribers: 2, receipts: 1, versionReaders: 0 });
    store.finish(r.id, { state: "completed", cachedResult: { pages: [1] } });
    const [a, b] = await Promise.all([one, two]); (a.cachedResult as { pages: number[] }).pages.push(2);
    expect(b.cachedResult).toEqual({ pages: [1] });
    const other = store.claim({ ...input, idempotencyKey: "other" }).receipt;
    const stopped = store.waitForExecution(other, 2000, AbortSignal.any([])).catch(error => error);
    store.close(); expect(await stopped).toMatchObject({ status: 503, receiptId: other.id });
    expect(store.getCallJoinLoad().subscribers).toBe(0);
  } finally { store.close(); }
});

it("lets writable MCP retain an ordinary result and read-only MCP read that selected output", async ctx => {
  const { stateDir, requests } = await setup(ctx, (_req, res) => res.end("report"), true);
  const open = async (readOnly: boolean) => {
    const control = new EverythingConnectControlMcpServer({ stateDir, readOnly }), agent = new Client({ name: "retained-reports", version: "1" });
    const [a,b] = InMemoryTransport.createLinkedPair(); await control.connect(b); await agent.connect(a);
    ctx.onTestFinished(async () => { await agent.close(); await control.close(); });
    return agent;
  };
  const read = await open(true), write = await open(false);
  const call = { name: "ec_call_capability", arguments: { packageId: "reports", capabilityId: "save", retainResult: true } };
  expect((await read.callTool(call)).isError).toBe(true); expect(requests()).toBe(0);
  const saved = await write.callTool(call), content = Array.isArray(saved.content) && saved.content.find(b => b.type === "text");
  const result = JSON.parse(content.text); expect(result).toMatchObject({ resultRetained: true, ok: true, output: "report" });
  const lookup = await read.callTool({ name: "ec_get_receipt", arguments: { receiptId: result.receiptId, includeResult: true } });
  const block = Array.isArray(lookup.content) && lookup.content.find(b => b.type === "text");
  expect(JSON.parse(block.text)).toMatchObject({ resultEvidence: "verified", cachedResult: { output: "report" } }); expect(requests()).toBe(1);
});

it("fails a new direct receipt before dispatch when its requested audit store cannot be opened", async ctx => {
  const { stateDir, requests, direct } = await setup(ctx, (_req, res) => res.end("report"), false, false);
  const auditDbPath = join(stateDir, "unrelated.sqlite"), sql = new DatabaseSync(auditDbPath);
  sql.exec("CREATE TABLE reports(title TEXT); INSERT INTO reports VALUES ('keep')"); sql.close();
  await chmod(auditDbPath, 0o600); const original = await readFile(auditDbPath);
  const client = new DaemonClient({ stateDir, auditDbPath, persistLocalAudit: true });
  try {
    const error = await client.call(key).catch(e => e);
    expect(error).toMatchObject({ status: 503, receiptState: "failed", message: expect.stringContaining("before execution") });
    expect(error.auditId).toBeUndefined();
    expect(await direct.getReceipt(key)).toMatchObject({ id: error.receiptId, state: "failed" });
    expect(requests()).toBe(0); expect(await readFile(auditDbPath)).toEqual(original);
  } finally { await client.close(); }
});

it("lets independent direct calls share audit startup while one caller cancels", async ctx => {
  const { stateDir, requests, direct } = await setup(ctx, (_req, res) => res.end("report"), false, false);
  const path = join(stateDir, "audit.sqlite"), lock = new DatabaseSync(path);
  await chmod(path, 0o600); lock.exec("CREATE TABLE audit_entries(sequence INTEGER PRIMARY KEY,entry TEXT NOT NULL); BEGIN EXCLUSIVE");
  const client = new DaemonClient({ stateDir, persistLocalAudit: true }), stop = new AbortController();
  const other = { ...key, idempotencyKey: "other" };
  try {
    const cancelled = client.call(key, stop.signal).catch(error => error), kept = client.call(other);
    try {
      await expect.poll(async () => [(await direct.getReceipt(key))?.state, (await direct.getReceipt(other))?.state]).toEqual(["accepted", "accepted"]);
      stop.abort(new Error("cancelled before audit opened")); expect((await cancelled).message).toBe("cancelled before audit opened");
      expect((await direct.getReceipt(key))?.state).toBe("cancelled"); expect(requests()).toBe(0);
    } finally { lock.exec("ROLLBACK"); }
    const saved = await kept;
    expect((await client.getAuditOverview()).entries).toMatchObject([{ id: saved.auditId, receiptId: saved.receiptId }]);
    expect(requests()).toBe(1);
  } finally { await client.close(); lock.close(); }
});

it("stores a new writable MCP audit and serves it later through read-only MCP", async ctx => {
  const { stateDir, requests } = await setup(ctx, (_req, res) => res.end("report"), true, false);
  const open = async (readOnly: boolean) => {
    const control = new EverythingConnectControlMcpServer({ stateDir, persistLocalAudit: true, readOnly });
    const agent = new Client({ name: "report-audit", version: "1" }), [a, b] = InMemoryTransport.createLinkedPair();
    await control.connect(b); await agent.connect(a);
    const close = async () => { await agent.close(); await control.close(); };
    ctx.onTestFinished(close);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await agent.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      const block = Array.isArray(result.content) && result.content.find(b => b.type === "text");
      return JSON.parse(block.text);
    };
    return { call, close };
  };
  const observer = await open(true), input = { packageId: key.packageId, capabilityId: key.capabilityId };
  const read = await observer.call("ec_call_capability", input);
  expect((await observer.call("ec_get_call_audit", { auditId: read.auditId })).entries[0].auditSource).toBe("session");
  await expect(stat(join(stateDir, "audit.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
  const writer = await open(false), saved = await writer.call("ec_call_capability", { ...key, args: { title: "report" } });
  expect((await writer.call("ec_get_call_audit", { auditId: saved.auditId })).entries).toHaveLength(1);
  await writer.close();
  const fresh = await open(true), { entries } = await fresh.call("ec_get_call_audit", { receiptId: saved.receiptId });
  expect(entries).toHaveLength(1); expect(entries[0]).toMatchObject({ id: saved.auditId, receiptId: saved.receiptId });
  expect(entries[0]).not.toHaveProperty("args"); expect(requests()).toBe(2);
});
