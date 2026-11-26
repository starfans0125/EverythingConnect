import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "@everything-connect/daemon";

it("uses sensitive observation context from stdin and reads the same result after the service and daemon stop", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-cli-observed-job-")), stateDir = join(dir,"state");
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url)), options = { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 8000 };
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli,...args], options);
  const fromInput = (args: string[], input: unknown) => new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, [cli,...args,"--context-json","-","--json"], options,
      (error, stdout, stderr) => error ? reject(Object.assign(new Error(stderr || error.message), { code: error.code, stdout })) : resolve(stdout));
    child.stdin!.end(JSON.stringify(input));
  });
  const client = new DaemonClient({ stateDir }), daemon = new EverythingConnectDaemon({ stateDir, port: 0 }); let done = false;
  const requests: string[] = [];
  const service = createServer((req,res) => {
    requests.push(req.method!);
    if (req.method === "POST") res.writeHead(202, { Location: "/watch?code=private-test" }).end();
    else { expect(req.url).toBe("/watch?code=private-test"); expect(req.headers.authorization).toBe("Bearer fixture-secret");
      res.end(JSON.stringify(done ? { phase: "finished", data: ["result"] } : { phase: "running" })); }
  });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); service.closeAllConnections();
    if (service.listening) await new Promise<void>(resolve => service.close(() => resolve())); await rm(dir,{ recursive:true,force:true }); });
  await expect(run("observe-job","missing","--recorded-only","--json")).rejects.toMatchObject({ code: 1 });
  await expect(readdir(stateDir)).rejects.toMatchObject({ code:"ENOENT" });
  await new Promise<void>(resolve => service.listen(0,"127.0.0.1",resolve));
  const addr = service.address(); if (!addr || typeof addr === "string") throw new Error("Missing service");
  const origin = "http://127.0.0.1:"+addr.port;
  await client.register({ irVersion:"2.0", id:"reports", name:"Reports", version:"1", description:"", sourceType:"custom", sessionStrategy:"stateless",
    exposedProtocols:{ cli:true,mcp:true,acp:false }, capabilities:[{ id:"start", name:"Start", description:"", safetyLevel:"mutating", inputSchema:{type:"object"}, evidence:[],
      binding:{type:"http",method:"POST",urlTemplate:origin+"/submit",headers:{Authorization:"Bearer {{token}}"},
        job:{statusUrlHeader:"Location",statePointer:"/phase",terminalStates:["finished"],resultPointer:"/data",maxPolls:1,pollIntervalMs:20} } }] });
  const original = await client.call({ packageId:"reports",capabilityId:"start",args:{token:"fixture-secret"},idempotencyKey:"report" });
  expect(original.receiptState).toBe("unknown"); const id=original.receiptId!;
  const receipt = JSON.parse((await run("receipt",id,"--json")).stdout);
  expect(receipt.jobMonitors).toMatchObject([{method:"GET",address:"response-header"}]); expect(JSON.stringify(receipt)).not.toMatch(/private-test|fixture-secret/);
  const args = ["observe-job",id,receipt.jobMonitors[0].id], statusUrl = origin+"/watch?code=private-test";
  expect(JSON.parse((await run(...args,"--recorded-only","--json")).stdout)).toMatchObject({source:"recorded",state:"pending"});
  expect(JSON.parse((await run("observe-job", id, "--until-accepted", "--wait", "1000", "--json")).stdout))
    .toMatchObject({ source: "recorded", state: "pending", monitorId: receipt.jobMonitors[0].id });
  await expect(run(...args, "--recorded-only", "--wait", "40")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Wait expired") });
  await daemon.start(); done = true;
  await expect(fromInput(args,{statusUrl,args:{token:"wrong"}})).rejects.toThrow(/does not match/);
  expect(requests).toEqual(["POST","GET"]);
  const db = new DatabaseSync(join(stateDir, "receipts.sqlite"));
  try {
    db.exec("CREATE TRIGGER refuse_observation BEFORE UPDATE OF observation ON receipt_job_monitors BEGIN SELECT RAISE(IGNORE); END");
    const failure = await fromInput([...args, "--save", "--wait", "1000"], { statusUrl, args: { token: "fixture-secret" } }).catch(error => error);
    expect(failure.code).toBe(1);
    expect(JSON.parse(failure.stdout)).toMatchObject({ state: "completed", source: "service", output: ["result"], saved: false, saveStatus: 503 });
    expect(JSON.parse((await run(...args, "--recorded-only", "--json")).stdout)).toMatchObject({ state: "pending", source: "recorded" });
    db.exec("DROP TRIGGER refuse_observation");
  } finally { db.close(); }
  expect(JSON.parse(await fromInput([...args,"--save","--wait","1000"],{statusUrl,args:{token:"fixture-secret"}})))
    .toMatchObject({ state:"completed",source:"service",output:["result"],saved:true });
  await daemon.close(); service.closeAllConnections(); await new Promise<void>(resolve=>service.close(()=>resolve()));
  expect(JSON.parse((await run(...args,"--json")).stdout)).toMatchObject({state:"completed",source:"recorded",output:["result"]});
  const metadata = JSON.parse((await run(...args, "--metadata-only", "--save", "--json")).stdout);
  expect(metadata).toMatchObject({ source: "recorded", saved: true }); expect(metadata).not.toHaveProperty("output");
  expect(JSON.parse((await run("receipt",id,"--json")).stdout).state).toBe("unknown"); expect(requests).toEqual(["POST","GET","GET","GET"]);
}, 15_000);

it("returns a structured registration timeout for a known active receipt", async ctx => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-cli-registration-timeout-")), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(stateDir, { recursive: true, force: true }); });
  store.open(join(stateDir, "receipts.sqlite"));
  const receipt = store.create({ packageId: "reports", capabilityId: "start", protocol: "cli" });
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const failure = await promisify(execFile)(process.execPath, [cli, "observe-job", receipt.id, "--recorded-only", "--wait", "60", "--json"],
    { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 4000 }).catch(error => error);
  expect(failure.code).toBe(1);
  expect(JSON.parse(failure.stdout)).toMatchObject({ ok: false, status: 408, receiptId: receipt.id, receiptState: "accepted" });
  store.markDispatched(receipt.id);
  const id = store.recordJobMonitor(receipt, "a".repeat(64), { packageId: "reports", capabilityId: "start", steps: [], handle: 0,
    capabilityRevision: "b".repeat(64), proof: { version: 1, nonce: randomUUID(), requestDigest: "c".repeat(64), method: "POST", address: "template", authorization: false, notBefore: 0 } });
  store.saveJobObservation(receipt.id, id, { state: "failed", observedAt: new Date().toISOString(), error: "remote job failed" });
  const accepted = await promisify(execFile)(process.execPath, [cli, "observe-job", receipt.id, "--until-accepted", "--json"], { env: { ...process.env, ECONNECT_HOME: stateDir } });
  expect(JSON.parse(accepted.stdout)).toMatchObject({ monitorId: id, state: "failed", handle: 0 });
});
