import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectControlMcpServer, ReceiptStore } from "../dist/index.js";

const key = { packageId: "notes", capabilityId: "append", idempotencyKey: "entry-42" };
const input = { ...key, protocol: "cli", requestFingerprint: "same request" };

it.for(["memory", "disk"])("keeps each retry linked to its original job through restart (%s)", async (backend, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-attempt-links-")), path = join(dir, "receipts.sqlite");
  const store = new ReceiptStore(), cold = new DaemonClient({ stateDir: dir });
  ctx.onTestFinished(async () => { store.close(); await cold.close(); await rm(dir, { recursive: true, force: true }); });
  if (backend === "disk") store.open(path);
  const first = store.claim(input).receipt;
  store.markDispatched(first.id);
  const job = { packageId: key.packageId, capabilityId: key.capabilityId, handle: 127, steps: [] };
  store.recordJob(first.id, job); store.finish(first.id, { state: "unknown" });
  expect(store.claim(input)).toMatchObject({ created: false, receipt: { id: first.id } });
  const second = store.claim(input, true).receipt;
  store.finish(second.id, { state: "failed" });
  const third = store.claim(input).receipt;
  store.markDispatched(third.id); store.finish(third.id, { state: "completed", cachedResult: { ok: true } });
  expect(store.get(first.id)).toMatchObject({ retriedBy: second.id, jobs: [job], state: "unknown" });
  expect(store.get(second.id)).toMatchObject({ retryOf: first.id, retriedBy: third.id, state: "failed" });
  expect(store.get(key)).toMatchObject({ id: third.id, retryOf: second.id, state: "completed" });
  expect(store.list().some(row => row.retryOf || row.retriedBy || row.jobs || row.cachedResult)).toBe(false);
  if (backend === "memory") store.open(path);
  store.close();
  expect(await cold.getReceipt(first.id)).toMatchObject({ retriedBy: second.id, jobs: [job] });
  expect(await cold.getReceipt(second.id)).toMatchObject({ retryOf: first.id, retriedBy: third.id });
  expect(await cold.getReceipt(key)).toMatchObject({ id: third.id, retryOf: second.id });
});

it("rolls back the key transfer if SQLite cannot record the relationship", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-attempt-rollback-")), path = join(dir, "receipts.sqlite");
  const store = new ReceiptStore(); store.open(path);
  const db = new DatabaseSync(path);
  ctx.onTestFinished(async () => { db.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const first = store.claim(input).receipt;
  store.finish(first.id, { state: "cancelled" });
  const second = store.claim(input).receipt;
  store.finish(second.id, { state: "unknown" });
  db.exec("CREATE TRIGGER skip_retry BEFORE INSERT ON receipt_retries BEGIN SELECT RAISE(IGNORE); END");
  expect(() => store.claim(input, false, second.id)).toThrow(/record the retry/);
  expect(store.list(10)).toHaveLength(2);
  expect(store.get(key)).toMatchObject({ id: second.id, state: "unknown", retryOf: first.id });
  expect(store.get(second.id)).not.toHaveProperty("retriedBy");
  db.exec("DROP TRIGGER skip_retry");
  const third = store.claim(input, false, second.id).receipt;
  expect(store.get(second.id)).toMatchObject({ retriedBy: third.id });
});

it.for(["memory", "disk"])("binds a consented retry to exactly one successor even after its key moves again (%s)", async (backend, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-reviewed-retry-")), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  if (backend === "disk") store.open(join(dir, "receipts.sqlite"));
  expect(() => store.claim(input, false, "missing")).toThrow(/Reviewed receipt/);
  expect(store.list()).toHaveLength(0);
  const first = store.claim(input).receipt; store.finish(first.id, { state: "unknown" });
  const second = store.claim(input, false, first.id).receipt;
  expect(store.claim(input, false, first.id)).toMatchObject({ created: false, receipt: { id: second.id, state: "accepted" } });
  store.finish(second.id, { state: "unknown" });
  expect(store.claim(input, true)).toMatchObject({ created: false, receipt: { id: second.id } });
  expect(store.claim(input, false, first.id)).toMatchObject({ created: false, receipt: { id: second.id, state: "unknown" } });
  const third = store.claim(input, false, second.id).receipt; store.finish(third.id, { state: "cancelled" });
  const fourth = store.claim(input, false, third.id).receipt;
  store.finish(fourth.id, { state: "completed", cachedResult: { ok: true, output: "saved" } });
  expect(store.claim(input, false, first.id)).toMatchObject({ created: false, receipt: { id: second.id, state: "unknown" } });
  expect(store.claim(input, false, second.id)).toMatchObject({ created: false, receipt: { id: third.id, state: "cancelled" } });
  expect(store.claim(input, false, third.id)).toMatchObject({ created: false, receipt: { id: fourth.id, cachedResult: { output: "saved" } } });
  for (const other of [{ ...input, idempotencyKey: "other" }, { ...input, packageId: "other" }, { ...input, capabilityId: "other" }]) {
    expect(() => store.claim(other, true, first.id)).toThrow(/Reviewed receipt/);
  }
  expect(store.list()).toHaveLength(4);
});

it("arbitrates independent processes replaying one reviewed write and can replay under another writer's lock", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-reviewed-writers-")), path = join(dir, "receipts.sqlite"), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.open(path); const first = store.claim(input).receipt; store.finish(first.id, { state: "unknown" });
  const run = promisify(execFile), lib = new URL("../dist/index.js", import.meta.url).href;
  const replies = await Promise.all(Array.from({ length: 5 }, () => run(process.execPath, ["--input-type=module", "-e", `
    const [lib, path, body, id] = process.argv.slice(1), { ReceiptStore } = await import(lib), store = new ReceiptStore();
    try {
      store.open(path); const claim = store.claim(JSON.parse(body), false, id);
      if (claim.created) store.finish(claim.receipt.id, { state: "unknown" });
      console.log(JSON.stringify({ id: claim.receipt.id, created: claim.created }));
    } finally { store.close(); }
  `, lib, path, JSON.stringify(input), first.id])));
  const claims = replies.map(reply => JSON.parse(reply.stdout));
  expect(new Set(claims.map(claim => claim.id)).size).toBe(1);
  expect(claims.filter(claim => claim.created)).toHaveLength(1);
  const lock = new DatabaseSync(path); lock.exec("BEGIN IMMEDIATE");
  try {
    expect(store.claim(input, false, first.id)).toMatchObject({ created: false, receipt: { id: claims[0].id, state: "unknown" } });
    expect(store.list()).toHaveLength(2);
  } finally { lock.close(); }
});

it("publishes conflict receipt IDs and honors read-only MCP when an agent supplies a reviewed retry", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-reviewed-mcp-")), client = new DaemonClient({ stateDir: dir });
  ctx.onTestFinished(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
  await client.register({ irVersion: "2.0", id: key.packageId, name: "Notes", description: "", version: "1", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [{
      id: key.capabilityId, name: "Save", description: "Fixture returning an error", safetyLevel: "mutating", inputSchema: { type: "object" },
      binding: { type: "exec", binary: process.execPath, argsTemplate: ["-e", "process.exit(7)"] }, evidence: [],
    }] });
  const first = await client.call(key), call = "ec_call_capability";
  expect(first.ok).toBe(false);
  const args = { ...key, retryOf: first.receiptId };
  for (const readOnly of [true, false]) {
    const server = new EverythingConnectControlMcpServer({ stateDir: dir, readOnly }), agent = new Client({ name: "receipt-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b); await agent.connect(a);
      const tool = (await agent.listTools()).tools.find(t => t.name === call);
      expect(tool?.inputSchema.properties).toHaveProperty("retryOf");
      const result = await agent.callTool({ name: call, arguments: args });
      expect(result.isError).toBe(true);
      if (readOnly) {
        expect(JSON.stringify(result.content)).toMatch(/read.only/i); expect(await client.listReceipts()).toHaveLength(1);
      } else {
        const second = await client.getReceipt(key);
        expect(second).toMatchObject({ state: "unknown", retryOf: first.receiptId });
        expect(result.structuredContent).toMatchObject({ receiptId: second!.id, receiptState: "unknown" });
        const repeat = await agent.callTool({ name: call, arguments: args });
        expect(repeat).toMatchObject({ isError: true, structuredContent: { receiptId: second!.id, receiptState: "unknown", status: 409 } });
        expect(await client.listReceipts()).toHaveLength(2);
      }
    } finally { await agent.close(); await server.close(); }
  }
});

it.for(["memory", "disk"])("loads a cached response only for its matching claim and keeps the original on reservation failure (%s)", async (backend, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-replay-payload-")), store = new ReceiptStore();
  ctx.onTestFinished(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  if (backend === "disk") store.open(join(dir, "receipts.sqlite"));
  const first = store.claim(input).receipt, job = { packageId: key.packageId, capabilityId: key.capabilityId, steps: [], handle: 41 };
  store.markDispatched(first.id); store.recordJob(first.id, job); store.finish(first.id, { state: "unknown" });
  const saved = store.get(key);
  expect(() => store.claim({ ...input, id: first.id }, false, first.id)).toThrow();
  expect(store.get(key)).toEqual(saved);
  const child = store.claim(input, false, first.id).receipt;
  const payload = { ok: true, output: "x".repeat(480_000) };
  store.finish(child.id, { state: "completed", cachedResult: payload });
  for (const reviewed of [undefined, first.id]) {
    const conflict = store.claim({ ...input, requestFingerprint: "different" }, false, reviewed);
    expect(conflict).toMatchObject({ created: false, receipt: { id: child.id } });
    expect(conflict.receipt).not.toHaveProperty("cachedResult");
    expect(store.claim(input, false, reviewed).receipt.cachedResult).toEqual(payload);
  }
  expect(store.findByIdempotencyKey(key.packageId, key.capabilityId, key.idempotencyKey)?.cachedResult).toEqual(payload);
});
