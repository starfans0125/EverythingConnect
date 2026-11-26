import { createServer, type RequestListener } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, type TestContext } from "vitest";
import { DriverDispatcher } from "../dist/index.js";
import { validateConnectPackage } from "@everything-connect/ir";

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
