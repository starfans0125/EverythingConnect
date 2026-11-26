import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
    expect(failed).toMatchObject({ ok: false, receiptState: state });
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

it("observes the actual remote job through a killed caller and daemon restart without submitting again", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-accepted-job-"));
  let submitted = 0, statusReads = 0, finished = false;
  let sawPoll!: () => void;
  const polling = new Promise<void>(resolve => { sawPoll = resolve; });
  const server = createServer((req, res) => {
    if (req.url === "/submit") { submitted++; res.writeHead(202).end('{"id":17,"state":"queued"}'); }
    else { statusReads++; sawPoll(); if (finished) res.end('{"state":"done","report":"finished"}'); }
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
    finished = true;
    expect(await observer.observeJob({ receiptId: id, save: true, waitMs: 1500 })).toMatchObject({
      state: "completed", source: "service", output: { state: "done", report:"finished" }, saved: true, steps: ["launch"],
    });
    expect(await observer.observeJob({ receiptId: id, recordedOnly: true })).toMatchObject({ state: "completed", source: "recorded" });
    expect((await observer.getReceipt(id))?.state).toBe("unknown"); expect(statusReads).toBe(2);
    await expect(observer.call(request)).rejects.toMatchObject({ status: 409 });
    expect(submitted).toBe(1);
  } finally {
    await observer.close(); await daemon.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  }
}, 12_000);

it("keeps the daemon responsive while the accepted ID and monitor wait for another SQLite writer", async ctx => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-accepted-lock-")), daemon = new EverythingConnectDaemon({ stateDir, port: 0 });
  const client = new DaemonClient({ stateDir, fallback: false });
  await daemon.start(); const db = new DatabaseSync(join(stateDir, "receipts.sqlite"));
  let health: number | undefined, submits = 0, reads = 0, released: Promise<void> | undefined;
  const service = createServer((req,res) => {
    if (req.method === "POST") {
      submits++; db.exec("BEGIN IMMEDIATE"); res.writeHead(202, { Location: "/job/17", "Operation-Id": "17" }).end();
      released = new Promise<void>((resolve, reject) => setTimeout(async () => {
        try { const reply = await fetch(daemon.url + "/api/health"); health = reply.status; await reply.text(); db.exec("COMMIT"); resolve(); }
        catch (error) { reject(error); }
      }, 50));
    } else {
      reads++; expect(health).toBe(200);
      expect(db.prepare("SELECT count(*) AS n FROM receipt_jobs").get()?.n).toBe(1);
      expect(db.prepare("SELECT count(*) AS n FROM receipt_job_monitors").get()?.n).toBe(1);
      res.end('{"state":"done","result":17}');
    }
  });
  ctx.onTestFinished(async () => { await released; db.close(); await client.close(); await daemon.close(); service.closeAllConnections();
    await new Promise<void>(resolve => service.close(() => resolve())); await rm(stateDir, { recursive: true, force: true }); });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
  const addr = service.address(); if(!addr || typeof addr==="string") throw new Error("Missing test service");
  await client.register({irVersion:"2.0",id:"jobs",name:"Jobs",version:"1",description:"",sourceType:"custom",sessionStrategy:"stateless",
    exposedProtocols:{cli:true,mcp:false,acp:false},capabilities:[{id:"start",name:"Start",description:"",safetyLevel:"mutating",inputSchema:{type:"object"},evidence:[],
      binding:{type:"http",method:"POST",urlTemplate:"http://127.0.0.1:"+addr.port+"/start",job:{statusUrlHeader:"Location",handleHeader:"Operation-Id",
        statePointer:"/state",terminalStates:["done"],resultPointer:"/result",pollIntervalMs:20}}}]});
  const started = await client.call({packageId:"jobs",capabilityId:"start",idempotencyKey:"sample"});
  expect(started).toMatchObject({ok:true,receiptState:"completed",output:17});
  expect(await client.observeJob({receiptId:started.receiptId!,recordedOnly:true})).toMatchObject({state:"completed",source:"recorded",output:17});
  expect([submits,reads]).toEqual([1,1]);
});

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

it("recovers one reviewed successor after two daemon processes die after delivering the write", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-killed-retry-")), local = new DaemonClient({ stateDir });
  const remote = new DaemonClient({ stateDir, fallback: false }), restarted = new EverythingConnectDaemon({ stateDir, port: 0 });
  let delivered = 0, sawWrite: (() => void) | undefined;
  const notes = createServer((_req, res) => {
    delivered++; sawWrite?.();
    if (delivered >= 3) res.writeHead(200, { "Content-Type": "application/json" }).end('{"saved":true}');
  });
  try {
    await new Promise<void>(resolve => notes.listen(0, "127.0.0.1", resolve));
    const address = notes.address(); if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const key = { packageId: "notes", capabilityId: "save", idempotencyKey: "one-record" };
    await local.register({ irVersion: "2.0", id: "notes", name: "Notes", version: "1", description: "",
      sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [{
        id: "save", name: "Save", description: "", safetyLevel: "mutating", evidence: [], inputSchema: { type: "object" },
        binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + address.port + "/save" },
      }] });
    const attempts: string[] = [];
    for (let index = 0; index < 2; index++) {
      const child = spawn(process.execPath, ["--input-type=module", "-e", `
        const { EverythingConnectDaemon } = await import(process.argv[1]);
        await new EverythingConnectDaemon({ stateDir: process.argv[2], port: 0 }).start();
        process.send("ready");
      `, new URL("../dist/index.js", import.meta.url).href, stateDir], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
      const exited = once(child, "exit");
      try {
        await Promise.race([once(child, "message"), exited.then(() => { throw new Error("Fixture daemon exited before readiness"); })]);
        const arrived = new Promise<void>(resolve => { sawWrite = resolve; });
        const pending = remote.call({ ...key, retryOf: index === 1 ? attempts[0] : undefined }).catch(error => error);
        await Promise.race([arrived, pending.then(() => { throw new Error("Expected the fixture to receive the pending write"); })]);
        const active = await remote.getReceipt(key);
        expect(active).toMatchObject({ state: "dispatched", ...(index === 1 && { retryOf: attempts[0] }) });
        attempts.push(active!.id);
        child.kill("SIGKILL"); await exited; await pending;
        expect(await local.getReceipt(active!.id)).toMatchObject({ state: "unknown" });
        expect(delivered).toBe(index + 1);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
      }
    }
    sawWrite = undefined;
    await restarted.start();
    await expect(remote.call({ ...key, retryOf: attempts[0] })).rejects.toMatchObject({ status: 409, receiptId: attempts[1], receiptState: "unknown" });
    await expect(remote.call({ ...key, forceRetryUnknown: true })).rejects.toMatchObject({ status: 409, receiptId: attempts[1] });
    expect(delivered).toBe(2);
    const approved = { ...key, retryOf: attempts[1] }, third = await remote.call(approved);
    expect(third).toMatchObject({ ok: true, receiptState: "completed" });
    await restarted.close();
    expect(await local.call(approved)).toMatchObject({ ok: true, receiptId: third.receiptId, receiptState: "completed", deduplicated: true });
    expect(await local.getReceipt(attempts[1])).toMatchObject({ retryOf: attempts[0], retriedBy: third.receiptId });
    expect(delivered).toBe(3);
  } finally {
    notes.closeAllConnections(); await remote.close(); await local.close(); await restarted.close();
    await new Promise<void>(resolve => notes.close(() => resolve())); await rm(stateDir, { recursive: true, force: true });
  }
}, 15_000);
