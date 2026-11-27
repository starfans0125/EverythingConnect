import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { EverythingConnectControlMcpServer, receiptReference, ReceiptStore, type ReceiptReference } from "../dist/index.js";

async function control(stateDir: string, readOnly = true) {
  const server = new EverythingConnectControlMcpServer({ stateDir, readOnly });
  const client = new Client({ name: "receipt-observer", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return {
    recover: (target: string | ReceiptReference) => client.callTool({ name: "ec_recover_task_receipt", arguments: typeof target === "string" ? { receiptId: target } : { reference: target } }),
    async query(args: Record<string, unknown>) {
      const result = await client.callTool({ name: "ec_get_receipt", arguments: args });
      const block = Array.isArray(result.content) && result.content.find(b => b.type === "text");
      if (!block || result.isError) throw new Error(block?.text ?? "Missing tool result");
      return JSON.parse(block.text);
    },
    store: server.receiptStore,
    async close() { await client.close(); await server.close(); },
  };
}
const input = { packageId: "demo", capabilityId: "read", protocol: "mcp" };

it("reads retained results only for an explicitly selected receipt, including from a read-only MCP session", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-mcp-retained-result-")), dir = join(root, "state");
  const observer = await control(dir), writer = new ReceiptStore();
  ctx.onTestFinished(async () => { await observer.close(); writer.close(); await rm(root, { recursive: true, force: true }); });
  await expect(observer.query({ includeResult: true })).rejects.toThrow(/selector/);
  await expect(observer.query({ receiptId: "absent", includeResult: true })).rejects.toThrow(); await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
  const key = { packageId: "demo", capabilityId: "read", idempotencyKey: "one" };
  writer.open(join(dir, "receipts.sqlite")); const r = writer.claim({ ...key, protocol: "mcp" }).receipt;
  writer.finish(r.id, { state: "completed", cachedResult: false });
  const ref = receiptReference(r);
  expect(await observer.query({ reference: ref, includeResult: true })).toMatchObject({ id: r.id, resultEvidence: "verified", cachedResult: false });
  await expect(observer.query({ reference: { ...ref, receipt: { ...ref.receipt, createdAt: "different" } }, includeResult: true })).rejects.toThrow(/does not match/);
  expect((await observer.recover(ref)).isError).toBe(true);
  const writable = await control(dir, false); ctx.onTestFinished(() => writable.close());
  expect((await writable.recover({ ...ref, receipt: { ...ref.receipt, protocol: "cli" } })).isError).toBe(true);
  expect((await writable.recover(ref)).isError).not.toBe(true);
  expect(await observer.query({ receiptId: r.id })).not.toHaveProperty("cachedResult");
  expect(await observer.query({ byKey: key, waitMs: 1000, includeResult: true })).toMatchObject({ id: r.id, resultAvailable: true, resultEvidence: "verified", cachedResult: false });
});

it("returns the readable part of a selected receipt only when requested", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-mcp-available-jobs-")), path = join(dir, "receipts.sqlite");
  const observer = await control(dir), writer = new ReceiptStore();
  ctx.onTestFinished(async () => { writer.close(); await observer.close(); await rm(dir, { recursive: true, force: true }); });
  writer.open(path); const r = writer.create(input); writer.markDispatched(r.id);
  writer.recordJob(r.id, { packageId: "demo", capabilityId: "read", steps: [], handle: 0 }); writer.finish(r.id, { state: "unknown" });
  const db = new DatabaseSync(path);
  try { db.prepare("INSERT INTO receipt_jobs(receipt_id,reference) VALUES(?,?)").run(r.id, "{}"); } finally { db.close(); }
  await expect(observer.query({ receiptId: r.id })).rejects.toThrow(/verify/);
  expect(await observer.query({ receiptId: r.id, availableJobs: true })).toMatchObject({ id: r.id, jobs: [{ handle: 0 }], jobEvidenceIssues: [{ kind: "handle", ordinal: 2 }] });
  await expect(observer.query({ availableJobs: true })).rejects.toThrow(/selector/);
});

it("permits inspection in read-only mode and reserves primary receipt recovery for writable MCP", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-mcp-receipt-recovery-")), path = join(dir, "receipts.sqlite");
  const read = await control(dir, true), write = await control(dir, false), owner = new ReceiptStore();
  owner.open(path);
  const db = new DatabaseSync(path);
  ctx.onTestFinished(async () => { owner.close(); db.close(); await read.close(); await write.close(); await rm(dir, { recursive: true, force: true }); });
  const receipt = owner.create({ ...input, idempotencyKey: "one" }); owner.markDispatched(receipt.id);
  db.exec("CREATE TRIGGER defer_result BEFORE UPDATE OF state ON task_receipts WHEN NEW.state='completed' BEGIN SELECT RAISE(IGNORE); END");
  expect(() => owner.finishExecution(receipt, "dispatched", { state: "completed", cachedResult: { ok: true } })).toThrow();
  owner.close(); db.exec("DROP TRIGGER defer_result");
  expect(await read.query({ receiptId: receipt.id })).toMatchObject({ state: "completed", outcomeSource: "writer-checkpoint" });
  expect(await read.recover(receipt.id)).toMatchObject({ isError: true });
  expect(db.prepare("SELECT state FROM task_receipts WHERE id=?").get(receipt.id)?.state).toBe("dispatched");
  const result = await write.recover(receipt.id);
  expect(result.isError).not.toBe(true);
  expect(db.prepare("SELECT state FROM task_receipts WHERE id=?").get(receipt.id)?.state).toBe("completed");
  expect(await read.query({ receiptId: receipt.id })).not.toHaveProperty("outcomeSource");
});

it("reads a writer's WAL alongside its own session receipts, including a store created after startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-readonly-history-"));
  const stateDir = join(dir, "state");
  const observer = await control(stateDir);
  const writer = new ReceiptStore();
  try {
    expect(await observer.query({})).toEqual({ receipts: [] });
    await expect(access(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    const session = observer.store.create(input);
    observer.store.finish(session.id, { state: "completed" });
    writer.open(join(stateDir, "receipts.sqlite"));
    const key = { packageId: input.packageId, capabilityId: input.capabilityId, idempotencyKey: "batch.4" };
    const wait = observer.query({ byKey: key, waitMs: 2000 });
    void wait.catch(() => {});
    const live = writer.create({ ...input, ...key });
    writer.markDispatched(live.id);
    writer.recordJob(live.id, { packageId: input.packageId, capabilityId: input.capabilityId, steps: [], handle: "job-4" });
    expect(await observer.query({ receiptId: live.id })).toMatchObject({ id: live.id, state: "dispatched" });
    writer.finish(live.id, { state: "completed", cachedResult: { ok: true, output: "private result" } });
    expect(await wait).toMatchObject({ id: live.id, state: "completed", jobs: [{ handle: "job-4" }] });
    await expect(observer.query({ waitMs: 10 })).rejects.toThrow();
    const found = await observer.query({ byKey: key });
    expect(found).toMatchObject({ id: live.id, state: "completed", jobs: [{ handle: "job-4" }] });
    expect(found).not.toHaveProperty("cachedResult");
    await expect(observer.query({ byKey: { ...key, packageId: "other" } })).rejects.toThrow(/Unknown receipt/);
    await expect(observer.query({ byKey: key, limit: 1 })).rejects.toThrow();
    const { receipts } = await observer.query({ state: "completed" });
    expect(receipts.map((r: { id: string }) => r.id).sort()).toEqual([session.id, live.id].sort());
    expect(JSON.stringify(receipts)).not.toContain("private result");
    expect(await observer.query({ state: "dispatched" })).toEqual({ receipts: [] });
  } finally { writer.close(); await observer.close(); await rm(dir, { recursive: true, force: true }); }
});

it("projects interrupted legacy receipts before filtering without migrating or recovering the source", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-readonly-legacy-"));
  const dbPath = join(stateDir, "receipts.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE task_receipts (id TEXT PRIMARY KEY, package_id TEXT, capability_id TEXT, protocol TEXT,
      dry_run INTEGER, state TEXT, error_kind TEXT, error TEXT, duration_ms INTEGER, created_at TEXT, updated_at TEXT);
    INSERT INTO task_receipts VALUES ('old','p','read','cli',0,'dispatched',NULL,NULL,NULL,'2024','2024'),
      ('done','p','read','cli',0,'completed',NULL,NULL,4,'2025','2025');
  `);
  db.close();
  const observer = await control(stateDir);
  try {
    expect(await observer.query({ limit: 1, state: "unknown" })).toMatchObject({ receipts: [{ id: "old", state: "unknown", errorKind: "daemon_restarted" }] });
    await expect(observer.query({ byKey: { packageId: "p", capabilityId: "read", idempotencyKey: "old" } })).rejects.toThrow(/Unknown receipt/);
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(check.prepare("SELECT state FROM task_receipts WHERE id='old'").get()?.state).toBe("dispatched");
      expect(check.prepare("PRAGMA table_info(task_receipts)").all().map(col => col.name)).not.toContain("owner_pid");
    } finally { check.close(); }
  } finally { await observer.close(); await rm(stateDir, { recursive: true, force: true }); }
});

it("lets a read-only MCP wait survive temporary exclusive access to an older receipt database", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-mcp-wait-lock-")), path = join(dir, "receipts.sqlite");
  const store = new ReceiptStore(), observer = await control(dir);
  try {
    store.open(path);
    const receipt = store.create(input);
    store.finish(receipt.id, { state: "completed" });
    store.close();
    const blocker = new DatabaseSync(path);
    try {
      blocker.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
      const result = observer.query({ receiptId: receipt.id, waitMs: 1500 });
      const release = setTimeout(() => blocker.exec("COMMIT"), 80);
      try { expect(await result).toMatchObject({ id: receipt.id, state: "completed" }); }
      finally { clearTimeout(release); }
    } finally { blocker.close(); }
  } finally { store.close(); await observer.close(); await rm(dir, { recursive: true, force: true }); }
});

it.each([true, false])("reports an unreadable durable history with readOnly=%s", async readOnly => {
  const dir = await mkdtemp(join(tmpdir(), "ec-unreadable-history-"));
  const stateDir = join(dir, "state");
  await mkdir(stateDir);
  await writeFile(join(stateDir, "receipts.sqlite"), "invalid SQLite fixture");
  const observer = await control(stateDir, readOnly);
  try { await expect(observer.query({})).rejects.toThrow(/database/i); }
  finally { await observer.close(); await rm(dir, { recursive: true, force: true }); }
});
