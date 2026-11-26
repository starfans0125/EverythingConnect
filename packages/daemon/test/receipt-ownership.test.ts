import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { ReceiptStore } from "../dist/index.js";

const input = { packageId: "p", capabilityId: "save", protocol: "cli" };

it("keeps another writer's in-flight receipt intact across opens, reads and closes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-owners-"));
  const dbPath = join(dir, "receipts.sqlite");
  const writer = new ReceiptStore();
  const other = new ReceiptStore();
  try {
    writer.open(dbPath);
    const active = writer.create({ ...input, idempotencyKey: "running" });
    other.open(dbPath);
    expect(() => other.markDispatched(active.id)).toThrow();
    expect(() => other.finish(active.id, { state: "completed" })).toThrow();
    expect(writer.get(active.id)?.state).toBe("accepted");
    writer.markDispatched(active.id);
    expect(other.findByIdempotencyKey("p", "save", "running")?.state).toBe("dispatched");
    const abandoned = other.create(input);
    other.close();
    expect(writer.get(active.id)?.state).toBe("dispatched");
    expect(writer.get(abandoned.id)?.state).toBe("unknown");
    writer.finish(active.id, { state: "completed" });
    expect(writer.get(active.id)?.state).toBe("completed");
  } finally {
    writer.close();
    other.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("recovers a departed process while the observer stays open and preserves legacy receipts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-recovery-"));
  const dbPath = join(dir, "receipts.sqlite");
  const observer = new ReceiptStore();
  try {
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE task_receipts (
          id TEXT PRIMARY KEY, package_id TEXT, capability_id TEXT, protocol TEXT, dry_run INTEGER,
          state TEXT, error_kind TEXT, error TEXT, duration_ms INTEGER, created_at TEXT, updated_at TEXT
        );
        INSERT INTO task_receipts VALUES ('old', 'p', 'save', 'cli', 0, 'accepted', NULL, NULL, NULL, '2025', '2025'),
          ('done', 'p', 'save', 'cli', 0, 'completed', NULL, NULL, 1, '2025', '2025');
      `);
    } finally { legacy.close(); }
    observer.open(dbPath);
    expect(observer.get("old")?.state).toBe("unknown");
    expect(observer.get("done")?.state).toBe("completed");
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      import { ReceiptStore } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
      const store = new ReceiptStore();
      store.open(process.argv[1]);
      const active = store.create({ packageId: "p", capabilityId: "save", protocol: "cli", idempotencyKey: "child" });
      store.markDispatched(active.id);
      console.log(active.id);
    `, dbPath]);
    expect(observer.get(stdout.trim())).toMatchObject({ state: "unknown", idempotencyKey: "child" });
  } finally {
    observer.close();
    await rm(dir, { recursive: true, force: true });
  }
});
