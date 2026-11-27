import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "@everything-connect/daemon";

const exec = promisify(execFile), cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
it.for([false, true])("materializes only the selected receipt through the CLI (daemon %s)", { timeout: 30_000 }, async (online, ctx) => {
  const dir = await mkdtemp(join(tmpdir(), "ec-targeted-recovery-")), stateDir = join(dir, "state"), path = join(stateDir, "receipts.sqlite");
  const daemon = online ? new EverythingConnectDaemon({ stateDir, port: 0 }) : undefined;
  const client = new DaemonClient({ stateDir, fallback: !online }), writer = new ReceiptStore();
  const invoke = (...args: string[]) => exec(process.execPath, [cli, ...args], { env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 6000 });
  ctx.onTestFinished(async () => { writer.close(); await client.close(); await daemon?.close(); await rm(dir, { recursive: true, force: true }); });
  if (!online) {
    await expect(invoke("recover-receipt", "missing")).rejects.toMatchObject({ stderr: expect.stringContaining("Unknown receipt") });
    await expect(readdir(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  }
  await daemon?.start(); writer.open(path);
  const db = new DatabaseSync(path); ctx.onTestFinished(() => db.close());
  const request = { packageId: "notes", capabilityId: "save", protocol: "cli" };
  db.exec("CREATE TRIGGER defer_result BEFORE UPDATE OF state ON task_receipts WHEN NEW.state='completed' BEGIN SELECT RAISE(IGNORE); END");
  for (const id of ["first", "unrelated"]) {
    const receipt = writer.create({ ...request, id, idempotencyKey: id }); writer.markDispatched(id);
    await expect(client.recoverReceipt(id)).rejects.toMatchObject({ status: 409, receiptId: id, receiptState: "dispatched" });
    expect(() => writer.finishExecution(receipt, "dispatched", { state: "completed", cachedResult: { ok: true, output: id } })).toThrow();
  }
  writer.close();
  const raw = (id: string) => db.prepare("SELECT state FROM task_receipts WHERE id=?").get(id)?.state;
  expect((await invoke("receipt", "first")).stdout).toContain("retired writer checkpoint");
  await expect(invoke("recover-receipt", "first")).rejects.toMatchObject({ stderr: expect.stringContaining("primary receipt update") });
  if (daemon) {
    const response = await fetch(daemon.url + "/api/receipts/recover", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ receiptId: "first" }) });
    expect(response.status).toBe(401); await response.text();
  }
  expect(raw("first")).toBe("dispatched");
  const ref = JSON.parse((await invoke("receipt", "first", "--reference")).stdout), file = join(dir, "exact.json");
  await writeFile(file, JSON.stringify({ ...ref, receipt: { ...ref.receipt, createdAt: "1999-01-01T00:00:00.000Z" } }));
  await expect(invoke("recover-receipt", "--reference", file, "--json")).rejects.toMatchObject({ stdout: expect.stringContaining('"status": 412') });
  expect(raw("first")).toBe("dispatched");
  await writeFile(file, JSON.stringify(ref));
  db.exec("DROP TRIGGER defer_result");
  const recovered = JSON.parse((await invoke("recover-receipt", "--reference", file, "--json")).stdout);
  expect(recovered).toMatchObject({ id: "first", state: "completed" });
  expect(recovered).not.toHaveProperty("outcomeSource");
  expect(raw("first")).toBe("completed"); expect(raw("unrelated")).toBe("dispatched");
  db.exec("BEGIN IMMEDIATE");
  try { expect(await client.recoverReceipt("first")).toEqual(recovered); } finally { db.exec("COMMIT"); }
});

it("rejects an unrelated legacy row before opening it for schema upgrades", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-guarded-legacy-receipt-")), path = join(dir, "receipts.sqlite");
  const client = new DaemonClient({ stateDir: dir }); ctx.onTestFinished(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE task_receipts(id TEXT PRIMARY KEY, package_id TEXT, capability_id TEXT, protocol TEXT, dry_run INTEGER, state TEXT," +
    "error_kind TEXT, error TEXT, duration_ms INTEGER, created_at TEXT, updated_at TEXT)");
  db.prepare("INSERT INTO task_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("same", "reports", "save", "cli", 0, "dispatched", null, null, null, "original", "original");
  db.close(); const before = await readFile(path);
  await expect(client.recoverReceipt({ format: "ec-receipt-reference/1", receipt: {
    id: "same", packageId: "reports", capabilityId: "save", protocol: "cli", dryRun: false, createdAt: "other",
  } })).rejects.toMatchObject({ status: 412, receiptId: "same" });
  expect(await readFile(path)).toEqual(before); expect(await readdir(dir)).toEqual(["receipts.sqlite"]);
});
