import { chmod, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient, type AuditEntry } from "../dist/index.js";
import { AuditStore } from "../src/audit-store.js";

async function workspace(ctx: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "ec-audit-compact-")), path = join(stateDir, "audit.sqlite");
  const client = new DaemonClient({ stateDir });
  ctx.onTestFinished(async () => { await client.close(); await rm(stateDir, { recursive: true, force: true }); });
  return { stateDir, path, client };
}

const row = (id: string): AuditEntry => ({ id, timestamp: new Date().toISOString(), packageId: "reports", capabilityId: "save",
  protocol: "cli", safetyLevel: "mutating", args: { title: id }, dryRun: false, status: "completed", durationMs: 2, resultSummary: "saved", evidenceUsed: [] });

it("distinguishes an absent store, a busy writer and an old WAL reader while compacting a legacy history", async ctx => {
  const { stateDir, path, client } = await workspace(ctx);
  expect((await client.compactAuditStorage("primary")).status).toBe("absent"); expect(await readdir(stateDir)).toEqual([]);
  const db = new DatabaseSync(path); await chmod(path, 0o600);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE audit_entries(sequence INTEGER PRIMARY KEY,entry TEXT NOT NULL)");
  const original = row("kept");
  db.prepare("INSERT INTO audit_entries VALUES(42,?)").run(JSON.stringify(original));
  db.prepare("INSERT INTO audit_entries VALUES(50,?)").run(JSON.stringify({ ...row("retired"), args: { data: "a".repeat(2_000_000) } }));
  db.exec("DELETE FROM audit_entries WHERE sequence=50; PRAGMA wal_checkpoint(TRUNCATE)");
  try {
    db.exec("BEGIN IMMEDIATE");
    expect(await client.compactAuditStorage("primary")).toMatchObject({ status: "writer-busy", operation: "none", after: { autoVacuum: "none" } });
    db.exec("ROLLBACK; BEGIN");
    expect(db.prepare("SELECT sequence FROM audit_entries").get()?.sequence).toBe(42);
    const result = await client.compactAuditStorage("primary");
    expect(result).toMatchObject({ status: "checkpoint-busy", operation: "rebuilt", storeId: null, after: { autoVacuum: "incremental", freePages: 0 } });
    expect(JSON.parse(String(db.prepare("SELECT entry FROM audit_entries WHERE sequence=42").get()?.entry))).toEqual(original);
    db.exec("END");
    const finished = await client.compactAuditStorage("primary");
    expect(finished).toMatchObject({ status: "complete", operation: "none", after: { walBytes: 0 } });
    expect(finished.after!.databaseBytes).toBeLessThan(result.before!.databaseBytes / 5);
    expect(await client.getAuditEntry("kept")).toEqual(original);
    expect((await client.compactAuditStorage("checkpoint")).status).toBe("absent");
  } finally { if (db.isTransaction) db.exec("ROLLBACK"); db.close(); }
});

it("preserves unrecognized files and refuses a full rebuild around unrelated tables", async ctx => {
  const { path, client } = await workspace(ctx);
  const old = new DatabaseSync(path); old.exec("CREATE TABLE audit_entries(sequence INTEGER PRIMARY KEY,entry TEXT NOT NULL)");
  old.close(); await chmod(path, 0o600);
  new AuditStore(path, 3).close();
  const sql = new DatabaseSync(path); sql.exec("CREATE TABLE notes(title TEXT); INSERT INTO notes(rowid,title) VALUES(65,'keep')"); sql.close();
  const before = await readFile(path);
  await expect(client.compactAuditStorage("primary")).rejects.toMatchObject({ status: 503, message: expect.stringContaining("another table") });
  expect(await readFile(path)).toEqual(before);
  const db = new DatabaseSync(path, { readOnly: true });
  try { expect(db.prepare("SELECT rowid,title FROM notes").get()).toEqual({ rowid: 65, title: "keep" }); }
  finally { db.close(); }
});

it.for(["primary", "checkpoint"] as const)("renews only verified %s summaries after a schema change", async (kind, ctx) => {
  const { path, client } = await workspace(ctx), writer = new AuditStore(path, 4), primary = new DatabaseSync(path);
  if (kind === "checkpoint") primary.exec("CREATE TRIGGER hold BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END");
  for (const id of ["good", "changed"]) writer.append(row(id));
  const target = kind === "primary" ? primary : new DatabaseSync(join(path + ".pending", writer.storeId + ".sqlite"));
  try {
    target.exec("CREATE INDEX new_layout ON " + (kind === "primary" ? "audit_entries(sequence)" : "pending_audits(id)"));
    const old = writer.summaries({ auditId: "good" })[0];
    if (kind === "primary") {
      // Preserve the old token while changing the bytes; the dropped trigger has a different schema cookie.
      const sql = String(target.prepare("SELECT sql FROM sqlite_schema WHERE name='audit_invalidate_projection'").get()!.sql);
      target.exec("DROP TRIGGER audit_invalidate_projection");
      target.prepare("UPDATE audit_entries SET entry=? WHERE json_extract(entry,'$.id')='changed'").run(JSON.stringify({ ...row("changed"), resultSummary: "wrong" }));
      target.exec(sql);
    } else target.prepare("UPDATE pending_audits SET entry=? WHERE id='changed'").run(JSON.stringify({ ...row("changed"), resultSummary: "wrong" }));
    const report = await client.compactAuditStorage(kind);
    expect(report).toMatchObject({ status: "complete", summaries: { refreshed: 1, unverified: 1 } });
    expect((await client.getAuditOverview({ auditId: "good" })).entries[0].entryRevision).toBe(old.entryRevision);
    await expect(client.getAuditEntry("changed")).rejects.toMatchObject({ status: 503 });
  } finally { if (target !== primary) target.close(); primary.close(); await writer.closeWhenIdle(); }
});
