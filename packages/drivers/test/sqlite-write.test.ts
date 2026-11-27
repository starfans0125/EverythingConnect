import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { DriverDispatcher, SqliteDriver } from "../dist/index.js";

it("commits SQLite writes only after the full statement and returned rows succeed", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-sqlite-write-"));
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "notes.sqlite"), driver = new SqliteDriver();
  const write = (sql: string) => driver.execute({ type: "sqlite", mode: "read-write", dbPath, sql }, {});
  await write("CREATE TABLE notes(id INTEGER PRIMARY KEY)");
  expect(await write("INSERT INTO notes VALUES (0) RETURNING id")).toMatchObject({ ok: true, output: [{ id: 0 }] });
  await expect(write("INSERT OR FAIL INTO notes VALUES (1),(0)")).rejects.toThrow(/unique/i);
  await expect(write("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10001) " +
    "INSERT INTO notes SELECT i FROM n RETURNING id")).rejects.toThrow(/output budget/);
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try { expect(reader.prepare("SELECT id FROM notes").all()).toEqual([{ id: 0 }]); }
  finally { reader.close(); }
});

it("honors cancellation after a long SQLite step and before publishing its write", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-sqlite-cancel-"));
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "metrics.sqlite"), driver = new SqliteDriver();
  const reader = new DatabaseSync(dbPath);
  try {
    reader.exec("CREATE TABLE totals(total INTEGER)");
    const controller = new AbortController();
    setImmediate(() => controller.abort(new Error("reader left")));
    await expect(driver.execute({ type: "sqlite", mode: "read-write", dbPath,
      sql: "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500000) INSERT INTO totals SELECT sum(i) FROM n"
    }, {}, { signal: controller.signal })).rejects.toThrow("reader left");
    expect(reader.prepare("SELECT total FROM totals").all()).toEqual([]);
  } finally { reader.close(); }
});

it("preserves binary cells and charges the full serialized row against the output limit", async () => {
  const read = (sql: string) => new SqliteDriver().execute({ type: "sqlite", dbPath: ":memory:", sql }, {});
  expect((await read("SELECT x'00ff01' AS image, x'' AS empty, '✓' AS label")).output).toEqual([{
    image: { encoding: "base64", data: "AP8B" }, empty: { encoding: "base64", data: "" }, label: "✓",
  }]);
  await expect(read("SELECT zeroblob(7*1024*1024) AS image")).rejects.toThrow(/output budget/);
  await expect(read("SELECT zeroblob(3*1024*1024) AS a, zeroblob(3*1024*1024) AS b")).rejects.toThrow(/output budget/);
});


it("rolls back and reports a timeout when the monotonic deadline passes before the abort event", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-sqlite-elapsed-")), dbPath = join(dir, "metrics.sqlite");
  const db = new DatabaseSync(dbPath), dispatcher = new DriverDispatcher();
  ctx.onTestFinished(async () => { await dispatcher.close(); db.close(); await rm(dir, { recursive: true, force: true }); });
  db.exec("CREATE TABLE totals(value INTEGER)");
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const exec = DatabaseSync.prototype.exec;
  const slow = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql === "BEGIN") now += 2000;
  });
  try {
    const result = await dispatcher.executeCapability({
      irVersion: "2.0", id: "metrics", name: "Metrics", version: "1", description: "", sourceType: "custom",
      sessionStrategy: "stateless", exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{
        id: "record", name: "Record", description: "", safetyLevel: "mutating", evidence: [], inputSchema: { type: "object" },
        binding: { type: "sqlite", mode: "read-write", dbPath, sql: "INSERT INTO totals VALUES (1)" },
      }],
    }, "record", {}, { timeoutMs: 1000 });
    expect(result).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(db.prepare("SELECT * FROM totals").all()).toEqual([]);
  } finally { slow.mockRestore(); clock.mockRestore(); }
});
