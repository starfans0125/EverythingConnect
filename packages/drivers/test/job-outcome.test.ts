import { createServer, type RequestListener } from "node:http";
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
