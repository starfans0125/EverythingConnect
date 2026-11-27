import { createServer, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { validateConnectPackage } from "@everything-connect/ir";
import { DriverDispatcher, JsonlProcessDriver, deadline, runFile } from "../dist/index.js";

function reader(url: string) {
  return validateConnectPackage({ irVersion: "2.0", id: "deadline", name: "Deadline", version: "1", description: "",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false },
    capabilities: ["hold", "write"].map(id => ({ id, name: id, description: id, safetyLevel: id === "hold" ? "read-only" : "mutating",
      inputSchema: { type: "object" }, evidence: [], binding: { type: "http", method: id === "hold" ? "GET" : "POST", urlTemplate: url + "/" + id } })) });
}

it("expires a queued write before a package slot opens and never sends it later", async () => {
  let hold!: (res: ServerResponse) => void;
  const received = new Promise<ServerResponse>(resolve => { hold = resolve; });
  let writes = 0;
  const server = createServer((req, res) => { if (req.url === "/hold") hold(res); else { writes++; res.end("saved"); } });
  const driver = new DriverDispatcher(undefined, { maxConcurrentPerPackage: 1 });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture listener");
    const pkg = reader("http://127.0.0.1:" + address.port);
    const first = driver.executeCapability(pkg, "hold", {}, { timeoutMs: 4000 });
    const response = await received;
    const queued = driver.executeCapability(pkg, "write", {}, { timeoutMs: 55 });
    const beforeRelease = await Promise.race([queued, delay(500, "still waiting")]);
    response.end("done");
    await Promise.all([first, queued]);
    expect(beforeRelease).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(writes).toBe(0);
    expect((await driver.executeCapability(pkg, "write")).ok).toBe(true);
    expect(writes).toBe(1);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await driver.close();
  }
});

it("retains the originating timeout or caller cancellation through driver layers", async () => {
  const timeout = await runFile(process.execPath, ["-e", "setTimeout(()=>{},2000)"], { signal: AbortSignal.timeout(70), timeoutMs: 1000 });
  expect(timeout.errorKind).toBe("timeout");
  const controller = new AbortController();
  const stream = new JsonlProcessDriver().execute({ type: "jsonl", command: process.execPath, args: ["-e", "setTimeout(()=>{},2000)"],
    requestTemplate: {}, settledPointer: "/done" }, {}, { signal: controller.signal, timeoutMs: 1000 });
  controller.abort(new Error("caller stopped"));
  expect(await stream).toMatchObject({ ok: false, errorKind: "cancelled", error: "caller stopped" });
});

it("reuses an inherited tighter deadline and still permits a shorter driver timeout", () => {
  const outer = deadline({ timeoutMs: 1000 });
  expect(deadline({ signal: outer, timeoutMs: 2000 })).toBe(outer);
  expect(deadline({ signal: outer, timeoutMs: 50 })).not.toBe(outer);
});

it("preserves step diagnostics and refuses a fallback after the whole pipeline expires", async () => {
  const driver = new DriverDispatcher();
  const base = reader("http://127.0.0.1");
  const pkg = validateConnectPackage({ ...base, capabilities: [
    { ...base.capabilities[0], id: "slow", binding: { type: "exec", binary: process.execPath, argsTemplate: ["-e", "setTimeout(()=>{},2000)"] } },
    { ...base.capabilities[0], id: "flow", binding: { type: "pipeline", steps: [
      { id: "lookup", capabilityId: "slow", onError: "fallback", fallbackValue: "default" },
    ] } },
  ] });
  try {
    expect(await driver.executeCapability(pkg, "flow", {}, { timeoutMs: 70 })).toMatchObject({
      ok: false, errorKind: "timeout", output: { failedStep: "lookup", completedSteps: [] },
    });
  } finally { await driver.close(); }
});

it("drains active and queued drivers on close and never admits a late write", async () => {
  let started!: () => void;
  const active = new Promise<void>(resolve => { started = resolve; });
  let writes = 0;
  const server = createServer((req, res) => { if (req.url === "/hold") started(); else { writes++; res.end("saved"); } });
  const driver = new DriverDispatcher(undefined, { maxConcurrentPerPackage: 1, maxQueuedPerPackage: 2 });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const pkg = reader("http://127.0.0.1:" + address.port);
    const running = driver.executeCapability(pkg, "hold");
    await active;
    const stop = new AbortController();
    const cancelled = driver.executeCapability(pkg, "write", {}, { signal: stop.signal });
    const waiting = driver.executeCapability(pkg, "write");
    expect(driver.getLoad()).toMatchObject({ active: 1, queued: 2 });
    stop.abort();
    expect((await cancelled).errorKind).toBe("cancelled");
    expect(driver.getLoad().queued).toBe(1);
    const replacement = driver.executeCapability(pkg, "write");
    await driver.close();
    for (const outcome of await Promise.all([running, waiting, replacement, driver.executeCapability(pkg, "write")])) {
      expect(outcome).toMatchObject({ ok: false, errorKind: "cancelled" });
    }
    expect(driver.getLoad()).toMatchObject({ active: 0, queued: 0 });
    expect(writes).toBe(0);
  } finally { await driver.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it("does not retry or substitute a pipeline fallback after its final admission check rejects the call", async () => {
  const driver = new DriverDispatcher();
  const cap = reader("http://127.0.0.1").capabilities[0];
  const leaf = { ...cap, id: "leaf", binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] } };
  const pkg = validateConnectPackage({ ...reader("http://127.0.0.1"), capabilities: [leaf,
    { ...cap, id: "inner", binding: { type: "pipeline", steps: [{ id: "stale", capabilityId: "leaf",
      retry: { maxAttempts: 3, backoffMs: 0 }, onError: "fallback", fallbackValue: "unused" }] } },
    { ...cap, id: "outer", binding: { type: "pipeline", steps: [{ id: "nested", capabilityId: "inner", onError: "skip" }] } },
  ] });
  let checks = 0;
  try {
    const result = await driver.executeCapability(pkg, "outer", {}, { beforeDriverStart() { checks++; throw new Error("revision changed"); } });
    expect(result).toMatchObject({ ok: false, errorKind: "admission_rejected", error: expect.stringContaining("revision changed") });
    expect(checks).toBe(1);
  } finally { await driver.close(); }
});

it("does not enter a driver when an asynchronous admission check finishes after timeout", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let writes = 0;
  const server = createServer((_req, res) => { writes++; res.end("saved"); });
  const driver = new DriverDispatcher();
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const pkg = reader("http://127.0.0.1:" + address.port);
    expect(await driver.executeCapability(pkg, "write", {}, { timeoutMs: 50, beforeDriverStart: () => gate }))
      .toMatchObject({ ok: false, errorKind: "timeout" });
    release();
    await driver.close();
    expect(writes).toBe(0);
  } finally {
    release(); await driver.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});


it("rejects an overdue synchronous admission before sending a write or using a pipeline fallback", async () => {
  let writes = 0, now = 100;
  const server = createServer((_req, res) => { writes++; res.end("saved"); });
  const driver = new DriverDispatcher();
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture port");
    const base = reader("http://127.0.0.1:" + address.port);
    const write = base.capabilities[1];
    const pkg = validateConnectPackage({ ...base, capabilities: [write, { ...write, id: "flow",
      binding: { type: "pipeline", steps: [{ id: "save", capabilityId: write.id, onError: "fallback", fallbackValue: "unused" }] } }] });
    const context = { timeoutMs: 1000, beforeDriverStart() { now += 2000; } };
    expect(await driver.executeCapability(pkg, "write", {}, context)).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(await driver.executeCapability(pkg, "flow", {}, context)).toMatchObject({
      ok: false, errorKind: "timeout", output: { failedStep: "save", completedSteps: [] },
    });
    expect(writes).toBe(0);
  } finally { clock.mockRestore(); await driver.close(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
});

it("bounds total work, rotates waiting packages and removes cancelled work before dispatch", async () => {
  const driver = new DriverDispatcher(undefined, { maxConcurrentTotal: 1, maxQueuedTotal: 4, maxConcurrentPerPackage: 1 });
  const seen: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const run = (id: string, name: string, signal?: AbortSignal) => {
    const pkg = validateConnectPackage({ irVersion: "2.0", id, name: id, version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
      exposedProtocols: { cli: true, acp: false, mcp: false }, capabilities: [{ id: "read", name: "Read", description: "",
        evidence: [], safetyLevel: "read-only", inputSchema: { type: "object" }, binding: { type: "sqlite", dbPath: ":memory:", sql: "SELECT 1" } }] });
    return driver.executeCapability(pkg, "read", {}, { signal, beforeDriverStart: async ({ queued }) => {
      seen.push(name + (queued ? "/queued" : "")); if (name === "a1") await gate;
    } });
  };
  try {
    const first = run("a", "a1"); await expect.poll(() => seen).toEqual(["a1"]);
    const stop = new AbortController();
    const waiting = [run("a", "a2"), run("a", "a3"), run("b", "b1"), run("c", "c1", stop.signal)];
    expect(driver.getLoad()).toMatchObject({ active: 1, queued: 4, maxConcurrentTotal: 1, maxQueuedTotal: 4 });
    expect(await run("d", "rejected")).toMatchObject({ ok: false, errorKind: "queue_full" });
    stop.abort(); await waiting[3]; expect(driver.getLoad().queued).toBe(3);
    release(); await Promise.all([first, ...waiting]);
    expect(seen).toEqual(["a1", "a2/queued", "b1/queued", "a3/queued"]);
    expect(driver.getLoad()).toMatchObject({ active: 0, queued: 0 });
  } finally { release(); await driver.close(); }
});
