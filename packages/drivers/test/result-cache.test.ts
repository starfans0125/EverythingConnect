import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { validateConnectPackage, type Capability } from "@everything-connect/ir";
import { DriverDispatcher, DriverSessionManager } from "../dist/index.js";

function reader(id: string, binding: Capability["binding"]) {
  return validateConnectPackage({
    irVersion: "2.0", id, name: id, version: "1.0.0", description: "Cached read fixture",
    sourceType: "custom", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false },
    capabilities: [{ id: "read", name: "Read", description: "Read", safetyLevel: "read-only", cacheTtlMs: 60_000,
      inputSchema: { type: "object" }, evidence: [], binding }],
  });
}

it("isolates cached reads by working directory and session, and honors cancellation on hits", async () => {
  const root = await mkdtemp(join(tmpdir(), "ec-cache-scope-"));
  const driver = new DriverDispatcher();
  const session = new DriverSessionManager();
  try {
    const pkg = reader("local-reader", { type: "exec", binary: process.execPath,
      argsTemplate: ["-e", "process.stdout.write(require('node:fs').readFileSync('label'))"] });
    for (const label of ["one", "two"]) {
      const cwd = join(root, label);
      await mkdir(cwd);
      await writeFile(join(cwd, "label"), label);
      const result = await driver.executeCapability(pkg, "read", {}, { cwd });
      expect(result).toMatchObject({ ok: true, output: label });
      expect(result.cacheHit).toBeUndefined();
      expect((await driver.executeCapability(pkg, "read", {}, { cwd })).cacheHit).toBe(true);
    }
    const cwd = join(root, "one");
    expect((await driver.executeCapability(pkg, "read", {}, { cwd, sessionPool: session })).cacheHit).toBeUndefined();
    expect((await driver.executeCapability(pkg, "read", {}, { cwd, sessionPool: session })).cacheHit).toBe(true);
    expect(await driver.executeCapability(pkg, "read", {}, { cwd, signal: AbortSignal.abort() }))
      .toMatchObject({ ok: false, errorKind: "cancelled" });
  } finally {
    await Promise.all([driver.close(), session.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

it("refreshes a cached pipeline when a transitive binding changes", async () => {
  const driver = new DriverDispatcher();
  const pipeline = (id: string, child: string) => reader(id, { type: "pipeline",
    steps: [{ id: "child", packageId: child, capabilityId: "read" }] });
  const root = pipeline("root", "middle");
  const middle = pipeline("middle", "leaf");
  const leaf = (value: string) => reader("leaf", { type: "exec", binary: process.execPath, argsTemplate: ["-e", "process.stdout.write(process.argv[1])", value] });
  const packages = new Map([[middle.id, middle], ["leaf", leaf("before")]]);
  const context = { resolvePackage: (id: string) => packages.get(id) };
  try {
    const first = await driver.executeCapability(root, "read", {}, context);
    expect(first.output).toMatchObject({ lastOutput: { lastOutput: "before" } });
    expect((await driver.executeCapability(root, "read", {}, context)).cacheHit).toBe(true);
    expect(await driver.executeCapability(root, "read", {}, { ...context, signal: AbortSignal.abort() }))
      .toMatchObject({ ok: false, output: { failedStep: "child", completedSteps: [] } });
    packages.set("leaf", leaf("after"));
    const changed = await driver.executeCapability(root, "read", {}, context);
    expect(changed.output).toMatchObject({ lastOutput: { lastOutput: "after" } });
    expect(changed.cacheHit).toBeUndefined();
  } finally { await driver.close(); }
});

it("keeps an in-flight read from refilling a cleared cache", async () => {
  let receiveFirst!: (response: ServerResponse) => void;
  const firstResponse = new Promise<ServerResponse>(resolve => { receiveFirst = resolve; });
  let calls = 0;
  const server = createServer((_req, res) => {
    if (++calls === 1) receiveFirst(res);
    else res.end(String(calls));
  });
  const driver = new DriverDispatcher();
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const pkg = reader("remote", { type: "http", method: "GET", urlTemplate: `http://127.0.0.1:${address.port}` });
    const initial = driver.executeCapability(pkg, "read");
    const res = await firstResponse;
    driver.clearResultCache();
    res.end("1");
    expect((await initial).ok).toBe(true);
    expect((await driver.executeCapability(pkg, "read")).cacheHit).toBeUndefined();
    expect((await driver.executeCapability(pkg, "read")).cacheHit).toBe(true);
    expect(calls).toBe(2);
  } finally {
    await driver.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("supports disabling the cache and rejects limits that cannot make progress", async () => {
  expect(() => new DriverDispatcher(undefined, { maxConcurrentPerPackage: 0 })).toThrow(/positive integer/);
  expect(() => new DriverDispatcher(undefined, { maxResultCacheEntries: NaN })).toThrow(/nonnegative integer/);
  const driver = new DriverDispatcher(undefined, { maxResultCacheEntries: 0 });
  try {
    const pkg = reader("version", { type: "exec", binary: process.execPath, argsTemplate: ["--version"] });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await driver.executeCapability(pkg, "read");
      expect(result.ok).toBe(true);
      expect(result.cacheHit).toBeUndefined();
    }
  } finally { await driver.close(); }
});

it("bounds cached result bytes, evicts least-recently used reads and keeps oversized reads usable", async () => {
  expect(() => new DriverDispatcher(undefined, { maxResultCacheBytes: -1 })).toThrow(/nonnegative integer/);
  const pkg = reader("labels", { type: "sqlite", dbPath: ":memory:", sql: "SELECT ? AS label", params: ["label"] });
  const driver = new DriverDispatcher(undefined, { maxResultCacheBytes: 2500 });
  const read = (label: string) => driver.executeCapability(pkg, "read", { label });
  try {
    const a = "a".repeat(800), b = "b".repeat(800), c = "c".repeat(800);
    await read(a); await read(b);
    expect((await read(a)).cacheHit).toBe(true);
    await read(c);
    expect(driver.getResultCacheStats()).toMatchObject({ entries: 2, maxBytes: 2500 });
    expect(driver.getResultCacheStats().bytes).toBeLessThanOrEqual(2500);
    expect((await read(a)).cacheHit).toBe(true);
    expect((await read(b)).cacheHit).toBeUndefined();
    const large = "大".repeat(2500);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await read(large);
      expect(result.output).toEqual([{ label: large }]); expect(result.cacheHit).toBeUndefined();
    }
    driver.clearResultCache();
    expect(driver.getResultCacheStats()).toMatchObject({ entries: 0, bytes: 0 });
  } finally { await driver.close(); }
});

it("invalidates cached reads across packages that share the target of a write", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-cache-write-")), dbPath = join(root, "metrics.db");
  const driver = new DriverDispatcher();
  ctx.onTestFinished(async () => { await driver.close(); await rm(root, { recursive: true, force: true }); });
  const query = reader("summary", { type: "sqlite", dbPath, sql: "SELECT count(*) AS count FROM metrics" });
  const writer = (sql: string) => validateConnectPackage({ ...query, id: "ingest", capabilities: [{
    ...query.capabilities[0], id: "write", cacheTtlMs: undefined, safetyLevel: "mutating",
    binding: { type: "sqlite", dbPath, sql, mode: "read-write" },
  }] });
  const write = writer("INSERT INTO metrics VALUES (1)");
  expect((await driver.executeCapability(writer("CREATE TABLE metrics(id INTEGER)"), "write")).ok).toBe(true);
  expect((await driver.executeCapability(query, "read")).output).toEqual([{ count: 0 }]);
  expect((await driver.executeCapability(write, "write", {}, { dryRun: true })).ok).toBe(true);
  expect((await driver.executeCapability(query, "read")).cacheHit).toBe(true);
  expect((await driver.executeCapability(write, "write")).ok).toBe(true);
  expect((await driver.executeCapability(query, "read")).output).toEqual([{ count: 1 }]);
});

it("reclaims expired entries without displacing older live results", async () => {
  const driver = new DriverDispatcher(undefined, { maxResultCacheEntries: 2 });
  const query = (id: string, ttl: number) => {
    const pkg = reader(id, { type: "sqlite", dbPath: ":memory:", sql: "SELECT 42 AS value" });
    pkg.capabilities[0].cacheTtlMs = ttl;
    return pkg;
  };
  try {
    const live = query("live", 60_000), short = query("short", 20);
    await driver.executeCapability(live, "read"); await driver.executeCapability(short, "read");
    await new Promise(done => setTimeout(done, 45));
    const stats = driver.getResultCacheStats();
    expect(stats.entries).toBe(1); expect(stats.bytes).toBeGreaterThan(0);
    await driver.executeCapability(query("later", 60_000), "read");
    expect((await driver.executeCapability(live, "read")).cacheHit).toBe(true);
    expect(driver.getResultCacheStats().entries).toBe(2);
    driver.clearResultCache(); expect(driver.getResultCacheStats()).toMatchObject({ entries: 0, bytes: 0 });
  } finally { await driver.close(); }
});

it("keeps a slow earlier read from overwriting a newer observation of the same key", async () => {
  let hold!: (response: ServerResponse) => void, requests = 0;
  const started = new Promise<ServerResponse>(done => { hold = done; });
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    if (++requests === 1) hold(res); else res.end('{"revision":"new"}');
  });
  const driver = new DriverDispatcher();
  try {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const addr = server.address(); if (!addr || typeof addr === "string") throw new Error("Missing test listener");
    const pkg = reader("reports", { type: "http", method: "GET", urlTemplate: "http://127.0.0.1:" + addr.port });
    const read = () => driver.executeCapability(pkg, "read");
    const slow = read(), reply = await started;
    expect(await read()).toMatchObject({ ok: true, output: { revision: "new" } });
    reply.end('{"revision":"old"}');
    expect(await slow).toMatchObject({ ok: true, output: { revision: "old" } });
    expect(await read()).toMatchObject({ cacheHit: true, output: { revision: "new" } });
    expect(requests).toBe(2);
  } finally { await driver.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
});
