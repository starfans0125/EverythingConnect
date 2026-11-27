import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, it, vi, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../dist/index.js";

const key = { packageId: "notes", capabilityId: "save", idempotencyKey: "note" };
async function fixture(ctx: TestContext, destructivePolicy: "deny" | "prompt" = "deny") {
  const dir = await mkdtemp(join(tmpdir(), "ec-audit-recovery-")), path = join(dir, "audit.sqlite");
  const daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0, destructivePolicy }), client = new DaemonClient({ stateDir: dir, fallback: false });
  const writes: string[] = [];
  const service = createServer((req, res) => {
    writes.push(req.url!);
    res.writeHead(req.url === "/uncertain" ? 503 : 200, { "Content-Type": "application/json" }).end(JSON.stringify({ saved: writes.length }));
  });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
  await daemon.start();
  const db = new DatabaseSync(path);
  ctx.onTestFinished(async () => {
    db.close(); await client.close(); await daemon.close(); service.closeAllConnections();
    await new Promise<void>(resolve => service.close(() => resolve())); await rm(dir, { recursive: true, force: true });
  });
  const addr = service.address(); if (!addr || typeof addr === "string") throw new Error("Missing test service");
  const cap = (id: string) => ({ id, name: id, description: "", safetyLevel: id === "delete" ? "destructive" : "mutating", evidence: [],
    inputSchema: { type: "object" }, binding: { type: "http", method: "POST", urlTemplate: "http://127.0.0.1:" + addr.port + "/" + id } });
  await client.register({ irVersion: "2.0", id: key.packageId, name: "Notes", description: "", version: "1", sourceType: "custom",
    sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: true, acp: false }, capabilities: ["save","uncertain","delete"].map(cap) });
  const journalPath = join(path + ".pending", String(db.prepare("SELECT store_id FROM audit_meta WHERE singleton=1").get()?.store_id) + ".sqlite");
  return { dir, path, db, daemon, client, writes, journalPath };
}

it.for(["IGNORE", "ABORT", "ROLLBACK", "delete"])("recovers the observed audit entry and result when the primary cannot retain it (%s)", async (fault, ctx) => {
  const { db, client, writes } = await fixture(ctx);
  db.exec(fault === "delete" ? "CREATE TRIGGER audit_fault AFTER INSERT ON audit_entries BEGIN DELETE FROM audit_entries WHERE sequence=NEW.sequence; END"
    : "CREATE TRIGGER audit_fault BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(" + (fault === "IGNORE" ? "IGNORE" : fault + ",'audit unavailable'") + "); END");
  const first = await client.call(key);
  expect(first).toMatchObject({ ok: true, auditSource: "writer-checkpoint", receiptState: "completed" });
  const original = await client.getReceipt(key), audit = await client.getAudit({ packageId: "notes" });
  expect(audit.entries).toMatchObject([{ id: first.auditId, receiptId: original!.id, status: "completed", auditSource: "writer-checkpoint" }]);
  expect(db.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(0);
  db.exec("DROP TRIGGER audit_fault");
  const replay = await client.call(key);
  expect(replay).toMatchObject({ ok: true, receiptId: original!.id, receiptState: "completed", auditId: audit.entries[0].id,
    deduplicated: true, output: { saved: 1 } });
  await expect.poll(() => db.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(1);
  const stored = (await client.getAudit()).entries[0];
  expect(stored.id).toBe(first.auditId); expect(stored).not.toHaveProperty("auditSource");
  expect(writes).toEqual(["/save"]);
});

it("keeps an uncertain write and an approval denial distinct when the audit commit fails", async ctx => {
  const { db, client, writes } = await fixture(ctx);
  db.exec("CREATE TRIGGER audit_fault BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
  for (const [capabilityId, state] of [["uncertain","unknown"],["delete","failed"]]) {
    const request = { ...key, capabilityId };
    expect(await client.call(request)).toMatchObject({ ok: false, receiptState: state, auditSource: "writer-checkpoint" });
    const receipt = await client.getReceipt(request);
    expect(receipt).toMatchObject({ state });
    const entry = (await client.getAudit({ packageId: "notes" })).entries.find(item => item.capabilityId === capabilityId);
    expect(entry).toMatchObject({ status: capabilityId === "delete" ? "blocked" : "failed", observedOutcome: state, receiptId: receipt!.id });
  }
  await expect(client.call({ ...key, capabilityId: "uncertain" })).rejects.toMatchObject({ status: 409, receiptState: "unknown" });
  expect(writes).toEqual(["/uncertain"]);
});

it("returns a confirmed task state and reports the audit failure if neither database accepts the event", async ctx => {
  const { journalPath, db, client, writes } = await fixture(ctx);
  db.exec("CREATE TRIGGER audit_fault BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(ABORT,'primary fault'); END");
  const seed = await client.call({ ...key, idempotencyKey: "seed", dryRun: true });
  expect(seed.auditSource).toBe("writer-checkpoint");
  const pending = new DatabaseSync(journalPath);
  try {
    pending.exec("CREATE TRIGGER checkpoint_fault BEFORE INSERT ON pending_audits BEGIN SELECT RAISE(IGNORE); END");
    const error = await client.call(key).catch(reason => reason);
    expect(error).toMatchObject({ status: 503, receiptState: "completed", message: expect.stringContaining("Checkpoint write failed") });
    const receipt = await client.getReceipt(key);
    const live = (await client.getAudit()).entries.find(e => e.receiptId === receipt!.id);
    expect(live).toMatchObject({ id: error.auditId, status: "completed", auditSource: "session" });
    pending.exec("DROP TRIGGER checkpoint_fault"); db.exec("DROP TRIGGER audit_fault");
    await expect.poll(() => db.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n, { timeout: 3000 }).toBe(2);
    expect(await client.call(key)).toMatchObject({ auditId: live!.id, deduplicated: true, output: { saved: 1 } });
    expect(writes).toEqual(["/save"]);
  } finally { pending.close(); }
});

it("recovers after writer death on both sides of the primary audit commit and keeps a single external write", async ctx => {
  const { dir, journalPath, db, daemon, client, writes } = await fixture(ctx);
  await daemon.close();
  db.exec("CREATE TRIGGER stop_audit BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(ABORT,'storage unavailable'); END");
  const run = promisify(execFile), lib = new URL("../dist/index.js", import.meta.url).href;
  const child = (phase: string) => run(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync, StatementSync } from "node:sqlite";
    const [lib, stateDir, key, phase] = process.argv.slice(1), { EverythingConnectDaemon } = await import(lib);
    const stop = () => { if (process.platform === "win32") process.exit(71); process.kill(process.pid, "SIGKILL"); };
    if (phase === "committed") {
      let inserting = false;
      const run = StatementSync.prototype.run, execute = DatabaseSync.prototype.exec;
      StatementSync.prototype.run = function(...args) {
        const r = run.apply(this, args); if (this.sourceSQL.startsWith("INSERT INTO audit_entries(sequence,entry)")) inserting = true; return r;
      };
      DatabaseSync.prototype.exec = function(sql) { const r = execute.call(this, sql); if (inserting && sql === "COMMIT") stop(); return r; };
    }
    const daemon = await new EverythingConnectDaemon({stateDir, port:0}).start();
    if (phase === "observed") {
      const result = await daemon.call(JSON.parse(key));
      if (!result.ok || result.auditSource !== "writer-checkpoint" || result.receiptState !== "completed") process.exit(80);
      stop();
    }
    setTimeout(() => process.exit(81), 5000);
  `, lib, dir, JSON.stringify(key), phase], { timeout: 9000 });
  const exited = process.platform === "win32" ? { code: 71 } : { signal: "SIGKILL" };
  await expect(child("observed")).rejects.toMatchObject(exited);
  const journal = new DatabaseSync(journalPath);
  try {
    const id = journal.prepare("SELECT id FROM pending_audits").get()?.id;
    expect(typeof id).toBe("string"); expect(writes).toEqual(["/save"]);
    expect(db.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(0);
    db.exec("DROP TRIGGER stop_audit"); await expect(child("committed")).rejects.toMatchObject(exited);
    expect(journal.prepare("SELECT count(*) AS n FROM pending_audits").get()?.n).toBe(1);
    expect(db.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(1);
    const fresh = new EverythingConnectDaemon({ stateDir: dir, port: 0 });
    try {
      await fresh.start();
      const replay = await client.call(key);
      expect(replay).toMatchObject({ ok: true, auditId: id, deduplicated: true, output: { saved: 1 } });
      expect((await client.getAudit()).entries).toMatchObject([{ id, receiptId: replay.receiptId }]);
      await expect.poll(() => journal.prepare("SELECT count(*) AS n FROM pending_audits").get()?.n).toBe(0);
      expect(db.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(1);
      expect(writes).toEqual(["/save"]);
    } finally { await fresh.close(); }
  } finally { journal.close(); }
}, 15_000);

it("keeps the approval queue scoped when looking up one receipt or audit ID", async ctx => {
  const { daemon, client, writes } = await fixture(ctx, "prompt"), waiting = once(daemon.safetyGuard, "approval:pending");
  const request = { ...key, capabilityId: "delete" }, call = client.call({ ...request, args: { note: "private approval" } });
  const [approval] = await waiting;
  try {
    const receipt = await client.getReceipt(request);
    expect((await client.getAudit({ receiptId: receipt!.id })).pendingApprovals).toMatchObject([{ id: approval.id }]);
    const overview = await client.getAuditOverview({ receiptId: receipt!.id });
    expect(overview.pendingApprovals).toMatchObject([{ id: approval.id, receiptId: receipt!.id }]);
    expect(JSON.stringify(overview)).not.toContain("private approval");
    expect(await client.getAudit({ auditId: "different" })).toEqual({ entries: [], pendingApprovals: [] });
  } finally { await client.resolveApproval(approval.id, false); await call; }
  expect(writes).toEqual([]);
});

it("serves summaries over authenticated HTTP and rejects a misfiled or overbroad projection", async ctx => {
  const { client, daemon } = await fixture(ctx);
  const result = await client.call({ ...key, args: { body: "private report body" } });
  const query = { receiptId: result.receiptId! };
  const view = await client.getAuditOverview(query);
  expect(view.entries).toMatchObject([{ id: result.auditId, receiptId: result.receiptId, evidenceCount: 0, entryRevision: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
  expect(JSON.stringify(view)).not.toContain("private report body");
  const denied = await fetch(daemon.url + "/api/audit/summary");
  expect(denied.status).toBe(401); await denied.text();
  const method = vi.spyOn(daemon.safetyGuard, "auditOverview");
  method.mockReturnValueOnce({ ...view, entries: view.entries.map(entry => ({ ...entry, receiptId: "other" })) });
  await expect(client.getAuditOverview(query)).rejects.toMatchObject({ status: 502 });
  method.mockReturnValueOnce({ ...view, entries: view.entries.map(entry => ({ ...entry, args: { body: "wrong projection" } })) });
  await expect(client.getAuditOverview(query, { allowLegacyPayloads: true })).rejects.toMatchObject({ status: 502 });
});

it("authenticates storage inspection and rejects inconsistent page measurements", async ctx => {
  const { client, daemon } = await fixture(ctx), view = await client.getAuditStorage();
  expect(view.primary).not.toBeNull(); expect(view.checkpoint).toBeNull();
  const denied = await fetch(daemon.url + "/api/audit/storage");
  expect(denied.status).toBe(401); await denied.text();
  const compact = await fetch(daemon.url + "/api/audit/storage/compact", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ database: "primary" }) });
  expect(compact.status).toBe(401); await compact.text();
  vi.spyOn(daemon.safetyGuard, "auditStorage").mockReturnValueOnce({ ...view, primary: { ...view.primary!, freePages: view.primary!.pageCount + 1 } });
  await expect(client.getAuditStorage()).rejects.toMatchObject({ status: 502 });
});

it("binds an explicit audit read to its receipt and selected revision, including the legacy snapshot surface", async ctx => {
  const { client, daemon, writes } = await fixture(ctx);
  const one = await client.call({ ...key, args: { note: "first" } }), two = await client.call({ ...key, idempotencyKey: "second", args: { note: "second" } });
  const { entries: [header] } = await client.getAuditOverview({ receiptId: one.receiptId });
  const chosen = { auditId: one.auditId!, receiptId: one.receiptId, entryRevision: header.entryRevision };
  expect(await client.getAuditEntry(chosen)).toMatchObject({ id: one.auditId, args: { note: "first" } });
  await expect(client.getAuditEntry({ ...chosen, entryRevision: "0".repeat(64) })).rejects.toMatchObject({ status: 412 });
  await expect(client.getAuditEntry({ ...chosen, receiptId: two.receiptId })).rejects.toMatchObject({ status: 404 });
  const different = await client.getAudit({ auditId: two.auditId });
  vi.spyOn(daemon.safetyGuard, "auditSnapshot").mockReturnValueOnce(different);
  await expect(client.getAudit({ auditId: one.auditId, receiptId: one.receiptId })).rejects.toMatchObject({ status: 502 });
  expect(writes).toHaveLength(2);
});

it("isolates failed completion observers and still notifies later listeners of the actual result and audit recovery", async ctx => {
  const { db, client, daemon, writes } = await fixture(ctx), delivered: string[] = [];
  daemon.safetyGuard.once("call:finished", () => { throw new Error("fixture observer failed"); });
  daemon.safetyGuard.once("call:finished", async () => { throw new Error("fixture observer rejected"); });
  daemon.safetyGuard.on("call:finished", event => delivered.push(event.id));
  daemon.safetyGuard.once("audit:updated", () => { throw new Error("fixture subscriber unavailable"); });
  const updated = once(daemon.safetyGuard, "audit:updated");
  db.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
  const result = await client.call(key);
  expect(result).toMatchObject({ ok: true, receiptState: "completed", auditSource: "writer-checkpoint" });
  expect(delivered).toEqual([result.auditId]);
  db.exec("DROP TRIGGER hold"); await updated;
  expect((await client.getAudit()).notificationIssue).toMatchObject({ event: "audit:updated", count: 3 });
  expect(await client.call(key)).toMatchObject({ auditId: result.auditId, receiptId: result.receiptId, deduplicated: true });
  expect(writes).toEqual(["/save"]); expect(delivered).toHaveLength(1);
});

it("keeps approval decisions, identities and later observers intact when lifecycle listeners fail", async ctx => {
  const { daemon, client, writes } = await fixture(ctx, "prompt");
  const guard = daemon.safetyGuard;
  guard.once("call:started", event => { event.id = "changed"; throw new Error("observer failed"); });
  guard.once("approval:pending", async event => { event.id = "changed"; throw new Error("observer rejected"); });
  guard.once("approval:resolved", () => { throw new Error("observer failed after decision"); });
  const pending = once(guard, "approval:pending");
  const result = client.call({ packageId: "notes", capabilityId: "delete" });
  void result.catch(() => {});
  const [request] = await pending;
  expect(request.id).not.toBe("changed");
  expect(writes).toEqual([]);
  expect(guard.resolveApproval(request.id, false)).toBe(true);
  expect(await result).toMatchObject({ ok: false, auditId: request.id });
  expect(guard.activeApprovals).toBe(0);
  expect(writes).toEqual([]);
  expect((await client.getAuditOverview()).notificationIssue).toMatchObject({ event: "approval:resolved", count: 3 });
});
