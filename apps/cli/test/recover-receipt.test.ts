import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, EverythingConnectDaemon, ReceiptStore } from "@everything-connect/daemon";

const exec = promisify(execFile), cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
it.for([false, true])("materializes only the selected receipt through the CLI (daemon %s)", async (online, ctx) => {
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
  db.exec("DROP TRIGGER defer_result");
  const recovered = JSON.parse((await invoke("recover-receipt", "first", "--json")).stdout);
  expect(recovered).toMatchObject({ id: "first", state: "completed" });
  expect(recovered).not.toHaveProperty("outcomeSource");
  expect(raw("first")).toBe("completed"); expect(raw("unrelated")).toBe("dispatched");
  db.exec("BEGIN IMMEDIATE");
  try { expect(await client.recoverReceipt("first")).toEqual(recovered); } finally { db.exec("COMMIT"); }
});
