import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon } from "@everything-connect/daemon";

it("queries verified audit metadata and exact details through the daemon and after it exits", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-audit-cli-")), stateDir = join(dir, "state");
  const run = promisify(execFile), cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const invoke = (...args: string[]) => run(process.execPath, [cli, "audit", ...args, "--json"], { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 6000 });
  const read = async (...args: string[]) => JSON.parse((await invoke(...args)).stdout);
  const daemon = new EverythingConnectDaemon({ stateDir, port: 0 }), client = new DaemonClient({ stateDir, fallback: false });
  ctx.onTestFinished(async () => { await client.close(); await daemon.close(); await rm(dir, { recursive: true, force: true }); });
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
