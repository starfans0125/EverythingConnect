import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "../dist/index.js";

it.for([false, true])("keeps dispatched unkeyed writes uncertain after an error or a caller disconnect (daemon %s)", async (online, ctx) => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-unkeyed-outcome-")), writes: string[] = [];
  let acceptWrite!: () => void;
  const waiting = new Promise<void>(resolve => { acceptWrite = resolve; });
  const service = createServer((req, res) => {
    if (req.method === "POST") writes.push(req.url!);
    if (req.url === "/disconnect") { acceptWrite(); return; }
    res.writeHead(503).end("fixture lost confirmation");
  });
  const daemon = online ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  const client = new DaemonClient({ stateDir });
  ctx.onTestFinished(async () => {
    service.closeAllConnections();
    await client.close(); await daemon?.close();
    await new Promise<void>(resolve => service.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve)); await daemon?.start();
  const address = service.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const cap = (id: string, method: "GET" | "POST") => ({ id, name: id, description: "local fixture",
    inputSchema: { type: "object" }, safetyLevel: method === "POST" ? "mutating" : "read-only",
    binding: { type: "http", method, urlTemplate: "http://127.0.0.1:" + address.port + "/" + id }, evidence: [] });
  const packageId = "notes";
  await client.register({ irVersion: "2.0", id: packageId, name: "Notes", description: "", version: "1", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false },
    capabilities: [cap("write", "POST"), cap("read", "GET"), cap("disconnect", "POST")] });
  for (const [capabilityId, state] of [["read", "failed"], ["write", "unknown"]]) {
    const failed = await client.call({ packageId, capabilityId });
    expect(failed.ok).toBe(false);
    expect(await client.getReceipt(failed.receiptId!)).toMatchObject({ state, capabilityId });
  }
  const stop = new AbortController(), call = client.call({ packageId, capabilityId: "disconnect" }, stop.signal).catch(() => undefined);
  await waiting;
  const inFlight = (await client.listReceipts(10, "dispatched")).find(r => r.capabilityId === "disconnect");
  expect(inFlight).toBeDefined();
  stop.abort(); await call;
  expect(await client.waitForReceipt(inFlight!.id, { timeoutMs: 2500 })).toMatchObject({ state: "unknown" });
  expect(writes).toEqual(["/write", "/disconnect"]);
});

it("keeps the job handle through a killed caller and daemon restart without submitting again", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-accepted-job-"));
  let submitted = 0;
  let sawPoll!: () => void;
  const polling = new Promise<void>(resolve => { sawPoll = resolve; });
  const server = createServer((req, res) => {
    if (req.url === "/submit") { submitted++; res.writeHead(202).end('{"id":17,"state":"queued"}'); }
    else sawPoll();
  });
  const observer = new DaemonClient({ stateDir });
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const origin = "http://127.0.0.1:" + address.port;
    const cap = { name: "Start", description: "", safetyLevel: "mutating", evidence: [], inputSchema: { type: "object" } };
    await observer.register({ irVersion: "2.0", id: "remote-jobs", name: "Remote jobs", version: "1", description: "", sourceType: "custom",
      sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [
        { ...cap, id: "start", binding: { type: "http", method: "POST", urlTemplate: origin + "/submit",
          job: { handlePointer: "/id", statePointer: "/state", terminalStates: ["done"], statusUrlTemplate: origin + "/status/{{handle}}", pollIntervalMs: 20 } } },
        { ...cap, id: "flow", binding: { type: "pipeline", steps: [{ id: "launch", capabilityId: "start" }] } },
      ] });
    const request = { packageId: "remote-jobs", capabilityId: "flow", idempotencyKey: "one-submission" };
    const writer = spawn(process.execPath, ["--input-type=module", "-e", `
      const {DaemonClient} = await import(process.argv[1]);
      const client = new DaemonClient({stateDir:process.argv[2]});
      try { await client.call(JSON.parse(process.argv[3])); } finally { await client.close(); }
    `, new URL("../dist/index.js", import.meta.url).href, stateDir, JSON.stringify(request)], { stdio: "ignore" });
    const exited = once(writer, "exit");
    let id: string;
    const jobs = [{ packageId: "remote-jobs", capabilityId: "start", steps: ["launch"], handle: 17 }];
    try {
      await Promise.race([polling, exited.then(() => { throw new Error("Caller exited before status polling began"); })]);
      const [row] = await observer.listReceipts(1, "dispatched");
      id = row.id;
      expect(row).not.toHaveProperty("jobs");
      expect(await observer.getReceipt(id)).toMatchObject({ state: "dispatched", jobs });
    } finally {
      if (writer.exitCode === null && writer.signalCode === null) writer.kill("SIGKILL");
      await exited;
    }
    await daemon.start();
    expect(await observer.getReceipt(id)).toMatchObject({ id, state: "unknown", jobs });
    await expect(observer.call(request)).rejects.toMatchObject({ status: 409 });
    expect(submitted).toBe(1);
  } finally {
    await observer.close(); await daemon.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  }
}, 12_000);

it.each(["memory", "SQLite"])("stores distinct job references in details and keeps %s listings small", backend => {
  const store = new ReceiptStore();
  if (backend === "SQLite") store.open(":memory:");
  try {
    const receipt = store.create({ packageId: "root", capabilityId: "flow", protocol: "http" });
    store.markDispatched(receipt.id);
    const job = { packageId: "p", capabilityId: "job", steps: ["first"], handle: "handle-1" };
    store.recordJob(receipt.id, job);
    store.recordJob(receipt.id, job);
    store.recordJob(receipt.id, { ...job, steps: ["second"], handle: 0 });
    job.steps.push("changed");
    expect(store.get(receipt.id)?.jobs?.map(ref => [ref.steps, ref.handle])).toEqual([[["first"], "handle-1"], [["second"], 0]]);
    expect(store.list()[0]).not.toHaveProperty("jobs");
  } finally { store.close(); }
});
