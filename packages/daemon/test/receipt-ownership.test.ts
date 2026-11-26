import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DaemonClient, ReceiptStore } from "../dist/index.js";

const input = { packageId: "p", capabilityId: "save", protocol: "cli" };

it("releases just the closing writer while another connection holds the receipt database lock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-lease-close-")), path = join(dir, "receipts.sqlite");
  const writer = new ReceiptStore(), other = new ReceiptStore();
  const observe = async (id: string) => {
    const code = `
      import { DaemonClient } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
      const client = new DaemonClient({ stateDir: process.argv[1] });
      try { console.log((await client.getReceipt(process.argv[2])).state); } finally { await client.close(); }
    `;
    return (await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, dir, id])).stdout.trim();
  };
  try {
    writer.open(path); other.open(path);
    const key = { ...input, idempotencyKey: "same-operation" };
    const first = writer.claim(key).receipt, running = other.create(input);
    writer.markDispatched(first.id); other.markDispatched(running.id);
    expect(await observe(first.id)).toBe("dispatched");
    const blocker = new DatabaseSync(path);
    try {
      blocker.exec("BEGIN IMMEDIATE");
      const started = performance.now();
      writer.close();
      expect(performance.now() - started).toBeLessThan(900);
      expect(await observe(first.id)).toBe("unknown");
      expect(await observe(running.id)).toBe("dispatched");
      expect(other.claim(key)).toMatchObject({ created: false, receipt: { id: first.id, state: "unknown" } });
      expect(blocker.prepare("SELECT state FROM task_receipts WHERE id=?").get(first.id)?.state).toBe("dispatched");
    } finally { blocker.close(); }
    writer.open(path);
    const retry = writer.claim(key, true);
    expect(retry.created).toBe(true);
    expect(writer.get(first.id)?.state).toBe("unknown");
    expect(await observe(retry.receipt.id)).toBe("accepted");
    writer.finish(retry.receipt.id, { state: "completed" });
    other.finish(running.id, { state: "completed" });
  } finally { writer.close(); other.close(); await rm(dir, { recursive: true, force: true }); }
});

it("returns the most recent unknown receipts across persisted, accepted and dispatched rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-unknown-history-")), path = join(dir, "receipts.sqlite");
  const store = new ReceiptStore(), reader = new DaemonClient({ stateDir: dir });
  try {
    store.open(path);
    const db = new DatabaseSync(path);
    try {
      for (const [index, state] of ["unknown", "dispatched", "accepted", "unknown", "accepted", "dispatched"].entries()) {
        const id = "r" + index;
        store.create({ ...input, id });
        db.prepare("UPDATE task_receipts SET state = ?, updated_at = ?, owner_pid = ? WHERE id = ?")
          .run(state, String(index), index === 5 ? process.pid : null, id);
      }
      for (const list of [store.list(3, "unknown"), await reader.listReceipts(3, "unknown")]) {
        expect(list.map(r => [r.id, r.state])).toEqual([["r4", "unknown"], ["r3", "unknown"], ["r2", "unknown"]]);
      }
    } finally { db.close(); }
  } finally { await reader.close(); store.close(); await rm(dir, { recursive: true, force: true }); }
});

it("leaves an unrelated database, malformed file and orphaned journal intact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-identity-"));
  const store = new ReceiptStore();
  try {
    const path = join(dir, "receipts.sqlite");
    const unrelated = new DatabaseSync(path);
    unrelated.exec("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('original')");
    unrelated.close();
    if (process.getuid) await chmod(path, 0o640);
    const bytes = await readFile(path), mode = (await stat(path)).mode;
    expect(() => store.open(path)).toThrow(/task_receipts/);
    expect(await readFile(path)).toEqual(bytes);
    expect((await stat(path)).mode).toBe(mode);
    const invalid = join(dir, "invalid.sqlite");
    await writeFile(invalid, "incomplete backup", { mode: 0o640 });
    const originalMode = (await stat(invalid)).mode;
    expect(() => store.open(invalid)).toThrow();
    expect((await stat(invalid)).mode).toBe(originalMode);
    const missing = join(dir, "missing.sqlite");
    await writeFile(missing + "-wal", "journal fixture");
    expect(() => store.open(missing)).toThrow(/journal/);
    await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(missing + "-wal", "utf8")).toBe("journal fixture");
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

it("recognizes a stopped writer independently of PID reuse and preserves an unobservable reservation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-reused-pid-")), path = join(dir, "receipts.sqlite");
  const client = new DaemonClient({ stateDir: dir }), observer = new ReceiptStore();
  try {
    const code = `
      import { ReceiptStore } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
      const store = new ReceiptStore(); store.open(process.argv[1]);
      const r = store.create({ id: "orphan", packageId: "p", capabilityId: "save", protocol: "cli", idempotencyKey: "orphan" });
      store.markDispatched(r.id);
      if (process.platform === "win32") process.exit(71); else process.kill(process.pid, "SIGKILL");
    `;
    await expect(promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, path])).rejects.toMatchObject(
      process.platform === "win32" ? { code: 71 } : { signal: "SIGKILL" });
    const db = new DatabaseSync(path);
    try { db.prepare("UPDATE task_receipts SET owner_pid = ? WHERE id = 'orphan'").run(process.pid); }
    finally { db.close(); }
    const leases = path + ".owners", [file] = await readdir(leases);
    expect((await client.getReceipt("orphan"))?.state).toBe("unknown");
    await rename(join(leases, file), join(dir, "temporarily-unavailable"));
    expect((await client.getReceipt("orphan"))?.state).toBe("dispatched");
    await rename(join(dir, "temporarily-unavailable"), join(leases, file));
    observer.open(path);
    const next = observer.create(input);
    expect(observer.get("orphan")?.state).toBe("unknown");
    observer.finish(next.id, { state: "completed" });
    observer.close();
    expect(await readdir(leases)).toEqual([]);
  } finally { await client.close(); observer.close(); await rm(dir, { recursive: true, force: true }); }
});

it("allows concurrent processes to initialize one private receipt database", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-first-open-"));
  const path = join(dir, "receipts.sqlite"), observer = new ReceiptStore();
  try {
    const code = `
      import { ReceiptStore } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
      const store = new ReceiptStore();
      store.open(process.argv[1]);
      try {
        const row = store.create({ packageId: "p", capabilityId: "save", protocol: "cli", idempotencyKey: process.argv[2] });
        store.markDispatched(row.id);
        store.finish(row.id, { state: "completed" });
      } finally { store.close(); }
    `;
    const runs = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
      promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, path, "writer." + i])));
    expect(runs.filter(r => r.status === "rejected")).toEqual([]);
    observer.open(path);
    expect(observer.list(10, "completed")).toHaveLength(6);
    if (process.getuid) expect((await stat(path)).mode & 0o777).toBe(0o600);
  } finally { observer.close(); await rm(dir, { recursive: true, force: true }); }
});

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

it("syncs keyed transitions and accepted job handles on their writing connection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-receipt-sync-"));
  const path = join(dir, "receipts.sqlite");
  const store = new ReceiptStore();
  try {
    store.open(path);
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE observed (stage, sync, full)");
      for (const [event, table, stage] of [["INSERT", "task_receipts", "NEW.state"],
        ["UPDATE OF state", "task_receipts", "NEW.state"], ["INSERT", "receipt_jobs", "'job'"]]) {
        db.exec(`CREATE TRIGGER observe_${table}_${event.split(" ")[0]} AFTER ${event} ON ${table} BEGIN
          INSERT INTO observed SELECT ${stage}, synchronous, fullfsync FROM pragma_synchronous, pragma_fullfsync; END`);
      }
      const keyed = store.claim({ ...input, idempotencyKey: "keyed" }).receipt;
      const plain = store.create(input);
      store.markDispatched(keyed.id);
      store.markDispatched(plain.id);
      store.recordJob(plain.id, { packageId: "p", capabilityId: "save", steps: [], handle: 0 });
      store.finish(plain.id, { state: "completed" });
      store.finish(keyed.id, { state: "completed" });
      store.releaseIdempotencyKey(keyed.id);
      expect(store.get(keyed.id)?.idempotencyKey).toBe("keyed");
      const rows = db.prepare("SELECT * FROM observed ORDER BY rowid").all();
      expect(rows.map(r => [r.stage, r.sync])).toEqual([
        ["accepted", 2], ["accepted", 1], ["dispatched", 2], ["dispatched", 1], ["job", 2], ["completed", 1], ["completed", 2],
      ]);
      if (process.platform === "darwin") expect(rows.every(r => r.full === 1)).toBe(true);
    } finally { db.close(); }
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
