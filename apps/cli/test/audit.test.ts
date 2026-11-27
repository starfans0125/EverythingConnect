import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";

it("refuses a stale compaction selection across a state-directory switch, offline and online", async ctx => {
  const root = await mkdtemp(join(tmpdir(), "ec-selected-audit-")), stateDir = join(root, "state");
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url)), run = promisify(execFile);
  const compact = (database: string, id: string) => run(process.execPath, [cli, "audit-storage", "--compact", database, "--if-store", id, "--json"],
    { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 6000 });
  const client = new DaemonClient({ stateDir }), original = new EverythingConnectDaemon({ stateDir, port: 0 }), fresh = new EverythingConnectDaemon({ stateDir, port: 0 });
  ctx.onTestFinished(async () => { await client.close(); await fresh.close(); await original.close(); await rm(root, { recursive: true, force: true }); });
  await original.start();
  const selected = (await client.getAuditStorage()).storeId!;
  await original.close(); await rename(stateDir, join(root, "previous"));
  await expect(compact("primary", selected)).rejects.toMatchObject({ stdout: expect.stringContaining('"status": 412') });
  await mkdir(stateDir, { mode: 0o700 });
  const path = join(stateDir, "audit.sqlite"), old = new DatabaseSync(path);
  old.exec("CREATE TABLE audit_entries(sequence INTEGER PRIMARY KEY,entry TEXT NOT NULL)"); old.close(); await chmod(path, 0o600);
  await expect(compact("primary", selected)).rejects.toMatchObject({ stdout: expect.stringContaining('"status": 412') });
  await fresh.start(); const other = (await client.getAuditStorage()).storeId!;
  expect(other).not.toBe(selected);
  for (const kind of ["primary", "checkpoint"]) await expect(compact(kind, selected)).rejects.toMatchObject({ stdout: expect.stringContaining('"status": 412') });
  expect((await client.getAuditStorage()).primary!.autoVacuum).toBe("none");
  expect(JSON.parse((await compact("primary", other)).stdout)).toMatchObject({ storeId: other, status: "complete", operation: "rebuilt" });
}, 15_000);

it("queries verified audit metadata and exact details through the daemon and after it exits", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-audit-cli-")), stateDir = join(dir, "state");
  const run = promisify(execFile), cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const invoke = (...args: string[]) => run(process.execPath, [cli, "audit", ...args, "--json"], { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 6000 });
  const space = async () => JSON.parse((await run(process.execPath, [cli, "audit-storage", "--json"], { env: { ...process.env, ECONNECT_HOME: stateDir } })).stdout);
  const read = async (...args: string[]) => JSON.parse((await invoke(...args)).stdout);
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 }), client = new DaemonClient({ stateDir, fallback: false });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  expect(await space()).toMatchObject({ storeId: null, primary: null, checkpoint: null });
  expect(await read()).toEqual([]); await expect(readdir(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  await daemon.start();
  await client.register({ irVersion: "2.0", id: "sample", name: "Sample", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: [{ id: "version", name: "Version", description: "", safetyLevel: "read-only",
      inputSchema: { type: "object" }, evidence: [], binding: { type: "exec", binary: process.execPath, argsTemplate: ["--version"] } }] });
  const db = new DatabaseSync(join(stateDir, "audit.sqlite")); ctx.onTestFinished(() => db.close());
  db.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
  const result = await client.call({ packageId: "sample", capabilityId: "version", idempotencyKey: "one", args: { note: "private fixture value" } });
  expect(result).toMatchObject({ ok: true, auditSource: "writer-checkpoint" });
  let selectedRevision = "";
  for (const online of [true, false]) {
    if (!online) await daemon.close();
    const usage = await space();
    expect(usage.primary.pageCount).toBe(db.prepare("PRAGMA page_count").get()?.page_count);
    expect(usage.checkpoint.databaseBytes).toBeGreaterThan(0);
    expect(usage.checkpoint.reusableBytes).toBe(usage.checkpoint.freePages * usage.checkpoint.pageSize);
    expect(JSON.stringify(usage)).not.toContain("private fixture value");
    const rows = await read("--receipt", result.receiptId!, "--package", "sample", "--capability", "version", "--limit", "1");
    expect(rows).toMatchObject([{ id: result.auditId, receiptId: result.receiptId, auditSource: "writer-checkpoint" }]);
    expect(rows[0]).not.toHaveProperty("args"); expect(rows[0]).not.toHaveProperty("evidenceUsed");
    selectedRevision ||= rows[0].entryRevision; expect(rows[0].entryRevision).toBe(selectedRevision);
    expect(await read(result.auditId!, "--if-revision", rows[0].entryRevision)).toMatchObject({ receiptId: result.receiptId, args: { note: "private fixture value" } });
    await expect(invoke(result.auditId!, "--if-revision", "0".repeat(64))).rejects.toMatchObject({ stderr: expect.stringContaining("observation has changed") });
    await expect(invoke(result.auditId!, "--receipt", "different")).rejects.toMatchObject({ stderr: expect.stringContaining("No retained audit") });
    expect(db.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(0);
  }
  db.exec("DROP TRIGGER hold");
  const fresh = new EverythingConnectDaemon({ stateDir, port: 0 });
  try { await fresh.start(); await expect.poll(() => db.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(1); }
  finally { await fresh.close(); }
  expect(await read(result.auditId!, "--if-revision", selectedRevision)).not.toHaveProperty("auditSource");
}, 15_000);

it("retains only newly opted-in standalone calls across CLI processes", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-direct-cli-audit-")), stateDir = join(dir, "state");
  const run = promisify(execFile), cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const read = async (...args: string[]) => JSON.parse((await run(process.execPath, [cli, ...args, "--json"],
    { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 6000 })).stdout);
  const client = new DaemonClient({ stateDir, persistLocalAudit: true });
  let reports = 0;
  const service = createServer((_req, res) => { reports++; res.end("saved"); });
  ctx.onTestFinished(async () => {
    await client.close(); service.closeAllConnections(); await new Promise<void>(done => service.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  });
  expect((await client.getAuditOverview()).entries).toEqual([]);
  await expect(readdir(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  await new Promise<void>(done => service.listen(0, "127.0.0.1", done));
  const address = service.address(); if (!address || typeof address === "string") throw new Error("Missing report service");
  await client.register({ irVersion: "2.0", id: "reports", name: "Reports", version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{ id: "save", name: "Save", description: "", safetyLevel: "mutating",
      inputSchema: { type: "object" }, evidence: [], binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + address.port + "/report" } }] });
  const args = ["reports", "save", "--input-json", '{"title":"sample"}'];
  const previous = await read("call-once", "old", ...args);
  expect(await read("call-once", "old", ...args, "--persist-local-audit")).toMatchObject({ deduplicated: true, auditId: previous.auditId });
  expect(await read("audit", "--receipt", previous.receiptId)).toEqual([]);
  expect(await readdir(stateDir)).not.toContain("audit.sqlite");
  const original = await read("call-once", "new", ...args, "--persist-local-audit");
  const rows = await read("audit", "--receipt", original.receiptId);
  expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ id: original.auditId, receiptId: original.receiptId });
  expect(rows[0]).not.toHaveProperty("args");
  expect(await read("audit", original.auditId, "--if-revision", rows[0].entryRevision)).toMatchObject({ args: { title: "sample" } });
  expect(await read("call-once", "new", ...args)).toMatchObject({ deduplicated: true, auditId: original.auditId });
  const unkeyed = await read("call", ...args, "--persist-local-audit");
  expect(await read("audit", unkeyed.auditId)).toMatchObject({ receiptId: unkeyed.receiptId, args: { title: "sample" } });
  expect(reports).toBe(3);
}, 20_000);
