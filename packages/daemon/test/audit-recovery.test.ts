import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, type TestContext } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "../dist/index.js";

const key = { packageId: "notes", capabilityId: "save", idempotencyKey: "note" };
async function fixture(ctx: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "ec-audit-recovery-")), path = join(dir, "audit.sqlite");
  const daemon = new EverythingConnectDaemon({ stateDir: dir, port: 0, destructivePolicy: "deny" }), client = new DaemonClient({ stateDir: dir, fallback: false });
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
  return { dir, path, db, daemon, client, writes };
}

it.for(["IGNORE", "ABORT", "ROLLBACK", "delete"])("keeps the observed result and its audit ID when SQLite cannot retain the entry (%s)", async (fault, ctx) => {
  const { db, client, writes } = await fixture(ctx);
  db.exec(fault === "delete" ? "CREATE TRIGGER audit_fault AFTER INSERT ON audit_entries BEGIN DELETE FROM audit_entries WHERE sequence=NEW.sequence; END"
    : "CREATE TRIGGER audit_fault BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(" + (fault === "IGNORE" ? "IGNORE" : fault + ",'audit unavailable'") + "); END");
  await expect(client.call(key)).rejects.toMatchObject({ status: 503, receiptState: "completed" });
  const original = await client.getReceipt(key), audit = await client.getAudit({ packageId: "notes" });
  expect(audit.entries).toMatchObject([{ receiptId: original!.id, status: "completed" }]);
  expect(db.prepare("SELECT count(*) AS n FROM audit_entries").get()?.n).toBe(0);
  db.exec("DROP TRIGGER audit_fault");
  const replay = await client.call(key);
  expect(replay).toMatchObject({ ok: true, receiptId: original!.id, receiptState: "completed", auditId: audit.entries[0].id,
    deduplicated: true, output: { saved: 1 } });
  expect(writes).toEqual(["/save"]);
});

it("keeps an uncertain write and an approval denial distinct when the audit commit fails", async ctx => {
  const { db, client, writes } = await fixture(ctx);
  db.exec("CREATE TRIGGER audit_fault BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
  for (const [capabilityId, state] of [["uncertain","unknown"],["delete","failed"]]) {
    const request = { ...key, capabilityId };
    await expect(client.call(request)).rejects.toMatchObject({ status: 503, receiptState: state });
    const receipt = await client.getReceipt(request);
    expect(receipt).toMatchObject({ state });
    const entry = (await client.getAudit({ packageId: "notes" })).entries.find(item => item.capabilityId === capabilityId);
    expect(entry).toMatchObject({ status: capabilityId === "delete" ? "blocked" : "failed", receiptId: receipt!.id });
  }
  await expect(client.call({ ...key, capabilityId: "uncertain" })).rejects.toMatchObject({ status: 409, receiptState: "unknown" });
  expect(writes).toEqual(["/uncertain"]);
});
