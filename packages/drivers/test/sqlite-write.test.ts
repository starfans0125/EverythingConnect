import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { SqliteDriver } from "../dist/index.js";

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
