import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));

it("deduplicates calls across CLI processes and a subsequently started daemon", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-keyed-cli-"));
  const client = new DaemonClient({ stateDir });
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 });
  const run = (...args: string[]) => exec(process.execPath, [cli, ...args], {
    env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 10_000,
  });
  const invoke = (...extra: string[]) => run("call-once", "import.7", "sink", "append", "--json", ...extra);
  let first: ReturnType<typeof invoke> | undefined;
  try {
    const entryFile = join(stateDir, "append.mjs");
    await writeFile(entryFile, [
      'import { appendFile } from "node:fs/promises";',
      'import { existsSync } from "node:fs";',
      'import { setTimeout } from "node:timers/promises";',
      'export default async ({ value }) => {',
      '  await appendFile(new URL("./writes", import.meta.url), value + "\\n");',
      '  while (!existsSync(new URL("./release", import.meta.url))) await setTimeout(10);',
      '  return value;',
      '}',
    ].join("\n"));
    await client.register({
      irVersion: "2.0", id: "sink", name: "Sink", version: "1.0.0", sourceType: "custom",
      description: "CLI receipt fixture", sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false },
      capabilities: [{
        id: "append", name: "Append", description: "Append a value", safetyLevel: "mutating",
        inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
        binding: { type: "script", entryFile }, evidence: [],
      }],
    });

    first = invoke("--value", "first");
    // Observe a rejected launcher immediately even if the marker never appears.
    void first.catch(() => {});
    await expect.poll(() => readFile(join(stateDir, "writes"), "utf8").catch(() => ""), { timeout: 5_000 }).toBe("first\n");
    const [active] = await client.listReceipts();
    expect(active.state).toBe("dispatched");
    const lookup = (key: string, capability = "append") => run("receipt-key", key, "sink", capability, "--json");
    expect(JSON.parse((await lookup("import.7")).stdout)).toMatchObject({ id: active.id, state: "dispatched" });
    await expect(run("receipt", active.id, "--wait", "100", "--json")).rejects.toMatchObject({
      stderr: expect.stringContaining("last observed state dispatched"),
    });
    const watcher = run("receipt-key", "import.7", "sink", "append", "--wait", "5000", "--json");
    void watcher.catch(() => {});
    expect(await client.listReceipts(1, "completed")).toEqual([]);
    await Promise.all([1, 2, 3].map(() => expect(invoke("--value", "first", "--force-retry-unknown"))
      .rejects.toMatchObject({ stderr: expect.stringContaining("already in flight (receipt " + active.id + ")") })));

    await writeFile(join(stateDir, "release"), "");
    expect(JSON.parse((await first).stdout)).toMatchObject({ ok: true, output: "first", receiptId: active.id });
    expect(JSON.parse((await watcher).stdout)).toMatchObject({ id: active.id, state: "completed" });
    const locked = new DatabaseSync(join(stateDir, "receipts.sqlite"));
    try {
      locked.exec("BEGIN IMMEDIATE");
      expect(JSON.parse((await invoke("--value", "first")).stdout)).toMatchObject({ receiptId: active.id, deduplicated: true });
    } finally { locked.close(); }
    await daemon.start();
    expect(JSON.parse((await invoke("--value", "first")).stdout)).toMatchObject({
      ok: true, output: "first", receiptId: active.id, deduplicated: true,
    });
    await expect(invoke("--value", "changed")).rejects.toMatchObject({ stderr: expect.stringContaining("different arguments") });
    expect(JSON.parse((await run("receipt", active.id, "--json")).stdout)).toMatchObject({ state: "completed", id: active.id });
    const found = JSON.parse((await lookup("import.7")).stdout);
    expect(found).toMatchObject({ state: "completed", id: active.id });
    expect(found).not.toHaveProperty("cachedResult");
    await expect(lookup("import.7", "other")).rejects.toMatchObject({ stderr: expect.stringContaining("Unknown receipt") });
    expect(await readFile(join(stateDir, "writes"), "utf8")).toBe("first\n");

    const old = daemon.receiptStore.create({ packageId: "sink", capabilityId: "append", protocol: "cli", idempotencyKey: "import.8" });
    daemon.receiptStore.finish(old.id, { state: "unknown" });
    const second = ["call-once", "import.8", "sink", "append", "--value", "second", "--json"];
    await expect(run(...second)).rejects.toMatchObject({ stderr: expect.stringContaining(old.id) });
    const retried = JSON.parse((await run(...second, "--force-retry-unknown")).stdout);
    expect(retried).toMatchObject({ ok: true, output: "second" });
    expect(JSON.parse((await lookup("import.8")).stdout)).toMatchObject({ state: "completed", id: retried.receiptId });
    expect(retried.receiptId).not.toBe(old.id);
    expect(await readFile(join(stateDir, "writes"), "utf8")).toBe("first\nsecond\n");
    const filtered = JSON.parse((await run("receipt", "--state", "unknown", "--limit", "1", "--json")).stdout);
    expect(filtered).toMatchObject([{ id: old.id, state: "unknown" }]);
  } finally {
    if (first) {
      await writeFile(join(stateDir, "release"), "");
      await first.catch(() => {});
    }
    await Promise.all([client.close(), daemon.close()]);
    await rm(stateDir, { recursive: true, force: true });
  }
}, 20_000);

it("recovers the exact retry across CLI processes and a daemon restart without repeating the write", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-reviewed-cli-")), daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
  const client = new DaemonClient({ stateDir: dir });
  let writes = 0;
  const notes = createServer((_req, res) => {
    writes++;
    if (writes < 3) res.writeHead(503).end("fixture reply lost");
    else res.writeHead(200, { "Content-Type": "application/json" }).end('{"saved":true}');
  });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); notes.closeAllConnections();
    await new Promise<void>(resolve => notes.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  await new Promise<void>(resolve => notes.listen(0, "127.0.0.1", resolve));
  const address = notes.address(); if (!address || typeof address === "string") throw new Error("Missing fixture address");
  await client.register({ irVersion: "2.0", id: "notes", name: "Notes", version: "1", sourceType: "custom", description: "",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, acp: false, mcp: true }, capabilities: [
      { id: "save", name: "Save", description: "Record one note", safetyLevel: "mutating", inputSchema: { type: "object" }, evidence: [],
        binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + address.port + "/save" } },
    ] });
  const run = (...args: string[]) => exec(process.execPath, [cli, ...args], { env: { ...process.env, ECONNECT_HOME: dir }, timeout: 8000 });
  const invoke = (...args: string[]) => run("call-once", "entry", "notes", "save", "--json", ...args);
  const failed = (promise: ReturnType<typeof invoke>) => promise.then(() => { throw new Error("Expected a nonzero exit"); },
    (error: { code: number; stdout: string }) => { expect(error.code).toBe(1); return JSON.parse(error.stdout); });
  await expect(invoke("--retry-of", "missing")).rejects.toMatchObject({ stderr: expect.stringContaining("Reviewed receipt") });
  expect(writes).toBe(0);
  const first = await failed(invoke()); expect(first).toMatchObject({ ok: false, receiptState: "unknown" });
  await daemon.start();
  const retries = await Promise.all(Array.from({ length: 4 }, () => failed(invoke("--retry-of", first.receiptId))));
  expect(new Set(retries.map(reply => reply.receiptId)).size).toBe(1);
  const second = retries[0].receiptId;
  expect(second).not.toBe(first.receiptId); expect(writes).toBe(2);
  const request = { packageId: "notes", capabilityId: "save", idempotencyKey: "entry" };
  await expect(client.call({ ...request, retryOf: first.receiptId })).rejects.toMatchObject({ status: 409, receiptId: second, receiptState: "unknown" });
  await expect(run("call-once", "entry", "notes", "save", "--retry-of", first.receiptId)).rejects.toMatchObject({ stderr: expect.stringContaining("Task receipt " + second + "  unknown") });
  expect(await failed(invoke("--force-retry-unknown"))).toMatchObject({ ok: false, status: 409, receiptId: second });
  const third = JSON.parse((await invoke("--retry-of", second)).stdout); expect(third).toMatchObject({ ok: true, receiptState: "completed" });
  await daemon.close();
  expect(JSON.parse((await invoke("--retry-of", second)).stdout)).toMatchObject({ ok: true, deduplicated: true, receiptId: third.receiptId });
  expect(await failed(invoke("--retry-of", first.receiptId))).toMatchObject({ status: 409, receiptId: second });
  const middle = (await run("receipt", second)).stdout;
  expect(middle).toContain("Previous attempt " + first.receiptId); expect(middle).toContain("Next attempt " + third.receiptId);
  expect(writes).toBe(3);
}, 15_000);
