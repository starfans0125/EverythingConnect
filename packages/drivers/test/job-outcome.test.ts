import { createServer, type RequestListener } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, type TestContext } from "vitest";
import { DriverDispatcher, type DriverJobMonitor, type JobObservation } from "../dist/index.js";
import { HttpJobPollingSchema, validateConnectPackage } from "@everything-connect/ir";

async function listener(ctx: TestContext, handle: RequestListener) {
  const server = createServer(handle);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  ctx.onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing HTTP fixture address");
  return "http://127.0.0.1:" + address.port;
}

function job(origin: string, status = origin, pollMethod: "GET" | "POST" = "GET") {
  return validateConnectPackage({ irVersion: "2.0", id: "jobs", name: "Jobs", version: "1", description: "Job fixture",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: false },
    capabilities: [{ id: "start", name: "Start", description: "Start job", safetyLevel: "mutating", inputSchema: { type: "object" }, evidence: [],
      binding: { type: "http", method: "POST", urlTemplate: origin + "/submit", headers: { Authorization: "Fixture marker" },
        job: { method: pollMethod, statusUrlTemplate: status + "/status/{{handle}}", statePointer: "/state", handlePointer: "/id",
          terminalStates: ["done"], resultPointer: "/result", pollIntervalMs: 20, maxPolls: 8 } } }] });
}

function headerJob(origin: string, config: Record<string, unknown> = {}) {
  const base = job(origin), cap = base.capabilities[0];
  return validateConnectPackage({ ...base, capabilities: [{ ...cap, binding: { ...cap.binding, followRedirects: "same-origin",
    job: { statusUrlHeader: "Operation-Location", handleHeader: "Operation-Id", statePointer: "/state", terminalStates: ["done"],
      resultPointer: "/result", pollIntervalMs: 20, ...config } } }] });
}

it("rechecks just the recorded GET and keeps an accepted job bound to its original leaf", async ctx => {
  let posts = 0, reads = 0;
  const origin = await listener(ctx, (req, res) => {
    if (req.method === "POST") { posts++; res.writeHead(202).end('{"id":0,"state":"queued"}'); return; }
    expect(req.url).toBe("/status/0");
    reads++; res.end(reads === 1 ? '{"state":"running"}' : '{"state":"done","result":{"saved":true}}');
  });
  const base = job(origin), cap = base.capabilities[0], binding = cap.binding;
  if (binding.type !== "http") throw new Error("Expected HTTP fixture");
  const pkg = validateConnectPackage({ ...base, capabilities: [{ ...cap, binding: { ...binding, job: { ...binding.job, maxPolls: 1 } } }] });
  const driver = new DriverDispatcher(), progress: JobObservation[] = []; let monitor: DriverJobMonitor | undefined;
  try {
    const submitted = await driver.executeCapability(pkg, "start", {}, { onJobMonitor: value => { monitor = value; return observation => progress.push(observation); } });
    expect(submitted.errorKind).toBe("job_unknown");
    expect(monitor).toMatchObject({ packageId: "jobs", capabilityId: "start", steps: [], handle: 0, proof: { method: "GET", address: "template" } });
    expect(progress).toMatchObject([{ state: "pending" }]); expect([posts, reads]).toEqual([1,1]);
    expect(JSON.stringify(monitor)).not.toContain(origin); expect(JSON.stringify(monitor)).not.toContain("Fixture marker");
    expect(await driver.observeJob(pkg, monitor!, {}, {}, Date.now() + 60000)).toMatchObject({ state: "deferred" });
    await expect(driver.observeJob({ ...pkg, capabilities: [{ ...pkg.capabilities[0], name: "Changed" }] }, monitor!)).rejects.toMatchObject({ status: 412 });
    await expect(driver.observeJob(pkg, monitor!, { statusUrl: origin + "/different" })).rejects.toMatchObject({ status: 412 });
    expect([posts, reads]).toEqual([1,1]);
    expect(await driver.observeJob(pkg, monitor!)).toMatchObject({ state: "completed", output: { saved: true } });
    expect([posts, reads]).toEqual([1,2]);
  } finally { await driver.close(); }
});

it("requires a matching original address and authorization for a response-header monitor without an ID", async ctx => {
  const auth: (string | undefined)[] = []; let submits = 0;
  const origin = await listener(ctx, (req, res) => {
    if (req.method === "POST") { submits++; res.writeHead(202, { "Operation-Location": "/monitor?token=fixture-private" }).end(); return; }
    auth.push(req.headers.authorization);
    res.end(auth.length === 1 ? '{"state":"pending"}' : '{"state":"done","result":false}');
  });
  const base = headerJob(origin, { handleHeader: undefined, maxPolls: 1 }), cap = base.capabilities[0];
  const pkg = validateConnectPackage({ ...base, capabilities: [{ ...cap, binding: { ...cap.binding, headers: { Authorization: "Bearer {{key}}" } } }] });
  const d = new DriverDispatcher(); let monitor: DriverJobMonitor | undefined;
  try {
    await d.executeCapability(pkg, "start", { key: "original-private" }, { onJobMonitor: v => { monitor = v; } });
    expect(monitor?.handle).toBeUndefined(); expect(monitor?.proof.authorization).toBe(true);
    expect(JSON.stringify(monitor)).not.toMatch(/fixture-private|original-private|\/monitor/);
    await expect(d.observeJob(pkg, monitor!)).rejects.toMatchObject({ status: 400 });
    const statusUrl = origin + "/monitor?token=fixture-private";
    await expect(d.observeJob(pkg, monitor!, { args: { key: "changed" }, statusUrl })).rejects.toMatchObject({ status: 412 });
    await expect(d.observeJob(pkg, monitor!, { args: { key: "original-private" }, statusUrl: statusUrl + "2" })).rejects.toMatchObject({ status: 412 });
    expect(auth).toHaveLength(1);
    expect(await d.observeJob(pkg, monitor!, { args: { key: "original-private" }, statusUrl })).toMatchObject({ state: "completed", output: false });
    expect(auth).toEqual(["Bearer original-private","Bearer original-private"]); expect(submits).toBe(1);
  } finally { await d.close(); }
});

it("keeps a successful original result if its monitor observer fails, and never resumes a status POST", async ctx => {
  let posts = 0;
  const origin = await listener(ctx, (req, res) => {
    posts++; res.end(req.url === "/submit" ? '{"id":"17"}' : '{"state":"done","result":7}');
  });
  const d = new DriverDispatcher(), pkg = job(origin, origin, "POST"); let monitor: DriverJobMonitor | undefined;
  try {
    expect(await d.executeCapability(pkg, "start", {}, { onJobMonitor: m => { monitor = m; throw new Error("fixture unavailable"); } }))
      .toMatchObject({ ok: true, output: 7, jobMonitorWarning: expect.any(String) });
    await expect(d.observeJob(pkg, monitor!)).rejects.toMatchObject({ status: 409 }); expect(posts).toBe(2);
  } finally { await d.close(); }
});

it("shares one verified GET, isolates caller data and detaches cancelled watchers independently", async ctx => {
  let posts = 0, reads = 0, received!: () => void, finish!: () => void, disconnected = false;
  const started = new Promise<void>(resolve => { received = resolve; });
  const origin = await listener(ctx, (req, res) => {
    if (req.method === "POST") { posts++; res.writeHead(202).end('{"id":"one"}'); return; }
    if (++reads === 1) { res.end('{"state":"running"}'); return; }
    res.on("close", () => { if (!res.writableEnded) disconnected = true; });
    finish = () => res.end('{"state":"done","result":{"value":17}}'); received();
  });
  const base = job(origin), cap = base.capabilities[0]; if (cap.binding.type !== "http") throw new Error("Expected fixture");
  const pkg = validateConnectPackage({ ...base, capabilities: [{ ...cap, binding: { ...cap.binding, job: { ...cap.binding.job, maxPolls: 1 } } }] });
  const d = new DriverDispatcher(), stop = new AbortController(); let monitor: DriverJobMonitor | undefined;
  try {
    await d.executeCapability(pkg, "start", {}, { onJobMonitor: m => { monitor = m; } });
    const first = d.observeJob(pkg, monitor!, {}, { signal: stop.signal }).catch(error => error);
    await started;
    const peers = Array.from({ length: 12 }, () => d.observeJob(pkg, monitor!));
    const metadata = d.observeJob(pkg, monitor!, {}, {}, 0, false);
    await expect(d.observeJob(pkg, monitor!, { statusUrl: origin + "/other" })).rejects.toMatchObject({ status: 412 });
    await expect(d.observeJob(pkg, monitor!, {}, { beforeDriverStart() { throw new Error("caller no longer admitted"); } })).rejects.toThrow(/no longer admitted/);
    stop.abort(); expect((await first).name).toBe("AbortError"); expect(disconnected).toBe(false);
    finish(); const results = await Promise.all(peers);
    expect(results.every(r => r.state === "completed")).toBe(true);
    if (results[0].state !== "completed" || results[1].state !== "completed") throw new Error("Missing result");
    (results[0].output as { value: number }).value = 99;
    expect(results[1].output).toEqual({ value: 17 });
    expect(await metadata).toMatchObject({ state: "completed", output: undefined });
    expect([posts, reads]).toEqual([1,2]); expect(d.getLoad().active).toBe(0);
  } finally { stop.abort(); await d.close(); }
});

it("carries a throttled GET's next check across observers even when its error body remains open", async ctx => {
  let gets = 0, disconnected!: () => void;
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  const origin = await listener(ctx, (req,res) => {
    if (req.method === "POST") { res.writeHead(202).end('{"id":"limited"}'); return; }
    if (++gets === 1) res.end('{"state":"pending"}');
    else { res.once("close", disconnected); res.writeHead(429, { "Retry-After": "60" }).flushHeaders(); }
  });
  const base = job(origin), cap = base.capabilities[0]; if (cap.binding.type !== "http") throw new Error("Expected fixture");
  const pkg = validateConnectPackage({ ...base, capabilities: [{ ...cap, binding: { ...cap.binding, job: { ...cap.binding.job, maxPolls: 1 } } }] });
  const d = new DriverDispatcher(); let m: DriverJobMonitor | undefined;
  try {
    await d.executeCapability(pkg,"start",{}, { onJobMonitor: monitor => { m = monitor; } });
    const limited = await d.observeJob(pkg, m!, {}, { timeoutMs: 1200 });
    expect(limited).toMatchObject({ state: "unavailable", httpStatus: 429 });
    await closed;
    expect(await d.observeJob(pkg,m!)).toMatchObject({state:"deferred",nextCheckAt: "nextCheckAt" in limited ? limited.nextCheckAt : undefined});
    expect(gets).toBe(2);
  } finally { await d.close(); }
});

it("keeps the known status and does not retry a permanent refusal with an unreadable diagnostic", async ctx => {
  let reads = 0;
  const origin = await listener(ctx, (req, res) => {
    if (req.method === "POST") res.writeHead(202).end('{"id":9}');
    else { reads++; res.writeHead(404).end(Buffer.from([0xff])); }
  });
  const d = new DriverDispatcher();
  try {
    const result = await d.executeCapability(job(origin), "start", {});
    expect(result).toMatchObject({ ok: false, errorKind: "job_unknown", error: expect.stringContaining("HTTP 404") });
    expect(reads).toBe(1);
  } finally { await d.close(); }
});

it("uses an accepted job's response headers before the body ends, relative to the final submission URL", async ctx => {
  let accepted = 0;
  const handles: (string | number)[] = [], queries: string[] = [];
  const origin = await listener(ctx, (req, res) => {
    if (req.url === "/submit") { res.writeHead(307, { Location: "/v2/start" }).end(); return; }
    if (req.url === "/v2/start") {
      accepted++; res.writeHead(202, { "Operation-Location": "status/7?watch=fixture", "Operation-Id": "id-7" }).flushHeaders();
      return;
    }
    queries.push(req.method + " " + req.url);
    res.end(JSON.stringify({ state: "done", result: handles.length === 1 && req.headers.authorization === "Fixture marker" }));
  });
  const driver = new DriverDispatcher();
  try {
    const pkg = headerJob(origin);
    expect(await driver.executeCapability(pkg, "start", {}, { dryRun: true })).toMatchObject({ output: { asyncJobStatusHeader: "Operation-Location" } });
    const result = await driver.executeCapability(pkg, "start", {}, { timeoutMs: 2500, onJobAccepted: job => handles.push(job.handle) });
    expect(result).toMatchObject({ ok: true, output: true, jobs: [{ packageId: "jobs", capabilityId: "start", steps: [], handle: "id-7" }] });
    expect(JSON.stringify(result.jobs)).not.toContain("watch=");
    expect([accepted, handles, queries]).toEqual([1, ["id-7"], ["GET /v2/status/7?watch=fixture"]]);
  } finally { await driver.close(); }
});

it("retains a header job ID when the configured monitor is missing or on a different origin", async ctx => {
  let unexpected = 0, sets = 0;
  const other = await listener(ctx, (_, res) => { unexpected++; res.end(); });
  const origin = await listener(ctx, (req, res) => {
    if (req.url !== "/submit") unexpected++;
    res.writeHead(202, { "Operation-Id": "job", ...(sets++ === 0 ? { "Operation-Location": other + "/status" } : {}) }).end();
  });
  const driver = new DriverDispatcher();
  try {
    for (const error of [/responding HTTP origin/, /Missing job status/]) {
      expect(await driver.executeCapability(headerJob(origin), "start")).toMatchObject({ ok: false, errorKind: "job_unknown",
        jobHandle: "job", error: expect.stringMatching(error), jobs: [{ handle: "job" }] });
    }
    expect([sets, unexpected]).toEqual([2, 0]);
  } finally { await driver.close(); }
});

it("validates a single monitor and a single persistable handle source", () => {
  const base = { statePointer: "/state", terminalStates: ["done"] };
  for (const fields of [{}, { statusUrlTemplate: "x", statusUrlHeader: "Location" },
    { statusUrlHeader: "Location", handlePointer: "/id", handleHeader: "Job-Id" },
    { statusUrlHeader: "Operation-Location", handleHeader: "operation-location" },
    { statusUrlHeader: "Location", handleHeader: "Set-Cookie" }, { statusUrlHeader: "bad header" }]) {
    expect(HttpJobPollingSchema.safeParse({ ...base, ...fields }).success).toBe(false);
  }
});

it("records a header job ID even if the submission body disconnects", async ctx => {
  let closeBody!: () => void, requests = 0;
  const origin = await listener(ctx, (req, res) => {
    requests++;
    res.writeHead(202, { "Operation-Id": "accepted-id" }).write("{");
    closeBody = () => res.destroy();
  });
  const driver = new DriverDispatcher();
  try {
    const pkg = headerJob(origin, { statusUrlHeader: undefined, statusUrlTemplate: origin + "/status/{{handle}}" });
    expect(await driver.executeCapability(pkg, "start", {}, { onJobAccepted: () => closeBody() })).toMatchObject({
      ok: false, errorKind: "job_unknown", jobHandle: "accepted-id", jobs: [{ handle: "accepted-id" }],
    });
    expect(requests).toBe(1);
  } finally { await driver.close(); }
});

it("honors Retry-After on submission and recovers from throttled status GETs", async ctx => {
  let submitted = 0, firstPoll = 0, submissions = 0, polls = 0;
  const origin = await listener(ctx, (req, res) => {
    if (req.url === "/submit") {
      submitted = performance.now(); submissions++;
      res.writeHead(202, { "Retry-After": "1" }).end('{"id":"slow"}');
    } else {
      firstPoll ||= performance.now();
      if (++polls === 1) res.writeHead(429, { "Retry-After": "0" }).end();
      else if (polls === 2) res.writeHead(503, { "Retry-After": "invalid date" }).end();
      else res.end('{"state":"done","result":"saved"}');
    }
  });
  const driver = new DriverDispatcher();
  try {
    expect(await driver.executeCapability(job(origin), "start", {}, { timeoutMs: 4000 })).toMatchObject({ ok: true, output: "saved" });
    expect(firstPoll - submitted).toBeGreaterThanOrEqual(970);
    expect([submissions, polls]).toEqual([1, 3]);
  } finally { await driver.close(); }
});

it("keeps the handle and the original deadline while waiting for a status retry date", async ctx => {
  let submissions = 0, polls = 0;
  const origin = await listener(ctx, (req, res) => {
    if (req.url === "/submit") { submissions++; res.writeHead(202).end('{"id":0}'); }
    else { polls++; res.writeHead(202, { "Retry-After": new Date(Date.now() + 60_000).toUTCString() }).end('{"state":"pending"}'); }
  });
  const driver = new DriverDispatcher();
  try {
    expect(await driver.executeCapability(job(origin), "start", {}, { timeoutMs: 500 })).toMatchObject({
      ok: false, errorKind: "job_unknown", jobHandle: 0, output: { state: "pending" },
    });
    expect([submissions, polls]).toEqual([1, 1]);
  } finally { await driver.close(); }
});

it("reports a submitted job as unknown with its original handle if the caller stops polling", async ctx => {
  let submissions = 0, polls = 0;
  let pending!: () => void;
  const polling = new Promise<void>(resolve => { pending = resolve; });
  const origin = await listener(ctx, (req, res) => {
    if (req.url === "/submit") { submissions++; res.writeHead(202).end('{"id":"job-7","state":"queued"}'); }
    else if (++polls === 1) res.end('{"state":"running"}');
    else pending();
  });
  const driver = new DriverDispatcher();
  const stop = new AbortController();
  try {
    const running = driver.executeCapability(job(origin), "start", {}, { signal: stop.signal, timeoutMs: 2500 });
    await polling;
    stop.abort(new Error("observer disconnected"));
    expect(await running).toMatchObject({ ok: false, errorKind: "job_unknown", jobHandle: "job-7",
      output: { state: "running" }, error: expect.stringContaining("observer disconnected") });
    expect(submissions).toBe(1);
  } finally { stop.abort(); await driver.close(); }
});

it("keeps the accepted state when a status POST cannot confirm its outcome", async ctx => {
  let posts = 0, polls = 0;
  const origin = await listener(ctx, (req, res) => {
    if (req.url === "/submit") { posts++; res.writeHead(202).end('{"id":"job-9","state":"queued"}'); }
    else { polls++; req.socket.destroy(); }
  });
  const driver = new DriverDispatcher();
  try {
    expect(await driver.executeCapability(job(origin, origin, "POST"), "start")).toMatchObject({
      ok: false, errorKind: "job_unknown", jobHandle: "job-9", output: { state: "queued" },
    });
    expect([posts, polls]).toEqual([1, 1]);
  } finally { await driver.close(); }
});

it("restricts submission authorization to status checks on the same origin", async ctx => {
  let sameOriginAuthorized = false;
  let otherOriginAnonymous = false;
  const submit = await listener(ctx, (req, res) => {
    if (req.url === "/submit") res.writeHead(202).end('{"id":"abc","state":"queued"}');
    else { sameOriginAuthorized = req.headers.authorization === "Fixture marker"; res.end('{"state":"done","result":1}'); }
  });
  const other = await listener(ctx, (req, res) => {
    otherOriginAnonymous = req.headers.authorization === undefined;
    res.end('{"state":"done","result":2}');
  });
  const driver = new DriverDispatcher();
  try {
    expect((await driver.executeCapability(job(submit), "start")).output).toBe(1);
    expect((await driver.executeCapability(job(submit, other), "start")).output).toBe(2);
    expect([sameOriginAuthorized, otherOriginAnonymous]).toEqual([true, true]);
  } finally { await driver.close(); }
});

it("keeps uncertain jobs visible through nested pipeline fallback policies", async ctx => {
  let submissions = 0;
  const origin = await listener(ctx, (req, res) => {
    if (req.url === "/submit") { submissions++; res.writeHead(202).end('{"id":"job-11","state":"queued"}'); }
    else res.writeHead(404).end("unavailable");
  });
  const base = job(origin), start = base.capabilities[0];
  const pipeline = (id: string, stepId: string, target: string) => ({ ...start, id, binding: { type: "pipeline",
    steps: [{ id: stepId, capabilityId: target, onError: "fallback", fallbackValue: "unused" }] } });
  const pkg = validateConnectPackage({ ...base, capabilities: [start, pipeline("inner", "submit", "start"), pipeline("outer", "child", "inner")] });
  const driver = new DriverDispatcher();
  try {
    expect(await driver.executeCapability(pkg, "outer")).toMatchObject({ ok: false, errorKind: "job_unknown", jobHandle: "job-11",
      jobs: [{ packageId: "jobs", capabilityId: "start", steps: ["child", "submit"], handle: "job-11" }],
      output: { failedStep: "child" } });
    expect(submissions).toBe(1);
  } finally { await driver.close(); }
});

it("reports the actual failing parallel step and every sibling already completed", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-wave-diagnostics-"));
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "fast.mjs");
  await writeFile(script, "import {writeFileSync} from 'node:fs'; export default () => { setImmediate(()=>writeFileSync(new URL('./done',import.meta.url),'ready')); return 42; };");
  let acceptRequest!: (send: () => void) => void;
  const failing = new Promise<() => void>(resolve => { acceptRequest = resolve; });
  const origin = await listener(ctx, (req, res) => {
    if (req.url === "/bad") acceptRequest(() => res.writeHead(503).end("offline"));
  });
  const base = job(origin), cap = { ...base.capabilities[0], safetyLevel: "read-only" };
  const http = (id: string) => ({ ...cap, id, binding: { type: "http", method: "GET", urlTemplate: origin + "/" + id } });
  const ids = ["slow", "bad", "done"];
  const pkg = validateConnectPackage({ ...base, capabilities: [http("slow"), http("bad"),
    { ...cap, id: "done", binding: { type: "script", entryFile: script } },
    { ...cap, id: "flow", binding: { type: "pipeline", parallel: true, steps: ids.map(id => ({ id, capabilityId: id })) } }] });
  const driver = new DriverDispatcher();
  try {
    const task = driver.executeCapability(pkg, "flow", {}, { timeoutMs: 3000 });
    const sendFailure = await failing;
    await expect.poll(() => readFile(join(dir, "done"), "utf8").catch(() => "")).toBe("ready");
    sendFailure();
    expect(await task).toMatchObject({ ok: false, errorKind: "http_error", error: expect.stringContaining("HTTP 503"),
      output: { failedStep: "bad", completedSteps: ["done"] } });
  } finally { await driver.close(); }
});
