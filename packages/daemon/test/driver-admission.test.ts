import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
