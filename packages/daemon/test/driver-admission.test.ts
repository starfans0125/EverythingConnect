import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon, PackageRegistry } from "../dist/index.js";

it("bounds the daemon queue, keeps waiting receipts accepted, and revalidates updates before dispatch", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-admission-"));
  let admit!: (res: ServerResponse) => void;
  const holding = new Promise<ServerResponse>(resolve => { admit = resolve; });
  const writes: string[] = [];
  const service = createServer((req, res) => {
    if (req.url === "/hold") admit(res);
    else { writes.push(req.url!); res.end("saved"); }
  });
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0, driverLimits: { maxConcurrentPerPackage: 1, maxQueuedPerPackage: 1 } });
  const client = new DaemonClient({ stateDir, fallback: false });
  try {
    await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
    const address = service.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const origin = "http://127.0.0.1:" + address.port;
    const cap = (id: string, path: string) => ({ id, name: id, description: "", safetyLevel: id === "hold" ? "read-only" : "mutating",
      evidence: [], inputSchema: { type: "object" }, binding: { type: "http", method: id === "hold" ? "GET" : "POST", urlTemplate: origin + path } });
    const pkg = { irVersion: "2.0", id: "queue", name: "Queue", description: "", version: "1", sourceType: "custom",
      sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [cap("hold", "/hold"), cap("write", "/old")] };
    await daemon.start();
    await client.register(pkg);
    const request = { packageId: pkg.id, capabilityId: "write" };
    await expect(client.call({ ...request, forceRetryUnknown: true })).rejects.toMatchObject({ status: 400 });
    expect(await client.listReceipts()).toEqual([]);
    const first = client.call({ ...request, capabilityId: "hold" });
    void first.catch(() => {});
    const response = await holding;
    const queued = client.call({ ...request, idempotencyKey: "draft" });
    void queued.catch(() => {});
    await expect.poll(async () => (await client.health())?.driverLoad?.queued).toBe(1);
    expect((await client.listReceipts(1, "accepted"))[0]).toMatchObject({ idempotencyKey: "draft" });
    const excess = await client.call({ ...request, idempotencyKey: "overflow" });
    expect(excess).toMatchObject({ ok: false, errorKind: "queue_full" });
    expect(await client.getReceipt(excess.receiptId!)).toMatchObject({ state: "failed", errorKind: "queue_full" });
    expect(writes).toEqual([]);
    // An independent registry writer can publish just before a slot opens.
    expect(await client.driverLoad()).toMatchObject({ totals: { active: 1, queued: 1 },
      packages: [{ packageId: "queue", active: 1, queued: 1 }], truncated: false });
    expect((await client.driverLoad({ packageId: "idle" })).packages).toEqual([]);
    expect((await fetch(daemon.url + "/api/drivers/load")).status).toBe(401);
    expect(await (await fetch(daemon.url + "/api/health")).text()).not.toContain('"packageId":"queue"');
    await expect(client.driverLoad({ limit: 101 })).rejects.toMatchObject({ status: 400 });
    await new PackageRegistry({ stateDir }).update(pkg.id, { ...pkg, capabilities: [pkg.capabilities[0], cap("write", "/new")] });
    response.end("done");
    const stale = await queued;
    expect(stale).toMatchObject({ ok: false, errorKind: "admission_rejected", error: expect.stringMatching(/changed/i) });
    expect(await client.getReceipt(stale.receiptId!)).toMatchObject({ state: "failed" });
    expect(writes).toEqual([]);
    await first;
    expect((await client.call({ ...request, idempotencyKey: "current" })).ok).toBe(true);
    expect(writes).toEqual(["/new"]);
    expect((await client.health())?.driverLoad).toMatchObject({ active: 0, queued: 0 });
  } finally {
    service.closeAllConnections();
    await Promise.all([client.close(), daemon.close()]);
    await new Promise<void>(resolve => service.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  }
}, 10_000);

it.each(["queued", "connecting"])("revalidates a %s session write immediately before sending it", async phase => {
  const dir = await mkdtemp(join(tmpdir(), "ec-session-admission-"));
  const http = createServer();
  const ws = new WebSocketServer({ noServer: true });
  let allowUpgrade: (() => void) | undefined;
  http.on("upgrade", (req, socket, head) => {
    const accept = () => ws.handleUpgrade(req, socket, head, client => ws.emit("connection", client));
    if (phase === "connecting" && !allowUpgrade) allowUpgrade = accept;
    else accept();
  });
  const received: string[] = [];
  let releaseHold: (() => void) | undefined;
  ws.on("connection", socket => socket.on("message", raw => {
    const message = raw.toString();
    received.push(message);
    if (message === "hold") releaseHold = () => socket.send("ready");
    else socket.send("saved");
  }));
  const daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const client = new DaemonClient({ stateDir: dir, fallback: false });
  try {
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const cap = (id: string, message: string) => ({ id, name: id, description: "", safetyLevel: id === "hold" ? "read-only" : "mutating",
      inputSchema: { type: "object" }, evidence: [], binding: { type: "ws", url: "ws://127.0.0.1:" + address.port, messageTemplate: message } });
    const pkg = { irVersion: "2.0", id: "pooled", name: "Pooled", description: "", version: "1", sourceType: "custom",
      sessionStrategy: "daemon-pooled", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [cap("hold", "hold"), cap("write", "old")] };
    await daemon.start();
    await client.register(pkg);
    const hold = phase === "queued" ? client.call({ packageId: pkg.id, capabilityId: "hold" }) : undefined;
    void hold?.catch(() => {});
    if (hold) await expect.poll(() => received).toEqual(["hold"]);
    const request = { packageId: pkg.id, capabilityId: "write", idempotencyKey: "once" };
    const pending = client.call(request);
    void pending.catch(() => {});
    if (phase === "connecting") await expect.poll(() => Boolean(allowUpgrade)).toBe(true);
    else await expect.poll(async () => (await client.health())?.driverLoad?.active).toBe(2);
    expect(await client.listReceipts(1, "accepted")).toMatchObject([{ idempotencyKey: "once" }]);
    await new PackageRegistry({ stateDir: dir }).update(pkg.id, { ...pkg, capabilities: [pkg.capabilities[0], cap("write", "new")] });
    allowUpgrade?.();
    allowUpgrade = () => {};
    releaseHold?.();
    expect(await pending).toMatchObject({ ok: false, errorKind: "admission_rejected" });
    await hold;
    expect((await client.listReceipts(1, "failed"))[0]).toMatchObject({ idempotencyKey: "once" });
    expect(await client.call({ ...request, idempotencyKey: "new-definition" })).toMatchObject({ ok: true });
    expect(received).toEqual(phase === "queued" ? ["hold", "new"] : ["new"]);
  } finally {
    allowUpgrade?.();
    for (const socket of ws.clients) socket.terminate();
    await Promise.all([client.close(), daemon.close()]);
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => http.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 10_000);
